//! Domain types for FreeLLMAPI
//!
//! This module is pure business logic: it has no dependencies on providers,
//! services, infrastructure, or interfaces.

pub mod chat;
pub mod provider;
pub mod model;
pub mod quota;
pub mod health;
pub mod error;
pub mod retry;

pub use chat::{
    ChatMessage, ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk,
    MessageContent, MessageRole, RequestContext, ToolCall, Usage, Choice, Delta,
    ChunkChoice, StopSequence, Tool, ToolChoice,
};
pub use provider::{
    Provider, ProviderCapabilities, AuthenticationRequirements, AuthType,
    KeyFormat, KeyValidationResult, ProviderId,
};
pub use model::{Model, ModelId, ModelMetadata, ModelCapabilities, ModelState, ModelSource, Pricing};
pub use quota::{QuotaState, QuotaObservation, QuotaMetric, QuotaSource};
pub use health::{ProviderHealth, HealthStatus};
pub use error::{ErrorClassification, ErrorCategory, RetryableError, DomainError};
pub use retry::{RetryPolicy, RetryConfig};
