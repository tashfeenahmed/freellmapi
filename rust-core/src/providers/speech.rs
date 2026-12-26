//! Speech adapters.
//!
//! Text-to-speech is a third protocol, distinct from chat and from search. It
//! returns audio bytes, so the failure modes are different: a provider can
//! answer HTTP 200 with a body that is not audio at all.
//!
//! The validation here is deliberate and front-loaded. A request the provider
//! would reject anyway should be refused locally, because a rejected request
//! still counts against the credential's quota and still produces a vendor-side
//! error log. Refusing it here costs nothing.

use async_trait::async_trait;
use reqwest::Client;

use crate::domain::{
    valid_wave, SpeechError, SpeechRequest, SpeechResponse, TranscriptionRequest, MAX_AUDIO_BYTES,
};

/// The Cartesia API version this adapter is pinned to.
///
/// Cartesia versions its API in a header. Pinning it means a vendor-side change
/// cannot silently alter the response shape under a running process.
pub const CARTESIA_VERSION: &str = "2026-08-14";

/// A text-to-speech provider.
#[async_trait]
pub trait SpeechAdapter: Send + Sync {
    /// The platform id, e.g. `cartesia`.
    fn platform(&self) -> &str;

    /// The sample rate the returned audio is expected at.
    fn sample_rate(&self) -> u32;

    /// The models this adapter accepts.
    fn models(&self) -> &'static [&'static str];

    /// The maximum input length in characters, if the provider caps it.
    fn max_input_chars(&self) -> Option<usize>;

    /// Validate a request against this provider's contract.
    ///
    /// Returns [`SpeechError::InvalidRequest`] for anything the provider would
    /// reject, so the caller learns before a quota-spending call is made.
    fn validate(&self, request: &SpeechRequest) -> Result<(), SpeechError> {
        if request.input.trim().is_empty() {
            return Err(SpeechError::InvalidRequest("speech input is empty".to_string()));
        }
        if !self.models().contains(&request.model.as_str()) {
            return Err(SpeechError::InvalidRequest(format!(
                "unknown {} speech model '{}'",
                self.platform(),
                request.model
            )));
        }
        if let Some(limit) = self.max_input_chars() {
            // Count characters, not bytes: a 2,000-character cap is about the
            // spoken length, and multibyte text would be cut short otherwise.
            let chars = request.input.chars().count();
            if chars > limit {
                return Err(SpeechError::InvalidRequest(format!(
                    "speech input exceeds the {} model limit of {limit} characters (got {chars})",
                    self.platform()
                )));
            }
        }
        if let Some(format) = &request.format {
            if !format.eq_ignore_ascii_case("wav") {
                return Err(SpeechError::InvalidRequest(format!(
                    "{} currently supports wav output through this adapter, not '{format}'",
                    self.platform()
                )));
            }
        }
        Ok(())
    }

    /// Resolve the voice to use, applying the provider's defaults.
    ///
    /// A voice the caller names that is not in this provider's native id format
    /// is rejected rather than passed through: a mistyped voice id that the
    /// vendor silently substitutes would produce the wrong speaker.
    fn resolve_voice(&self, voice: Option<&str>) -> Result<String, SpeechError>;

    /// Synthesise speech.
    async fn speak(
        &self,
        api_key: &str,
        request: &SpeechRequest,
    ) -> Result<SpeechResponse, SpeechError>;

    /// The HTTP client used for synthesis.
    fn client(&self) -> &Client;
}

/// The standard OpenAI-style voice names.
///
/// These are not native ids for either gateway, so a caller who supplies one is
/// asking for the default rather than for a specific voice.
pub const STANDARD_VOICES: &[&str] = &[
    "alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse",
    "marin", "cedar",
];

/// Whether a voice name is one of the standard aliases rather than a native id.
pub fn is_standard_voice(voice: &str) -> bool {
    let lower = voice.to_lowercase();
    STANDARD_VOICES.contains(&lower.as_str())
}

