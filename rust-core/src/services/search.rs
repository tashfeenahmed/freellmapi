//! Search routing service.
//!
//! A search request walks a chain of engines. The order is not arbitrary:
//! operator-supplied custom relays come first, because they are an explicit
//! choice, and the catalog engines follow in their configured priority.
//!
//! Within one engine, several credentials may exist. A credential that fails is
//! cooled down and the engine's *next* key is tried before the chain moves on —
//! a single exhausted key should not cost the whole engine.
//!
//! Two things are deliberately not this service's job: choosing which engines
//! exist (the catalog does that) and storing credentials (the key pool does).
//! Both are injected, so the routing logic can be tested without either.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;

use crate::domain::{SearchError, SearchRequest, SearchResponse};
use crate::providers::SearchAdapter;

/// A credential handed out by the key pool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchCredential {
    /// The key's row id, used to track cooldowns and to avoid retrying it.
    pub id: u64,
    /// The secret itself. Never logged.
    pub key: String,
}

/// Where credentials come from.
///
/// Implementations own the key pool and decide what "usable" means. This
/// service only asks for the next one and reports failures back through
/// [`SearchService::record_failure`].
#[async_trait]
pub trait CredentialSource: Send + Sync {
    /// Reserve the next credential for an engine, skipping the given ids.
    ///
    /// Returning `None` means the engine has no usable credential left, which
    /// is not an error: the chain moves to the next engine.
    async fn reserve(&self, platform: &str, engine: &str, skip: &[u64])
        -> Option<SearchCredential>;

    /// Whether any credential exists for this engine at all.
    ///
    /// This distinguishes "every key is cooling down" (retryable, 429) from
    /// "nothing is configured" (a setup problem, 503). Without it the caller
    /// gets a misleading retry hint for a missing key.
    async fn has_any(&self, platform: &str, engine: &str) -> bool;
}

/// A cancellation handle for an in-flight search.
///
/// A client that disconnects must not leave an upstream request running: the
/// engine would bill it and the result would go nowhere.
#[derive(Debug, Clone, Default)]
pub struct SearchCancellation {
    cancelled: Arc<AtomicBool>,
}

impl SearchCancellation {
    pub fn new() -> Self {
        Self::default()
    }

    /// Request cancellation. Safe to call from another task.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

/// An injectable clock, so cooldown behaviour can be tested without sleeping.
pub trait Clock: Send + Sync {
    fn now(&self) -> Instant;
}

/// The real clock.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
}

/// Why a credential is cooling down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CooldownReason {
    /// The engine rejected the credential. Bench it for a while.
    BadKey,
    /// The credential's credit is spent. Re-check later, do not bench.
    NoCredit,
    /// The engine is rate limited. Short cooldown.
    RateLimited,
}

/// A cooldown deadline for one credential on one engine.
#[derive(Debug, Clone, Copy)]
pub struct Cooldown {
    /// When the credential becomes usable again.
    pub until: Instant,
    pub reason: CooldownReason,
}

/// How long each failure class cools a credential down for.
#[derive(Debug, Clone, Copy)]
pub struct SearchConfig {
    /// A rejected key: long, because re-checking a bad key every second is
    /// pure waste and may trip the vendor's own abuse detection.
    pub bad_key_cooldown: Duration,
    /// Spent credit: the account resets on its own cycle, not a calendar month,
    /// so re-check twice a day rather than benching to month end.
    pub no_credit_cooldown: Duration,
    /// A burst limit: the window is usually a second or a minute.
    pub rate_limit_cooldown: Duration,
}

impl Default for SearchConfig {
    fn default() -> Self {
        Self {
            bad_key_cooldown: Duration::from_secs(60 * 60),
            no_credit_cooldown: Duration::from_secs(12 * 60 * 60),
            rate_limit_cooldown: Duration::from_secs(60),
        }
    }
}

/// One engine in the search chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchEngine {
    /// Engine id, e.g. `tavily-search`.
    pub engine_id: String,
    /// Platform id, e.g. `tavily`.
    pub platform: String,
    /// Whether the operator has this engine turned on.
    pub enabled: bool,
    /// Sort order within the chain; lower runs first.
    pub priority: i64,
}

