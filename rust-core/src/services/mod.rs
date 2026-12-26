//! Application services

pub mod fallback;
pub mod health;
pub mod quota;
pub mod rate_limit;
pub mod router;

pub use fallback::{FallbackConfig, FallbackOrchestrator};
pub use health::{HealthConfig, HealthService};
pub use quota::{QuotaConfig, QuotaService};
pub use rate_limit::{RateLimitConfig, RateLimitService};
pub use router::{Router, RoutingStrategy};
