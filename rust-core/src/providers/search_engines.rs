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
        let parsed: FirecrawlResponse = serde_json::from_str(body).map_err(|e| {
            SearchError::InvalidResponse(format!("Firecrawl returned an unparseable response: {e}"))
        })?;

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
                let chosen =
                    map.get(source).or_else(|| map.get("web")).or_else(|| map.get("results"));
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
        let text = response.text().await.map_err(|e| {
            SearchError::Transport(format!("Firecrawl response was unreadable: {e}"))
        })?;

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
        message.replace(api_key, "[key]").replace(&percent_encode(api_key), "[key]")
    }

    fn parse(&self, request: &SearchRequest, body: &str) -> Result<SearchResponse, SearchError> {
        let parsed: SerpApiResponse = serde_json::from_str(body).map_err(|e| {
            SearchError::InvalidResponse(format!("SerpApi returned an unparseable response: {e}"))
        })?;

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


/// SerpSearch.
///
/// The search and news endpoints answer differently: `/search` returns an object
/// with `organic_results`, while `/news` returns an array of groups whose
/// `articles` hold the hits. Both are handled, and a SERP that omits
/// `organic_results` entirely is a valid empty result rather than an error.
pub struct SerpSearchAdapter {
    client: Client,
}

impl SerpSearchAdapter {
    pub const BASE_URL: &'static str = "https://api.serpsearch.com/api/v1";

    pub fn new() -> Result<Self, SearchError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| SearchError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client })
    }

    fn parse(&self, request: &SearchRequest, body: &str) -> Result<SearchResponse, SearchError> {
        let rows = if request.is_news() {
            // News answers with an array of groups; every element must carry an
            // articles array, or the response is not a news response at all.
            let groups: Vec<SerpSearchGroup> = serde_json::from_str(body).map_err(|_| {
                SearchError::InvalidResponse("SerpSearch returned invalid news results".to_string())
            })?;
            groups.into_iter().flat_map(|g| g.articles).collect::<Vec<_>>()
        } else {
            let parsed: SerpSearchResponse = serde_json::from_str(body).map_err(|_| {
                SearchError::InvalidResponse("SerpSearch returned invalid search results".to_string())
            })?;
            if parsed.error.is_some() {
                return Err(SearchError::InvalidResponse(
                    "SerpSearch returned invalid search results".to_string(),
                ));
            }
            // A valid SERP may omit organic_results entirely when there are no
            // matches. That is an empty search, not a malformed response.
            parsed.organic_results.unwrap_or_default()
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
            provider: "serpsearch".to_string(),
            engine: "serpsearch".to_string(),
        })
    }
}

#[derive(Debug, Deserialize)]
struct SerpSearchResponse {
    #[serde(default)]
    organic_results: Option<Vec<SerpSearchResult>>,
    #[serde(default)]
    error: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct SerpSearchGroup {
    #[serde(default)]
    articles: Vec<SerpSearchResult>,
}

#[derive(Debug, Deserialize)]
struct SerpSearchResult {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    description: Option<String>,
}

#[async_trait]
impl SearchAdapter for SerpSearchAdapter {
    fn engine_id(&self) -> &str {
        "serpsearch"
    }

    fn platform(&self) -> &str {
        "serpsearch"
    }

    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError> {
        let path = if request.is_news() { "news" } else { "search" };
        let url = format!(
            "{}/{}?query={}",
            Self::BASE_URL,
            path,
            percent_encode(&request.query)
        );

        let response = self
            .client
            .get(&url)
            .bearer_auth(api_key)
            .send()
            .await
            .map_err(|e| SearchError::Transport(format!("SerpSearch search failed: {e}")))?;

        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| SearchError::Transport(format!("SerpSearch response was unreadable: {e}")))?;

        if !(200..300).contains(&status) {
            return Err(classify_status(status, "SerpSearch"));
        }

        self.parse(request, &text)
    }
}

/// TinyFish search.
///
/// Its base URL carries a trailing slash, so the endpoint is joined with care:
/// a naive format would produce a double slash that some CDNs reject.
pub struct TinyFishAdapter {
    client: Client,
}

impl TinyFishAdapter {
    pub const BASE_URL: &'static str = "https://api.search.tinyfish.ai/";