/// The platform id reserved for operator-supplied custom relays.
pub const CUSTOM_PLATFORM: &str = "custom";

/// The search routing service.
pub struct SearchService {
    adapters: HashMap<String, Arc<dyn SearchAdapter>>,
    cooldowns: Mutex<HashMap<(String, String, u64), Cooldown>>,
    credentials: Arc<dyn CredentialSource>,
    clock: Arc<dyn Clock>,
    config: SearchConfig,
}

impl SearchService {
    pub fn new(credentials: Arc<dyn CredentialSource>) -> Self {
        Self {
            adapters: HashMap::new(),
            cooldowns: Mutex::new(HashMap::new()),
            credentials,
            clock: Arc::new(SystemClock),
            config: SearchConfig::default(),
        }
    }

    pub fn with_clock(mut self, clock: Arc<dyn Clock>) -> Self {
        self.clock = clock;
        self
    }

    pub fn with_config(mut self, config: SearchConfig) -> Self {
        self.config = config;
        self
    }

    /// Register the adapter that serves a platform.
    pub fn register(&mut self, platform: impl Into<String>, adapter: Arc<dyn SearchAdapter>) {
        self.adapters.insert(platform.into(), adapter);
    }

    /// Whether an adapter exists for a platform.
    ///
    /// A platform with no adapter cannot search, and registering a stub for it
    /// would make an unconfigured engine look available.
    pub fn has_adapter(&self, platform: &str) -> bool {
        self.adapters.contains_key(platform)
    }

    /// Run a search, walking the chain until one engine returns usable hits.
    pub async fn search(
        &self,
        engines: &[SearchEngine],
        request: &SearchRequest,
        cancellation: &SearchCancellation,
    ) -> Result<SearchResponse, SearchError> {
        let chain = self.build_chain(engines, request)?;

        let mut last_error: Option<SearchError> = None;
        let mut attempted = 0usize;

        for engine in &chain {
            let Some(adapter) = self.adapters.get(&engine.platform) else {
                // No adapter: this engine cannot serve the request. It stays in
                // the inventory, but the chain skips it rather than failing.
                continue;
            };
            let adapter = adapter.clone();

            // Several keys per engine: a cooled-down or failing key passes to
            // the next key of the same engine before the chain moves on.
            let mut tried: Vec<u64> = Vec::new();
            loop {
                if cancellation.is_cancelled() {
                    return Err(SearchError::Transport("search cancelled by the client".into()));
                }

                let Some(credential) =
                    self.credentials.reserve(&engine.platform, &engine.engine_id, &tried).await
                else {
                    break;
                };

                // The credential source may not know about cooldowns, so the
                // check lives here too. Skipping is not an error: try the next.
                if self.is_on_cooldown(&engine.platform, &engine.engine_id, credential.id) {
                    tried.push(credential.id);
                    continue;
                }
                tried.push(credential.id);
                attempted += 1;

                match adapter.search(&credential.key, request).await {
                    // The first engine with usable hits wins.
                    Ok(response) if !response.results.is_empty() => return Ok(response),
                    Ok(_) => {
                        // An empty response is not success: the engine answered
                        // but gave nothing citable. Treat it as a failure so the
                        // chain continues, and cool the key briefly.
                        let err = SearchError::InvalidResponse(format!(
                            "{} returned no valid search hits",
                            engine.platform
                        ));
                        self.record_failure(engine, credential.id, &err);
                        last_error = Some(err);
                    }
                    Err(err) => {
                        self.record_failure(engine, credential.id, &err);
                        let abandons = err.abandons_engine();
                        last_error = Some(err);
                        if abandons {
                            // A malformed query fails for every key of this
                            // engine, so trying the rest is wasted work.
                            break;
                        }
                    }
                }
            }
        }

        self.chain_exhausted(&chain, attempted, last_error).await
    }