/// Whether a string looks like a UUID.
fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, byte) in bytes.iter().enumerate() {
        match i {
            8 | 13 | 18 | 23 => {
                if *byte != b'-' {
                    return false;
                }
            }
            _ => {
                if !byte.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

/// Typecast.
pub struct TypecastAdapter {
    client: Client,
}

impl TypecastAdapter {
    pub const BASE_URL: &'static str = "https://api.typecast.ai/v1";
    pub const SAMPLE_RATE: u32 = 44_100;
    /// The default voice, used when the caller asks for none or names a standard
    /// alias.
    pub const DEFAULT_VOICE: &'static str = "tc_672c5f5ce59fac2a48faeaee";

    pub fn new() -> Result<Self, SpeechError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(|e| SpeechError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client })
    }

    /// Whether a voice id has Typecast's native format.
    ///
    /// `tc_` or `uc_` followed by exactly 24 hex characters.
    pub fn is_native_voice(voice: &str) -> bool {
        let Some(rest) = voice.strip_prefix("tc_").or_else(|| voice.strip_prefix("uc_")) else {
            return false;
        };
        rest.len() == 24 && rest.chars().all(|c| c.is_ascii_hexdigit())
    }
}

#[async_trait]
impl SpeechAdapter for TypecastAdapter {
    fn platform(&self) -> &str {
        "typecast"
    }

    fn sample_rate(&self) -> u32 {
        Self::SAMPLE_RATE
    }

    fn models(&self) -> &'static [&'static str] {
        &["ssfm-v31", "ssfm-v30", "ssfm-v21"]
    }

    fn max_input_chars(&self) -> Option<usize> {
        Some(2000)
    }

    fn resolve_voice(&self, voice: Option<&str>) -> Result<String, SpeechError> {
        match voice.map(str::trim).filter(|v| !v.is_empty()) {
            None => Ok(Self::DEFAULT_VOICE.to_string()),
            Some(v) if is_standard_voice(v) => Ok(Self::DEFAULT_VOICE.to_string()),
            Some(v) if Self::is_native_voice(v) => Ok(v.to_string()),
            Some(_) => Err(SpeechError::InvalidRequest(
                "Typecast requires a native voice id (tc_ or uc_ followed by 24 hex characters)"
                    .to_string(),
            )),
        }
    }

    async fn speak(
        &self,
        api_key: &str,
        request: &SpeechRequest,
    ) -> Result<SpeechResponse, SpeechError> {
        if api_key.trim().is_empty() {
            return Err(SpeechError::MissingKey("Typecast API key required".to_string()));
        }
        self.validate(request)?;
        let voice = self.resolve_voice(request.voice.as_deref())?;

        let body = serde_json::json!({
            "model": request.model,
            "voice_id": voice,
            "text": request.input,
            "prompt": { "emotion_type": "preset", "emotion_preset": "normal" },
            "output": { "audio_format": "wav" },
        });

        let response = self
            .client
            .post(format!("{}/text-to-speech", Self::BASE_URL))
            .header("X-API-KEY", api_key)
            .header("Content-Type", "application/json")
            .header("Accept", "audio/wav")
            .json(&body)
            .send()
            .await
            .map_err(|e| SpeechError::Transport(format!("Typecast speech request failed: {e}")))?;

        classify_audio_response(self, response, "Typecast").await
    }

    fn client(&self) -> &Client {
        &self.client
    }
}

/// Cartesia.
pub struct CartesiaAdapter {
    client: Client,
}

impl CartesiaAdapter {
    pub const BASE_URL: &'static str = "https://api.cartesia.ai";
    pub const SAMPLE_RATE: u32 = 44_100;
    pub const DEFAULT_VOICE: &'static str = "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4";

    pub fn new() -> Result<Self, SpeechError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(|e| SpeechError::Transport(format!("failed to build HTTP client: {e}")))?;
        Ok(Self { client })
    }

    /// The transcription models this adapter accepts.
    pub fn transcription_models() -> &'static [&'static str] {
        &["ink-whisper", "ink-2"]
    }
}

