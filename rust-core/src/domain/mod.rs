//! Domain types for FreeLLMAPI
//!
//! This module is pure business logic: it has no dependencies on providers,
//! services, infrastructure, or interfaces.

pub mod chat;
pub mod error;
pub mod health;
pub mod model;
pub mod provider;
pub mod quota;
pub mod retry;

pub use chat::{
    ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse, ChatMessage, Choice,
    ChunkChoice, Delta, MessageContent, MessageRole, RequestContext, StopSequence, Tool, ToolCall,
    ToolChoice, Usage,
};
pub use error::{DomainError, ErrorCategory, ErrorClassification, RetryableError};
pub use health::{HealthStatus, ProviderHealth};
pub use model::{
    Model, ModelCapabilities, ModelId, ModelMetadata, ModelSource, ModelState, Pricing,
};
pub use provider::{
    AuthenticationRequirements, AuthType, KeyFormat, KeyValidationResult, Provider,
    ProviderCapabilities, ProviderId,
};
pub use quota::{QuotaMetric, QuotaObservation, QuotaSource, QuotaState};
pub use retry::{RetryConfig, RetryPolicy};
