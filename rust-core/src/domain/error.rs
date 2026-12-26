//! Error domain types

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Error category
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCategory {
    /// Client error (4xx)
    ClientError,
    /// Server error (5xx)
    ServerError,
    /// Rate limit exceeded
    RateLimit,
    /// Quota exhausted
    QuotaExhausted,
    /// Authentication failed
    AuthenticationFailed,
    /// Authorization failed
    AuthorizationFailed,
    /// Not found
    NotFound,
    /// Conflict
    Conflict,
    /// Timeout
    Timeout,
    /// Network error
    NetworkError,
    /// Parse error
    ParseError,
    /// Provider error
    ProviderError,
    /// Internal error
    InternalError,
}

/// Error classification
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorClassification {
    pub category: ErrorCategory,
    pub retryable: bool,
    pub cooldown_ms: Option<u64>,
    pub message: String,
    pub provider_message: Option<String>,
    pub status_code: Option<u16>,
}

impl ErrorClassification {
    pub fn new(category: ErrorCategory, message: impl Into<String>) -> Self {
        // Computed before the struct literal: `category` is moved into the
        // field and is not Copy.
        let retryable = matches!(
            category,
            ErrorCategory::ServerError | ErrorCategory::Timeout | ErrorCategory::NetworkError
        );

        Self {
            category,
            retryable,
            cooldown_ms: None,
            message: message.into(),
            provider_message: None,
            status_code: None,
        }
    }

    pub fn with_retryable(mut self, retryable: bool) -> Self {
        self.retryable = retryable;
        self
    }

    pub fn with_cooldown(mut self, ms: u64) -> Self {
        self.cooldown_ms = Some(ms);
        self
    }

    pub fn with_provider_message(mut self, message: impl Into<String>) -> Self {
        self.provider_message = Some(message.into());
        self
    }

    pub fn with_status_code(mut self, code: u16) -> Self {
        self.status_code = Some(code);
        self
    }

    pub fn is_retryable(&self) -> bool {
        self.retryable
    }

    pub fn cooldown_duration(&self) -> Option<std::time::Duration> {
        self.cooldown_ms.map(std::time::Duration::from_millis)
    }
}

impl std::fmt::Display for ErrorClassification {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The category is part of the message because it drives retry and
        // cooldown decisions; both are safe to log (no credentials live here).
        write!(f, "{:?}: {}", self.category, self.message)
    }
}

/// Retryable error
#[derive(Debug, Error, Clone)]
#[error("{message}")]
pub struct RetryableError {
    pub classification: ErrorClassification,
    pub message: String,
}

impl RetryableError {
    pub fn new(classification: ErrorClassification) -> Self {
        let message = classification.message.clone();
        Self {
            classification,
            message,
        }
    }
}

/// Domain error
#[derive(Debug, Error)]
pub enum DomainError {
    #[error("Provider error: {0}")]
    Provider(#[from] RetryableError),

    #[error("Configuration error: {0}")]
    Configuration(String),

    #[error("Validation error: {0}")]
    Validation(String),

    #[error("Persistence error: {0}")]
    Persistence(String),

    #[error("Network error: {0}")]
    Network(String),

    #[error("Timeout error: {0}")]
    Timeout(String),

    #[error("Internal error: {0}")]
    Internal(String),
}

impl DomainError {
    pub fn is_retryable(&self) -> bool {
        match self {
            DomainError::Provider(e) => e.classification.is_retryable(),
            DomainError::Network(_) | DomainError::Timeout(_) => true,
            _ => false,
        }
    }

    pub fn cooldown_duration(&self) -> Option<std::time::Duration> {
        match self {
            DomainError::Provider(e) => e.classification.cooldown_duration(),
            _ => None,
        }
    }
}
