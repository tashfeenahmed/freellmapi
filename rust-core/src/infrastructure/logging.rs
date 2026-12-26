//! Logging infrastructure
//!
//! Every log line passes through [`Logger::redact_sensitive`] before it is
//! emitted, so API keys and bearer tokens cannot leak into log files.

use tracing::{debug, error, info, trace, warn};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

/// Log configuration
#[derive(Debug, Clone)]
pub struct LogConfig {
    pub level: String,
    pub format: LogFormat,
    pub redact_sensitive: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogFormat {
    Json,
    Pretty,
    Compact,
}

impl Default for LogConfig {
    fn default() -> Self {
        Self { level: "info".to_string(), format: LogFormat::Pretty, redact_sensitive: true }
    }
}

/// Marker strings after which the following token is treated as a secret.
///
/// Compared case-insensitively against the raw bytes.
/// Key names whose values are secrets, matched case-insensitively.
///
/// The name is matched first and the separator afterwards, so both the bare
/// form (`token:`) and the JSON form (`"token":`) are recognised. Matching the
/// whole `token:` string would miss the JSON form, because the key is quoted:
/// the bytes are `token":`, not `token:`.
const SENSITIVE_KEYS: &[&str] = &[
    "authorization",
    "api_key",
    "apikey",
    "x-api-key",
    "token",
    "secret",
    "password",
    "access_token",
];

const REDACTED: &[u8] = b"[REDACTED]";

fn eq_ignore_ascii_case_at(haystack: &[u8], pos: usize, needle: &[u8]) -> bool {
    if pos + needle.len() > haystack.len() {
        return false;
    }
    needle.iter().enumerate().all(|(i, n)| haystack[pos + i].eq_ignore_ascii_case(n))
}

fn is_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.'
}

/// Replace secret-looking values with `[REDACTED]`.
///
/// Two rules are applied:
/// 1. the value following a known sensitive key (`Authorization:`, `api_key=`,
///    `"token":`, `Bearer …`), with surrounding quotes and separators preserved
/// 2. any bare `sk-…` style key of at least 12 characters
pub fn redact_sensitive(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;

    while i < bytes.len() {
        // Rule 2: a bare provider key such as `sk-live-abc123`.
        if eq_ignore_ascii_case_at(bytes, i, b"sk-") {
            let mut j = i;
            while j < bytes.len() && is_token_byte(bytes[j]) {
                j += 1;
            }
            if j - i >= 12 {
                out.extend_from_slice(REDACTED);
                i = j;
                continue;
            }
        }

        // Rule 1: a key name followed by `:` or `=`, optionally closing a quote.
        let mut after_separator: Option<usize> = None;
        for key in SENSITIVE_KEYS {
            if !eq_ignore_ascii_case_at(bytes, i, key.as_bytes()) {
                continue;
            }
            let mut j = i + key.len();
            if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b':' || bytes[j] == b'=') {
                after_separator = Some(j + 1);
                break;
            }
        }

        if let Some(end) = after_separator {
            out.extend_from_slice(&bytes[i..end]);
            i = end;
        } else if eq_ignore_ascii_case_at(bytes, i, b"bearer ") {
            out.extend_from_slice(&bytes[i..i + 7]);
            i += 7;
        } else {
            out.push(bytes[i]);
            i += 1;
            continue;
        }

        // Everything up to here is the marker; from here on the value is hidden.
        // Separators between marker and value are re-emitted verbatim so the
        // surrounding structure survives.
        while i < bytes.len() {
            let b = bytes[i];
            if b == b' ' || b == b'\t' || b == b':' || b == b'=' || b == b'>' {
                out.push(b);
                i += 1;
            } else {
                break;
            }
        }

        // A quoted value: remember the opening quote so it can be re-emitted
        // around the redaction.
        let quote = if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
            let q = bytes[i];
            out.push(q);
            i += 1;
            Some(q)
        } else {
            None
        };

        let value_start = i;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'\n'
                || b == b'\r'
                || b == b','
                || b == b'"'
                || b == b'\''
                || b == b'}'
                || b == b')'
                || b == b';'
                || b == b' '
                || b == b'\t'
            {
                break;
            }
            i += 1;
        }

        if i > value_start {
            out.extend_from_slice(REDACTED);
        }

        if let Some(q) = quote {
            if i < bytes.len() && bytes[i] == q {
                out.push(q);
                i += 1;
            }
        }
    }

    // Only ASCII spans were inserted, so the result is still valid UTF-8.
    String::from_utf8_lossy(&out).into_owned()
}

/// Escape control characters so a message cannot forge additional log lines.
///
/// A provider error body or a request field can contain a newline, and a
/// newline in a log line is indistinguishable from a line boundary to anything
/// reading the log afterwards. Redaction hides secrets; this hides structure.
pub fn sanitize_for_log(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            // C0 controls, DEL, and the Unicode line/paragraph separators.
            c if c.is_control() || c == '\u{2028}' || c == '\u{2029}' => {
                out.push_str(&format!("\\u{{{:04x}}}", c as u32));
            }
            c => out.push(c),
        }
    }
    out
}