    pub fn new() -> Result<Self, SearchError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| SearchError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client })
    }

    /// The search endpoint, with the trailing slash normalised away.
    fn search_url(query: &str, topic: &str) -> String {
        format!(
            "{}/search?query={}&domain_type={}",
            Self::BASE_URL.trim_end_matches('/'),
            percent_encode(query),
            topic
        )
    }

    fn parse(&self, request: &SearchRequest, body: &str) -> Result<SearchResponse, SearchError> {
        let parsed: TinyFishResponse = serde_json::from_str(body)
            .map_err(|e| SearchError::InvalidResponse(format!("TinyFish returned an unparseable response: {e}")))?;

        let limit = request.effective_max_results() as usize;
        let results: Vec<SearchHit> = parsed
            .results
            .into_iter()
            .map(|r| SearchHit {
                title: r.title.unwrap_or_default(),
                url: r.url.unwrap_or_default(),
                content: r.snippet.unwrap_or_default(),
                score: None,
            })
            .filter(|hit| !hit.title.is_empty() || !hit.url.is_empty())
            .take(limit)
            .collect();

        Ok(SearchResponse {
            query: request.query.clone(),
            answer: None,
            results,
            provider: "tinyfish".to_string(),
            engine: "tinyfish-search".to_string(),
        })
    }
}

#[derive(Debug, Deserialize)]
struct TinyFishResponse {
    #[serde(default)]
    results: Vec<TinyFishResult>,
}

#[derive(Debug, Deserialize)]
struct TinyFishResult {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    snippet: Option<String>,
}

#[async_trait]
impl SearchAdapter for TinyFishAdapter {
    fn engine_id(&self) -> &str {
        "tinyfish-search"
    }

    fn platform(&self) -> &str {
        "tinyfish"
    }

    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError> {
        let topic = if request.is_news() { "news" } else { "web" };
        let url = Self::search_url(&request.query, topic);

        let response = self
            .client
            .get(&url)
            .header("X-API-Key", api_key.trim())
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| SearchError::Transport(format!("TinyFish search failed: {e}")))?;

        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| SearchError::Transport(format!("TinyFish response was unreadable: {e}")))?;

        if !(200..300).contains(&status) {
            return Err(classify_status(status, "TinyFish"));
        }

        self.parse(request, &text)
    }
}

/// The sentinel the Keys page stores for a provider that needs no credential.
pub const NO_KEY_SENTINEL: &str = "no-key";

/// Whether a stored credential is the anonymous sentinel.
pub fn is_anonymous(api_key: &str) -> bool {
    api_key.trim().eq_ignore_ascii_case(NO_KEY_SENTINEL)
}

/// Parallel search.
///
/// Parallel has two surfaces and they are not interchangeable:
///
/// * A **keyed** credential calls `POST {base}/search` with `x-api-key`.
/// * The **anonymous** sentinel calls its Search MCP over JSON-RPC, because the
///   free tier has no REST key. The reply is a `tools/call` result whose text
///   content *is* the REST-shaped search response, so it has to be unwrapped
///   before it can be parsed.
///
/// Choosing the wrong surface fails differently — a 401 from REST for a
/// credential that was never meant to be a key — so the branch is on the
/// credential, not on a fallback after one path errors.
pub struct ParallelAdapter {
    client: Client,
    session_id: String,
}

impl ParallelAdapter {
    pub const BASE_URL: &'static str = "https://api.parallel.ai/v1";
    pub const MCP_URL: &'static str = "https://search.parallel.ai/mcp";

