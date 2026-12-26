//! Web search types.
//!
//! Search is not chat. A search provider holds a key in the same pool and shows
//! health like every other platform, but it answers `POST /v1/search` and never
//! produces a chat completion. Keeping the two types apart is what stops the
//! chat router from picking a search engine: a [`SearchHit`] cannot be returned
//! where a [`ChatCompletionResponse`](super::chat::ChatCompletionResponse) is
//! expected.

use serde::{Deserialize, Serialize};

/// One result from a search engine.
///
/// `content` is the snippet the engine returned for grounding; some engines
/// return no snippet at all, and that is a valid empty string rather than an
/// error.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    /// Page title.
    pub title: String,
    /// Absolute URL of the page.
    pub url: String,
    /// Snippet or extracted text, empty when the engine returns none.
    pub content: String,
    /// Relevance score when the engine reports one.
    pub score: Option<f64>,
}

/// A completed search.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchResponse {
    /// The query that was executed.
    pub query: String,
    /// A generated answer, when the engine produces one.
    pub answer: Option<String>,
    /// Results, best first, already trimmed to the requested count.
    pub results: Vec<SearchHit>,
    /// The platform that served it, e.g. `tavily`.
    pub provider: String,
    /// The engine id that served it, e.g. `tavily-search`.
    pub engine: String,
}

/// A request to search the web.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchRequest {
    /// The natural-language query.
    pub query: String,
    /// Topic filter: `general`, `news` or `finance` depending on the engine.
    pub topic: Option<String>,
    /// Ask for a generated answer alongside the results.
    pub include_answer: bool,
    /// Maximum results to return.
    pub max_results: u32,
    /// Pin the search to one engine id. `None` walks the whole chain.
    ///
    /// Pinning is not a preference: an unknown or disabled engine is an error,
    /// because silently falling back to another engine would hide a
    /// misconfiguration from the caller.
    pub engine: Option<String>,
}

/// Ceilings on a single request. The engine may return fewer.
pub const MAX_RESULTS: u32 = 20;
pub const DEFAULT_RESULTS: u32 = 5;

impl SearchRequest {
    /// A request with the defaults the HTTP layer applies.
    pub fn new(query: impl Into<String>) -> Self {
        Self {
            query: query.into(),
            topic: None,
            include_answer: false,
            max_results: DEFAULT_RESULTS,
            engine: None,
        }
    }

    /// The effective result count, clamped to what any engine supports.
    pub const fn effective_max_results(&self) -> u32 {
        if self.max_results == 0 {
            DEFAULT_RESULTS
        } else if self.max_results > MAX_RESULTS {
            MAX_RESULTS
        } else {
            self.max_results
        }
    }

    /// True when the engine should answer from the news index.
    pub fn is_news(&self) -> bool {
        matches!(self.topic.as_deref(), Some("news"))
    }
}

/// Why a search failed, with the HTTP status the API layer should return.
///
/// This mirrors the TypeScript `SearchError`: the status is part of the error,
/// because a bad key must be distinguishable from an out-of-credits engine so
/// the key pool can cool one down and keep trying the other.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SearchError {
    /// The credential is rejected by the engine. Bench the key.
    BadKey(String),
    /// The engine has no credit left. Re-check later, do not bench.
    NoCredit(String),
    /// The engine is rate limited. Short cooldown, move to the next engine.
    RateLimited(String),
    /// The engine answered, but not in a shape that can be used.
    InvalidResponse(String),
    /// The engine rejected the query itself.
    ///
    /// This is the caller's fault, not the credential's: another key of the
    /// same engine would be rejected identically, so the chain moves to the
    /// next engine instead of retrying.
    MalformedQuery(String),
    /// The engine is unreachable or timed out.
    Transport(String),
    /// Nothing served the query.
    NoProvider(String),
}

impl SearchError {
    /// The HTTP status the API layer should answer with.
    pub const fn status(&self) -> u16 {
        match self {
            Self::BadKey(_) => 401,
            Self::NoCredit(_) => 402,
            Self::RateLimited(_) => 429,
            Self::InvalidResponse(_) => 502,
            Self::MalformedQuery(_) => 400,
            Self::Transport(_) => 502,
            Self::NoProvider(_) => 503,
        }
    }

    /// Whether the key pool should bench the credential.
    pub const fn benches_key(&self) -> bool {
        matches!(self, Self::BadKey(_))
    }

    /// Whether trying the next engine in the chain can help.
    pub const fn try_next_engine(&self) -> bool {
        matches!(
            self,
            Self::RateLimited(_) | Self::NoCredit(_) | Self::Transport(_) | Self::MalformedQuery(_)
        )
    }

    /// Whether the chain should abandon this engine's remaining keys.
    ///
    /// A malformed query fails for every key of the engine, so retrying them is
    /// wasted work. A bad key, by contrast, is specific to that credential and
    /// the next key may well work.
    pub const fn abandons_engine(&self) -> bool {
        matches!(self, Self::MalformedQuery(_))
    }
}

