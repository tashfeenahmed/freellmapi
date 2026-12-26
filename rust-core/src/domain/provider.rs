//! Provider domain types

use serde::{Deserialize, Serialize};
use std::fmt;

use crate::domain::quota::QuotaState;

/// Provider identifier
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum ProviderId {
    Google,
    OpenAiCompat,
    Cloudflare,
    Cohere,
    Zhipu,
    Mistral,
    OpenRouter,
    Groq,
    Cerebras,
    Nvidia,
    HuggingFace,
    ModelScope,
    Pollinations,
    Puter,
    AIHorde,
    Tavily,
    Exa,
    Firecrawl,
    // ... more providers
    Custom(String),
}

impl ProviderId {
    pub fn as_str(&self) -> &str {
        match self {
            ProviderId::Google => "google",
            ProviderId::OpenAiCompat => "openai-compat",
            ProviderId::Cloudflare => "cloudflare",
            ProviderId::Cohere => "cohere",
            ProviderId::Zhipu => "zhipu",
            ProviderId::Mistral => "mistral",
            ProviderId::OpenRouter => "openrouter",
            ProviderId::Groq => "groq",
            ProviderId::Cerebras => "cerebras",
            ProviderId::Nvidia => "nvidia",
            ProviderId::HuggingFace => "huggingface",
            ProviderId::ModelScope => "modelscope",
            ProviderId::Pollinations => "pollinations",
            ProviderId::Puter => "puter",
            ProviderId::AIHorde => "aihorde",
            ProviderId::Tavily => "tavily",
            ProviderId::Exa => "exa",
            ProviderId::Firecrawl => "firecrawl",
            ProviderId::Custom(name) => name,
        }
    }
}

impl fmt::Display for ProviderId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Provider capabilities
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ProviderCapabilities {
    pub chat: bool,
    pub streaming: bool,
    pub tools: bool,
    pub vision: bool,
    pub embeddings: bool,
    pub media: bool,
    pub keyless: bool,
    pub quota_probe: bool,
    pub key_validation: bool,
    pub key_polling: bool,
}

impl ProviderCapabilities {
    /// No capabilities at all. The honest default for an unmigrated provider:
    /// declaring chat support that is not implemented is how a registry comes
    /// to promise things the engine cannot deliver.
    pub const fn none() -> Self {
        Self {
            chat: false,
            streaming: false,
            tools: false,
            vision: false,
            embeddings: false,
            media: false,
            keyless: false,
            quota_probe: false,
            key_validation: false,
            key_polling: false,
        }
    }

    /// What an OpenAI-compatible endpoint can serve.
    ///
    /// Chat, streaming and tool calling are part of the `/chat/completions`
    /// contract. Vision and embeddings are model-dependent rather than
    /// protocol-dependent, so they are left off and set per model.
    pub const fn openai_compatible() -> Self {
        Self {
            chat: true,
            streaming: true,
            tools: true,
            vision: false,
            embeddings: false,
            media: false,
            keyless: false,
            quota_probe: true,
            key_validation: true,
            key_polling: true,
        }
    }
}

/// Authentication requirements
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthenticationRequirements {
    pub auth_type: AuthType,
    pub required: bool,
    pub header_name: Option<String>,
    pub key_format: Option<KeyFormat>,
}

/// Authentication type
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuthType {
    Bearer,
    ApiKey,
    Custom,
    None,
}

/// API key format
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyFormat {
    pub pattern: String,
    pub example: String,
}

/// Provider metadata
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Provider {
    pub id: ProviderId,
    pub name: String,
    pub base_url: Option<String>,
    pub capabilities: ProviderCapabilities,
    pub auth: AuthenticationRequirements,
    pub timeout_ms: u64,
    pub stream_stall_timeout_ms: u64,
    pub max_retries: u32,
}

impl Provider {
    pub fn new(id: ProviderId, name: impl Into<String>) -> Self {
        Self {
            id,
            name: name.into(),
            base_url: None,
            capabilities: ProviderCapabilities::default(),
            auth: AuthenticationRequirements {
                auth_type: AuthType::Bearer,
                required: true,
                header_name: Some("Authorization".to_string()),
                key_format: None,
            },
            timeout_ms: 60000,
            stream_stall_timeout_ms: 90000,
            max_retries: 3,
        }
    }

    pub fn with_capabilities(mut self, capabilities: ProviderCapabilities) -> Self {
        self.capabilities = capabilities;
        self
    }

    pub fn with_base_url(mut self, url: impl Into<String>) -> Self {
        self.base_url = Some(url.into());
        self
    }

    /// Set the authentication requirements.
    pub fn with_auth(mut self, auth: AuthenticationRequirements) -> Self {
        self.auth = auth;
        self
    }

    pub fn with_timeout(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = timeout_ms;
        self
    }

    /// Does this provider support chat completions?
    pub fn supports_chat(&self) -> bool {
        self.capabilities.chat
    }

    /// Does this provider support streaming?
    pub fn supports_streaming(&self) -> bool {
        self.capabilities.streaming
    }

    /// Does this provider support tool/function calling?
    pub fn supports_tools(&self) -> bool {
        self.capabilities.tools
    }

    /// Can this provider be used without an API key?
    pub fn is_keyless(&self) -> bool {
        self.capabilities.keyless
    }
}

/// Result of validating a provider API key
#[derive(Debug, Clone)]
pub struct KeyValidationResult {
    pub valid: bool,
    pub error: Option<String>,
    pub quota: Option<QuotaState>,
}

impl KeyValidationResult {
    pub fn valid() -> Self {
        Self { valid: true, error: None, quota: None }
    }

    pub fn invalid(error: impl Into<String>) -> Self {
        Self { valid: false, error: Some(error.into()), quota: None }
    }

    pub fn with_quota(mut self, quota: QuotaState) -> Self {
        self.quota = Some(quota);
        self
    }
}
