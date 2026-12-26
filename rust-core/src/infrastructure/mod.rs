//! Infrastructure layer
//!
//! Technical concerns only: HTTP, SQLite, encryption and logging. Nothing in
//! this layer knows about routing, providers or contracts.

pub mod crypto;
pub mod http;
pub mod logging;
pub mod persistence;

pub use crypto::{EncryptionConfig, EncryptionService};
pub use http::{HttpClient, HttpConfig};
pub use logging::{LogConfig, LogFormat, Logger, redact_sensitive};
pub use persistence::{Database, MigrationRunner};
