//! The search engines that do not speak Tavily's shape.
//!
//! Each adapter here is the Rust counterpart of one entry in the TypeScript
//! engine's `ADAPTERS` map. The wire format differs per vendor, but the
//! classification rules do not: a 401 benches the key, a 429 cools it briefly,
//! and anything inconclusive must not be reported as an invalid key.

use async_trait::async_trait;
use reqwest::Client;
use serde::Deserialize;

use crate::domain::{classify_status, SearchError, SearchHit, SearchRequest, SearchResponse};
use crate::providers::search::SearchAdapter;

/// Brave Search.
///
/// Two things make Brave different from the rest:
///
/// * Its keys ride in `X-Subscription-Token`, not `Authorization`.
/// * A *Search-plan* key returns hits, but an Answers, Autosuggest or Spellcheck
///   key authenticates fine and answers HTTP 200 with a body carrying only
///   `type` and `query`. That is not an empty result set — a real search with no
///   matches still carries `mixed` (or `results` for news). Treating the echo as
///   an empty search would retry the same unusable key on every request, so the
///   plan mismatch is reported as a bad key and benches it.
pub struct BraveAdapter {
    client: Client,
}

impl BraveAdapter {
    /// The base URL for the Search API.
    pub const BASE_URL: &'static str = "https://api.search.brave.com/res/v1";

    pub fn new() -> Result<Self, SearchError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| SearchError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client })
    }

    /// Whether the response is a non-Search-plan echo rather than a search.
    ///
    /// The echo carries only `type` and `query`, so a body with any of `web`,
    /// `mixed` or `results` was a real search — including a genuine search that
    /// returned no hits.
    pub fn is_plan_mismatch(body: &BraveBody) -> bool {
        body.web.is_none() && body.mixed.is_none() && body.results.is_none()
    }

    fn parse(&self, request: &SearchRequest, body: &str) -> Result<SearchResponse, SearchError> {
        let parsed: BraveBody = serde_json::from_str(body).map_err(|e| {
            SearchError::InvalidResponse(format!("Brave returned an unparseable response: {e}"))
        })?;

        if Self::is_plan_mismatch(&parsed) {
            let message = "Brave Search: this key is not on the Search plan; it belongs to \
                           Answers, Autosuggest or Spellcheck, none of which can answer web \
                           searches";
            return Err(SearchError::BadKey(message.to_string()));
        }

        let empty: &[BraveResult] = &[];
        let rows: &[BraveResult] = if request.is_news() {
            parsed.results.as_deref().unwrap_or(empty)
        } else {
            parsed.web.as_ref().and_then(|web| web.results.as_deref()).unwrap_or(empty)
        };

        let limit = request.effective_max_results() as usize;
        let results: Vec<SearchHit> = rows
            .iter()
            .map(|r| SearchHit {
                title: r.title.clone().unwrap_or_default(),
                url: r.url.clone().unwrap_or_default(),
                content: r.description.clone().unwrap_or_default(),
                score: None,
            })
            .filter(|hit| !hit.title.is_empty() || !hit.url.is_empty())
            .take(limit)
            .collect();

        Ok(SearchResponse {
            query: request.query.clone(),
            answer: None,
            results,
            provider: "brave".to_string(),
            engine: "brave-search".to_string(),
        })
    }
}

impl Default for BraveAdapter {
    fn default() -> Self {
        Self::new().expect("HTTP client builds")
    }
}

/// The fields Brave can answer with.
#[derive(Debug, Deserialize)]
pub struct BraveBody {
    /// The web block, whose `results` array holds the hits. `mixed` is present
    /// on every Search-plan response, including one with no hits, which is what
    /// distinguishes it from a non-Search-plan echo.
    #[serde(default)]
    web: Option<BraveWeb>,
    #[serde(default)]
    mixed: Option<serde_json::Value>,
    /// News responses carry results at the top level instead.
    #[serde(default)]
    results: Option<Vec<BraveResult>>,
}

#[derive(Debug, Deserialize)]
struct BraveWeb {
    #[serde(default)]
    results: Option<Vec<BraveResult>>,
}

#[derive(Debug, Deserialize)]
struct BraveResult {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    description: Option<String>,
}

#[async_trait]
impl SearchAdapter for BraveAdapter {
    fn engine_id(&self) -> &str {
        "brave-search"
    }