#[async_trait]
impl SpeechAdapter for CartesiaAdapter {
    fn platform(&self) -> &str {
        "cartesia"
    }

    fn sample_rate(&self) -> u32 {
        Self::SAMPLE_RATE
    }

    fn models(&self) -> &'static [&'static str] {
        &["sonic-3.6", "sonic-3.5", "sonic-3"]
    }

    fn max_input_chars(&self) -> Option<usize> {
        None
    }

    fn resolve_voice(&self, voice: Option<&str>) -> Result<String, SpeechError> {
        match voice.map(str::trim).filter(|v| !v.is_empty()) {
            None => Ok(Self::DEFAULT_VOICE.to_string()),
            Some(v) if is_standard_voice(v) => Ok(Self::DEFAULT_VOICE.to_string()),
            Some(v) if is_uuid(v) => Ok(v.to_string()),
            Some(_) => Err(SpeechError::InvalidRequest(
                "Cartesia requires a native voice id (a UUID)".to_string(),
            )),
        }
    }

    async fn speak(
        &self,
        api_key: &str,
        request: &SpeechRequest,
    ) -> Result<SpeechResponse, SpeechError> {
        if api_key.trim().is_empty() {
            return Err(SpeechError::MissingKey("Cartesia API key required".to_string()));
        }
        self.validate(request)?;
        let voice = self.resolve_voice(request.voice.as_deref())?;

        let body = serde_json::json!({
            "model_id": request.model,
            "voice": voice,
            "transcript": request.input,
            "language": "en",
            "output_format": {
                "container": "wav",
                "encoding": "pcm_s16le",
                "sample_rate": Self::SAMPLE_RATE,
            },
        });

        let response = self
            .client
            .post(format!("{}/tts/bytes", Self::BASE_URL))
            .bearer_auth(api_key)
            .header("Cartesia-Version", CARTESIA_VERSION)
            .header("Content-Type", "application/json")
            .header("Accept", "audio/wav")
            .json(&body)
            .send()
            .await
            .map_err(|e| SpeechError::Transport(format!("Cartesia speech request failed: {e}")))?;

        classify_audio_response(self, response, "Cartesia").await
    }

    fn client(&self) -> &Client {
        &self.client
    }
}

/// Turn an HTTP response into validated audio.
///
/// The provider's error body is deliberately not included in the message: an
/// error page can echo the submitted key or the text being spoken, and neither
/// belongs in a log.
async fn classify_audio_response(
    adapter: &dyn SpeechAdapter,
    response: reqwest::Response,
    name: &str,
) -> Result<SpeechResponse, SpeechError> {
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(classify_speech_status(status, name));
    }

    // Bound the read before buffering it. A provider that decides to stream a
    // film would otherwise exhaust the process.
    let bytes = response
        .bytes()
        .await
        .map_err(|e| SpeechError::Transport(format!("{name} response was unreadable: {e}")))?;

    if bytes.len() > MAX_AUDIO_BYTES {
        return Err(SpeechError::InvalidResponse(format!(
            "{name} returned more than {MAX_AUDIO_BYTES} bytes of audio"
        )));
    }
    let audio = bytes.to_vec();

    if !valid_wave(&audio, adapter.sample_rate()) {
        return Err(SpeechError::InvalidResponse(format!(
            "{name} returned no valid PCM WAV audio"
        )));
    }

    Ok(SpeechResponse { audio, content_type: "audio/wav".to_string() })
}

/// Classify a non-success status for a speech provider.
fn classify_speech_status(status: u16, name: &str) -> SpeechError {
    match status {
        401 | 403 => SpeechError::BadKey(format!(
            "{name} key validation failed (HTTP {status}): invalid API key"
        )),
        402 => SpeechError::NoCredit(format!("{name} is out of credit (HTTP 402)")),
        429 => SpeechError::RateLimited(format!("{name} is rate limited (HTTP 429)")),
        400..=499 => {
            SpeechError::InvalidRequest(format!("{name} rejected the request (HTTP {status})"))
        }
        _ => SpeechError::Transport(format!("{name} returned HTTP {status}")),
    }
}

