//! FreeLLMAPI - BQP-aligned Rust implementation
//!
//! Wires a single provider registry through the router, the health service and
//! the engine API, then reports what the engine can currently serve.

use std::sync::Arc;

use freellmapi_core::domain::ProviderId;
use freellmapi_core::infrastructure::{LogConfig, Logger};
use freellmapi_core::interfaces::{EngineApi, EngineConfig};
use freellmapi_core::providers::{OpenAiCompatAdapter, ProviderRegistry};
use tracing::info;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    Logger::init(LogConfig::default())?;

    info!("Starting FreeLLMAPI Core");

    // One registry, shared by every subsystem below.
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(OpenAiCompatAdapter::new(
        ProviderId::OpenAiCompat,
        "OpenAI Compatible",
        "https://api.openai.com/v1",
    )?));

    let api = EngineApi::build(Arc::new(registry), EngineConfig::default());

    let providers = api.providers();
    info!("FreeLLMAPI Core ready: {} provider(s) registered", providers.len());
    for provider in &providers {
        info!(
            "  - {} ({}): chat={} streaming={} tools={}",
            provider.id,
            provider.name,
            provider.capabilities.chat,
            provider.capabilities.streaming,
            provider.capabilities.tools
        );
    }

    let health = api.get_all_health().await;
    info!("{} provider(s) have health telemetry", health.len());

    Ok(())
}
