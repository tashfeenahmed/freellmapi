//! Model domain types

use serde::{Deserialize, Serialize};
use chrono::{DateTime, Utc};

/// Model identifier
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct ModelId {
    pub provider: String,
    pub name: String,
}

impl ModelId {
    pub fn new(provider: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            name: name.into(),
        }
    }

    pub fn full_id(&self) -> String {
        format!("{}/{}", self.provider, self.name)
    }
}

/// Model metadata
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelMetadata {
    pub id: ModelId,
    pub display_name: String,
    pub context_window: Option<u32>,
    pub max_output_tokens: Option<u32>,
    pub capabilities: ModelCapabilities,
    pub pricing: Option<Pricing>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub state: ModelState,
    pub source: ModelSource,
}

/// Model capabilities
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ModelCapabilities {
    pub chat: bool,
    pub streaming: bool,
    pub tools: bool,
    pub vision: bool,
    pub embeddings: bool,
    pub media: bool,
    pub reasoning: bool,
}

/// Model pricing
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pricing {
    pub input_per_million: f64,
    pub output_per_million: f64,
    pub currency: String,
}

/// Model state
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelState {
    Active,
    Retired,
    Deprecated,
    Beta,
}

/// Model source
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelSource {
    Builtin,
    Custom,
    Discovered,
    Catalog,
}

/// Model
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Model {
    pub metadata: ModelMetadata,
    pub endpoint: Option<String>,
    pub provider_specific: Option<serde_json::Value>,
}

impl Model {
    pub fn new(id: ModelId, display_name: impl Into<String>) -> Self {
        let now = Utc::now();
        Self {
            metadata: ModelMetadata {
                id,
                display_name: display_name.into(),
                context_window: None,
                max_output_tokens: None,
                capabilities: ModelCapabilities::default(),
                pricing: None,
                created_at: now,
                updated_at: now,
                state: ModelState::Active,
                source: ModelSource::Builtin,
            },
            endpoint: None,
            provider_specific: None,
        }
    }

    pub fn with_context_window(mut self, tokens: u32) -> Self {
        self.metadata.context_window = Some(tokens);
        self
    }

    pub fn with_max_output_tokens(mut self, tokens: u32) -> Self {
        self.metadata.max_output_tokens = Some(tokens);
        self
    }

    pub fn with_capabilities(mut self, capabilities: ModelCapabilities) -> Self {
        self.metadata.capabilities = capabilities;
        self
    }

    pub fn with_state(mut self, state: ModelState) -> Self {
        self.metadata.state = state;
        self
    }

    /// Human readable model name.
    pub fn display_name(&self) -> &str {
        &self.metadata.display_name
    }

    /// Context window size in tokens, if known.
    pub fn context_window(&self) -> Option<u32> {
        self.metadata.context_window
    }

    /// Model capabilities.
    pub fn capabilities(&self) -> &ModelCapabilities {
        &self.metadata.capabilities
    }

    /// Is this model currently usable?
    pub fn is_available(&self) -> bool {
        matches!(self.metadata.state, ModelState::Active | ModelState::Beta)
    }
}