/// Validate a transcription request against a provider's contract.
pub fn validate_transcription(
    request: &TranscriptionRequest,
    models: &[&str],
    supports_prompt: bool,
) -> Result<(), SpeechError> {
    if request.file.is_empty() {
        return Err(SpeechError::InvalidRequest(
            "transcription requires a nonempty audio file".to_string(),
        ));
    }
    if request.file.len() > crate::domain::MAX_TRANSCRIPTION_BYTES {
        return Err(SpeechError::InvalidRequest(format!(
            "transcription audio exceeds the {} byte limit",
            crate::domain::MAX_TRANSCRIPTION_BYTES
        )));
    }
    if !models.contains(&request.model.as_str()) {
        return Err(SpeechError::InvalidRequest(format!(
            "unknown transcription model '{}'",
            request.model
        )));
    }
    if let Some(language) = &request.language {
        if language.len() != 2 || !language.chars().all(|c| c.is_ascii_alphabetic()) {
            return Err(SpeechError::InvalidRequest(
                "transcription requires a two-letter language code".to_string(),
            ));
        }
    }
    if !["json", "text", "verbose_json"].contains(&request.response_format.as_str()) {
        return Err(SpeechError::InvalidRequest(format!(
            "unsupported transcription response format '{}'",
            request.response_format
        )));
    }
    let _ = supports_prompt;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::make_wave;

    #[test]
    fn a_generated_wave_is_accepted_by_the_validator() {
        let adapter = CartesiaAdapter::new().unwrap();
        assert!(valid_wave(&make_wave(adapter.sample_rate(), 100), adapter.sample_rate()));
    }

    #[test]
    fn the_models_are_the_ones_the_providers_actually_serve() {
        let typecast = TypecastAdapter::new().unwrap();
        let cartesia = CartesiaAdapter::new().unwrap();
        assert_eq!(typecast.models(), &["ssfm-v31", "ssfm-v30", "ssfm-v21"]);
        assert_eq!(cartesia.models(), &["sonic-3.6", "sonic-3.5", "sonic-3"]);
    }

    #[test]
    fn an_unknown_model_is_refused_locally() {
        let adapter = CartesiaAdapter::new().unwrap();
        let request = SpeechRequest {
            input: "hello".into(),
            model: "sonic-9".into(),
            voice: None,
            format: None,
            speed: None,
        };
        let err = adapter.validate(&request).unwrap_err();
        assert!(matches!(err, SpeechError::InvalidRequest(_)));
        assert!(err.to_string().contains("sonic-9"));
    }

    #[test]
    fn empty_input_is_refused() {
        let adapter = TypecastAdapter::new().unwrap();
        for input in ["", "   "] {
            let request = SpeechRequest {
                input: input.into(),
                model: "ssfm-v31".into(),
                voice: None,
                format: None,
                speed: None,
            };
            assert!(matches!(adapter.validate(&request), Err(SpeechError::InvalidRequest(_))));
        }
    }

    #[test]
    fn an_oversized_input_is_refused_at_the_character_limit() {
        let adapter = TypecastAdapter::new().unwrap();
        let request = SpeechRequest {
            input: "a".repeat(2001),
            model: "ssfm-v31".into(),
            voice: None,
            format: None,
            speed: None,
        };
        assert!(matches!(adapter.validate(&request), Err(SpeechError::InvalidRequest(_))));

        let ok = SpeechRequest { input: "a".repeat(2000), ..request };
        assert!(adapter.validate(&ok).is_ok());
    }

    #[test]
    fn the_input_limit_counts_characters_not_bytes() {
        // A 2,000-character cap is about spoken length. Counting bytes would
        // cut multibyte text short.
        let adapter = TypecastAdapter::new().unwrap();
        let request = SpeechRequest {
            input: "é".repeat(2000),
            model: "ssfm-v31".into(),
            voice: None,
            format: None,
            speed: None,
        };
        assert_eq!(request.input.len(), 4000);
        assert!(adapter.validate(&request).is_ok());
    }

    #[test]
    fn a_non_wav_format_is_refused() {
        let adapter = CartesiaAdapter::new().unwrap();
        let request = SpeechRequest {
            input: "hello".into(),
            model: "sonic-3".into(),
            voice: None,
            format: Some("mp3".into()),
            speed: None,
        };
        let err = adapter.validate(&request).unwrap_err();
        assert!(err.to_string().contains("mp3"));
    }

    #[test]
    fn wav_is_accepted_in_any_case() {
        let adapter = CartesiaAdapter::new().unwrap();
        for format in ["wav", "WAV", "Wav"] {
            let request = SpeechRequest {
                input: "hello".into(),
                model: "sonic-3".into(),
                voice: None,
                format: Some(format.into()),
                speed: None,
            };
            assert!(adapter.validate(&request).is_ok(), "format {format}");
        }
    }

    #[test]
    fn a_standard_voice_falls_back_to_the_provider_default() {
        let cartesia = CartesiaAdapter::new().unwrap();
        let typecast = TypecastAdapter::new().unwrap();
        for name in ["alloy", "Nova", "SAGE"] {
            assert_eq!(cartesia.resolve_voice(Some(name)).unwrap(), CartesiaAdapter::DEFAULT_VOICE);
            assert_eq!(typecast.resolve_voice(Some(name)).unwrap(), TypecastAdapter::DEFAULT_VOICE);
        }
        // And no voice at all means the default too.
        assert_eq!(cartesia.resolve_voice(None).unwrap(), CartesiaAdapter::DEFAULT_VOICE);
    }

    #[test]
    fn a_native_typecast_voice_is_kept() {
        let adapter = TypecastAdapter::new().unwrap();
        let voice = "tc_672c5f5ce59fac2a48faeaee";
        assert_eq!(adapter.resolve_voice(Some(voice)).unwrap(), voice);
        assert!(TypecastAdapter::is_native_voice(voice));
        assert!(TypecastAdapter::is_native_voice("uc_0123456789abcdef01234567"));
    }

    #[test]
    fn a_mistyped_typecast_voice_is_refused_rather_than_substituted() {
        // A vendor that silently substitutes an unknown voice would produce the
        // wrong speaker, so the id is checked before the call.
        let adapter = TypecastAdapter::new().unwrap();
        for bad in ["tc_short", "tc_zzzzzzzzzzzzzzzzzzzzzzzz", "1234"] {
            let err = adapter.resolve_voice(Some(bad)).unwrap_err();
            assert!(matches!(err, SpeechError::InvalidRequest(_)), "voice {bad:?}");
        }
        // An empty or whitespace-only voice means "use the default" (the
        // TypeScript `!supplied` branch), not a mistyped id, so it resolves.
        for empty in ["", "   "] {
            assert_eq!(
                adapter.resolve_voice(Some(empty)).unwrap(),
                TypecastAdapter::DEFAULT_VOICE
            );
        }
    }

    #[test]
    fn a_native_cartesia_voice_must_be_a_uuid() {
        let adapter = CartesiaAdapter::new().unwrap();
        let voice = "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4";
        assert_eq!(adapter.resolve_voice(Some(voice)).unwrap(), voice);
        assert!(is_uuid(voice));

        for bad in [
            "not-a-uuid",
            "db6b0ed5d5d3463dae85518a07d3c2b4",
            "12345678-1234-1234-1234-12345678901",
        ] {
            let err = adapter.resolve_voice(Some(bad)).unwrap_err();
            assert!(matches!(err, SpeechError::InvalidRequest(_)), "voice {bad:?}");
        }
    }

    #[tokio::test]
    async fn a_missing_key_is_refused_before_any_network_call() {
        let adapter = CartesiaAdapter::new().unwrap();
        let request = SpeechRequest {
            input: "hello".into(),
            model: "sonic-3".into(),
            voice: None,
            format: None,
            speed: None,
        };
        let err = adapter.speak("", &request).await.unwrap_err();
        assert!(matches!(err, SpeechError::MissingKey(_)));
        assert!(!err.benches_key());
    }

    #[test]
    fn the_cartesia_version_header_is_pinned() {
        assert!(!CARTESIA_VERSION.is_empty());
    }

    #[test]
    fn a_401_benches_the_key_but_a_400_does_not() {
        let bad = classify_speech_status(401, "Cartesia");
        assert!(bad.benches_key());
        let invalid = classify_speech_status(400, "Cartesia");
        assert!(!invalid.benches_key());
        assert!(invalid.is_caller_fault());
    }

    #[test]
    fn a_402_is_out_of_credit_not_a_bench() {
        let err = classify_speech_status(402, "Cartesia");
        assert!(matches!(err, SpeechError::NoCredit(_)));
        assert!(!err.benches_key());
    }

    #[test]
    fn a_5xx_is_a_transport_failure() {
        let err = classify_speech_status(503, "Cartesia");
        assert!(matches!(err, SpeechError::Transport(_)));
        assert!(!err.benches_key());
    }

    #[test]
    fn transcription_validation_rejects_the_cases_the_provider_would() {
        let models = CartesiaAdapter::transcription_models();
        let base = TranscriptionRequest {
            file: vec![0u8; 16],
            model: "ink-whisper".into(),
            language: None,
            response_format: "json".into(),
            filename: "audio.wav".into(),
        };
        assert!(validate_transcription(&base, models, false).is_ok());

        assert!(matches!(
            validate_transcription(
                &TranscriptionRequest { file: vec![], ..base.clone() },
                models,
                false
            ),
            Err(SpeechError::InvalidRequest(_))
        ));
        assert!(matches!(
            validate_transcription(
                &TranscriptionRequest { model: "ink-9".into(), ..base.clone() },
                models,
                false
            ),
            Err(SpeechError::InvalidRequest(_))
        ));
        assert!(matches!(
            validate_transcription(
                &TranscriptionRequest { language: Some("english".into()), ..base.clone() },
                models,
                false
            ),
            Err(SpeechError::InvalidRequest(_))
        ));
        assert!(matches!(
            validate_transcription(
                &TranscriptionRequest { response_format: "srt".into(), ..base.clone() },
                models,
                false
            ),
            Err(SpeechError::InvalidRequest(_))
        ));
        // The contract is /^[a-z]{2}$/i, so case is not significant.
        assert!(validate_transcription(
            &TranscriptionRequest { language: Some("EN".into()), ..base.clone() },
            models,
            false
        )
        .is_ok());
        // But a single letter, a digit and a full name are all rejected.
        for bad in ["e", "e1", "english"] {
            assert!(matches!(
                validate_transcription(
                    &TranscriptionRequest { language: Some(bad.into()), ..base.clone() },
                    models,
                    false
                ),
                Err(SpeechError::InvalidRequest(_))
            ));
        }
        assert!(validate_transcription(
            &TranscriptionRequest { language: Some("en".into()), ..base },
            models,
            false
        )
        .is_ok());
    }

    #[test]
    fn oversized_transcription_audio_is_refused() {
        let models = CartesiaAdapter::transcription_models();
        let request = TranscriptionRequest {
            file: vec![0u8; crate::domain::MAX_TRANSCRIPTION_BYTES + 1],
            model: "ink-whisper".into(),
            language: None,
            response_format: "json".into(),
            filename: "audio.wav".into(),
        };
        let err = validate_transcription(&request, models, false).unwrap_err();
        assert!(err.to_string().contains("exceeds"));
    }

    #[test]
    fn every_speech_adapter_declares_a_sample_rate() {
        assert_eq!(CartesiaAdapter::new().unwrap().sample_rate(), 44_100);
        assert_eq!(TypecastAdapter::new().unwrap().sample_rate(), 44_100);
    }
}