    fn platform(&self) -> &str {
        "brave"
    }

    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError> {
        // text_decorations=false: Brave wraps matched terms in <strong> by
        // default, and every other engine returns plain text.
        let path = if request.is_news() { "news" } else { "web" };
        let url = format!(
            "{}/{}/search?q={}&count={}&text_decorations=false",
            Self::BASE_URL,
            path,
            encode_query(&request.query),
            request.effective_max_results()
        );

        let response = self
            .client
            .get(&url)
            .header("X-Subscription-Token", api_key)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| SearchError::Transport(format!("Brave search failed: {e}")))?;

        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| SearchError::Transport(format!("Brave response was unreadable: {e}")))?;

        if !(200..300).contains(&status) {
            return Err(classify_brave_status(status, &text));
        }

        self.parse(request, &text)
    }
}

/// Brave reports a rejected key as 422 rather than 401, and spent credit as a
/// 429 carrying `quota`. Both need remapping, because the key pool benches on
/// 401 and only cools down on 429.
fn classify_brave_status(status: u16, body: &str) -> SearchError {
    if status == 422 && body.contains("SUBSCRIPTION_TOKEN_INVALID") {
        return SearchError::BadKey(
            "Brave Search key validation failed (HTTP 422): invalid API key".to_string(),
        );
    }
    if status == 429 && body.to_lowercase().contains("quota") {
        return SearchError::NoCredit(
            "Brave Search: this key's monthly allowance is spent".to_string(),
        );
    }
    classify_status(status, "Brave Search")
}

/// Percent-encode a query for a URL query string.
///
/// Only the characters a search query can safely carry are passed through.
fn encode_query(query: &str) -> String {
    let mut out = String::with_capacity(query.len() * 3);
    for byte in query.bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            b' ' => out.push_str("%20"),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// Exa search.
///
/// Exa returns page text with the results, which the caller uses to ground a
/// model's answer. The text is capped at 1,500 characters per hit: enough to be
/// useful, small enough not to flood a context window.
pub struct ExaAdapter {
    client: Client,
}

/// Characters of page text Exa is asked for per hit.
pub const EXA_CONTENT_CHARS: u32 = 1_500;

impl ExaAdapter {
    pub const BASE_URL: &'static str = "https://api.exa.ai";

    pub fn new() -> Result<Self, SearchError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| SearchError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client })
    }

    fn parse(&self, request: &SearchRequest, body: &str) -> Result<SearchResponse, SearchError> {
        let parsed: ExaResponse = serde_json::from_str(body).map_err(|e| {
            SearchError::InvalidResponse(format!("Exa returned an unparseable response: {e}"))
        })?;

        let limit = request.effective_max_results() as usize;
        let results: Vec<SearchHit> = parsed
            .results
            .into_iter()
            .map(|r| SearchHit {
                title: r.title.unwrap_or_default(),
                url: r.url.unwrap_or_default(),
                content: r.text.unwrap_or_default(),
                score: r.score,
            })
            .filter(|hit| !hit.title.is_empty() || !hit.url.is_empty())
            .take(limit)
            .collect();

        Ok(SearchResponse {
            query: request.query.clone(),
            answer: None,
            results,
            provider: "exa".to_string(),
            engine: "exa-search".to_string(),
        })
    }
}

#[derive(Debug, Deserialize)]
struct ExaResponse {
    #[serde(default)]
    results: Vec<ExaResult>,
}

#[derive(Debug, Deserialize)]
struct ExaResult {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    score: Option<f64>,
}

#[derive(Debug, serde::Serialize)]
struct ExaRequest<'a> {
    query: &'a str,
    #[serde(rename = "numResults")]
    num_results: u32,
    #[serde(rename = "type")]
    kind: &'static str,
    contents: ExaContents,
}

#[derive(Debug, serde::Serialize)]
struct ExaContents {
    text: ExaText,
}

#[derive(Debug, serde::Serialize)]
struct ExaText {
    #[serde(rename = "maxCharacters")]
    max_characters: u32,
}

#[async_trait]
impl SearchAdapter for ExaAdapter {
    fn engine_id(&self) -> &str {
        "exa-search"
    }

