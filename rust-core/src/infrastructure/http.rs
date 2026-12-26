//! HTTP client infrastructure

use reqwest::Client;
use std::time::Duration;
use std::collections::HashMap;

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

/// HTTP client wrapper
pub struct HttpClient {
    client: Client,
    config: HttpConfig,
}

impl HttpClient {
    pub fn new(config: HttpConfig) -> Result<Self, Box<dyn std::error::Error>> {
        let client = Client::builder()
            .timeout(Duration::from_millis(config.timeout_ms))
            .connect_timeout(Duration::from_millis(config.connect_timeout_ms))
            .redirect(reqwest::redirect::Policy::limited(config.max_redirects as usize))
            .user_agent(&config.user_agent)
            .build()?;

        Ok(Self { client, config })
    }

    pub fn get(&self, url: &str) -> reqwest::RequestBuilder {
        let mut builder = self.client.get(url);
        
        for (key, value) in &self.config.extra_headers {
            builder = builder.header(key.as_str(), value.as_str());
        }
        
        builder
    }

    pub fn post(&self, url: &str) -> reqwest::RequestBuilder {
        let mut builder = self.client.post(url);
        
        for (key, value) in &self.config.extra_headers {
            builder = builder.header(key.as_str(), value.as_str());
        }
        
        builder
    }

    pub fn client(&self) -> &Client {
        &self.client
    }
}
