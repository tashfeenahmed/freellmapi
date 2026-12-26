//! Retry domain types

use serde::{Deserialize, Serialize};

/// Retry policy
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetryPolicy {
    pub max_attempts: u32,
    pub initial_delay_ms: u64,
    pub max_delay_ms: u64,
    pub backoff_multiplier: f64,
    pub jitter: bool,
}

/// Retry configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetryConfig {
    pub policy: RetryPolicy,
    pub retryable_errors: Vec<String>,
    pub non_retryable_errors: Vec<String>,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            initial_delay_ms: 1000,
            max_delay_ms: 30000,
            backoff_multiplier: 2.0,
            jitter: true,
        }
    }
}

impl RetryPolicy {
    pub fn new(max_attempts: u32) -> Self {
        Self { max_attempts, ..Default::default() }
    }

    pub fn with_initial_delay(mut self, ms: u64) -> Self {
        self.initial_delay_ms = ms;
        self
    }

    pub fn with_max_delay(mut self, ms: u64) -> Self {
        self.max_delay_ms = ms;
        self
    }

    pub fn with_backoff_multiplier(mut self, multiplier: f64) -> Self {
        self.backoff_multiplier = multiplier;
        self
    }

    pub fn without_jitter(mut self) -> Self {
        self.jitter = false;
        self
    }

    /// Delay to wait before the given attempt.
    ///
    /// Attempts are 1-based: attempt 1 waits `initial_delay_ms`, attempt 2 waits
    /// `initial_delay_ms * multiplier`, and so on, capped at `max_delay_ms`.
    /// `saturating_sub` keeps a zero attempt from underflowing into a negative
    /// power, which would halve the first delay instead of leaving it intact.
    pub fn delay_for_attempt(&self, attempt: u32) -> u64 {
        let exponent = attempt.saturating_sub(1) as i32;
        let delay = self.initial_delay_ms as f64 * self.backoff_multiplier.powi(exponent);
        // `as u64` saturates rather than wrapping for infinite or NaN input.
        let delay = delay.min(self.max_delay_ms as f64) as u64;

        if self.jitter {
            let jitter = ((delay as f64) * 0.1) as u64;
            // Bound the span so a huge max_delay_ms cannot overflow `jitter * 2`.
            let span = jitter.saturating_mul(2).saturating_add(1);
            delay.saturating_sub(jitter) + (rand::random::<u64>() % span)
        } else {
            delay
        }
    }

    pub fn should_retry(&self, attempt: u32) -> bool {
        attempt < self.max_attempts
    }
}

impl Default for RetryConfig {
    fn default() -> Self {
        Self {
            policy: RetryPolicy::default(),
            retryable_errors: vec![
                "timeout".to_string(),
                "network_error".to_string(),
                "server_error".to_string(),
            ],
            non_retryable_errors: vec![
                "authentication_failed".to_string(),
                "authorization_failed".to_string(),
                "not_found".to_string(),
                "validation_error".to_string(),
            ],
        }
    }
}

impl RetryConfig {
    pub fn new(policy: RetryPolicy) -> Self {
        Self { policy, ..Default::default() }
    }

    pub fn is_retryable(&self, error_category: &str) -> bool {
        if self.non_retryable_errors.contains(&error_category.to_string()) {
            return false;
        }
        self.retryable_errors.contains(&error_category.to_string())
    }
}