    fn platform(&self) -> &str {
        "exa"
    }

    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError> {
        let body = ExaRequest {
            query: &request.query,
            num_results: request.effective_max_results(),
            kind: "auto",
            contents: ExaContents { text: ExaText { max_characters: EXA_CONTENT_CHARS } },
        };

        let response = self
            .client
            .post(format!("{}/search", Self::BASE_URL))
            .bearer_auth(api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| SearchError::Transport(format!("Exa search failed: {e}")))?;

        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| SearchError::Transport(format!("Exa response was unreadable: {e}")))?;

        if !(200..300).contains(&status) {
            return Err(classify_status(status, "Exa"));
        }

        self.parse(request, &text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_brave_echo_is_a_plan_mismatch_not_an_empty_search() {
        // Answers, Autosuggest and Spellcheck authenticate and answer 200 with
        // only `type` and `query`. Treating that as an empty hit list would
        // retry an unusable key on every search.
        let echo: BraveBody =
            serde_json::from_str(r#"{"type":"search","query":{"original":"ping"}}"#).unwrap();
        assert!(BraveAdapter::is_plan_mismatch(&echo));
    }

    #[test]
    fn a_genuine_empty_search_is_not_a_plan_mismatch() {
        // A Search-plan response with no hits still carries `mixed`.
        let empty: BraveBody =
            serde_json::from_str(r#"{"mixed":{},"web":{"results":[]}}"#).unwrap();
        assert!(!BraveAdapter::is_plan_mismatch(&empty));
    }

    #[test]
    fn a_brave_search_is_parsed_from_the_web_results() {
        let adapter = BraveAdapter::new().unwrap();
        let body = r#"{"web":{"results":[
            {"title":"Rust","url":"https://rust-lang.org","description":"Systems language"}
        ]}}"#;
        let parsed = adapter.parse(&SearchRequest::new("rust"), body).unwrap();
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].content, "Systems language");
        assert_eq!(parsed.provider, "brave");
    }

    #[test]
    fn a_brave_echo_benches_the_key() {
        let adapter = BraveAdapter::new().unwrap();
        let err = adapter
            .parse(&SearchRequest::new("ping"), r#"{"type":"search","query":{}}"#)
            .unwrap_err();
        assert!(matches!(err, SearchError::BadKey(_)));
        assert!(err.benches_key());
    }

    #[test]
    fn a_brave_422_with_the_bad_key_code_is_a_bad_key() {
        let err = classify_brave_status(422, r#"{"error":{"code":"SUBSCRIPTION_TOKEN_INVALID"}}"#);
        assert!(matches!(err, SearchError::BadKey(_)));
        assert!(err.benches_key());
    }

    #[test]
    fn a_brave_422_without_the_bad_key_code_is_not() {
        // Any other validation error says the probe was shaped wrong, not that
        // the key is invalid.
        let err = classify_brave_status(422, r#"{"error":{"code":"OTHER"}}"#);
        assert!(!err.benches_key());
    }

    #[test]
    fn a_brave_quota_429_is_out_of_credit_not_a_burst() {
        let err = classify_brave_status(429, r#"{"error":{"code":"QUOTA_LIMITED"}}"#);
        assert!(matches!(err, SearchError::NoCredit(_)));
        assert!(!err.benches_key());
    }

    #[test]
    fn a_plain_brave_429_is_a_short_cooldown() {
        let err = classify_brave_status(429, "{}");
        assert!(matches!(err, SearchError::RateLimited(_)));
    }

    #[test]
    fn a_brave_401_is_a_bad_key() {
        let err = classify_brave_status(401, "{}");
        assert!(matches!(err, SearchError::BadKey(_)));
    }

    #[test]
    fn a_query_is_percent_encoded() {
        assert_eq!(encode_query("rust async"), "rust%20async");
        assert_eq!(encode_query("a&b=c"), "a%26b%3Dc");
        assert_eq!(encode_query("safe-_.~"), "safe-_.~");
    }

    #[test]
    fn firecrawl_v2_groups_hits_by_source() {
        let adapter = FirecrawlAdapter::new().unwrap();
        let body = r#"{"data":{"web":[
            {"title":"Rust","url":"https://rust-lang.org","description":"Systems language"}
        ],"news":[{"title":"Headline","url":"https://news.test"}]}}"#;
        let parsed = adapter.parse(&SearchRequest::new("rust"), body).unwrap();
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].title, "Rust");
        assert_eq!(parsed.provider, "firecrawl");
    }

    #[test]
    fn firecrawl_prefers_the_requested_source() {
        let adapter = FirecrawlAdapter::new().unwrap();
        let body = r#"{"data":{"web":[{"title":"Web","url":"https://web.test"}],
            "news":[{"title":"News","url":"https://news.test"}]}}"#;
        let news = SearchRequest { topic: Some("news".into()), ..SearchRequest::new("q") };
        let parsed = adapter.parse(&news, body).unwrap();
        assert_eq!(parsed.results[0].title, "News");
    }

    #[test]
    fn firecrawl_v1_returns_a_flat_array() {
        let adapter = FirecrawlAdapter::new().unwrap();
        let body = r#"{"data":[{"title":"Flat","url":"https://flat.test","markdown":"Page body text"}]}"#;
        let parsed = adapter.parse(&SearchRequest::new("q"), body).unwrap();
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].content, "Page body text");
    }

    #[test]
    fn firecrawl_falls_back_to_web_when_the_requested_source_is_absent() {
        let adapter = FirecrawlAdapter::new().unwrap();
        let body = r#"{"data":{"web":[{"title":"Web","url":"https://web.test"}]}}"#;
        let news = SearchRequest { topic: Some("news".into()), ..SearchRequest::new("q") };
        let parsed = adapter.parse(&news, body).unwrap();
        assert_eq!(parsed.results.len(), 1);
    }

    #[test]
    fn serpapi_reads_the_link_and_snippet() {
        let adapter = SerpApiAdapter::new().unwrap();
        let body = r#"{"organic_results":[
            {"title":"Rust","link":"https://rust-lang.org","snippet":"Systems language"}
        ]}"#;
        let parsed = adapter.parse(&SearchRequest::new("rust"), body).unwrap();
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].url, "https://rust-lang.org");
        assert_eq!(parsed.results[0].content, "Systems language");
        assert_eq!(parsed.provider, "serpapi");
    }

    #[test]
    fn a_serpapi_hit_without_a_title_is_still_usable() {
        // SerpApi sometimes leaves the title empty; the link is a citation, so
        // dropping the hit would lose a valid result.
        let adapter = SerpApiAdapter::new().unwrap();
        let body = r#"{"organic_results":[{"link":"https://example.test"}]}"#;
        let parsed = adapter.parse(&SearchRequest::new("q"), body).unwrap();
        assert_eq!(parsed.results.len(), 1);
    }

    #[test]
    fn a_serpapi_key_is_redacted_from_an_error_message() {
        // The key travels in the URL, so an upstream error that echoes the
        // request line would otherwise write a live credential into the log.
        let key = "abc123SECRET";
        let message = format!("SerpApi search failed: GET /search.json?api_key={key} timed out");
        let redacted = SerpApiAdapter::redact_key(&message, key);
        assert!(!redacted.contains(key));
        assert!(redacted.contains("[key]"));
    }

    #[test]
    fn a_percent_encoded_serpapi_key_is_also_redacted() {
        // A key with punctuation can appear in its encoded form.
        let key = "abc/def+ghi";
        let message = format!("GET /search.json?api_key={}", percent_encode(key));
        let redacted = SerpApiAdapter::redact_key(&message, key);
        assert!(!redacted.contains(&percent_encode(key)));
        assert!(redacted.contains("[key]"));
    }

    #[test]
    fn redaction_leaves_a_message_without_the_key_alone() {
        let message = "SerpApi returned HTTP 500";
        assert_eq!(SerpApiAdapter::redact_key(message, "secret"), message);
    }

    #[test]
    fn percent_encoding_leaves_url_safe_characters_intact() {
        assert_eq!(percent_encode("abc-_.~"), "abc-_.~");
        assert_eq!(percent_encode("a b"), "a%20b");
    }

    #[test]
    fn an_exa_search_is_parsed_from_the_results() {
        let adapter = ExaAdapter::new().unwrap();
        let body = r#"{"results":[
            {"title":"Rust","url":"https://rust-lang.org","text":"Systems language","score":0.8}
        ]}"#;
        let parsed = adapter.parse(&SearchRequest::new("rust"), body).unwrap();
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].content, "Systems language");
        assert_eq!(parsed.provider, "exa");
    }

    #[test]
    fn an_exa_malformed_body_is_an_invalid_response() {
        let adapter = ExaAdapter::new().unwrap();
        let err = adapter.parse(&SearchRequest::new("q"), "nope").unwrap_err();
        assert!(matches!(err, SearchError::InvalidResponse(_)));
    }
}