/// Logger
pub struct Logger;

impl Logger {
    /// Initialise the global tracing subscriber.
    ///
    /// Returns an error if a subscriber is already installed.
    pub fn init(config: LogConfig) -> Result<(), Box<dyn std::error::Error>> {
        let filter =
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(&config.level));

        let subscriber = tracing_subscriber::registry().with(filter);

        match config.format {
            LogFormat::Json => subscriber.with(tracing_subscriber::fmt::layer().json()).init(),
            LogFormat::Pretty => subscriber.with(tracing_subscriber::fmt::layer().pretty()).init(),
            LogFormat::Compact => {
                subscriber.with(tracing_subscriber::fmt::layer().compact()).init()
            }
        }

        Ok(())
    }

    pub fn info(message: &str) {
        info!("{}", sanitize_for_log(&redact_sensitive(message)));
    }

    pub fn warn(message: &str) {
        warn!("{}", sanitize_for_log(&redact_sensitive(message)));
    }

    pub fn error(message: &str) {
        error!("{}", sanitize_for_log(&redact_sensitive(message)));
    }

    pub fn debug(message: &str) {
        debug!("{}", sanitize_for_log(&redact_sensitive(message)));
    }

    pub fn trace(message: &str) {
        trace!("{}", sanitize_for_log(&redact_sensitive(message)));
    }

    /// Redact secrets from `data`. See [`redact_sensitive`] for the rules.
    pub fn redact_sensitive(data: &str) -> String {
        redact_sensitive(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_newlines_so_a_message_cannot_forge_log_lines() {
        let out = sanitize_for_log("first line\nERROR fake: forged entry");
        assert!(!out.contains('\n'), "newline must not survive: {out:?}");
        assert!(out.contains("\\n"));
        assert!(out.contains("forged entry"));
    }

    #[test]
    fn escapes_carriage_returns_and_tabs() {
        let out = sanitize_for_log("a\rb\tc");
        assert_eq!(out, "a\\rb\\tc");
    }

    #[test]
    fn escapes_other_control_characters() {
        let out = sanitize_for_log("bell\u{7}esc\u{1b}[31mred");
        assert!(!out.contains('\u{7}'));
        assert!(!out.contains('\u{1b}'));
        assert!(out.contains("\\u{0007}"));
    }

    #[test]
    fn leaves_ordinary_text_and_unicode_untouched() {
        assert_eq!(sanitize_for_log("héllo wörld ✓"), "héllo wörld ✓");
    }

    #[test]
    fn redaction_still_applies_after_sanitising() {
        // The two stages compose: a secret split across a newline is still
        // hidden, and the newline is still escaped.
        let out = sanitize_for_log(&redact_sensitive("token:abc.def\nmore"));
        assert!(!out.contains("abc.def"));
        assert!(!out.contains('\n'));
    }

    #[test]
    fn redacts_bearer_tokens() {
        let input = "Authorization: Bearer sk-abc123def456ghi789";
        let out = redact_sensitive(input);
        assert!(!out.contains("sk-abc123def456ghi789"));
        assert!(out.contains("[REDACTED]"));
        assert!(out.contains("Authorization:"));
    }

    #[test]
    fn redacts_api_key_assignments() {
        let out = redact_sensitive("api_key=supersecretvalue123");
        assert!(!out.contains("supersecretvalue123"));
        assert!(out.contains("api_key=[REDACTED]"));
    }

    #[test]
    fn redacts_json_style_secrets() {
        let out = redact_sensitive(r#"{"token":"abc.def.ghi"}"#);
        assert!(!out.contains("abc.def.ghi"));
        assert!(out.contains("[REDACTED]"));
    }

    #[test]
    fn redacts_bare_provider_keys() {
        let out = redact_sensitive("using key sk-proj-1234567890abcdef now");
        assert!(!out.contains("sk-proj-1234567890abcdef"));
        assert!(out.contains("[REDACTED]"));
    }

    #[test]
    fn leaves_ordinary_text_untouched() {
        let input = "GET /v1/chat/completions 200 in 42ms for model gpt-4";
        assert_eq!(redact_sensitive(input), input);
    }

    #[test]
    fn is_case_insensitive() {
        let out = redact_sensitive("API_KEY=topsecretvalue");
        assert!(!out.contains("topsecretvalue"));
    }

    #[test]
    fn handles_a_marker_with_no_value() {
        assert_eq!(redact_sensitive("Authorization:"), "Authorization:");
    }

    #[test]
    fn preserves_surrounding_unicode() {
        let out = redact_sensitive("héllo wörld api_key=ünïcode✓");
        assert!(out.starts_with("héllo wörld "));
        assert!(!out.contains("ünïcode✓"));
    }
}
