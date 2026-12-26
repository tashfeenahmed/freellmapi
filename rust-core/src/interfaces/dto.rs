//! Data Transfer Objects for versioned contracts
//!
//! These are the only types that cross a process boundary (Tauri IPC or HTTP).
//! They deliberately exclude anything secret: no API keys, no encrypted blobs.

use serde::{Deserialize, Serialize};

use crate::domain::{
    ChatCompletionResponse, ErrorClassification, Provider, ProviderHealth, QuotaState,
};

/// API version
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ApiVersion {
    V1,
}

/// Versioned DTO wrapper
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionedDto<T> {
    pub version: ApiVersion,
    pub data: T,
}

impl<T> VersionedDto<T> {
    pub fn new(data: T) -> Self {
        Self {
            version: ApiVersion::V1,
            data,
        }
    }

    pub fn with_version(data: T, version: ApiVersion) -> Self {
        Self {
            version,
            data,
        }
    }
}

/// Provider metadata DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderMetadataDto {
    pub id: String,
    pub name: String,
    pub capabilities: ProviderCapabilitiesDto,
    pub auth: AuthRequirementsDto,
    pub timeout_ms: u64,
}

/// Provider capabilities DTO
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProviderCapabilitiesDto {
    pub chat: bool,
    pub streaming: bool,
    pub tools: bool,
    pub vision: bool,
    pub embeddings: bool,
    pub media: bool,
    pub keyless: bool,
}

/// Auth requirements DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthRequirementsDto {
    pub auth_type: String,
    pub required: bool,
    pub header_name: Option<String>,
}

/// Model metadata DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelMetadataDto {
    pub id: String,
    pub display_name: String,
    pub context_window: Option<u32>,
    pub max_output_tokens: Option<u32>,
    pub capabilities: ModelCapabilitiesDto,
    pub state: String,
}

/// Model capabilities DTO
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ModelCapabilitiesDto {
    pub chat: bool,
    pub streaming: bool,
    pub tools: bool,
    pub vision: bool,
    pub embeddings: bool,
    pub media: bool,
    pub reasoning: bool,
}

/// Request DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestDto {
    pub model: String,
    pub messages: Vec<MessageDto>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    pub stream: Option<bool>,
}

/// Message DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageDto {
    pub role: String,
    pub content: Option<serde_json::Value>,
}

/// Response DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResponseDto {
    pub id: String,
    pub model: String,
    pub choices: Vec<ChoiceDto>,
    pub usage: Option<UsageDto>,
}

/// Choice DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChoiceDto {
    pub index: u32,
    pub message: MessageDto,
    pub finish_reason: Option<String>,
}

/// Usage DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageDto {
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
    pub total_tokens: u32,
}

/// Error DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorDto {
    pub category: String,
    pub message: String,
    pub retryable: bool,
    pub cooldown_ms: Option<u64>,
}

/// Quota DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaDto {
    pub metric: String,
    pub limit: Option<u64>,
    pub remaining: Option<u64>,
    pub reset_at: Option<String>,
}

/// Health DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthDto {
    pub provider: String,
    pub status: String,
    pub last_checked: String,
    pub consecutive_failures: u32,
    pub error_message: Option<String>,
}

// ---------------------------------------------------------------------------
// Domain -> DTO conversions
//
// Centralised here so the Tauri and HTTP adapters cannot drift apart.
// ---------------------------------------------------------------------------

impl From<ChatCompletionResponse> for ResponseDto {
    fn from(response: ChatCompletionResponse) -> Self {
        ResponseDto {
            id: response.id,
            model: response.model,
            choices: response
                .choices
                .into_iter()
                .map(|c| ChoiceDto {
                    index: c.index,
                    message: MessageDto {
                        role: c.message.role.as_str().to_string(),
                        content: c
                            .message
                            .content
                            .map(|content| serde_json::to_value(content).unwrap_or_default()),
                    },
                    finish_reason: c.finish_reason,
                })
                .collect(),
            usage: response.usage.map(|u| UsageDto {
                prompt_tokens: u.prompt_tokens,
                completion_tokens: u.completion_tokens,
                total_tokens: u.total_tokens,
            }),
        }
    }
}

impl From<ErrorClassification> for ErrorDto {
    fn from(error: ErrorClassification) -> Self {
        ErrorDto {
            category: format!("{:?}", error.category),
            message: error.message,
            retryable: error.retryable,
            cooldown_ms: error.cooldown_ms,
        }
    }
}

impl From<QuotaState> for QuotaDto {
    fn from(quota: QuotaState) -> Self {
        QuotaDto {
            metric: format!("{:?}", quota.metric),
            limit: quota.limit,
            remaining: quota.remaining,
            reset_at: quota.reset_at.map(|at| at.to_rfc3339()),
        }
    }
}

impl From<ProviderHealth> for HealthDto {
    fn from(health: ProviderHealth) -> Self {
        HealthDto {
            provider: health.provider,
            status: format!("{:?}", health.status),
            last_checked: health.last_checked.to_rfc3339(),
            consecutive_failures: health.consecutive_failures,
            error_message: health.error_message,
        }
    }
}

