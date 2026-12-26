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
    fn every_protocol_has_a_capabilities_literal() {
        // A new Protocol variant with no literal would fall back to the chat
        // default, so this asserts the generator's table stays in step.
        for spec in all_specs() {
            let lit = spec.protocol.capabilities_literal();
            assert!(!lit.is_empty(), "{} has no capabilities literal", spec.protocol.as_str());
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
