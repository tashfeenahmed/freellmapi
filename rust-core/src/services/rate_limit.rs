//! Rate limiting service
//!
//! Counters live in fixed calendar windows (the wall-clock minute and the
//! wall-clock UTC day), not in windows measured from the last request. The
//! distinction matters: a key that makes a request every 59 seconds would never
//! see its minute counter reset under a sliding rule, and a key that is used
//! hourly would never see its daily counter reset at all.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use tokio::sync::RwLock;

use crate::domain::{ProviderHealth, QuotaMetric, QuotaState};

/// Rate limit configuration
#[derive(Debug, Clone)]
pub struct RateLimitConfig {
    pub requests_per_minute: u32,
    pub requests_per_day: u32,
    pub tokens_per_minute: u64,
    pub tokens_per_day: u64,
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

/// A fixed counting window, identified by an integer bucket index.
///
/// Two instants fall in the same window exactly when their indices are equal,
/// so rollover is a single comparison and needs no timer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Window {
    /// Whole minutes since the Unix epoch.
    minute: i64,
    /// Whole days since the Unix epoch.
    day: i64,
}

impl Window {
    fn now() -> Self {
        let now = Utc::now();
        Self {
            minute: now.timestamp() / 60,
            // Whole days since the Unix epoch. Only equality is compared, so
            // the epoch offset is irrelevant.
            day: now.timestamp().div_euclid(86_400),
        }
    }
}

/// Rate limit entry
#[derive(Debug, Clone)]
struct RateLimitEntry {
    window: Window,
    requests_this_minute: u32,
    requests_today: u32,
    tokens_this_minute: u64,
    tokens_today: u64,
    last_request: Instant,
    cooldown_until: Option<Instant>,
}

impl RateLimitEntry {
    fn new() -> Self {
        Self {
            window: Window::now(),
            requests_this_minute: 0,
            requests_today: 0,
            tokens_this_minute: 0,
            tokens_today: 0,
            last_request: Instant::now(),
            cooldown_until: None,
        }
    }

    /// Zero the counters whose window has rolled over.
    ///
    /// Called while holding the write lock, so the reset and the subsequent
    /// increment are atomic with respect to other callers.
    fn roll_windows(&mut self, now: Window) {
        if now.minute != self.window.minute {
            self.requests_this_minute = 0;
            self.tokens_this_minute = 0;
        }
        if now.day != self.window.day {
            self.requests_today = 0;
            self.tokens_today = 0;
        }
        self.window = now;
    }

    fn is_in_cooldown(&self) -> bool {
        self.cooldown_until.map(|until| Instant::now() < until).unwrap_or(false)
    }

    fn set_cooldown(&mut self, duration_ms: u64) {
        self.cooldown_until = Some(Instant::now() + Duration::from_millis(duration_ms));
    }
}

/// Reason a request was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateLimitDenial {
    /// The key is serving a cooldown imposed by an earlier rate-limit or quota event.
    Cooldown,
    /// The per-minute request budget is spent.
    RequestsPerMinute,
    /// The per-day request budget is spent.
    RequestsPerDay,
    /// The per-minute token budget is spent.
    TokensPerMinute,
    /// The per-day token budget is spent.
    TokensPerDay,
}

impl RateLimitDenial {
    pub fn as_reason(self) -> &'static str {
        match self {
            Self::Cooldown => "Key is in cooldown",
            Self::RequestsPerMinute => "Requests per minute limit exceeded",
            Self::RequestsPerDay => "Requests per day limit exceeded",
            Self::TokensPerMinute => "Tokens per minute limit exceeded",
            Self::TokensPerDay => "Tokens per day limit exceeded",
        }
    }
}

/// Rate limit service
pub struct RateLimitService {
    config: RateLimitConfig,
    entries: Arc<RwLock<HashMap<String, RateLimitEntry>>>,
}

impl RateLimitService {
    pub fn new(config: RateLimitConfig) -> Self {
        Self { config, entries: Arc::new(RwLock::new(HashMap::new())) }
    }

