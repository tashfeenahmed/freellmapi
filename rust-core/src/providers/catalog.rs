//! The provider catalog.
//!
//! The catalog is the single inventory of every provider the engine knows
//! about. It is generated from the TypeScript registry by
//! `scripts/gen_provider_catalog.py`, so it cannot silently drift from what the
//! existing engine registers.
//!
//! Two things follow from that, and both matter:
//!
//! * A provider appears here even when the Rust core cannot serve it. Its
//!   [`MigrationStatus`](super::spec::MigrationStatus) says so.
//! * Only providers whose protocol has an adapter, whose base URL is known, and
//!   whose status is usable are ever registered. An inventory entry is not a
//!   capability claim.

use std::sync::Arc;

use super::protocol::Protocol;
use super::registry::ProviderRegistry;
use super::spec::{MigrationStatus, ProviderSpec};
use crate::domain::{Provider, ProviderCapabilities, ProviderId};

/// Every provider the engine knows about, migrated or not.
pub fn all_specs() -> impl Iterator<Item = &'static ProviderSpec> {
    super::catalog_data::OPENAI_COMPAT_SPECS.iter().chain(super::catalog_data::OTHER_SPECS.iter())
}

/// The providers the Rust core can actually serve today.
pub fn registerable_specs() -> impl Iterator<Item = &'static ProviderSpec> {
    all_specs().filter(|s| s.is_registerable())
}

/// How many providers are in each migration state.
pub fn status_counts() -> [(MigrationStatus, usize); 5] {
    const ALL: [MigrationStatus; 5] = [
        MigrationStatus::MigratedAndTested,
        MigrationStatus::MigratedWithLimitations,
        MigrationStatus::PartiallyMigrated,
        MigrationStatus::NotMigrated,
        MigrationStatus::BlockedByMissingEvidence,
    ];

    let mut counts = [0usize; 5];
    for spec in all_specs() {
        for (i, status) in ALL.iter().enumerate() {
            if spec.migration_status == *status {
                counts[i] += 1;
            }
        }
    }

    ALL.into_iter().zip(counts).collect::<Vec<_>>().try_into().unwrap()
}

/// How many providers the Rust core can serve, by protocol.
pub fn registerable_by_protocol() -> Vec<(Protocol, usize)> {
    let mut counts: Vec<(Protocol, usize)> = Vec::new();
    for spec in registerable_specs() {
        match counts.iter_mut().find(|(p, _)| *p == spec.protocol) {
            Some((_, n)) => *n += 1,
            None => counts.push((spec.protocol, 1)),
        }
    }
    counts.sort_by_key(|(p, _)| p.as_str());
    counts
}

/// Look a provider up by its platform id.
pub fn find(id: &str) -> Option<&'static ProviderSpec> {
    all_specs().find(|s| s.id == id)
}

/// Build the [`Provider`] metadata record for a spec.
///
/// Capabilities come from the spec, which derives them from the protocol, so
/// this cannot disagree with what the adapter implements.
pub fn provider_from_spec(spec: &ProviderSpec) -> Provider {
    let provider = Provider::new(ProviderId::Custom(spec.id.to_string()), spec.name)
        .with_capabilities(spec.capabilities)
        .with_timeout(spec.timeout_ms);

    if spec.base_url.is_empty() {
        provider
    } else {
        provider.with_base_url(spec.base_url)
    }
}

/// Build a registry containing every provider the core can actually serve.
///
/// Providers that are in the catalog but not migratable are skipped rather than
/// registered as stubs: a registry entry that fails on every call is worse than
/// an absent one, because it looks like support.
pub fn build_registry() -> Result<ProviderRegistry, Box<dyn std::error::Error>> {
    let mut registry = ProviderRegistry::new();

    for spec in registerable_specs() {
        // One adapter per platform id. The registry maps an id to a single
        // adapter, so a second entry for the same id would be dropped silently;
        // skip it here so the count stays exact.
        if registry.has_provider(spec.id) {
            continue;
        }
        let adapter = super::openai_compat::OpenAiCompatAdapter::from_spec(spec)?;
        registry.register(Arc::new(adapter));
    }

    Ok(registry)
}

