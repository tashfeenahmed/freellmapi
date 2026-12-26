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
pub mod search;
pub mod speech;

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
    AuthType, AuthenticationRequirements, KeyFormat, KeyValidationResult, Provider,
    ProviderCapabilities, ProviderId,
};
pub use quota::{QuotaMetric, QuotaObservation, QuotaSource, QuotaState};
pub use retry::{RetryConfig, RetryPolicy};
pub use search::{
    classify_status, SearchError, SearchHit, SearchRequest, SearchResponse, DEFAULT_RESULTS,
    MAX_RESULTS,
};
pub use speech::{
    make_wave, valid_wave, SpeechError, SpeechRequest, SpeechResponse, TranscriptionRequest,
    TranscriptionResult, MAX_AUDIO_BYTES, MAX_TRANSCRIPTION_BYTES,
};
