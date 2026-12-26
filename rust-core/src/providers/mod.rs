//! Provider adapters and registry
//!
//! Every provider is plugged in behind the [`ProviderAdapter`] trait, so the
//! rest of the engine never depends on a specific vendor's wire format.

pub mod adapter;
pub mod catalog;
pub mod catalog_data;
pub mod openai_compat;
pub mod protocol;
pub mod registry;
pub mod search;
pub mod search_engines;
pub mod spec;
pub mod speech;

pub use adapter::{
    ProviderAdapter, ProviderRequest, ProviderRequestBuilder, ProviderResponse, ProviderStream,
};
pub use catalog::{all_specs, build_registry, find, registerable_specs, status_counts};
pub use openai_compat::OpenAiCompatAdapter;
pub use protocol::Protocol;
pub use registry::ProviderRegistry;
pub use search::{SearchAdapter, TavilyShapedAdapter};
pub use search_engines::{
    is_anonymous, BraveAdapter, ExaAdapter, FirecrawlAdapter, ParallelAdapter, SerpApiAdapter,
    SerpSearchAdapter, TinyFishAdapter, NO_KEY_SENTINEL,
};
pub use spec::{AuthStyle, MigrationStatus, ProviderSpec};
pub use speech::{
    is_standard_voice, validate_transcription, CartesiaAdapter, SpeechAdapter, TypecastAdapter,
    CARTESIA_VERSION, STANDARD_VOICES,
};

// Re-exported for convenience so callers can name the validation result
// without reaching into the domain layer.
pub use crate::domain::KeyValidationResult;
