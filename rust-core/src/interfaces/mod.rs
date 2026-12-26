//! Interface layer - public contracts for external consumers

pub mod api;
pub mod dto;
pub mod http;
pub mod tauri;

pub use api::{EngineApi, EngineConfig};
pub use dto::{ApiVersion, VersionedDto};
pub use http::HttpAdapter;
pub use tauri::TauriAdapter;