/// Firecrawl search.
///
/// Firecrawl v2 groups hits by source inside a `data` object, while v1 returns a
/// flat array. Both shapes are accepted: the adapter prefers the source named in
/// the request, falls back to `web`, and otherwise uses the flat array.
pub struct FirecrawlAdapter {
    client: Client,
}

impl FirecrawlAdapter {
    pub const BASE_URL: &'static str = "https://api.firecrawl.dev/v2";

    pub fn new() -> Result<Self, SearchError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| SearchError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client })
    }

    fn parse(&self, request: &SearchRequest, body: &str) -> Result<SearchResponse, SearchError> {
        let parsed: FirecrawlResponse = serde_json::from_str(body)
            .map_err(|e| SearchError::InvalidResponse(format!("Firecrawl returned an unparseable response: {e}")))?;

        let source = if request.is_news() { "news" } else { "web" };
        let rows = parsed.rows(source);

        let limit = request.effective_max_results() as usize;
        let results: Vec<SearchHit> = rows
            .iter()
            .map(|r| SearchHit {
                title: r.title.clone().unwrap_or_default(),
                url: r.url.clone().unwrap_or_default(),
                // Different Firecrawl versions name the snippet differently.
                content: r
                    .description
                    .clone()
                    .or_else(|| r.snippet.clone())
                    .or_else(|| r.markdown.clone())
                    .unwrap_or_default(),
                score: None,
            })
            .filter(|hit| !hit.title.is_empty() || !hit.url.is_empty())
            .take(limit)
            .collect();

        Ok(SearchResponse {
            query: request.query.clone(),
            answer: None,
            results,
            provider: "firecrawl".to_string(),
            engine: "firecrawl-search".to_string(),
        })
    }
}