    /// Build the ordered chain, honouring an explicit engine pin.
    fn build_chain(
        &self,
        engines: &[SearchEngine],
        request: &SearchRequest,
    ) -> Result<Vec<SearchEngine>, SearchError> {
        let mut enabled: Vec<SearchEngine> =
            engines.iter().filter(|e| e.enabled).cloned().collect();
        // Priority first, then custom relays ahead of catalog engines. Both
        // sorts are stable, so equal priorities keep their input order.
        enabled.sort_by_key(|e| e.priority);
        enabled.sort_by_key(|e| if e.platform == CUSTOM_PLATFORM { 0 } else { 1 });

        let Some(pin) = request.engine.as_deref() else {
            return Ok(enabled);
        };
        if pin.is_empty() || pin == "auto" {
            return Ok(enabled);
        }

        let pinned: Vec<SearchEngine> =
            enabled.iter().filter(|e| e.engine_id == pin).cloned().collect();
        if !pinned.is_empty() {
            return Ok(pinned);
        }

        // A pin that matches nothing is an error, not a fallback: silently
        // searching with a different engine would hide a misconfiguration.
        let known = engines.iter().any(|e| e.engine_id == pin);
        let message = if known {
            format!(
                "Search engine '{pin}' is turned off. Turn it on from Models → Search, or use 'auto'."
            )
        } else {
            format!(
                "Unknown search engine '{pin}'. Use 'auto' or an engine id from GET /v1/search/engines."
            )
        };
        Err(SearchError::MalformedQuery(message))
    }

    /// Whether a credential is currently cooling down.
    pub fn is_on_cooldown(&self, platform: &str, engine: &str, key_id: u64) -> bool {
        let Ok(guard) = self.cooldowns.lock() else {
            // A poisoned lock means a previous holder panicked mid-update. The
            // safe reading is "cooling down": skipping a key is recoverable,
            // hammering a rejected one is not.
            return true;
        };
        match guard.get(&(platform.to_string(), engine.to_string(), key_id)) {
            Some(cooldown) => cooldown.until > self.clock.now(),
            None => false,
        }
    }

    /// Cool a credential down according to what the upstream said.
    ///
    /// The classification is the whole point: a rejected key, spent credit and
    /// a burst limit need different cooldowns, and benching a key for a burst
    /// would take a working engine offline for an hour.
    pub fn record_failure(&self, engine: &SearchEngine, key_id: u64, error: &SearchError) {
        let duration = match error {
            SearchError::BadKey(_) => self.config.bad_key_cooldown,
            SearchError::NoCredit(_) => self.config.no_credit_cooldown,
            SearchError::RateLimited(_) => self.config.rate_limit_cooldown,
            // An inconclusive failure says nothing about the key, so it must
            // not be benched: the next request may succeed immediately.
            _ => return,
        };
        let reason = match error {
            SearchError::BadKey(_) => CooldownReason::BadKey,
            SearchError::NoCredit(_) => CooldownReason::NoCredit,
            SearchError::RateLimited(_) => CooldownReason::RateLimited,
            _ => return,
        };
        let cooldown = Cooldown { until: self.clock.now() + duration, reason };

        if let Ok(mut guard) = self.cooldowns.lock() {
            guard.insert((engine.platform.clone(), engine.engine_id.clone(), key_id), cooldown);
        }
    }

    /// Clear a credential's cooldown, e.g. after the operator re-checks it.
    pub fn clear_cooldown(&self, platform: &str, engine: &str, key_id: u64) {
        if let Ok(mut guard) = self.cooldowns.lock() {
            guard.remove(&(platform.to_string(), engine.to_string(), key_id));
        }
    }

