//! Quota management service

use std::sync::Arc;
use std::collections::HashMap;
use tokio::sync::RwLock;
use chrono::Utc;

use crate::domain::{QuotaMetric, QuotaObservation, QuotaState};

/// Quota configuration
#[derive(Debug, Clone)]
pub struct QuotaConfig {
    pub track_provider_reported: bool,
    pub track_inferred: bool,
    pub observation_ttl_hours: u64,
}

impl Default for QuotaConfig {
    fn default() -> Self {
        Self {
            track_provider_reported: true,
            track_inferred: true,
            observation_ttl_hours: 24,
        }
    }
}

/// Quota service
pub struct QuotaService {
    config: QuotaConfig,
    observations: Arc<RwLock<HashMap<String, Vec<QuotaObservation>>>>,
}

impl QuotaService {
    pub fn new(config: QuotaConfig) -> Self {
        Self {
            config,
            observations: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Record a quota observation
    pub async fn record_observation(&self, observation: QuotaObservation) {
        let key = format!("{}:{}", observation.provider, observation.model.as_deref().unwrap_or(""));
        
        let mut observations = self.observations.write().await;
        let entry = observations.entry(key).or_insert_with(Vec::new);
        
        // Add new observation
        entry.push(observation);
        
        // Prune old observations
        self.prune_old_observations(entry);
    }

    /// Get quota state for a provider/model
    pub async fn get_quota_state(&self, provider: &str, model: Option<&str>) -> QuotaState {
        let key = format!("{}:{}", provider, model.unwrap_or(""));
        
        let observations = self.observations.read().await;
        let entry = observations.get(&key);
        
        let mut quota = QuotaState::new(QuotaMetric::RequestsPerMinute);
        
        if let Some(observations) = entry {
            // Get the most recent observation
            if let Some(latest) = observations.last() {
                quota.limit = latest.limit;
                quota.remaining = latest.remaining;
                quota.reset_at = latest.reset_at;
                quota.source = latest.source.clone();
            }
        }
        
        quota
    }

    /// Get all quota observations for a provider
    pub async fn get_observations(&self, provider: &str) -> Vec<QuotaObservation> {
        let observations = self.observations.read().await;
        let mut result = Vec::new();
        
        for (key, obs) in observations.iter() {
            if key.starts_with(&format!("{}:", provider)) {
                result.extend(obs.clone());
            }
        }
        
        result
    }

    /// Get quota headroom for a provider
    pub async fn get_headroom(&self, provider: &str, model: Option<&str>) -> Option<u64> {
        let quota = self.get_quota_state(provider, model).await;
        quota.headroom()
    }

    /// Prune old observations
    fn prune_old_observations(&self, observations: &mut Vec<QuotaObservation>) {
        let cutoff = Utc::now() - chrono::Duration::hours(self.config.observation_ttl_hours as i64);
        
        observations.retain(|obs| obs.observed_at > cutoff);
    }

    /// Infer quota from provider response
    pub async fn infer_quota(
        &self,
        provider: &str,
        model: Option<&str>,
        response: &serde_json::Value,
    ) -> Option<QuotaObservation> {
        if !self.config.track_inferred {
            return None;
        }

        // TODO: Implement quota inference logic
        None
    }
}
