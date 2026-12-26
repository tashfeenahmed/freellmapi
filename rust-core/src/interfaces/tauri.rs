//! Tauri adapter - command handlers for a Tauri 2 desktop shell
//!
//! This module provides the *handlers*; registering them on a Tauri `Builder`
//! is the responsibility of the desktop application crate, which keeps this
//! crate free of a Tauri dependency and therefore usable from a plain CLI or a
//! server as well.
//!
//! Every handler returns a [`VersionedDto`] or an [`ErrorDto`], never a domain
//! type, so the IPC contract stays stable and cannot accidentally carry a
//! credential across the boundary.

use std::sync::Arc;

use crate::domain::{ChatCompletionRequest, ProviderHealth, QuotaState};
use crate::interfaces::dto::{
    ErrorDto, HealthDto, ProviderMetadataDto, QuotaDto, ResponseDto, VersionedDto,
};
use crate::interfaces::EngineApi;
use crate::providers::ProviderStream;

/// Tauri adapter - provides Tauri-compatible command handlers
pub struct TauriAdapter {
    api: Arc<EngineApi>,
}

impl TauriAdapter {
    pub fn new(api: Arc<EngineApi>) -> Self {
        Self { api }
    }

    /// `chat_completion` command handler.
    pub async fn chat_completion(
        &self,
        request: ChatCompletionRequest,
    ) -> Result<VersionedDto<ResponseDto>, ErrorDto> {
        self.api
            .chat_completion(request)
            .await
            .map(|response| VersionedDto::new(ResponseDto::from(response)))
            .map_err(ErrorDto::from)
    }

    /// `stream_chat_completion` command handler.
    ///
    /// The returned stream is consumed on the Rust side and forwarded to the
    /// frontend over a Tauri `Channel`; it is never serialized as a whole.
    pub async fn stream_chat_completion(
        &self,
        request: ChatCompletionRequest,
    ) -> Result<ProviderStream, ErrorDto> {
        self.api
            .stream_chat_completion(request)
            .await
            .map_err(ErrorDto::from)
    }

    /// `get_providers` command handler.
    pub fn get_providers(&self) -> VersionedDto<Vec<ProviderMetadataDto>> {
        let dtos = self
            .api
            .providers()
            .into_iter()
            .map(ProviderMetadataDto::from)
            .collect();

        VersionedDto::new(dtos)
    }

    /// `get_quota` command handler.
    pub async fn get_quota(
        &self,
        provider: String,
        model: Option<String>,
    ) -> VersionedDto<QuotaDto> {
        let quota: QuotaState = self.api.get_quota(&provider, model.as_deref()).await;
        VersionedDto::new(QuotaDto::from(quota))
    }

    /// `get_health` command handler.
    pub async fn get_health(&self, provider_id: String) -> Option<VersionedDto<HealthDto>> {
        let health: ProviderHealth = self.api.get_health(&provider_id).await?;
        Some(VersionedDto::new(HealthDto::from(health)))
    }

    /// `get_all_health` command handler.
    pub async fn get_all_health(&self) -> VersionedDto<Vec<HealthDto>> {
        let dtos = self
            .api
            .get_all_health()
            .await
            .into_iter()
            .map(HealthDto::from)
            .collect();

        VersionedDto::new(dtos)
    }
}
