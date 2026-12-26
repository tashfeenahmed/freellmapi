//! Provider registry

// BTreeMap (not HashMap) so provider ordering is deterministic and routing
// strategies such as round-robin are reproducible.
use std::collections::BTreeMap;
use std::sync::Arc;

use crate::domain::{ErrorClassification, ErrorCategory, ProviderId};
use crate::providers::ProviderAdapter;

/// Provider registry
pub struct ProviderRegistry {
    providers: BTreeMap<String, Arc<dyn ProviderAdapter>>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self {
            providers: BTreeMap::new(),
        }
    }

    /// Register a provider
    pub fn register(&mut self, adapter: Arc<dyn ProviderAdapter>) {
        let provider_id = adapter.provider_id().to_string();
        self.providers.insert(provider_id, adapter);
    }

    /// Get a provider by ID
    pub fn get(&self, provider_id: &str) -> Option<Arc<dyn ProviderAdapter>> {
        self.providers.get(provider_id).cloned()
    }

    /// Get a provider by ProviderId enum
    pub fn get_by_id(&self, id: &ProviderId) -> Option<Arc<dyn ProviderAdapter>> {
        self.get(id.as_str())
    }

    /// Check if a provider is registered
    pub fn has_provider(&self, provider_id: &str) -> bool {
        self.providers.contains_key(provider_id)
    }

    /// Get all registered providers
    pub fn all_providers(&self) -> Vec<Arc<dyn ProviderAdapter>> {
        self.providers.values().cloned().collect()
    }

    /// Get all provider IDs
    pub fn provider_ids(&self) -> Vec<String> {
        self.providers.keys().cloned().collect()
    }

    /// Get provider count
    pub fn count(&self) -> usize {
        self.providers.len()
    }

    /// Remove a provider
    pub fn remove(&mut self, provider_id: &str) -> Option<Arc<dyn ProviderAdapter>> {
        self.providers.remove(provider_id)
    }

    /// Clear all providers
    pub fn clear(&mut self) {
        self.providers.clear();
    }
}

impl Default for ProviderRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// Provider registry builder
pub struct ProviderRegistryBuilder {
    registry: ProviderRegistry,
}

impl ProviderRegistryBuilder {
    pub fn new() -> Self {
        Self {
            registry: ProviderRegistry::new(),
        }
    }

    pub fn with_provider(mut self, adapter: Arc<dyn ProviderAdapter>) -> Self {
        self.registry.register(adapter);
        self
    }

    pub fn build(self) -> ProviderRegistry {
        self.registry
    }
}

impl Default for ProviderRegistryBuilder {
    fn default() -> Self {
        Self::new()
    }
}

/// Error for provider not found
#[derive(Debug, thiserror::Error)]
#[error("Provider not found: {0}")]
pub struct ProviderNotFoundError(pub String);

impl From<ProviderNotFoundError> for ErrorClassification {
    fn from(err: ProviderNotFoundError) -> Self {
        ErrorClassification::new(
            ErrorCategory::NotFound,
            err.to_string(),
        )
    }
}