/// The capabilities a spec declares, for callers that only need the flags.
pub fn capabilities_for(id: &str) -> Option<ProviderCapabilities> {
    find(id).map(|s| s.capabilities)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_is_not_empty_and_covers_every_registered_instance() {
        // 122 instances are registered by the TypeScript registry. The catalog
        // is generated from it, so this is a drift check, not a magic number.
        assert_eq!(all_specs().count(), 122);
    }

    #[test]
    fn only_openai_compatible_providers_are_registerable() {
        for spec in registerable_specs() {
            assert_eq!(
                spec.protocol,
                Protocol::OpenAiChatCompletions,
                "{} is registerable but speaks {}",
                spec.id,
                spec.protocol
            );
            assert!(!spec.base_url.is_empty(), "{} is registerable with no base URL", spec.id);
        }
    }

    #[test]
    fn unmigrated_providers_are_never_registerable() {
        for spec in all_specs() {
            if spec.migration_status == MigrationStatus::NotMigrated {
                assert!(
                    !spec.is_registerable(),
                    "{} is NotMigrated but claims to be registerable",
                    spec.id
                );
            }
        }
    }

    #[test]
    fn capabilities_are_derived_from_the_protocol() {
        // The generator emits capabilities from protocol.capabilities_literal(),
        // and protocol.capabilities() is the same table, so the two cannot
        // disagree without this failing.
        for spec in all_specs() {
            assert_eq!(
                spec.capabilities,
                spec.protocol.capabilities(),
                "{} declares capabilities that do not match its protocol",
                spec.id
            );
        }
    }

    #[test]
    fn a_search_provider_does_not_advertise_chat() {
        let search: Vec<_> = all_specs().filter(|s| s.protocol == Protocol::Search).collect();
        assert!(!search.is_empty(), "the catalog should contain search providers");
        for spec in search {
            assert!(
                !spec.capabilities.chat,
                "{} is a search endpoint but claims chat support",
                spec.id
            );
        }
    }

    #[test]
    fn every_search_platform_claimed_migrated_has_an_adapter() {
        // The generator claims a search engine is migrated when a real adapter
        // implements its wire format. This is the drift check: instantiate every
        // adapter and ask which platform it serves, rather than trusting the
        // generated file.
        use crate::providers::{
            BraveAdapter, ExaAdapter, FirecrawlAdapter, ParallelAdapter, SearchAdapter,
            SerpApiAdapter, SerpSearchAdapter, TavilyShapedAdapter, TinyFishAdapter,
        };
        use crate::services::CUSTOM_PLATFORM;
        use std::collections::HashSet;

        let adapters: Vec<Arc<dyn SearchAdapter>> = vec![
            Arc::new(
                TavilyShapedAdapter::new("tavily-search", "tavily", "https://api.tavily.com")
                    .unwrap(),
            ),
            Arc::new(
                TavilyShapedAdapter::new("linkup-search", "linkup", "https://api.linkup.so/v1")
                    .unwrap(),
            ),
            Arc::new(
                TavilyShapedAdapter::new(
                    "keenable-search",
                    "keenable",
                    "https://api.keenable.ai/v1",
                )
                .unwrap(),
            ),
            Arc::new(
                TavilyShapedAdapter::new(
                    "outcrawl-search",
                    "outcrawl",
                    "https://api.outcrawl.ai/v1",
                )
                .unwrap(),
            ),
            Arc::new(
                TavilyShapedAdapter::new("custom-search", "custom", "https://relay.example.test")
                    .unwrap(),
            ),
            Arc::new(BraveAdapter::new().unwrap()),
            Arc::new(ExaAdapter::new().unwrap()),
            Arc::new(FirecrawlAdapter::new().unwrap()),
            Arc::new(SerpApiAdapter::new().unwrap()),
            Arc::new(SerpSearchAdapter::new().unwrap()),
            Arc::new(TinyFishAdapter::new().unwrap()),
            Arc::new(ParallelAdapter::new().unwrap()),
        ];

        let served: HashSet<String> = adapters.iter().map(|a| a.platform().to_string()).collect();

        for spec in all_specs().filter(|s| s.protocol == Protocol::Search) {
            if spec.migration_status.is_usable() {
                assert!(
                    served.contains(spec.id),
                    "{} is claimed migrated but no adapter serves that platform",
                    spec.id
                );
            }
        }

        // And the reverse: an adapter exists for every search platform in the
        // catalog, so the inventory cannot claim a gap that has been closed.
        // `custom` is exempt because it is not a catalog row at all: an operator
        // creates a custom relay at runtime, and the adapter serves whatever
        // base URL that row carries.
        let catalog_search: HashSet<&str> =
            all_specs().filter(|s| s.protocol == Protocol::Search).map(|s| s.id).collect();
        for platform in &served {
            if platform == CUSTOM_PLATFORM {
                continue;
            }
            assert!(
                catalog_search.contains(platform.as_str()),
                "an adapter serves '{platform}' but the catalog has no such search platform"
            );
        }
    }

    #[test]
    fn every_speech_platform_claimed_migrated_has_an_adapter() {
        // Same rule as search: a speech provider is migrated only when a real
        // adapter implements its wire format. Instantiate the adapters and ask
        // which platform each serves, rather than trusting the generated file.
        use crate::providers::{CartesiaAdapter, SpeechAdapter, TypecastAdapter};
        use std::collections::HashSet;

        let adapters: Vec<Box<dyn SpeechAdapter>> = vec![
            Box::new(CartesiaAdapter::new().unwrap()),
            Box::new(TypecastAdapter::new().unwrap()),
        ];
        let served: HashSet<String> =
            adapters.iter().map(|a| a.platform().to_string()).collect();

        for spec in all_specs().filter(|s| s.protocol == Protocol::Speech) {
            if spec.migration_status.is_usable() {
                assert!(
                    served.contains(spec.id),
                    "{} is claimed migrated but no adapter serves that platform",
                    spec.id
                );
            } else {
                assert!(
                    !served.contains(spec.id),
                    "{} has an adapter but is marked not migrated",
                    spec.id
                );
            }
        }
    }

    #[test]
    fn every_search_platform_has_an_adapter() {
        // All eleven search engines are implemented; this fails if one is ever
        // dropped back to NotMigrated without a reason.
        let unmigrated: Vec<&str> = all_specs()
            .filter(|s| s.protocol == Protocol::Search && !s.migration_status.is_usable())
            .map(|s| s.id)
            .collect();
        assert!(unmigrated.is_empty(), "search platforms without an adapter: {unmigrated:?}");
    }

    #[test]
    fn provider_ids_are_unique() {
        let mut ids: Vec<&str> = all_specs().map(|s| s.id).collect();
        let before = ids.len();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), before, "duplicate provider id in the catalog");
    }

    #[test]
    fn lookup_finds_a_known_provider() {
        let spec = find("groq").expect("groq is registered in the TypeScript registry");
        assert_eq!(spec.name, "Groq");
        assert_eq!(spec.base_url, "https://api.groq.com/openai/v1");
        assert!(spec.is_registerable());
    }

    #[test]
    fn lookup_returns_none_for_unknown_ids() {
        assert!(find("not-a-real-provider").is_none());
    }

    #[test]
    fn status_counts_sum_to_the_whole_catalog() {
        let total: usize = status_counts().iter().map(|(_, n)| n).sum();
        assert_eq!(total, all_specs().count());
    }

    #[test]
    fn the_generated_registry_contains_exactly_the_registerable_specs() {
        let registry = build_registry().expect("registry builds");
        assert_eq!(registry.count(), registerable_specs().count());
    }
}
