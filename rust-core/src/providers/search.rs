//! Search adapters.
//!
//! Search providers are deliberately not [`ProviderAdapter`]s. A search engine
//! has no chat surface, so forcing it behind the chat trait would mean
//! implementing methods that must always fail — and a registry full of adapters
//! that always fail is how a chat router ends up routing to an engine that
//! cannot answer.
//!
//! The trait below is the contract `services/search` uses instead: it takes a
//! [`SearchRequest`], returns [`SearchResponse`], and its errors carry the HTTP
//! status the API layer needs to decide whether to bench a key or move on.

use async_trait::async_trait;
use reqwest::Client;
use serde::Deserialize;

use crate::domain::{
    classify_status, SearchError, SearchHit, SearchRequest, SearchResponse,
};
use crate::providers::spec::ProviderSpec;

/// A search engine.
///
/// Implementors are pure HTTP: no key storage, no cooldown bookkeeping, no
/// routing. Those live in the service layer, which owns the key pool.
#[async_trait]
pub trait SearchAdapter: Send + Sync {
    /// The engine id this adapter serves, e.g. `tavily-search`.
    fn engine_id(&self) -> &str;

    /// The platform id, e.g. `tavily`.
    fn platform(&self) -> &str;

    /// Execute a search.
    ///
    /// Errors must use [`SearchError`], and must classify 401/403 as
    /// [`SearchError::BadKey`] and nothing else. The key pool benches a
    /// credential only on `BadKey`; misclassifying a 422 as a bad key benches
    /// working keys permanently, which is the failure mode the TypeScript
    /// engine guards against explicitly.
    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError>;

    /// Probe a credential without spending search quota.
    ///
    /// The default returns [`SearchError::Transport`], meaning "inconclusive".
    /// That is deliberate: a probe that cannot be made must not be reported as
    /// an invalid key, or the health pass benches working credentials.
    async fn validate_key(&self, _api_key: &str) -> Result<(), SearchError> {
        Err(SearchError::Transport(format!(
            "{} does not support key validation",
            self.platform()
        )))
    }
}

/// The engines that speak Tavily's request and response shape.
///
/// Tavily, Firecrawl, Linkup and any operator-supplied custom endpoint take
/// `POST {base}/search` with `{"query", "max_results"}` and answer with
/// `{"answer", "results": [{"title", "url", "content", "score"}]}`. This adapter
/// serves all of them; the caller supplies the base URL and the engine id.
pub struct TavilyShapedAdapter {
    engine_id: String,
    platform: String,
    base_url: String,
    client: Client,
}

/// The subset of Tavily's response this adapter reads.
#[derive(Debug, Deserialize)]
struct TavilyResponse {
    #[serde(default)]
    answer: Option<String>,
    #[serde(default)]
    results: Vec<TavilyResult>,
}

#[derive(Debug, Deserialize)]
struct TavilyResult {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    score: Option<f64>,
}

/// The request body Tavily's shape expects.
#[derive(Debug, serde::Serialize)]
struct TavilyRequest<'a> {
    query: &'a str,
    max_results: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    topic: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_answer: Option<bool>,
}

impl TavilyShapedAdapter {
    /// Build an adapter for a base URL.
    ///
    /// The URL is joined with `/search`, so it must not end in a slash. The
    /// policy guard is not applied here: the caller resolves and validates the
    /// host before constructing the adapter, because a custom endpoint is
    /// operator-supplied and needs the SSRF check that the HTTP policy provides.
    pub fn new(
        engine_id: impl Into<String>,
        platform: impl Into<String>,
        base_url: impl Into<String>,
    ) -> Result<Self, SearchError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| SearchError::Transport(format!("failed to build HTTP client: {e}")))?;

        Ok(Self {
            engine_id: engine_id.into(),
            platform: platform.into(),
            base_url: base_url.into(),
            client,
        })
    }

    /// Build an adapter from a catalog entry.
    pub fn from_spec(spec: &ProviderSpec) -> Result<Self, SearchError> {
        if spec.base_url.is_empty() {
            return Err(SearchError::InvalidResponse(format!(
                "{} has no base URL",
                spec.id
            )));
        }
        Self::new(spec.id, spec.id, spec.base_url)
    }

    /// The full search endpoint.
    fn search_url(&self) -> String {
        format!("{}/search", self.base_url.trim_end_matches('/'))
    }

    /// Parse a Tavily-shaped body into hits.
    ///
    /// Results with neither a title nor a URL are dropped: they cannot be
    /// cited, and passing them through produces a search response that looks
    /// complete but has unusable entries.
    fn parse(&self, request: &SearchRequest, body: &str) -> Result<SearchResponse, SearchError> {
        let parsed: TavilyResponse = serde_json::from_str(body).map_err(|e| {
            SearchError::InvalidResponse(format!("{} returned an unparseable response: {e}", self.platform))
        })?;

        let limit = request.effective_max_results() as usize;
        let results: Vec<SearchHit> = parsed
            .results
            .into_iter()
            .map(|r| SearchHit {
                title: r.title.unwrap_or_default(),
                url: r.url.unwrap_or_default(),
                content: r.content.unwrap_or_default(),
                score: r.score,
            })
            .filter(|hit| !hit.title.is_empty() || !hit.url.is_empty())
            .take(limit)
            .collect();

        Ok(SearchResponse {
            query: request.query.clone(),
            answer: parsed.answer.filter(|a| !a.is_empty()),
            results,
            provider: self.platform.clone(),
            engine: self.engine_id.clone(),
        })
    }
}

