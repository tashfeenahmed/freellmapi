//! Quota domain types

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Quota metric type
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuotaMetric {
    RequestsPerMinute,
    RequestsPerDay,
    TokensPerMinute,
    TokensPerDay,
    Credits,
    Neurons,
    Kudos,
}

/// Quota state
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaState {
    pub metric: QuotaMetric,
    pub limit: Option<u64>,
    pub remaining: Option<u64>,
    pub reset_at: Option<DateTime<Utc>>,
    pub observed_at: DateTime<Utc>,
    pub source: QuotaSource,
}

/// Quota source
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuotaSource {
    ProviderReported,
    Inferred,
    Default,
    Configured,
}

/// Quota observation
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaObservation {
    pub provider: String,
    pub model: Option<String>,
    pub metric: QuotaMetric,
    pub limit: Option<u64>,
    pub remaining: Option<u64>,
    pub reset_at: Option<DateTime<Utc>>,
    pub observed_at: DateTime<Utc>,
    pub source: QuotaSource,
    pub status_code: Option<u16>,
    pub notes: Option<String>,
}

impl QuotaState {
    pub fn new(metric: QuotaMetric) -> Self {
        Self {
            metric,
            limit: None,
            remaining: None,
            reset_at: None,
            observed_at: Utc::now(),
            source: QuotaSource::Default,
        }
    }

    pub fn with_limit(mut self, limit: u64) -> Self {
        self.limit = Some(limit);
        self
    }

    pub fn with_remaining(mut self, remaining: u64) -> Self {
        self.remaining = Some(remaining);
        self
    }

    pub fn with_reset_at(mut self, reset_at: DateTime<Utc>) -> Self {
        self.reset_at = Some(reset_at);
        self
    }

    pub fn with_source(mut self, source: QuotaSource) -> Self {
        self.source = source;
        self
    }

    pub fn is_exhausted(&self) -> bool {
        self.remaining.map(|r| r == 0).unwrap_or(false)
    }

    pub fn headroom(&self) -> Option<u64> {
        self.remaining
    }
}

impl QuotaObservation {
    pub fn new(provider: impl Into<String>, metric: QuotaMetric) -> Self {
        Self {
            provider: provider.into(),
            model: None,
            metric,
            limit: None,
            remaining: None,
            reset_at: None,
            observed_at: Utc::now(),
            source: QuotaSource::ProviderReported,
            status_code: None,
            notes: None,
        }
    }

    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    pub fn with_limit(mut self, limit: u64) -> Self {
        self.limit = Some(limit);
        self
    }

    pub fn with_remaining(mut self, remaining: u64) -> Self {
        self.remaining = Some(remaining);
        self
    }

    pub fn with_reset_at(mut self, reset_at: DateTime<Utc>) -> Self {
        self.reset_at = Some(reset_at);
        self
    }

    pub fn with_status_code(mut self, code: u16) -> Self {
        self.status_code = Some(code);
        self
    }

    pub fn with_source(mut self, source: QuotaSource) -> Self {
        self.source = source;
        self
    }

    pub fn with_notes(mut self, notes: impl Into<String>) -> Self {
        self.notes = Some(notes.into());
        self
    }
}
