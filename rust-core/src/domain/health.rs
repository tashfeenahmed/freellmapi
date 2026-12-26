//! Health domain types

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Health status
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    Healthy,
    Degraded,
    Unhealthy,
    Unknown,
}

/// Provider health
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderHealth {
    pub provider: String,
    pub model: Option<String>,
    pub status: HealthStatus,
    pub last_checked: DateTime<Utc>,
    pub last_success: Option<DateTime<Utc>>,
    pub last_failure: Option<DateTime<Utc>>,
    pub consecutive_failures: u32,
    pub error_message: Option<String>,
    pub latency_ms: Option<u64>,
    pub cooldown_until: Option<DateTime<Utc>>,
}

impl ProviderHealth {
    pub fn new(provider: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            model: None,
            status: HealthStatus::Unknown,
            last_checked: Utc::now(),
            last_success: None,
            last_failure: None,
            consecutive_failures: 0,
            error_message: None,
            latency_ms: None,
            cooldown_until: None,
        }
    }

    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    pub fn healthy(mut self) -> Self {
        self.status = HealthStatus::Healthy;
        self.last_success = Some(Utc::now());
        self.consecutive_failures = 0;
        self.error_message = None;
        self
    }

    pub fn unhealthy(mut self, error: impl Into<String>) -> Self {
        self.status = HealthStatus::Unhealthy;
        self.last_failure = Some(Utc::now());
        self.consecutive_failures += 1;
        self.error_message = Some(error.into());
        self
    }

    pub fn degraded(mut self) -> Self {
        self.status = HealthStatus::Degraded;
        self
    }

    pub fn with_latency(mut self, ms: u64) -> Self {
        self.latency_ms = Some(ms);
        self
    }

    pub fn with_cooldown(mut self, until: DateTime<Utc>) -> Self {
        self.cooldown_until = Some(until);
        self
    }

    pub fn is_available(&self) -> bool {
        // Only an explicit Unhealthy status disqualifies a provider; Unknown is
        // treated as available so a cold start can still route.
        matches!(
            self.status,
            HealthStatus::Healthy | HealthStatus::Degraded | HealthStatus::Unknown
        )
    }

    pub fn is_in_cooldown(&self) -> bool {
        self.cooldown_until
            .map(|until| until > Utc::now())
            .unwrap_or(false)
    }
}