#[async_trait]
impl SearchAdapter for TavilyShapedAdapter {
    fn engine_id(&self) -> &str {
        &self.engine_id
    }

    fn platform(&self) -> &str {
        &self.platform
    }

    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError> {
        let body = TavilyRequest {
            query: &request.query,
            max_results: request.effective_max_results(),
            topic: request.topic.as_deref(),
            include_answer: if request.include_answer { Some(true) } else { None },
        };

        let response = self
            .client
            .post(self.search_url())
            .bearer_auth(api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| SearchError::Transport(format!("{} search failed: {e}", self.platform)))?;

        let status = response.status().as_u16();
        if !response.status().is_success() {
            return Err(classify_status(status, &self.platform));
        }

        let text = response
            .text()
            .await
            .map_err(|e| SearchError::Transport(format!("{} response body was unreadable: {e}", self.platform)))?;

        self.parse(request, &text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter() -> TavilyShapedAdapter {
        TavilyShapedAdapter::new("tavily-search", "tavily", "https://api.tavily.com").unwrap()
    }

    #[test]
    fn the_search_url_joins_without_doubling_the_slash() {
        assert_eq!(adapter().search_url(), "https://api.tavily.com/search");
        let trailing = TavilyShapedAdapter::new("e", "p", "https://api.tavily.com/").unwrap();
        assert_eq!(trailing.search_url(), "https://api.tavily.com/search");
    }

    #[test]
    fn a_tavily_response_is_parsed_into_hits() {
        let request = SearchRequest::new("rust async");
        let body = r#"{"answer":"A language","results":[
            {"title":"Rust","url":"https://rust-lang.org","content":"Systems language","score":0.9}
        ]}"#;
        let parsed = adapter().parse(&request, body).unwrap();
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].title, "Rust");
        assert_eq!(parsed.results[0].score, Some(0.9));
        assert_eq!(parsed.answer.as_deref(), Some("A language"));
        assert_eq!(parsed.provider, "tavily");
        assert_eq!(parsed.engine, "tavily-search");
        assert_eq!(parsed.query, "rust async");
    }

    #[test]
    fn results_are_trimmed_to_the_requested_count() {
        let request = SearchRequest { max_results: 1, ..SearchRequest::new("q") };
        let body = r#"{"results":[
            {"title":"one","url":"https://one.test"},
            {"title":"two","url":"https://two.test"}
        ]}"#;
        assert_eq!(adapter().parse(&request, body).unwrap().results.len(), 1);
    }

    #[test]
    fn unusable_results_are_dropped() {
        // A hit with neither title nor URL cannot be cited, so passing it
        // through would produce a response that looks complete but is not.
        let request = SearchRequest::new("q");
        let body = r#"{"results":[
            {"title":"keep","url":"https://keep.test"},
            {"content":"no title, no url"}
        ]}"#;
        let parsed = adapter().parse(&request, body).unwrap();
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].title, "keep");
    }

    #[test]
    fn an_empty_answer_is_treated_as_absent() {
        let request = SearchRequest::new("q");
        let body = r#"{"answer":"","results":[]}"#;
        assert!(adapter().parse(&request, body).unwrap().answer.is_none());
    }

    #[test]
    fn a_body_without_a_results_key_is_an_empty_search() {
        let parsed = adapter().parse(&SearchRequest::new("q"), "{}").unwrap();
        assert!(parsed.results.is_empty());
    }

    #[test]
    fn a_malformed_body_is_an_invalid_response_not_a_panic() {
        let err = adapter().parse(&SearchRequest::new("q"), "not json").unwrap_err();
        assert!(matches!(err, SearchError::InvalidResponse(_)));
    }

    #[test]
    fn an_adapter_without_a_base_url_refuses_to_build() {
        let spec = ProviderSpec {
            id: "broken",
            name: "Broken",
            base_url: "",
            protocol: crate::providers::Protocol::Search,
            auth: crate::providers::AuthStyle::Bearer,
            capabilities: crate::domain::ProviderCapabilities::none(),
            timeout_ms: 60_000,
            extra_headers: &[],
            validate_url: None,
            keyless: false,
            force_single_tool_call: false,
            migration_status: crate::providers::MigrationStatus::NotMigrated,
        };
        let err = TavilyShapedAdapter::from_spec(&spec).unwrap_err();
        assert!(matches!(err, SearchError::InvalidResponse(_)));
    }

    #[test]
    fn the_default_probe_is_inconclusive_rather_than_a_bad_key() {
        // A probe that cannot be made must not be reported as an invalid key.
        let err = adapter().validate_key("k").unwrap_err();
        assert!(matches!(err, SearchError::Transport(_)));
        assert!(!err.benches_key());
    }
}
