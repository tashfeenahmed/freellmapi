//! Interface layer - public contracts for external consumers

pub mod api;
pub mod dto;
pub mod tauri;
pub mod http;

pub use api::{EngineApi, EngineConfig};
pub use dto::{VersionedDto, ApiVersion};
pub use tauri::TauriAdapter;
pub use http::HttpAdapter;
