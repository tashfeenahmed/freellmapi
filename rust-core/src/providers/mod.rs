//! Provider adapters and registry
//!
//! Every provider is plugged in behind the [`ProviderAdapter`] trait, so the
//! rest of the engine never depends on a specific vendor's wire format.

pub mod adapter;
pub mod openai_compat;
pub mod registry;

pub use adapter::{
    ProviderAdapter, ProviderRequest, ProviderRequestBuilder, ProviderResponse, ProviderStream,
};
pub use openai_compat::OpenAiCompatAdapter;
pub use registry::ProviderRegistry;

// Re-exported for convenience so callers can name the validation result
// without reaching into the domain layer.
pub use crate::domain::KeyValidationResult;
