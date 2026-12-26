//! Health management service

use std::sync::Arc;
use std::collections::HashMap;
use tokio::sync::RwLock;
use tokio::time::{interval, Duration};

use crate::domain::{ErrorClassification, ProviderHealth};
use crate::providers::{ProviderAdapter, ProviderRegistry};

/// Health configuration
#[derive(Debug, Clone)]
pub struct HealthConfig {
    pub check_interval_seconds: u64,
    pub timeout_seconds: u64,
    pub max_consecutive_failures: u32,
    pub cooldown_after_failures_ms: u64,
    pub enable_auto_recovery: bool,
}

impl Default for HealthConfig {
    fn default() -> Self {
        Self {
            check_interval_seconds: 300, // 5 minutes
            timeout_seconds: 30,
            max_consecutive_failures: 3,
            cooldown_after_failures_ms: 300000, // 5 minutes
            enable_auto_recovery: true,
        }
    }
}

/// Health service
pub struct HealthService {
    config: HealthConfig,
    registry: Arc<ProviderRegistry>,
    health: Arc<RwLock<HashMap<String, ProviderHealth>>>,
}

impl HealthService {
    pub fn new(registry: Arc<ProviderRegistry>, config: HealthConfig) -> Self {
        Self {
            config,
            registry,
            health: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Start periodic health checks
    pub async fn start(&self) {
        let mut interval = interval(Duration::from_secs(self.config.check_interval_seconds));
        
        loop {
            interval.tick().await;
            
            if let Err(e) = self.check_all_providers().await {
                tracing::error!("Health check failed: {}", e);
            }
        }
    }

    /// Check all providers
    pub async fn check_all_providers(&self) -> Result<(), ErrorClassification> {
        let providers = self.registry.all_providers();
        
        for provider in providers {
            let provider_id = provider.provider_id().to_string();
            
            match self.check_provider(&*provider).await {
                Ok(health) => {
                    let mut health_map = self.health.write().await;
                    health_map.insert(provider_id, health);
                }
                Err(e) => {
                    tracing::warn!("Health check failed for {}: {}", provider_id, e);
                    
                    let mut health_map = self.health.write().await;
                    let health = health_map
                        .entry(provider_id.clone())
                        .or_insert_with(|| ProviderHealth::new(&provider_id))
                        .clone()
                        .unhealthy(e.message.clone());
                    
                    health_map.insert(provider_id, health);
                }
            }
        }
        
        Ok(())
    }

    /// Check a single provider
    pub async fn check_provider(
        &self,
        provider: &dyn ProviderAdapter,
    ) -> Result<ProviderHealth, ErrorClassification> {
        let provider_id = provider.provider_id().to_string();
        let mut health = ProviderHealth::new(&provider_id);
        
        // Validate provider key
        match provider.validate_key("").await {
            Ok(result) => {
                if result.valid {
                    health = health.healthy();
                } else {
                    let reason = result
                        .error
                        .unwrap_or_else(|| "Validation failed".to_string());
                    health = health.unhealthy(reason);
                }
            }
            Err(e) => {
                health = health.unhealthy(e.message);
            }
        }
        
        Ok(health)
    }

    /// Get health status for a provider
    pub async fn get_health(&self, provider_id: &str) -> Option<ProviderHealth> {
        let health = self.health.read().await;
        health.get(provider_id).cloned()
    }

    /// Get all health statuses
    pub async fn get_all_health(&self) -> Vec<ProviderHealth> {
        let health = self.health.read().await;
        health.values().cloned().collect()
    }

    /// Mark provider as unhealthy
    pub async fn mark_unhealthy(&self, provider_id: &str, error: impl Into<String>) {
        let mut health = self.health.write().await;
        let entry = health
            .entry(provider_id.to_string())
            .or_insert_with(|| ProviderHealth::new(provider_id))
            .clone()
            .unhealthy(error);
        
        health.insert(provider_id.to_string(), entry);
    }

    /// Mark provider as healthy
    pub async fn mark_healthy(&self, provider_id: &str) {
        let mut health = self.health.write().await;
        let entry = health
            .entry(provider_id.to_string())
            .or_insert_with(|| ProviderHealth::new(provider_id))
            .clone()
            .healthy();
        
        health.insert(provider_id.to_string(), entry);
    }

    /// Check if provider is available
    pub async fn is_available(&self, provider_id: &str) -> bool {
        if let Some(health) = self.get_health(provider_id).await {
            health.is_available()
        } else {
            true // Assume available if no health data
        }
    }
}