/// Firecrawl's response, which is either v1's flat array or v2's grouped object.
#[derive(Debug, Deserialize)]
struct FirecrawlResponse {
    /// Present on v1, where hits are a flat array at the top level.
    #[serde(default)]
    data: Option<serde_json::Value>,
}

impl FirecrawlResponse {
    /// The hits for a source, tolerating both API shapes.
    fn rows(&self, source: &str) -> Vec<FirecrawlResult> {
        let Some(data) = &self.data else {
            return Vec::new();
        };
        match data {
            // v1: a bare array.
            serde_json::Value::Array(items) => items
                .iter()
                .filter_map(|item| serde_json::from_value::<FirecrawlResult>(item.clone()).ok())
                .collect(),
            // v2: grouped by source, so prefer the requested one.
            serde_json::Value::Object(map) => {
                let chosen = map
                    .get(source)
                    .or_else(|| map.get("web"))
                    .or_else(|| map.get("results"));
                let Some(value) = chosen else {
                    return Vec::new();
                };
                match value {
                    serde_json::Value::Array(items) => items
                        .iter()
                        .filter_map(|item| {
                            serde_json::from_value::<FirecrawlResult>(item.clone()).ok()
                        })
                        .collect(),
                    _ => Vec::new(),
                }
            }
            _ => Vec::new(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct FirecrawlResult {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    snippet: Option<String>,
    #[serde(default)]
    markdown: Option<String>,
}

#[derive(Debug, serde::Serialize)]
struct FirecrawlRequest<'a> {
    query: &'a str,
    limit: u32,
    sources: [&'a str; 1],
}

#[async_trait]
impl SearchAdapter for FirecrawlAdapter {
    fn engine_id(&self) -> &str {
        "firecrawl-search"
    }

    fn platform(&self) -> &str {
        "firecrawl"
    }

    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError> {
        let source = if request.is_news() { "news" } else { "web" };
        let body = FirecrawlRequest {
            query: &request.query,
            limit: request.effective_max_results(),
            sources: [source],
        };

        let response = self
            .client
            .post(format!("{}/search", Self::BASE_URL))
            .bearer_auth(api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| SearchError::Transport(format!("Firecrawl search failed: {e}")))?;

        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| SearchError::Transport(format!("Firecrawl response was unreadable: {e}")))?;

        if !(200..300).contains(&status) {
            return Err(classify_status(status, "Firecrawl"));
        }

        self.parse(request, &text)
    }
}

/// SerpApi, which serves Google results.
///
/// The key can only travel in the URL, so it ends up in error text, in the
/// request line and in any log that records it. `redact_key` exists so a
/// failure message never carries the credential: an upstream error that echoes
/// the URL would otherwise write a live API key into the logs.
pub struct SerpApiAdapter {
    client: Client,
}

impl SerpApiAdapter {
    pub const BASE_URL: &'static str = "https://serpapi.com";

    pub fn new() -> Result<Self, SearchError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| SearchError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client })
    }