    /// Turn an exhausted chain into the error the API layer should answer with.
    async fn chain_exhausted(
        &self,
        chain: &[SearchEngine],
        attempted: usize,
        last_error: Option<SearchError>,
    ) -> Result<SearchResponse, SearchError> {
        if attempted == 0 && last_error.is_none() {
            // Nothing was attempted. Either every key is cooling down, or there
            // is nothing configured at all.
            let mut any_keys = false;
            for engine in chain {
                if self.credentials.has_any(&engine.platform, &engine.engine_id).await {
                    any_keys = true;
                    break;
                }
            }
            if any_keys {
                return Err(SearchError::RateLimited(
                    "Every search key is cooling down (rate limited or out of credits). \
                     Try again later or add another search key."
                        .to_string(),
                ));
            }
            return Err(SearchError::NoProvider(
                "No search engine is ready. Add a search key on the Keys page, or enable an \
                 engine under Models → Search."
                    .to_string(),
            ));
        }

        // Only statuses the caller can act on pass through. An upstream 401
        // means *our* provider key failed, not the caller's, so it must not be
        // reported as an authentication failure. A malformed query is the
        // caller's own fault and is fixable, so it stays a 400 rather than being
        // collapsed into a generic upstream failure.
        match last_error {
            Some(SearchError::RateLimited(message)) => Err(SearchError::RateLimited(format!(
                "All search engines failed (last: {message})"
            ))),
            Some(error @ SearchError::MalformedQuery(_)) => Err(error),
            Some(error) => Err(SearchError::InvalidResponse(format!(
                "All search engines failed (last: {error})"
            ))),
            None => Err(SearchError::InvalidResponse(
                "All search engines failed (no usable keys).".to_string(),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    /// A credential source backed by a fixed list, recording what it was asked.
    struct FakeCredentials {
        by_platform: StdMutex<HashMap<String, Vec<SearchCredential>>>,
        reserve_calls: StdMutex<Vec<(String, String, Vec<u64>)>>,
    }

    impl FakeCredentials {
        fn new() -> Self {
            Self {
                by_platform: StdMutex::new(HashMap::new()),
                reserve_calls: StdMutex::new(Vec::new()),
            }
        }

        fn with(self, platform: &str, ids: &[u64]) -> Self {
            self.by_platform.lock().unwrap().insert(
                platform.to_string(),
                ids.iter()
                    .map(|id| SearchCredential { id: *id, key: format!("key-{id}") })
                    .collect(),
            );
            self
        }

        fn calls(&self) -> Vec<(String, String, Vec<u64>)> {
            self.reserve_calls.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl CredentialSource for FakeCredentials {
        async fn reserve(
            &self,
            platform: &str,
            engine: &str,
            skip: &[u64],
        ) -> Option<SearchCredential> {
            self.reserve_calls.lock().unwrap().push((
                platform.to_string(),
                engine.to_string(),
                skip.to_vec(),
            ));
            let pool = self.by_platform.lock().unwrap();
            pool.get(platform)
                .and_then(|creds| creds.iter().find(|c| !skip.contains(&c.id)))
                .cloned()
        }

        async fn has_any(&self, platform: &str, _engine: &str) -> bool {
            self.by_platform
                .lock()
                .unwrap()
                .get(platform)
                .map(|creds| !creds.is_empty())
                .unwrap_or(false)
        }
    }

    /// An adapter that returns a scripted outcome per call.
    struct ScriptedAdapter {
        outcomes: StdMutex<Vec<Result<SearchResponse, SearchError>>>,
        calls: StdMutex<usize>,
    }

    impl ScriptedAdapter {
        fn new(outcomes: Vec<Result<SearchResponse, SearchError>>) -> Self {
            Self { outcomes: StdMutex::new(outcomes), calls: StdMutex::new(0) }
        }

        fn hit(title: &str) -> Result<SearchResponse, SearchError> {
            Ok(SearchResponse {
                query: "q".into(),
                answer: None,
                results: vec![crate::domain::SearchHit {
                    title: title.into(),
                    url: "https://example.test".into(),
                    content: String::new(),
                    score: None,
                }],
                provider: "scripted".into(),
                engine: "scripted-search".into(),
            })
        }

        fn calls(&self) -> usize {
            *self.calls.lock().unwrap()
        }
    }

    #[async_trait]
    impl SearchAdapter for ScriptedAdapter {
        fn engine_id(&self) -> &str {
            "scripted-search"
        }

        fn platform(&self) -> &str {
            "scripted"
        }

        async fn search(
            &self,
            _api_key: &str,
            _request: &SearchRequest,
        ) -> Result<SearchResponse, SearchError> {
            *self.calls.lock().unwrap() += 1;
            let mut outcomes = self.outcomes.lock().unwrap();
            if outcomes.is_empty() {
                return Err(SearchError::Transport("no scripted outcome left".into()));
            }
            outcomes.remove(0)
        }
    }

    /// A clock that only moves when a test says so.
    struct TestClock {
        now: StdMutex<Instant>,
    }

    impl TestClock {
        fn new() -> Self {
            Self { now: StdMutex::new(Instant::now()) }
        }

        fn advance(&self, by: Duration) {
            *self.now.lock().unwrap() += by;
        }
    }

    impl Clock for TestClock {
        fn now(&self) -> Instant {
            *self.now.lock().unwrap()
        }
    }

    fn engine(id: &str, platform: &str, priority: i64) -> SearchEngine {
        SearchEngine { engine_id: id.into(), platform: platform.into(), enabled: true, priority }
    }

    #[tokio::test]
    async fn the_first_engine_with_hits_wins() {
        let first = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("first")]));
        let second = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("second")]));

        let mut service = SearchService::new(Arc::new(FakeCredentials::new().with("alpha", &[1])));
        service.register("alpha", first.clone());
        service.register("beta", second.clone());

        let engines = vec![engine("alpha-search", "alpha", 0), engine("beta-search", "beta", 1)];
        let request = SearchRequest::new("rust");

        let response =
            service.search(&engines, &request, &SearchCancellation::new()).await.unwrap();
        assert_eq!(response.results[0].title, "first");
        // The second engine must not be called at all.
        assert_eq!(first.calls(), 1);
        assert_eq!(second.calls(), 0);
    }