    pub fn new() -> Result<Self, SearchError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| SearchError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client, session_id: format!("freellmapi-{}", uuid::Uuid::new_v4()) })
    }

    /// Build with an explicit session id, so tests are deterministic.
    pub fn with_session(session_id: impl Into<String>) -> Result<Self, SearchError> {
        let mut adapter = Self::new()?;
        adapter.session_id = session_id.into();
        Ok(adapter)
    }

    /// Unwrap a JSON-RPC `tools/call` reply into the REST-shaped response it
    /// carries in its text content.
    pub fn unwrap_mcp(rpc: &str) -> Result<serde_json::Value, SearchError> {
        let parsed: serde_json::Value = serde_json::from_str(rpc)
            .map_err(|_| SearchError::InvalidResponse("parallel MCP returned non-JSON content".to_string()))?;

        // A JSON-RPC error, or a tool result flagged as an error, both mean the
        // call failed. The message decides whether it was a rate limit.
        let failure = parsed
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .map(str::to_string)
            .or_else(|| {
                let is_error = parsed
                    .pointer("/result/isError")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                is_error.then(|| {
                    parsed
                        .pointer("/result/content")
                        .and_then(|c| c.as_array())
                        .and_then(|items| items.iter().find(|i| i.get("type").and_then(|t| t.as_str()) == Some("text")))
                        .and_then(|i| i.get("text"))
                        .and_then(|t| t.as_str())
                        .unwrap_or("tool error")
                        .to_string()
                })
            });

        if let Some(message) = failure {
            let lower = message.to_lowercase();
            if lower.contains("rate") || lower.contains("quota") || lower.contains("too many") {
                return Err(SearchError::RateLimited(format!(
                    "parallel MCP: {}",
                    message.chars().take(200).collect::<String>()
                )));
            }
            return Err(SearchError::InvalidResponse(format!(
                "parallel MCP: {}",
                message.chars().take(200).collect::<String>()
            )));
        }

        let text = parsed
            .pointer("/result/content")
            .and_then(|c| c.as_array())
            .and_then(|items| {
                items
                    .iter()
                    .find(|i| i.get("type").and_then(|t| t.as_str()) == Some("text"))
                    .and_then(|i| i.get("text"))
                    .and_then(|t| t.as_str())
            })
            .ok_or_else(|| {
                SearchError::InvalidResponse("parallel MCP returned no text content".to_string())
            })?;

        serde_json::from_str(text)
            .map_err(|_| SearchError::InvalidResponse("parallel MCP returned non-JSON content".to_string()))
    }

    fn parse(
        &self,
        request: &SearchRequest,
        payload: &serde_json::Value,
    ) -> Result<SearchResponse, SearchError> {
        let empty: Vec<serde_json::Value> = Vec::new();
        let rows = payload.get("results").and_then(|r| r.as_array()).unwrap_or(&empty);

        let limit = request.effective_max_results() as usize;
        let results: Vec<SearchHit> = rows
            .iter()
            .map(|r| {
                // Excerpts are an array of strings; joining them keeps the
                // evidence readable without inventing structure.
                let content = r
                    .get("excerpts")
                    .and_then(|e| e.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|i| i.as_str())
                            .collect::<Vec<_>>()
                            .join(" … ")
                    })
                    .unwrap_or_default();
                SearchHit {
                    title: r.get("title").and_then(|t| t.as_str()).unwrap_or_default().to_string(),
                    url: r.get("url").and_then(|u| u.as_str()).unwrap_or_default().to_string(),
                    content,
                    score: None,
                }
            })
            .filter(|hit| !hit.title.is_empty() || !hit.url.is_empty())
            .take(limit)
            .collect();

        Ok(SearchResponse {
            query: request.query.clone(),
            answer: None,
            results,
            provider: "parallel".to_string(),
            engine: "parallel-search".to_string(),
        })
    }

    async fn search_keyed(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<serde_json::Value, SearchError> {
        let body = serde_json::json!({
            "objective": request.query,
            "search_queries": [request.query],
            "mode": "fast",
            "advanced_settings": { "max_results": request.effective_max_results() },
        });

        let response = self
            .client
            .post(format!("{}/search", Self::BASE_URL))
            .header("x-api-key", api_key.trim())
            .json(&body)
            .send()
            .await
            .map_err(|e| SearchError::Transport(format!("Parallel search failed: {e}")))?;

        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| SearchError::Transport(format!("Parallel response was unreadable: {e}")))?;

        if !(200..300).contains(&status) {
            return Err(classify_status(status, "Parallel"));
        }

        serde_json::from_str(&text)
            .map_err(|e| SearchError::InvalidResponse(format!("Parallel returned an unparseable response: {e}")))
    }

    async fn search_anonymous(
        &self,
        request: &SearchRequest,
    ) -> Result<serde_json::Value, SearchError> {
        let body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "web_search",
                "arguments": {
                    "objective": request.query,
                    "search_queries": [request.query],
                    "session_id": self.session_id,
                }
            }
        });

        let response = self
            .client
            .post(Self::MCP_URL)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .json(&body)
            .send()
            .await
            .map_err(|e| SearchError::Transport(format!("Parallel MCP search failed: {e}")))?;

        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| SearchError::Transport(format!("Parallel MCP response was unreadable: {e}")))?;

        if !(200..300).contains(&status) {
            return Err(classify_status(status, "Parallel"));
        }

        Self::unwrap_mcp(&text)
    }
}

