//! HTTP REST adapter
//!
//! A thin, stateless compatibility surface over [`EngineApi`]. Every response
//! is wrapped in a [`VersionedDto`]; errors use [`ErrorDto`]. No endpoint
//! accepts or returns a credential.

use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;

use crate::domain::ChatCompletionRequest;
use crate::interfaces::dto::{
    ErrorDto, HealthDto, ProviderMetadataDto, QuotaDto, ResponseDto, VersionedDto,
};
use crate::interfaces::EngineApi;

/// Query parameters for the quota endpoint.
#[derive(Debug, Deserialize)]
pub struct QuotaQuery {
    pub provider: String,
    pub model: Option<String>,
}

/// HTTP adapter - provides REST API endpoints
pub struct HttpAdapter {
    api: Arc<EngineApi>,
}

impl HttpAdapter {
    pub fn new(api: Arc<EngineApi>) -> Self {
        Self { api }
    }

    /// Build the axum router for this adapter.
    pub fn router(self) -> Router {
        let api = self.api;

        Router::<Arc<EngineApi>>::new()
            .route(
                "/api/v1/chat/completions",
                post(|State(api): State<Arc<EngineApi>>, Json(request): Json<ChatCompletionRequest>| {
                    async move { handle_chat_completion(api, request).await }
                }),
            )
            .route(
                "/api/v1/providers",
                get(|State(api): State<Arc<EngineApi>>| async move { handle_providers(api).await }),
            )
            .route(
                "/api/v1/quota",
                get(|State(api): State<Arc<EngineApi>>, Query(q): Query<QuotaQuery>| async move {
                    handle_quota(api, q).await
                }),
            )
            .route(
                "/api/v1/health",
                get(|State(api): State<Arc<EngineApi>>| async move { handle_all_health(api).await }),
            )
            .route(
                "/api/v1/health/{provider_id}",
                get(|State(api): State<Arc<EngineApi>>, Path(provider_id): Path<String>| async move {
                    handle_health(api, provider_id).await
                }),
            )
            .with_state(api)
    }
}

async fn handle_chat_completion(
    api: Arc<EngineApi>,
    request: ChatCompletionRequest,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorDto>)> {
    match api.chat_completion(request).await {
        Ok(response) => Ok((StatusCode::OK, Json(VersionedDto::new(ResponseDto::from(response))))),
        Err(error) => Err((StatusCode::INTERNAL_SERVER_ERROR, Json(ErrorDto::from(error)))),
    }
}

async fn handle_providers(
    api: Arc<EngineApi>,
) -> impl IntoResponse {
    let dtos: Vec<ProviderMetadataDto> = api
        .providers()
        .into_iter()
        .map(ProviderMetadataDto::from)
        .collect();

    (StatusCode::OK, Json(VersionedDto::new(dtos)))
}

async fn handle_quota(
    api: Arc<EngineApi>,
    query: QuotaQuery,
) -> impl IntoResponse {
    let quota = api.get_quota(&query.provider, query.model.as_deref()).await;
    (StatusCode::OK, Json(VersionedDto::new(QuotaDto::from(quota))))
}

async fn handle_all_health(api: Arc<EngineApi>) -> impl IntoResponse {
    let dtos: Vec<HealthDto> = api
        .get_all_health()
        .await
        .into_iter()
        .map(HealthDto::from)
        .collect();

    (StatusCode::OK, Json(VersionedDto::new(dtos)))
}

async fn handle_health(
    api: Arc<EngineApi>,
    provider_id: String,
) -> Result<impl IntoResponse, (StatusCode, Json<ErrorDto>)> {
    match api.get_health(&provider_id).await {
        Some(health) => Ok((StatusCode::OK, Json(VersionedDto::new(HealthDto::from(health))))),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(ErrorDto {
                category: "NotFound".to_string(),
                message: format!("No health data for provider: {}", provider_id),
                retryable: false,
                cooldown_ms: None,
            }),
        )),
    }
}