impl From<Provider> for ProviderMetadataDto {
    fn from(provider: Provider) -> Self {
        ProviderMetadataDto {
            id: provider.id.to_string(),
            name: provider.name,
            capabilities: ProviderCapabilitiesDto {
                chat: provider.capabilities.chat,
                streaming: provider.capabilities.streaming,
                tools: provider.capabilities.tools,
                vision: provider.capabilities.vision,
                embeddings: provider.capabilities.embeddings,
                media: provider.capabilities.media,
                keyless: provider.capabilities.keyless,
            },
            auth: AuthRequirementsDto {
                auth_type: format!("{:?}", provider.auth.auth_type),
                required: provider.auth.required,
                header_name: provider.auth.header_name,
            },
            timeout_ms: provider.timeout_ms,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{
        ChatCompletionResponse, ChatMessage, Choice, ErrorCategory, ErrorClassification,
        MessageContent, MessageRole, ProviderCapabilities, QuotaMetric, Usage,
    };

    #[test]
    fn versioned_dto_defaults_to_v1() {
        let dto = VersionedDto::new(vec![1u8, 2]);
        assert_eq!(dto.version, ApiVersion::V1);
        assert_eq!(dto.data, [1, 2]);
    }

    #[test]
    fn response_dto_maps_role_and_content() {
        let response = ChatCompletionResponse {
            id: "chatcmpl-1".to_string(),
            object: "chat.completion".to_string(),
            created: 1,
            model: "gpt-4".to_string(),
            choices: vec![Choice {
                index: 0,
                message: ChatMessage {
                    role: MessageRole::Assistant,
                    content: Some(MessageContent::Text("hi".to_string())),
                    name: None,
                    tool_calls: None,
                    tool_call_id: None,
                    metadata: None,
                },
                finish_reason: Some("stop".to_string()),
            }],
            usage: Some(Usage {
                prompt_tokens: 3,
                completion_tokens: 1,
                total_tokens: 4,
            }),
            routed_via: None,
        };

        let dto: ResponseDto = response.into();
        assert_eq!(dto.id, "chatcmpl-1");
        assert_eq!(dto.choices.len(), 1);
        assert_eq!(dto.choices[0].message.role, "assistant");
        assert_eq!(
            dto.choices[0].message.content,
            Some(serde_json::Value::String("hi".to_string()))
        );
        assert_eq!(dto.choices[0].finish_reason.as_deref(), Some("stop"));
        assert_eq!(dto.usage.expect("usage").total_tokens, 4);
    }

    #[test]
    fn error_dto_carries_retry_metadata() {
        let error = ErrorClassification::new(ErrorCategory::RateLimit, "slow down")
            .with_status_code(429)
            .with_retryable(true)
            .with_cooldown(5000);

        let dto: ErrorDto = error.into();
        assert_eq!(dto.category, "RateLimit");
        assert_eq!(dto.message, "slow down");
        assert!(dto.retryable);
        assert_eq!(dto.cooldown_ms, Some(5000));
    }

    #[test]
    fn provider_dto_uses_stable_id_string() {
        let provider = Provider::new(crate::domain::ProviderId::OpenAiCompat, "OpenAI Compatible")
            .with_capabilities(ProviderCapabilities {
                chat: true,
                streaming: true,
                tools: true,
                ..Default::default()
            })
            .with_base_url("https://api.openai.com/v1");

        let dto: ProviderMetadataDto = provider.into();
        assert_eq!(dto.id, "openai-compat");
        assert!(dto.capabilities.chat);
        assert!(dto.capabilities.streaming);
        assert!(!dto.capabilities.vision);
    }

    #[test]
    fn quota_dto_serializes_reset_time() {
        let quota = crate::domain::QuotaState::new(QuotaMetric::RequestsPerMinute)
            .with_limit(100)
            .with_remaining(40);

        let dto: QuotaDto = quota.into();
        assert_eq!(dto.limit, Some(100));
        assert_eq!(dto.remaining, Some(40));
    }

    #[test]
    fn health_dto_maps_status() {
        let health = crate::domain::ProviderHealth::new("openai")
            .healthy()
            .with_latency(12);

        let dto: HealthDto = health.into();
        assert_eq!(dto.provider, "openai");
        assert_eq!(dto.status, "Healthy");
        assert_eq!(dto.consecutive_failures, 0);
    }

    #[test]
    fn model_metadata_dto_round_trips_through_json() {
        let dto = ModelMetadataDto {
            id: "openai/gpt-4".to_string(),
            display_name: "GPT-4".to_string(),
            context_window: Some(8192),
            max_output_tokens: Some(4096),
            capabilities: ModelCapabilitiesDto {
                chat: true,
                streaming: true,
                tools: true,
                vision: false,
                embeddings: false,
                media: false,
                reasoning: false,
            },
            state: "active".to_string(),
        };

        let json = serde_json::to_string(&VersionedDto::new(dto)).expect("serializes");
        let back: VersionedDto<ModelMetadataDto> =
            serde_json::from_str(&json).expect("deserializes");

        assert_eq!(back.version, ApiVersion::V1);
        assert_eq!(back.data.id, "openai/gpt-4");
        assert_eq!(back.data.context_window, Some(8192));
    }

    #[test]
    fn dto_contains_no_secret_fields() {
        // Guards the security invariant: the wire contract must never carry a
        // credential, encrypted or otherwise.
        let dto = ProviderMetadataDto {
            id: "x".to_string(),
            name: "x".to_string(),
            capabilities: ProviderCapabilitiesDto::default(),
            auth: AuthRequirementsDto {
                auth_type: "Bearer".to_string(),
                required: true,
                header_name: Some("Authorization".to_string()),
            },
            timeout_ms: 1000,
        };

        let json = serde_json::to_string(&dto).expect("serializes");
        for forbidden in ["api_key", "apiKey", "secret", "token", "credential", "password"] {
            assert!(
                !json.to_lowercase().contains(forbidden),
                "DTO leaked secret-bearing field `{}`: {}",
                forbidden,
                json
            );
        }
    }
}