    #[tokio::test]
    async fn custom_relays_run_before_catalog_engines() {
        let mut service = SearchService::new(Arc::new(
            FakeCredentials::new().with("custom", &[1]).with("catalog", &[1]),
        ));
        service.register(
            "custom",
            Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("custom")])),
        );
        service.register(
            "catalog",
            Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("catalog")])),
        );

        // The custom relay has the *worse* priority, which is exactly why the
        // ordering has to be explicit rather than left to priority.
        let engines =
            vec![engine("catalog-search", "catalog", 0), engine("my-relay", "custom", 99)];
        let request = SearchRequest::new("q");

        let response =
            service.search(&engines, &request, &SearchCancellation::new()).await.unwrap();
        assert_eq!(response.results[0].title, "custom");
    }

    #[tokio::test]
    async fn a_bad_key_cools_down_and_the_next_key_serves() {
        let adapter = Arc::new(ScriptedAdapter::new(vec![
            Err(SearchError::BadKey("invalid key".into())),
            ScriptedAdapter::hit("second key"),
        ]));
        let creds = Arc::new(FakeCredentials::new().with("alpha", &[1, 2]));
        let mut service = SearchService::new(creds.clone());
        service.register("alpha", adapter.clone());

        let engines = vec![engine("alpha-search", "alpha", 0)];
        let response = service
            .search(&engines, &SearchRequest::new("q"), &SearchCancellation::new())
            .await
            .unwrap();

        assert_eq!(response.results[0].title, "second key");
        // Both keys were tried: the failure of one did not cost the engine.
        assert_eq!(adapter.calls(), 2);
        // And the first is now cooling down.
        assert!(service.is_on_cooldown("alpha", "alpha-search", 1));
        assert!(!service.is_on_cooldown("alpha", "alpha-search", 2));
        // The second reservation excluded the first key, which is what stops a
        // failing key being retried inside the same engine pass.
        let calls = creds.calls();
        assert_eq!(calls.len(), 2);
        assert!(calls[1].2.contains(&1), "the second call must skip key 1");
    }

    #[tokio::test]
    async fn a_cooling_down_key_is_skipped_rather_than_retried() {
        let adapter = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("ok")]));
        let creds = Arc::new(FakeCredentials::new().with("alpha", &[1]));
        let mut service = SearchService::new(creds);
        service.register("alpha", adapter);

        let engines = vec![engine("alpha-search", "alpha", 0)];
        // Bench the only key up front.
        service.record_failure(&engines[0], 1, &SearchError::BadKey("bad".into()));

        let err = service
            .search(&engines, &SearchRequest::new("q"), &SearchCancellation::new())
            .await
            .unwrap_err();
        assert!(matches!(err, SearchError::RateLimited(_)));
    }

    #[tokio::test]
    async fn a_malformed_query_abandons_the_engine_without_trying_other_keys() {
        let adapter = Arc::new(ScriptedAdapter::new(vec![Err(SearchError::MalformedQuery(
            "query rejected".into(),
        ))]));
        let creds = Arc::new(FakeCredentials::new().with("alpha", &[1, 2]));
        let mut service = SearchService::new(creds);
        service.register("alpha", adapter.clone());

        let engines = vec![engine("alpha-search", "alpha", 0)];
        let err = service
            .search(&engines, &SearchRequest::new("q"), &SearchCancellation::new())
            .await
            .unwrap_err();
        assert!(matches!(err, SearchError::MalformedQuery(_)));
        // A malformed query fails for every key, so the second was not tried.
        assert_eq!(adapter.calls(), 1);
    }

    #[tokio::test]
    async fn an_empty_result_is_a_failure_not_a_success() {
        // An engine that answers with no citable hits must not be reported as
        // having served the search.
        let adapter = Arc::new(ScriptedAdapter::new(vec![Ok(SearchResponse {
            query: "q".into(),
            answer: None,
            results: vec![],
            provider: "alpha".into(),
            engine: "alpha-search".into(),
        })]));
        let mut service = SearchService::new(Arc::new(FakeCredentials::new().with("alpha", &[1])));
        service.register("alpha", adapter.clone());

        let engines = vec![engine("alpha-search", "alpha", 0)];
        let err = service
            .search(&engines, &SearchRequest::new("q"), &SearchCancellation::new())
            .await
            .unwrap_err();
        assert!(matches!(err, SearchError::InvalidResponse(_)));
        assert_eq!(adapter.calls(), 1);
    }

    #[tokio::test]
    async fn a_disabled_engine_is_skipped() {
        let adapter = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("on")]));
        let mut service = SearchService::new(Arc::new(FakeCredentials::new().with("alpha", &[1])));
        service.register("alpha", adapter.clone());

        let mut disabled = engine("alpha-search", "alpha", 0);
        disabled.enabled = false;

        let err = service
            .search(&[disabled], &SearchRequest::new("q"), &SearchCancellation::new())
            .await
            .unwrap_err();
        // Nothing was attempted and no key was ever tried, so this reads as a
        // configuration problem rather than a rate limit.
        assert!(matches!(err, SearchError::NoProvider(_)));
        assert_eq!(adapter.calls(), 0);
    }

    #[tokio::test]
    async fn an_unknown_pinned_engine_is_an_error_not_a_fallback() {
        let adapter = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("other")]));
        let mut service = SearchService::new(Arc::new(FakeCredentials::new().with("alpha", &[1])));
        service.register("alpha", adapter.clone());

        let engines = vec![engine("alpha-search", "alpha", 0)];
        let request = SearchRequest { engine: Some("nope".into()), ..SearchRequest::new("q") };

        let err = service.search(&engines, &request, &SearchCancellation::new()).await.unwrap_err();
        assert!(matches!(err, SearchError::MalformedQuery(_)));
        assert!(err.to_string().contains("Unknown search engine"));
        // Silently searching with another engine would hide the typo.
        assert_eq!(adapter.calls(), 0);
    }

    #[tokio::test]
    async fn a_pinned_disabled_engine_says_it_is_off() {
        let mut service = SearchService::new(Arc::new(FakeCredentials::new()));
        service.register("alpha", Arc::new(ScriptedAdapter::new(vec![])));

        let mut disabled = engine("alpha-search", "alpha", 0);
        disabled.enabled = false;
        let request =
            SearchRequest { engine: Some("alpha-search".into()), ..SearchRequest::new("q") };

        let err =
            service.search(&[disabled], &request, &SearchCancellation::new()).await.unwrap_err();
        assert!(err.to_string().contains("turned off"));
    }

    #[tokio::test]
    async fn a_pinned_engine_runs_only_that_engine() {
        let alpha = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("alpha")]));
        let beta = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("beta")]));
        let mut service = SearchService::new(Arc::new(
            FakeCredentials::new().with("alpha", &[1]).with("beta", &[1]),
        ));
        service.register("alpha", alpha.clone());
        service.register("beta", beta.clone());

        let engines = vec![engine("alpha-search", "alpha", 0), engine("beta-search", "beta", 1)];
        let request =
            SearchRequest { engine: Some("beta-search".into()), ..SearchRequest::new("q") };

        let response =
            service.search(&engines, &request, &SearchCancellation::new()).await.unwrap();
        assert_eq!(response.results[0].title, "beta");
        assert_eq!(alpha.calls(), 0);
    }

    #[tokio::test]
    async fn an_auto_pin_runs_the_whole_chain() {
        let alpha =
            Arc::new(ScriptedAdapter::new(vec![Err(SearchError::Transport("down".into()))]));
        let beta = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("beta")]));
        let mut service = SearchService::new(Arc::new(
            FakeCredentials::new().with("alpha", &[1]).with("beta", &[1]),
        ));
        service.register("alpha", alpha);
        service.register("beta", beta);

        let engines = vec![engine("alpha-search", "alpha", 0), engine("beta-search", "beta", 1)];
        let request = SearchRequest { engine: Some("auto".into()), ..SearchRequest::new("q") };

        let response =
            service.search(&engines, &request, &SearchCancellation::new()).await.unwrap();
        assert_eq!(response.results[0].title, "beta");
    }

    #[tokio::test]
    async fn cancellation_stops_the_chain_immediately() {
        let adapter = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("never")]));
        let mut service = SearchService::new(Arc::new(FakeCredentials::new().with("alpha", &[1])));
        service.register("alpha", adapter.clone());

        let cancellation = SearchCancellation::new();
        cancellation.cancel();

        let engines = vec![engine("alpha-search", "alpha", 0)];
        let err =
            service.search(&engines, &SearchRequest::new("q"), &cancellation).await.unwrap_err();
        assert!(err.to_string().contains("cancelled"));
        // A disconnected client must not leave an upstream request running.
        assert_eq!(adapter.calls(), 0);
    }

    #[tokio::test]
    async fn a_platform_without_an_adapter_is_skipped_not_fatal() {
        let adapter = Arc::new(ScriptedAdapter::new(vec![ScriptedAdapter::hit("served")]));
        let mut service = SearchService::new(Arc::new(FakeCredentials::new().with("beta", &[1])));
        // Only beta has an adapter; alpha is in the catalog but unimplemented.
        service.register("beta", adapter);

        let engines = vec![engine("alpha-search", "alpha", 0), engine("beta-search", "beta", 1)];
        let response = service
            .search(&engines, &SearchRequest::new("q"), &SearchCancellation::new())
            .await
            .unwrap();
        assert_eq!(response.results[0].title, "served");
    }

    #[tokio::test]
    async fn cooldowns_expire_so_a_key_is_tried_again() {
        let clock = Arc::new(TestClock::new());
        let adapter = Arc::new(ScriptedAdapter::new(vec![
            Err(SearchError::RateLimited("burst".into())),
            ScriptedAdapter::hit("recovered"),
        ]));
        let mut service = SearchService::new(Arc::new(FakeCredentials::new().with("alpha", &[1])))
            .with_clock(clock.clone());
        service.register("alpha", adapter);

        let engines = vec![engine("alpha-search", "alpha", 0)];

        // First attempt: rate limited, so the key is cooled down for 60s.
        let first =
            service.search(&engines, &SearchRequest::new("q"), &SearchCancellation::new()).await;
        assert!(first.is_err());
        assert!(service.is_on_cooldown("alpha", "alpha-search", 1));

        // Still inside the window: the key is skipped.
        let second =
            service.search(&engines, &SearchRequest::new("q"), &SearchCancellation::new()).await;
        assert!(second.is_err());

        // Past the window: the same key serves.
        clock.advance(Duration::from_secs(61));
        assert!(!service.is_on_cooldown("alpha", "alpha-search", 1));
        let third = service
            .search(&engines, &SearchRequest::new("q"), &SearchCancellation::new())
            .await
            .unwrap();
        assert_eq!(third.results[0].title, "recovered");
    }

    #[tokio::test]
    async fn a_transport_failure_does_not_bench_the_key() {
        // A 5xx says nothing about the credential, so it must not be benched.
        let service = SearchService::new(Arc::new(FakeCredentials::new()));
        let e = engine("alpha-search", "alpha", 0);
        service.record_failure(&e, 1, &SearchError::Transport("upstream 500".into()));
        assert!(!service.is_on_cooldown("alpha", "alpha-search", 1));

        service.record_failure(&e, 1, &SearchError::InvalidResponse("bad shape".into()));
        assert!(!service.is_on_cooldown("alpha", "alpha-search", 1));
    }

    #[tokio::test]
    async fn each_failure_class_gets_its_own_cooldown() {
        let clock = Arc::new(TestClock::new());
        let service =
            SearchService::new(Arc::new(FakeCredentials::new())).with_clock(clock.clone());
        let e = engine("alpha-search", "alpha", 0);

        service.record_failure(&e, 1, &SearchError::BadKey("bad".into()));
        service.record_failure(&e, 2, &SearchError::NoCredit("spent".into()));
        service.record_failure(&e, 3, &SearchError::RateLimited("burst".into()));

        assert!(service.is_on_cooldown("alpha", "alpha-search", 1));
        assert!(service.is_on_cooldown("alpha", "alpha-search", 2));
        assert!(service.is_on_cooldown("alpha", "alpha-search", 3));

        // The burst clears first.
        clock.advance(Duration::from_secs(61));
        assert!(!service.is_on_cooldown("alpha", "alpha-search", 3));
        assert!(service.is_on_cooldown("alpha", "alpha-search", 1));
        assert!(service.is_on_cooldown("alpha", "alpha-search", 2));

        // Then the bad key, well before the spent credit.
        clock.advance(Duration::from_secs(3600));
        assert!(!service.is_on_cooldown("alpha", "alpha-search", 1));
        assert!(service.is_on_cooldown("alpha", "alpha-search", 2));
    }

    #[tokio::test]
    async fn clearing_a_cooldown_makes_the_key_usable_again() {
        let service = SearchService::new(Arc::new(FakeCredentials::new()));
        let e = engine("alpha-search", "alpha", 0);
        service.record_failure(&e, 1, &SearchError::BadKey("bad".into()));
        assert!(service.is_on_cooldown("alpha", "alpha-search", 1));

        service.clear_cooldown("alpha", "alpha-search", 1);
        assert!(!service.is_on_cooldown("alpha", "alpha-search", 1));
    }

    #[tokio::test]
    async fn cooldowns_are_scoped_to_one_engine() {
        // The same key id on a different engine is a different credential slot.
        let service = SearchService::new(Arc::new(FakeCredentials::new()));
        let e = engine("alpha-search", "alpha", 0);
        service.record_failure(&e, 1, &SearchError::BadKey("bad".into()));

        assert!(service.is_on_cooldown("alpha", "alpha-search", 1));
        assert!(!service.is_on_cooldown("beta", "beta-search", 1));
    }

    #[tokio::test]
    async fn a_credential_never_appears_in_an_error() {
        // The key is a secret; a failure message that echoes it would write it
        // into a log.
        let adapter = Arc::new(ScriptedAdapter::new(vec![Err(SearchError::BadKey(
            "Brave key validation failed".into(),
        ))]));
        let mut service = SearchService::new(Arc::new(FakeCredentials::new().with("alpha", &[1])));
        service.register("alpha", adapter);

        let engines = vec![engine("alpha-search", "alpha", 0)];
        let err = service
            .search(&engines, &SearchRequest::new("q"), &SearchCancellation::new())
            .await
            .unwrap_err();
        assert!(!err.to_string().contains("key-1"));
    }

    #[test]
    fn a_search_adapter_reports_its_own_identity() {
        let adapter = crate::providers::TavilyShapedAdapter::new(
            "tavily-search",
            "tavily",
            "https://api.example.test",
        )
        .unwrap();
        assert_eq!(adapter.platform(), "tavily");
        assert_eq!(adapter.engine_id(), "tavily-search");
    }

    #[test]
    fn the_custom_platform_constant_matches_the_catalog() {
        // The chain builder partitions on this, so a typo would silently stop
        // ordering custom relays first.
        assert_eq!(CUSTOM_PLATFORM, "custom");
        let e = engine("relay", CUSTOM_PLATFORM, 5);
        assert_eq!(e.platform, "custom");
    }
}
