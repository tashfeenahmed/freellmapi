//! HTTP client infrastructure
//!
//! Every outbound request goes through [`HttpClient`], which applies a
//! [`UrlPolicy`] before the request is built. That is the single choke point for
//! SSRF: a provider base URL or a caller-supplied endpoint cannot reach a
//! non-HTTP scheme, carry embedded credentials, or (when configured) resolve to
//! a private or metadata address.

use std::collections::HashMap;
use std::time::Duration;

use reqwest::Client;

/// HTTP configuration
#[derive(Debug, Clone)]
pub struct HttpConfig {
    pub timeout_ms: u64,
    pub connect_timeout_ms: u64,
    pub max_redirects: u32,
    pub user_agent: String,
    pub extra_headers: HashMap<String, String>,
}

impl Default for HttpConfig {
    fn default() -> Self {
        Self {
            timeout_ms: 60000,
            connect_timeout_ms: 10000,
            max_redirects: 5,
            user_agent: "FreeLLMAPI/0.1.0".to_string(),
            extra_headers: HashMap::new(),
        }
    }
}

/// Why a URL was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UrlRejection {
    /// Not a valid absolute URL.
    Malformed,
    /// A scheme other than http/https.
    Scheme(String),
    /// The URL embeds `user:password@`.
    Userinfo,
    /// The host resolves to a private, loopback or link-local address.
    PrivateAddress(String),
    /// The host is a known cloud metadata endpoint.
    MetadataEndpoint(String),
}

impl std::fmt::Display for UrlRejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Malformed => write!(f, "URL is not a valid absolute URL"),
            Self::Scheme(s) => write!(f, "URL scheme {:?} is not allowed", s),
            Self::Userinfo => write!(f, "URL must not embed credentials"),
            Self::PrivateAddress(h) => write!(f, "host {} resolves to a private address", h),
            Self::MetadataEndpoint(h) => write!(f, "host {} is a cloud metadata endpoint", h),
        }
    }
}

impl std::error::Error for UrlRejection {}

/// Policy applied to every outbound URL.
///
/// The defaults refuse non-HTTP schemes and embedded credentials, and refuse the
/// cloud metadata address. Private and loopback addresses are allowed by default
/// because a local Ollama or LM Studio instance is a normal deployment; set
/// [`Self::block_private_ranges`] when the endpoints are caller-controlled.
#[derive(Debug, Clone)]
pub struct UrlPolicy {
    /// Schemes that may be requested. `file`, `ftp`, `gopher` and friends are
    /// never useful for a chat API and are a classic SSRF vector.
    pub allowed_schemes: Vec<String>,
    /// Refuse URLs of the form `scheme://user:pass@host/`.
    pub reject_userinfo: bool,
    /// Refuse loopback, link-local, private and unique-local addresses.
    pub block_private_ranges: bool,
    /// Refuse the well-known cloud metadata addresses even when private ranges
    /// are otherwise allowed.
    pub block_metadata_endpoints: bool,
}

impl Default for UrlPolicy {
    fn default() -> Self {
        Self {
            allowed_schemes: vec!["http".to_string(), "https".to_string()],
            reject_userinfo: true,
            block_private_ranges: false,
            block_metadata_endpoints: true,
        }
    }
}

/// The addresses that cloud providers use for instance metadata. Reaching them
/// yields credentials, so they are refused even when private ranges are allowed.
const METADATA_HOSTS: &[&str] = &[
    "169.254.169.254",
    "metadata.google.internal",
    "metadata.azure.com",
    "100.100.100.200",
    "fd00:ec2::254",
];

impl UrlPolicy {
    /// A policy that also refuses private and loopback addresses. Use this when
    /// the URL comes from an untrusted caller.
    pub fn deny_private_ranges() -> Self {
        Self { block_private_ranges: true, ..Self::default() }
    }

    /// Validate `raw`, returning why it was refused.
    ///
    /// Only the literal host is inspected. A hostname that resolves to a private
    /// address is not caught here, because that would require a DNS lookup and
    /// would still be racy against the resolver the client uses; deployments
    /// that need that guarantee should resolve and pin the address themselves.
    pub fn validate(&self, raw: &str) -> Result<(), UrlRejection> {
        let url = reqwest::Url::parse(raw).map_err(|_| UrlRejection::Malformed)?;

        let scheme = url.scheme().to_ascii_lowercase();
        if !self.allowed_schemes.iter().any(|s| *s == scheme) {
            return Err(UrlRejection::Scheme(scheme));
        }

        if self.reject_userinfo && (!url.username().is_empty() || url.password().is_some()) {
            return Err(UrlRejection::Userinfo);
        }

        let host = match url.host_str() {
            Some(h) => h.to_string(),
            // A URL with no host is not routable; treat it as malformed.
            None => return Err(UrlRejection::Malformed),
        };

        let host_lower = host.to_ascii_lowercase();
        if self.block_metadata_endpoints && METADATA_HOSTS.contains(&host_lower.as_str()) {
            return Err(UrlRejection::MetadataEndpoint(host));
        }

        if self.block_private_ranges && Self::is_private_host(&host_lower) {
            return Err(UrlRejection::PrivateAddress(host));
        }

        Ok(())
    }

