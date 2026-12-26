//! Application services

pub mod fallback;
pub mod health;
pub mod quota;
pub mod rate_limit;
pub mod router;
pub mod search;

pub use fallback::{FallbackConfig, FallbackOrchestrator};
pub use health::{HealthConfig, HealthService};
pub use quota::{QuotaConfig, QuotaService};
pub use rate_limit::{RateLimitConfig, RateLimitService};
pub use router::{Router, RoutingStrategy};
pub use search::{
    Clock, Cooldown, CooldownReason, CredentialSource, SearchCancellation, SearchConfig,
    SearchCredential, SearchEngine, SearchService, SystemClock, CUSTOM_PLATFORM,
};