    /// Replace every occurrence of the key in a message, including the
    /// percent-encoded form a URL can carry.
    pub fn redact_key(message: &str, api_key: &str) -> String {
        if api_key.is_empty() {
            return message.to_string();
        }
        message
            .replace(api_key, "[key]")
            .replace(&percent_encode(api_key), "[key]")
    }

    fn parse(&self, request: &SearchRequest, body: &str) -> Result<SearchResponse, SearchError> {
        let parsed: SerpApiResponse = serde_json::from_str(body)
            .map_err(|e| SearchError::InvalidResponse(format!("SerpApi returned an unparseable response: {e}")))?;

        let rows: &[SerpApiResult] = if request.is_news() {
            parsed.news_results.as_deref().unwrap_or(&[])
        } else {
            parsed.organic_results.as_deref().unwrap_or(&[])
        };

        let limit = request.effective_max_results() as usize;
        let results: Vec<SearchHit> = rows
            .iter()
            .map(|r| SearchHit {
                // SerpApi puts the URL in `link` and sometimes leaves `title`
                // empty; the link is a usable citation, the title is not.
                title: r.title.clone().unwrap_or_default(),
                url: r.link.clone().unwrap_or_default(),
                content: r.snippet.clone().unwrap_or_default(),
                score: None,
            })
            .filter(|hit| !hit.title.is_empty() || !hit.url.is_empty())
            .take(limit)
            .collect();

        Ok(SearchResponse {
            query: request.query.clone(),
            answer: None,
            results,
            provider: "serpapi".to_string(),
            engine: "serpapi-google".to_string(),
        })
    }
}

#[derive(Debug, Deserialize)]
struct SerpApiResponse {
    #[serde(default)]
    organic_results: Option<Vec<SerpApiResult>>,
    #[serde(default)]
    news_results: Option<Vec<SerpApiResult>>,
}

#[derive(Debug, Deserialize)]
struct SerpApiResult {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    link: Option<String>,
    #[serde(default)]
    snippet: Option<String>,
}

/// Percent-encode a string for a URL.
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len() * 3);
    for byte in value.bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

#[async_trait]
impl SearchAdapter for SerpApiAdapter {
    fn engine_id(&self) -> &str {
        "serpapi-google"
    }

    fn platform(&self) -> &str {
        "serpapi"
    }

    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError> {
        let mut url = format!(
            "{}/search.json?engine=google&q={}&api_key={}",
            Self::BASE_URL,
            percent_encode(&request.query),
            percent_encode(api_key)
        );
        if request.is_news() {
            url.push_str("&tbm=nws");
        }

        let response = self.client.get(&url).send().await.map_err(|e| {
            // The key is in the URL, so a transport error that echoes it would
            // write a live credential into the log.
            let message = format!("SerpApi search failed: {e}");
            SearchError::Transport(Self::redact_key(&message, api_key))
        })?;

        let status = response.status().as_u16();
        let text = response.text().await.map_err(|e| {
            let message = format!("SerpApi response was unreadable: {e}");
            SearchError::Transport(Self::redact_key(&message, api_key))
        })?;

        if !(200..300).contains(&status) {
            let err = classify_status(status, "SerpApi");
            // A non-success body can quote the request line, key and all.
            let message = format!("{err}").replace(api_key, "[key]");
            return Err(SearchError::InvalidResponse(message));
        }

        self.parse(request, &text)
    }
}
