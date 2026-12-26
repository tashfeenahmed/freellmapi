//! Rate limiting service

use std::sync::Arc;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

use crate::domain::{ProviderHealth, QuotaState, QuotaMetric};

/// Rate limit configuration
#[derive(Debug, Clone)]
pub struct RateLimitConfig {
    pub requests_per_minute: u32,
    pub requests_per_day: u32,
    pub tokens_per_minute: u32,
    pub tokens_per_day: u32,
    pub cooldown_on_rate_limit_ms: u64,
    pub cooldown_on_quota_exhausted_ms: u64,
}

impl Default for RateLimitConfig {
    fn default() -> Self {
        Self {
            requests_per_minute: 120,
            requests_per_day: 10000,
            tokens_per_minute: 100000,
            tokens_per_day: 1000000,
            cooldown_on_rate_limit_ms: 60000,
            cooldown_on_quota_exhausted_ms: 86400000, // 24 hours
        }
    }
}

/// Rate limit entry
#[derive(Debug, Clone)]
struct RateLimitEntry {
    requests_this_minute: u32,
    requests_today: u32,
    tokens_this_minute: u32,
    tokens_today: u32,
    last_request: Instant,
    cooldown_until: Option<Instant>,
}

impl RateLimitEntry {
    fn new() -> Self {
        Self {
            requests_this_minute: 0,
            requests_today: 0,
            tokens_this_minute: 0,
            tokens_today: 0,
            last_request: Instant::now(),
            cooldown_until: None,
        }
    }

    fn reset_if_needed(&mut self) {
        let now = Instant::now();
        
        // Reset minute counters
        if now.duration_since(self.last_request) > Duration::from_secs(60) {
            self.requests_this_minute = 0;
            self.tokens_this_minute = 0;
        }
        
        // Reset day counters (simplified - would need date tracking in production)
        if now.duration_since(self.last_request) > Duration::from_secs(86400) {
            self.requests_today = 0;
            self.tokens_today = 0;
        }
    }

    fn is_in_cooldown(&self) -> bool {
        self.cooldown_until.map(|until| Instant::now() < until).unwrap_or(false)
    }

    fn set_cooldown(&mut self, duration_ms: u64) {
        self.cooldown_until = Some(Instant::now() + Duration::from_millis(duration_ms));
    }
}

/// Rate limit service
pub struct RateLimitService {
    config: RateLimitConfig,
    entries: Arc<RwLock<HashMap<String, RateLimitEntry>>>,
}

impl RateLimitService {
    pub fn new(config: RateLimitConfig) -> Self {
        Self {
            config,
            entries: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Check if request is allowed
    pub async fn check_rate_limit(&self, key_id: &str) -> Result<(), String> {
        let mut entries = self.entries.write().await;
        let entry = entries.entry(key_id.to_string()).or_insert_with(RateLimitEntry::new);
        
        entry.reset_if_needed();
        
        if entry.is_in_cooldown() {
            return Err("Key is in cooldown".to_string());
        }
        
        if entry.requests_this_minute >= self.config.requests_per_minute {
            return Err("Requests per minute limit exceeded".to_string());
        }
        
        if entry.requests_today >= self.config.requests_per_day {
            return Err("Requests per day limit exceeded".to_string());
        }
        
        Ok(())
    }

    /// Record a request
    pub async fn record_request(&self, key_id: &str, tokens: u32) {
        let mut entries = self.entries.write().await;
        let entry = entries.entry(key_id.to_string()).or_insert_with(RateLimitEntry::new);
        
        entry.reset_if_needed();
        entry.requests_this_minute += 1;
        entry.requests_today += 1;
        entry.tokens_this_minute += tokens;
        entry.tokens_today += tokens;
        entry.last_request = Instant::now();
    }

    /// Set cooldown for rate limit
    pub async fn set_cooldown(&self, key_id: &str, duration_ms: u64) {
        let mut entries = self.entries.write().await;
        let entry = entries.entry(key_id.to_string()).or_insert_with(RateLimitEntry::new);
        entry.set_cooldown(duration_ms);
    }

    /// Get remaining quota
    pub async fn get_remaining_quota(&self, key_id: &str) -> QuotaState {
        let entries = self.entries.read().await;
        let entry = entries.get(key_id);
        
        let mut quota = QuotaState::new(QuotaMetric::RequestsPerMinute);
        
        if let Some(entry) = entry {
            let limit = self.config.requests_per_minute as u64;
            let used = entry.requests_this_minute as u64;
            quota.limit = Some(limit);
            // saturating_sub: a burst that overshoots the budget must not panic.
            quota.remaining = Some(limit.saturating_sub(used));
        }
        
        quota
    }

    /// Get health status
    pub async fn get_health(&self, key_id: &str) -> ProviderHealth {
        let entries = self.entries.read().await;
        let entry = entries.get(key_id);
        
        let mut health = ProviderHealth::new(key_id);
        
        if let Some(entry) = entry {
            if entry.is_in_cooldown() {
                health = health.unhealthy("Key is in cooldown");
            } else {
                health = health.healthy();
            }
        }
        
        health
    }
}