    /// Whether a literal host is loopback, private, link-local or unspecified.
    fn is_private_host(host: &str) -> bool {
        if host == "localhost" || host.ends_with(".localhost") {
            return true;
        }
        // `Url::host_str` returns the bracketed form for IPv6 literals
        // ("[::1]"), which does not parse as an IpAddr. Strip the brackets
        // first or every IPv6 literal slips through the check.
        let bare = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
        match bare.parse::<std::net::IpAddr>() {
            Ok(std::net::IpAddr::V4(v4)) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || v4.is_documentation()
            }
            Ok(std::net::IpAddr::V6(v6)) => {
                v6.is_loopback()
                    || v6.is_unspecified()
                    || v6.is_unique_local()
                    || v6.is_unicast_link_local()
                    || v6.to_ipv4_mapped().map(|v| v.is_private()).unwrap_or(false)
            }
            // A hostname: not a literal address, so it cannot be judged here.
            Err(_) => false,
        }
    }
}

/// HTTP client wrapper
pub struct HttpClient {
    client: Client,
    config: HttpConfig,
    policy: UrlPolicy,
}

impl HttpClient {
    pub fn new(config: HttpConfig) -> Result<Self, Box<dyn std::error::Error>> {
        Self::with_policy(config, UrlPolicy::default())
    }

    /// Build a client with an explicit URL policy.
    pub fn with_policy(
        config: HttpConfig,
        policy: UrlPolicy,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let client = Client::builder()
            .timeout(Duration::from_millis(config.timeout_ms))
            .connect_timeout(Duration::from_millis(config.connect_timeout_ms))
            .redirect(reqwest::redirect::Policy::limited(config.max_redirects as usize))
            .user_agent(&config.user_agent)
            .build()?;

        Ok(Self { client, config, policy })
    }

    /// The policy this client enforces.
    pub fn policy(&self) -> &UrlPolicy {
        &self.policy
    }

    /// Validate a URL before building a request from it.
    pub fn validate_url(&self, url: &str) -> Result<(), UrlRejection> {
        self.policy.validate(url)
    }

    pub fn get(&self, url: &str) -> Result<reqwest::RequestBuilder, UrlRejection> {
        self.policy.validate(url)?;
        Ok(self.apply_headers(self.client.get(url)))
    }

    pub fn post(&self, url: &str) -> Result<reqwest::RequestBuilder, UrlRejection> {
        self.policy.validate(url)?;
        Ok(self.apply_headers(self.client.post(url)))
    }

    /// Escape hatch for callers that have already validated the URL themselves.
    ///
    /// Prefer `get`/`post`. This exists for URLs built from a validated base
    /// plus a path, where re-validating the whole string would be redundant.
    pub fn get_unchecked(&self, url: &str) -> reqwest::RequestBuilder {
        self.apply_headers(self.client.get(url))
    }

    pub fn post_unchecked(&self, url: &str) -> reqwest::RequestBuilder {
        self.apply_headers(self.client.post(url))
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    fn apply_headers(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let mut builder = builder;
        for (key, value) in &self.config.extra_headers {
            builder = builder.header(key.as_str(), value.as_str());
        }
        builder
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> UrlPolicy {
        UrlPolicy::default()
    }

    #[test]
    fn allows_https_to_a_public_host() {
        assert!(policy().validate("https://api.openai.com/v1/chat/completions").is_ok());
    }

    #[test]
    fn allows_plain_http_by_default_for_local_providers() {
        // A local Ollama or LM Studio instance is a normal deployment.
        assert!(policy().validate("http://localhost:11434/v1/chat/completions").is_ok());
        assert!(policy().validate("http://127.0.0.1:8080/v1").is_ok());
    }

    #[test]
    fn refuses_non_http_schemes() {
        for url in [
            "file:///etc/passwd",
            "ftp://example.com/x",
            "gopher://example.com/",
            "data:text/plain,hello",
        ] {
            let err = policy().validate(url).unwrap_err();
            assert!(
                matches!(err, UrlRejection::Scheme(_)),
                "{url} should be refused as a scheme, got {err:?}"
            );
        }
    }

    #[test]
    fn refuses_embedded_credentials() {
        let err = policy().validate("https://user:pass@api.example.com/v1").unwrap_err();
        assert_eq!(err, UrlRejection::Userinfo);
    }

    #[test]
    fn refuses_the_cloud_metadata_endpoint_even_when_private_ranges_are_allowed() {
        for host in ["169.254.169.254", "metadata.google.internal", "100.100.100.200"] {
            let url = format!("http://{host}/latest/meta-data/");
            let err = policy().validate(&url).unwrap_err();
            assert_eq!(
                err,
                UrlRejection::MetadataEndpoint(host.to_string()),
                "{host} should be refused"
            );
        }
    }

    #[test]
    fn strict_policy_refuses_loopback_and_private_ranges() {
        let strict = UrlPolicy::deny_private_ranges();
        for url in [
            "http://127.0.0.1:8080/v1",
            "http://localhost:11434/v1",
            "http://10.0.0.5/v1",
            "http://192.168.1.10/v1",
            "http://172.16.0.1/v1",
            "http://[::1]:8080/v1",
        ] {
            let err = strict.validate(url).unwrap_err();
            assert!(
                matches!(err, UrlRejection::PrivateAddress(_)),
                "{url} should be refused, got {err:?}"
            );
        }
        // A public host still passes.
        assert!(strict.validate("https://api.openai.com/v1").is_ok());
    }

    #[test]
    fn refuses_malformed_urls() {
        assert_eq!(policy().validate("not a url").unwrap_err(), UrlRejection::Malformed);
        assert_eq!(policy().validate("").unwrap_err(), UrlRejection::Malformed);
    }

    #[test]
    fn client_refuses_before_building_a_request() {
        let client = HttpClient::new(HttpConfig::default()).expect("builds");
        assert!(client.get("file:///etc/passwd").is_err());
        assert!(client.post("http://169.254.169.254/latest/").is_err());
        assert!(client.get("https://api.openai.com/v1").is_ok());
    }
}
