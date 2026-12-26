//! FreeLLMAPI Rust-first domain engine
//!
//! This crate provides the core domain logic for FreeLLMAPI, designed to be
//! independent of any particular transport or desktop shell. It can be used
//! standalone or integrated into BQP as a product module.
//!
//! Layering (dependencies point inward only):
//!
//! ```text
//! interfaces   -> public contracts (EngineApi, versioned DTOs, adapters)
//! services     -> application services (router, fallback, rate limit, quota, health)
//! providers    -> pluggable provider adapters + registry
//! domain       -> pure business types, no outward dependencies
//! infrastructure -> HTTP, SQLite, crypto, logging
//! ```

pub mod domain;
pub mod infrastructure;
pub mod interfaces;
pub mod providers;
pub mod services;

pub use domain::{
    ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse, ChatMessage,
    ErrorClassification, Model, Provider, ProviderHealth, QuotaState, RetryPolicy,
};
pub use providers::{KeyValidationResult, ProviderAdapter, ProviderRegistry};
pub use services::{FallbackOrchestrator, HealthService, QuotaService, RateLimitService, Router};