impl std::fmt::Display for SearchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadKey(m)
            | Self::NoCredit(m)
            | Self::RateLimited(m)
            | Self::InvalidResponse(m)
            | Self::MalformedQuery(m)
            | Self::Transport(m)
            | Self::NoProvider(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for SearchError {}

/// Classify an HTTP status the way the key pool needs it.
///
/// `401` and `403` are the only statuses that mean "this key is wrong". A `422`
/// or `429` on a search probe says the request was shaped wrong or the engine
/// is busy; benching the key on either would lock out a working credential.
pub fn classify_status(status: u16, provider: &str) -> SearchError {
    match status {
        401 | 403 => SearchError::BadKey(format!(
            "{provider} key validation failed (HTTP {status}): invalid API key"
        )),
        402 => SearchError::NoCredit(format!("{provider} is out of credit (HTTP 402)")),
        429 => SearchError::RateLimited(format!("{provider} is rate limited (HTTP 429)")),
        500..=599 => SearchError::Transport(format!("{provider} returned HTTP {status}")),
        _ => SearchError::InvalidResponse(format!("{provider} returned HTTP {status}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_request_uses_the_default_count() {
        let req = SearchRequest::new("rust async");
        assert_eq!(req.effective_max_results(), DEFAULT_RESULTS);
        assert!(!req.include_answer);
        assert!(!req.is_news());
    }

    #[test]
    fn zero_and_oversized_counts_are_clamped() {
        assert_eq!(
            SearchRequest { max_results: 0, ..SearchRequest::new("q") }.effective_max_results(),
            DEFAULT_RESULTS
        );
        assert_eq!(
            SearchRequest { max_results: 999, ..SearchRequest::new("q") }.effective_max_results(),
            MAX_RESULTS
        );
        assert_eq!(
            SearchRequest { max_results: 7, ..SearchRequest::new("q") }.effective_max_results(),
            7
        );
    }

    #[test]
    fn news_topic_is_detected() {
        let req = SearchRequest { topic: Some("news".into()), ..SearchRequest::new("q") };
        assert!(req.is_news());
        let other = SearchRequest { topic: Some("general".into()), ..SearchRequest::new("q") };
        assert!(!other.is_news());
    }

    #[test]
    fn each_error_carries_the_status_the_api_layer_needs() {
        assert_eq!(SearchError::BadKey("x".into()).status(), 401);
        assert_eq!(SearchError::NoCredit("x".into()).status(), 402);
        assert_eq!(SearchError::RateLimited("x".into()).status(), 429);
        assert_eq!(SearchError::InvalidResponse("x".into()).status(), 502);
        assert_eq!(SearchError::Transport("x".into()).status(), 502);
        assert_eq!(SearchError::NoProvider("x".into()).status(), 503);
    }

    #[test]
    fn only_a_bad_key_benches_the_credential() {
        assert!(SearchError::BadKey("x".into()).benches_key());
        // Out of credit is not the key's fault; benching it would lock out a
        // working credential until the account cycle resets.
        assert!(!SearchError::NoCredit("x".into()).benches_key());
        assert!(!SearchError::RateLimited("x".into()).benches_key());
    }

    #[test]
    fn only_transient_failures_try_the_next_engine() {
        assert!(SearchError::RateLimited("x".into()).try_next_engine());
        assert!(SearchError::NoCredit("x".into()).try_next_engine());
        assert!(SearchError::Transport("x".into()).try_next_engine());
        // A bad key is bad everywhere; another engine cannot help.
        assert!(!SearchError::BadKey("x".into()).try_next_engine());
    }

    #[test]
    fn a_422_never_counts_as_a_bad_key() {
        // A search probe with a malformed query answers 422 for every plan, so
        // treating it as "invalid key" would permanently bench working keys.
        let err = classify_status(422, "brave");
        assert!(!err.benches_key());
        assert!(matches!(err, SearchError::InvalidResponse(_)));
    }

    #[test]
    fn a_429_is_a_short_cooldown_not_a_bench() {
        let err = classify_status(429, "brave");
        assert!(matches!(err, SearchError::RateLimited(_)));
        assert!(!err.benches_key());
        assert!(err.try_next_engine());
    }

    #[test]
    fn a_5xx_is_inconclusive() {
        let err = classify_status(503, "brave");
        assert!(matches!(err, SearchError::Transport(_)));
        assert!(!err.benches_key());
    }

    #[test]
    fn a_response_round_trips_through_json() {
        let response = SearchResponse {
            query: "rust".into(),
            answer: Some("A language".into()),
            results: vec![SearchHit {
                title: "Rust".into(),
                url: "https://rust-lang.org".into(),
                content: "A systems language".into(),
                score: Some(0.9),
            }],
            provider: "tavily".into(),
            engine: "tavily-search".into(),
        };
        let json = serde_json::to_string(&response).unwrap();
        let back: SearchResponse = serde_json::from_str(&json).unwrap();
        assert_eq!(back, response);
    }
}
