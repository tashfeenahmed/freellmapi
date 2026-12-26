//! Infrastructure layer
//!
//! Technical concerns only: HTTP, SQLite, encryption and logging. Nothing in
//! this layer knows about routing, providers or contracts.

pub mod http;
pub mod persistence;
pub mod crypto;
pub mod logging;

pub use crypto::{EncryptionConfig, EncryptionService};
pub use http::{HttpConfig, HttpClient};
pub use logging::{LogConfig, LogFormat, Logger, redact_sensitive};
pub use persistence::{Database, MigrationRunner};
