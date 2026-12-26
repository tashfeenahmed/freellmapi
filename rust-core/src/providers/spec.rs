//! Provider specifications.
//!
//! A [`ProviderSpec`] is static data: what a provider is called, where it lives,
//! which wire protocol it speaks, and how far the Rust core has actually
//! migrated it. Nothing here performs I/O.

use crate::domain::ProviderCapabilities;

/// Short alias used by the generated catalog.
pub use crate::domain::ProviderCapabilities as Capabilities;

/// How a provider authenticates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthStyle {
    /// `Authorization: Bearer <key>`.
    Bearer,
    /// A custom header, e.g. `x-api-key`.
    ApiKeyHeader,
    /// Google's `x-goog-api-key`.
    XGoogApiKey,
    /// No credential required.
    Keyless,
    /// Anything else; the adapter must implement it explicitly.
    Custom,
}

/// How far a provider has actually been migrated.
///
/// This exists so that "there is a registry entry" is never mistaken for "this
/// provider works". Every provider carries one, and the migration inventory is
/// derived from it rather than maintained by hand.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationStatus {
    /// An adapter exists and the provider has been exercised against its real
    /// endpoint. Nothing currently qualifies: no live credentials are available
    /// in this environment.
    MigratedAndTested,
    /// An adapter exists and speaks the provider's protocol correctly, but no
    /// live call has been made.
    MigratedWithLimitations,
    /// Some of the provider's surface is implemented; the rest is not.
    PartiallyMigrated,
    /// No adapter for this provider's protocol yet.
    NotMigrated,
    /// The provider's behaviour could not be established from its source.
    BlockedByMissingEvidence,
}

impl MigrationStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MigratedAndTested => "migrated-and-tested",
            Self::MigratedWithLimitations => "migrated-with-limitations",
            Self::PartiallyMigrated => "partially-migrated",
            Self::NotMigrated => "not-migrated",
            Self::BlockedByMissingEvidence => "blocked-by-missing-evidence",
        }
    }

    /// Whether the Rust core can serve this provider at all.
    pub fn is_usable(self) -> bool {
        matches!(
            self,
            Self::MigratedAndTested | Self::MigratedWithLimitations | Self::PartiallyMigrated
        )
    }
}

impl std::fmt::Display for MigrationStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A provider's static description.
#[derive(Debug, Clone, Copy)]
pub struct ProviderSpec {
    /// Stable identifier, matching the TypeScript `platform` string.
    pub id: &'static str,
    /// Human-readable name.
    pub name: &'static str,
    /// Base URL for the chat endpoint. Empty when the Rust core does not yet
    /// have a usable value for this provider.
    pub base_url: &'static str,
    /// Wire protocol.
    pub protocol: crate::providers::protocol::Protocol,
    /// Authentication style.
    pub auth: AuthStyle,
    /// Capabilities, derived from the protocol.
    pub capabilities: ProviderCapabilities,
    /// Per-provider request timeout.
    pub timeout_ms: u64,
    /// Static headers sent on every request.
    pub extra_headers: &'static [(&'static str, &'static str)],
    /// Separate endpoint used to validate a key, when it differs from the base.
    pub validate_url: Option<&'static str>,
    /// Whether the provider needs no credential at all.
    pub keyless: bool,
    /// Whether the provider rejects parallel tool calls.
    pub force_single_tool_call: bool,
    /// How far this provider has been migrated.
    pub migration_status: MigrationStatus,
}

impl ProviderSpec {
    /// Whether the Rust core can actually serve this provider.
    ///
    /// Three conditions, all required: the protocol has an adapter, the base URL
    /// is known, and the status is not `NotMigrated`. A spec that fails any of
    /// them stays in the inventory but is never registered.
    pub fn is_registerable(&self) -> bool {
        self.protocol.has_adapter()
            && !self.base_url.is_empty()
            && self.migration_status.is_usable()
    }

    /// Look a static header up.
    pub fn extra_header(&self, name: &str) -> Option<&'static str> {
        self.extra_headers
            .iter()
            .find(|(k, _)| *k == name)
            .map(|(_, v)| *v)
    }
}