    /// Check whether a request may proceed, without recording it.
    ///
    /// Prefer [`Self::try_acquire`]: checking and then recording in a separate
    /// call lets two concurrent requests both pass the check and both be
    /// recorded, overshooting the budget.
    pub async fn check_rate_limit(&self, key_id: &str) -> Result<(), String> {
        let mut entries = self.entries.write().await;
        let entry = entries.entry(key_id.to_string()).or_insert_with(RateLimitEntry::new);
        entry.roll_windows(Window::now());

        self.evaluate(entry, 0).map_err(|d| d.as_reason().to_string())
    }

    /// Atomically check the budget and, if it allows, record the request.
    ///
    /// `estimated_tokens` is the caller's best guess at the tokens this request
    /// will consume; it is charged up front so a burst cannot exceed the token
    /// budget while requests are still in flight.
    ///
    /// Returns the denial reason when the request must not proceed.
    pub async fn try_acquire(
        &self,
        key_id: &str,
        estimated_tokens: u64,
    ) -> Result<(), RateLimitDenial> {
        let mut entries = self.entries.write().await;
        let entry = entries.entry(key_id.to_string()).or_insert_with(RateLimitEntry::new);
        entry.roll_windows(Window::now());

        self.evaluate(entry, estimated_tokens)?;

        // Saturating: a hostile or buggy caller passing u64::MAX tokens must
        // not wrap the counter back to zero and grant unlimited headroom.
        entry.requests_this_minute = entry.requests_this_minute.saturating_add(1);
        entry.requests_today = entry.requests_today.saturating_add(1);
        entry.tokens_this_minute = entry.tokens_this_minute.saturating_add(estimated_tokens);
        entry.tokens_today = entry.tokens_today.saturating_add(estimated_tokens);
        entry.last_request = Instant::now();

        Ok(())
    }

    /// Evaluate a single entry against every configured budget.
    ///
    /// `pending_tokens` is charged against the token budgets as well, so a
    /// request that would push the total over the limit is refused up front.
    fn evaluate(&self, entry: &RateLimitEntry, pending_tokens: u64) -> Result<(), RateLimitDenial> {
        if entry.is_in_cooldown() {
            return Err(RateLimitDenial::Cooldown);
        }
        if entry.requests_this_minute >= self.config.requests_per_minute {
            return Err(RateLimitDenial::RequestsPerMinute);
        }
        if entry.requests_today >= self.config.requests_per_day {
            return Err(RateLimitDenial::RequestsPerDay);
        }
        if entry.tokens_this_minute.saturating_add(pending_tokens) > self.config.tokens_per_minute {
            return Err(RateLimitDenial::TokensPerMinute);
        }
        if entry.tokens_today.saturating_add(pending_tokens) > self.config.tokens_per_day {
            return Err(RateLimitDenial::TokensPerDay);
        }
        Ok(())
    }