#[async_trait]
impl SearchAdapter for ParallelAdapter {
    fn engine_id(&self) -> &str {
        "parallel-search"
    }

    fn platform(&self) -> &str {
        "parallel"
    }

    async fn search(
        &self,
        api_key: &str,
        request: &SearchRequest,
    ) -> Result<SearchResponse, SearchError> {
        let payload = if is_anonymous(api_key) {
            self.search_anonymous(request).await?
        } else {
            self.search_keyed(api_key, request).await?
        };
        self.parse(request, &payload)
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
        let body =
            r#"{"data":[{"title":"Flat","url":"https://flat.test","markdown":"Page body text"}]}"#;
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
    fn serpsearch_reads_organic_results() {
        let adapter = SerpSearchAdapter::new().unwrap();
        let body = r#"{"organic_results":[
            {"title":"Rust","url":"https://rust-lang.org","description":"Systems language"}
        ]}"#;
        let parsed = adapter.parse(&SearchRequest::new("rust"), body).unwrap();
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].content, "Systems language");
        assert_eq!(parsed.provider, "serpsearch");
    }

    #[test]
    fn a_serpsearch_serp_with_no_matches_is_empty_not_an_error() {
        // A valid SERP may omit organic_results entirely. That is an empty
        // search, not a malformed response.
        let adapter = SerpSearchAdapter::new().unwrap();
        let parsed = adapter.parse(&SearchRequest::new("q"), "{}").unwrap();
        assert!(parsed.results.is_empty());
    }

    #[test]
    fn a_serpsearch_error_field_is_rejected() {
        let adapter = SerpSearchAdapter::new().unwrap();
        let err = adapter
            .parse(&SearchRequest::new("q"), r#"{"error":{"code":"bad"}}"#)
            .unwrap_err();
        assert!(matches!(err, SearchError::InvalidResponse(_)));
    }

    #[test]
    fn serpsearch_news_flattens_groups() {
        let adapter = SerpSearchAdapter::new().unwrap();
        let body = r#"[
            {"articles":[{"title":"One","url":"https://one.test"}]},
            {"articles":[{"title":"Two","url":"https://two.test"}]}
        ]"#;
        let news = SearchRequest { topic: Some("news".into()), ..SearchRequest::new("q") };
        let parsed = adapter.parse(&news, body).unwrap();
        assert_eq!(parsed.results.len(), 2);
        assert_eq!(parsed.results[1].title, "Two");
    }

    #[test]
    fn a_serpsearch_news_body_that_is_not_grouped_is_rejected() {
        let adapter = SerpSearchAdapter::new().unwrap();
        let news = SearchRequest { topic: Some("news".into()), ..SearchRequest::new("q") };
        let err = adapter.parse(&news, r#"{"organic_results":[]}"#).unwrap_err();
        assert!(matches!(err, SearchError::InvalidResponse(_)));
    }

    #[test]
    fn tinyfish_does_not_double_the_slash_in_its_base_url() {
        // The base URL carries a trailing slash; a naive join produces
        // https://api.search.tinyfish.ai//search, which some CDNs reject.
        let url = TinyFishAdapter::search_url("rust async", "web");
        assert!(url.starts_with("https://api.search.tinyfish.ai/search?"));
        assert!(!url.contains("//search"));
        assert!(url.contains("query=rust%20async"));
        assert!(url.contains("domain_type=web"));
    }

    #[test]
    fn tinyfish_news_uses_the_news_domain() {
        let url = TinyFishAdapter::search_url("q", "news");
        assert!(url.contains("domain_type=news"));
    }

    #[test]
    fn tinyfish_reads_the_snippet() {
        let adapter = TinyFishAdapter::new().unwrap();
        let body = r#"{"results":[
            {"title":"Rust","url":"https://rust-lang.org","snippet":"Systems language"}
        ]}"#;
        let parsed = adapter.parse(&SearchRequest::new("rust"), body).unwrap();
        assert_eq!(parsed.results[0].content, "Systems language");
        assert_eq!(parsed.provider, "tinyfish");
    }

    #[test]
    fn parallel_unwraps_the_mcp_text_content() {
        // The MCP reply is a tools/call result whose text content *is* the
        // REST-shaped response, so it has to be unwrapped before parsing.
        let rpc = r#"{"jsonrpc":"2.0","id":1,"result":{"isError":false,"content":[
            {"type":"text","text":"{\"results\":[{\"title\":\"Rust\",\"url\":\"https://rust-lang.org\"}]}"}
        ]}}"#;
        let payload = ParallelAdapter::unwrap_mcp(rpc).unwrap();
        assert_eq!(payload["results"][0]["title"], "Rust");
    }

    #[test]
    fn a_parallel_mcp_jsonrpc_error_is_surfaced() {
        let rpc = r#"{"jsonrpc":"2.0","id":1,"error":{"message":"method not found"}}"#;
        let err = ParallelAdapter::unwrap_mcp(rpc).unwrap_err();
        assert!(err.to_string().contains("method not found"));
    }

    #[test]
    fn a_parallel_mcp_rate_limit_is_classified_as_a_burst() {
        let rpc = r#"{"jsonrpc":"2.0","id":1,"error":{"message":"too many requests"}}"#;
        let err = ParallelAdapter::unwrap_mcp(rpc).unwrap_err();
        assert!(matches!(err, SearchError::RateLimited(_)));
    }

    #[test]
    fn a_parallel_mcp_tool_error_is_surfaced_from_the_text() {
        let rpc = r#"{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[
            {"type":"text","text":"search backend unavailable"}
        ]}}"#;
        let err = ParallelAdapter::unwrap_mcp(rpc).unwrap_err();
        assert!(err.to_string().contains("search backend unavailable"));
    }

    #[test]
    fn a_parallel_mcp_reply_without_text_is_an_invalid_response() {
        let rpc = r#"{"jsonrpc":"2.0","id":1,"result":{"isError":false,"content":[]}}"#;
        let err = ParallelAdapter::unwrap_mcp(rpc).unwrap_err();
        assert!(matches!(err, SearchError::InvalidResponse(_)));
    }

    #[test]
    fn a_parallel_mcp_reply_with_non_json_text_is_an_invalid_response() {
        let rpc = r#"{"jsonrpc":"2.0","id":1,"result":{"content":[
            {"type":"text","text":"not json at all"}
        ]}}"#;
        let err = ParallelAdapter::unwrap_mcp(rpc).unwrap_err();
        assert!(matches!(err, SearchError::InvalidResponse(_)));
    }

    #[test]
    fn parallel_joins_excerpts_into_the_content() {
        let adapter = ParallelAdapter::new().unwrap();
        let payload = serde_json::json!({"results":[{
            "title":"Rust","url":"https://rust-lang.org","excerpts":["first","second"]
        }]});
        let parsed = adapter.parse(&SearchRequest::new("rust"), &payload).unwrap();
        assert_eq!(parsed.results[0].content, "first … second");
    }

    #[test]
    fn the_anonymous_sentinel_is_recognised() {
        // Parallel's free tier has no REST key, so the sentinel selects the MCP
        // surface. Misreading it would send a 401 for a credential that was
        // never meant to be a key.
        assert!(is_anonymous("no-key"));
        assert!(is_anonymous("NO-KEY"));
        assert!(is_anonymous(" no-key "));
        assert!(!is_anonymous("a-real-key"));
    }

    #[test]
    fn a_parallel_session_id_is_stable_within_one_adapter() {
        let a = ParallelAdapter::with_session("freellmapi-test").unwrap();
        let b = ParallelAdapter::with_session("freellmapi-test").unwrap();
        assert_eq!(a.session_id, "freellmapi-test");
        assert_eq!(a.session_id, b.session_id);
        // Two default adapters get distinct ids, since the session is per process.
        let c = ParallelAdapter::new().unwrap();
        let d = ParallelAdapter::new().unwrap();
        assert_ne!(c.session_id, d.session_id);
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