    /// Record a request without checking the budget.
    ///
    /// Kept for callers that already called [`Self::check_rate_limit`]; prefer
    /// [`Self::try_acquire`], which cannot race.
    pub async fn record_request(&self, key_id: &str, tokens: u64) {
        let mut entries = self.entries.write().await;
        let entry = entries.entry(key_id.to_string()).or_insert_with(RateLimitEntry::new);
        entry.roll_windows(Window::now());

        entry.requests_this_minute = entry.requests_this_minute.saturating_add(1);
        entry.requests_today = entry.requests_today.saturating_add(1);
        entry.tokens_this_minute = entry.tokens_this_minute.saturating_add(tokens);
        entry.tokens_today = entry.tokens_today.saturating_add(tokens);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn config(rpm: u32, rpd: u32, tpm: u64, tpd: u64) -> RateLimitConfig {
        RateLimitConfig {
            requests_per_minute: rpm,
            requests_per_day: rpd,
            tokens_per_minute: tpm,
            tokens_per_day: tpd,
            cooldown_on_rate_limit_ms: 1000,
            cooldown_on_quota_exhausted_ms: 1000,
        }
    }

    #[tokio::test]
    async fn minute_budget_refuses_the_request_that_would_exceed_it() {
        let svc = RateLimitService::new(config(2, 100, 1000, 1000));

        assert!(svc.try_acquire("k", 0).await.is_ok());
        assert!(svc.try_acquire("k", 0).await.is_ok());
        // The third request is refused rather than recorded.
        assert_eq!(svc.try_acquire("k", 0).await.unwrap_err(), RateLimitDenial::RequestsPerMinute);
    }

    #[tokio::test]
    async fn counters_roll_over_when_the_calendar_minute_changes() {
        let svc = RateLimitService::new(config(1, 100, 1000, 1000));
        assert!(svc.try_acquire("k", 0).await.is_ok());
        assert!(svc.try_acquire("k", 0).await.is_err());

        // Rewind the entry into the previous minute and confirm the budget is
        // restored. This is the regression the old sliding-window rule failed:
        // a key used every 59 s never reset its minute counter.
        {
            let mut entries = svc.entries.write().await;
            let entry = entries.get_mut("k").unwrap();
            entry.window.minute -= 1;
            entry.requests_this_minute = 5;
        }

        assert!(svc.try_acquire("k", 0).await.is_ok());
    }

    #[tokio::test]
    async fn day_counters_reset_even_for_a_continuously_active_key() {
        let svc = RateLimitService::new(config(1000, 1, 1000, 1000));
        assert!(svc.try_acquire("k", 0).await.is_ok());
        assert!(svc.try_acquire("k", 0).await.is_err());

        {
            let mut entries = svc.entries.write().await;
            let entry = entries.get_mut("k").unwrap();
            entry.window.day -= 1;
            entry.requests_today = 5;
        }

        assert!(svc.try_acquire("k", 0).await.is_ok());
    }

    #[tokio::test]
    async fn token_budget_is_charged_up_front() {
        let svc = RateLimitService::new(config(100, 100, 100, 100));

        // 60 of a 100-token budget.
        assert!(svc.try_acquire("k", 60).await.is_ok());
        // A second 60 would reach 120, so it is refused before it starts.
        assert_eq!(svc.try_acquire("k", 60).await.unwrap_err(), RateLimitDenial::TokensPerMinute);
        // A request that fits is still allowed.
        assert!(svc.try_acquire("k", 40).await.is_ok());
    }

    /// A hostile token count must not wrap the counter back to a small number
    /// and hand the budget back. With wrapping_add, 100 + u64::MAX would land on
    /// 99 and the limit would look available again.
    #[tokio::test]
    async fn a_hostile_token_count_cannot_wrap_the_counter() {
        let svc = RateLimitService::new(config(1000, 1000, 100, 100));

        // Exactly fill the minute budget.
        assert!(svc.try_acquire("k", 100).await.is_ok());

        // A request claiming u64::MAX tokens is refused rather than wrapping.
        assert_eq!(
            svc.try_acquire("k", u64::MAX).await.unwrap_err(),
            RateLimitDenial::TokensPerMinute
        );

        // And the budget is still spent afterwards.
        assert_eq!(
            svc.try_acquire("k", 1).await.unwrap_err(),
            RateLimitDenial::TokensPerMinute
        );
    }

    #[tokio::test]
    async fn concurrent_acquires_cannot_overshoot_the_budget() {
        let svc = Arc::new(RateLimitService::new(config(10, 100, u64::MAX, u64::MAX)));

        let mut handles = Vec::new();
        for _ in 0..50 {
            let svc = Arc::clone(&svc);
            handles.push(tokio::spawn(async move { svc.try_acquire("k", 0).await.is_ok() }));
        }

        let mut allowed = 0;
        for h in handles {
            if h.await.unwrap() {
                allowed += 1;
            }
        }

        // Exactly the budget, never more: check-and-record is one lock hold.
        assert_eq!(allowed, 10);
    }

    #[tokio::test]
    async fn cooldown_blocks_until_it_expires() {
        let svc = RateLimitService::new(config(100, 100, 100, 100));
        svc.set_cooldown("k", 50).await;

        assert_eq!(svc.try_acquire("k", 0).await.unwrap_err(), RateLimitDenial::Cooldown);

        tokio::time::sleep(Duration::from_millis(70)).await;
        assert!(svc.try_acquire("k", 0).await.is_ok());
    }

    #[tokio::test]
    async fn keys_are_counted_independently() {
        let svc = RateLimitService::new(config(1, 100, 100, 100));
        assert!(svc.try_acquire("a", 0).await.is_ok());
        assert!(svc.try_acquire("b", 0).await.is_ok());
        assert!(svc.try_acquire("a", 0).await.is_err());
    }
}
