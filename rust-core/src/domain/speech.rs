//! Speech and transcription types.
//!
//! Speech is not chat and not search. A text-to-speech provider returns audio
//! bytes, not tokens, and the failure modes differ: a response can be
//! well-formed JSON and still carry no usable audio.
//!
//! The rules here exist because a provider that returns a 200 with an HTML error
//! page, an ID3-tagged MP3, or a WAV whose data chunk is truncated would
//! otherwise be handed to the caller as if it were playable audio.

/// Why a speech or transcription request failed, with the HTTP status the API
/// layer should answer with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpeechError {
    /// The request is wrong: unknown model, empty or oversized input, an
    /// unsupported output format, a voice id that is not the provider's format.
    ///
    /// Retrying cannot help and another key cannot help.
    InvalidRequest(String),
    /// No credential was supplied.
    MissingKey(String),
    /// The credential was rejected.
    BadKey(String),
    /// The credential's credit is spent.
    NoCredit(String),
    /// The provider is rate limited.
    RateLimited(String),
    /// The provider answered, but not with usable audio or JSON.
    InvalidResponse(String),
    /// The provider is unreachable or timed out.
    Transport(String),
}

impl SpeechError {
    /// The HTTP status the API layer should answer with.
    pub const fn status(&self) -> u16 {
        match self {
            Self::InvalidRequest(_) => 400,
            Self::MissingKey(_) => 401,
            Self::BadKey(_) => 401,
            Self::NoCredit(_) => 402,
            Self::RateLimited(_) => 429,
            Self::InvalidResponse(_) => 502,
            Self::Transport(_) => 504,
        }
    }

    /// Whether the key pool should bench the credential.
    pub const fn benches_key(&self) -> bool {
        matches!(self, Self::BadKey(_))
    }

    /// Whether the caller can fix this by changing the request.
    pub const fn is_caller_fault(&self) -> bool {
        matches!(self, Self::InvalidRequest(_))
    }
}

impl std::fmt::Display for SpeechError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidRequest(m)
            | Self::MissingKey(m)
            | Self::BadKey(m)
            | Self::NoCredit(m)
            | Self::RateLimited(m)
            | Self::InvalidResponse(m)
            | Self::Transport(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for SpeechError {}

/// A text-to-speech request.
///
/// Not `Eq`: the speed field is a float, and floats have no total equality.
#[derive(Debug, Clone, PartialEq)]
pub struct SpeechRequest {
    /// The text to speak.
    pub input: String,
    /// The provider's model id.
    pub model: String,
    /// The voice to use. `None` means the provider default.
    pub voice: Option<String>,
    /// The requested output format.
    pub format: Option<String>,
    /// Playback speed, where the provider supports it.
    pub speed: Option<f32>,
}

/// The audio a provider returned, already validated as usable.
#[derive(Debug, Clone)]
pub struct SpeechResponse {
    /// Raw audio bytes.
    pub audio: Vec<u8>,
    /// The content type to serve the bytes with.
    pub content_type: String,
}

/// A transcription request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptionRequest {
    /// The audio bytes to transcribe.
    pub file: Vec<u8>,
    /// The provider's model id.
    pub model: String,
    /// A two-letter language code, where the provider supports one.
    pub language: Option<String>,
    /// The response format the provider should return.
    pub response_format: String,
    /// The filename the bytes arrived as.
    pub filename: String,
}

/// A transcription result.
#[derive(Debug, Clone, PartialEq)]
pub struct TranscriptionResult {
    /// The recognised text.
    pub text: String,
    /// The language the provider detected or was told.
    pub language: Option<String>,
    /// The duration of the audio, in seconds.
    pub duration: Option<f64>,
}

/// The maximum audio bytes a provider may return for one request.
///
/// Without a ceiling a provider that decides to stream a film would exhaust the
/// process. 20 MiB is far beyond any spoken sentence.
pub const MAX_AUDIO_BYTES: usize = 20 * 1024 * 1024;

/// The maximum audio bytes accepted for transcription.
pub const MAX_TRANSCRIPTION_BYTES: usize = 25 * 1024 * 1024;

/// Whether a byte slice is a valid 16-bit mono PCM WAV at the given rate.
///
/// This checks the actual chunks, not the MIME type or a magic prefix. A
/// response can be a 200 with `Content-Type: audio/wav` and still be an HTML
/// error page, an MP3 with an ID3 tag, or a WAV whose data chunk claims more
/// bytes than arrived. All three are rejected here.
///
/// Specifically required:
/// * `RIFF`/`WAVE` magic
/// * a `fmt ` chunk declaring PCM (1), mono (1 channel), the expected rate,
///   16 bits per sample and a 2-byte block align
/// * a `data` chunk that is non-empty and has an even length, since every
///   sample is two bytes and an odd length means a truncated read
pub fn valid_wave(audio: &[u8], sample_rate: u32) -> bool {
    // A valid WAV needs the 12-byte RIFF header plus at least one chunk header.
    if audio.len() <= 44 {
        return false;
    }
    if &audio[0..4] != b"RIFF" || &audio[8..12] != b"WAVE" {
        return false;
    }

    let mut format: Option<&[u8]> = None;
    let mut data: Option<&[u8]> = None;
    let mut offset = 12usize;

    while offset + 8 <= audio.len() {
        let id = &audio[offset..offset + 4];
        let size_bytes =
            [audio[offset + 4], audio[offset + 5], audio[offset + 6], audio[offset + 7]];
        let size = u32::from_le_bytes(size_bytes) as usize;

        // A data chunk declaring the maximum size means "runs to EOF", which is
        // how some encoders write a WAV they did not seek back to finalise.
        if id == b"data" && size == 0xffff_ffff {
            data = Some(&audio[offset + 8..]);
            break;
        }

        let end = match offset.checked_add(8).and_then(|v| v.checked_add(size)) {
            Some(end) => end,
            None => return false,
        };
        // A chunk that claims more bytes than arrived is truncated, not empty.
        if end > audio.len() {
            return false;
        }

        if id == b"fmt " {
            format = Some(&audio[offset + 8..end]);
        }
        if id == b"data" {
            data = Some(&audio[offset + 8..end]);
        }

        // Chunks are word-aligned, so each is padded to an even length.
        offset = end + size % 2;
    }

    let format = match format {
        Some(f) if f.len() >= 16 => f,
        _ => return false,
    };
    let audio_format = u16::from_le_bytes([format[0], format[1]]);
    let channels = u16::from_le_bytes([format[2], format[3]]);
    let rate = u32::from_le_bytes([format[4], format[5], format[6], format[7]]);
    let block_align = u16::from_le_bytes([format[12], format[13]]);
    let bits_per_sample = u16::from_le_bytes([format[14], format[15]]);

    if audio_format != 1
        || channels != 1
        || rate != sample_rate
        || bits_per_sample != 16
        || block_align != 2
    {
        return false;
    }

    match data {
        // Every sample is two bytes, so an odd length means a truncated read.
        Some(d) => !d.is_empty() && d.len() % 2 == 0,
        None => false,
    }
}

/// Build a minimal valid WAV, for tests and for callers that need a fixture.
///
/// The samples are a rising ramp, which is enough to exercise the chunk parser
/// without encoding anything in particular.
pub fn make_wave(sample_rate: u32, sample_count: usize) -> Vec<u8> {
    let data_bytes = sample_count * 2;
    let mut out = Vec::with_capacity(44 + data_bytes);
    out.extend_from_slice(b"RIFF");
    // RIFF chunk size is the file length minus the 8-byte header.
    let riff_size = 4 + (8 + 16) + (8 + data_bytes);
    out.extend_from_slice(&(riff_size as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");

    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 2).to_le_bytes()); // byte rate
    out.extend_from_slice(&2u16.to_le_bytes()); // block align
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample

    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());
    for i in 0..sample_count {
        out.extend_from_slice(&((i % 32768) as i16).to_le_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_generated_wave_is_valid() {
        assert!(valid_wave(&make_wave(44_100, 100), 44_100));
    }

    #[test]
    fn the_wrong_sample_rate_is_rejected() {
        // A provider that silently resamples would otherwise pass, and the
        // caller would play 48 kHz audio at 44.1 kHz.
        assert!(!valid_wave(&make_wave(48_000, 100), 44_100));
        assert!(valid_wave(&make_wave(48_000, 100), 48_000));
    }

    #[test]
    fn an_html_error_page_is_rejected() {
        let html = b"<!DOCTYPE html><html><body>500 Internal Server Error</body></html>";
        assert!(!valid_wave(html, 44_100));
    }

    #[test]
    fn a_truncated_response_is_rejected() {
        let wave = make_wave(44_100, 100);
        assert!(!valid_wave(&wave[..44], 44_100));
        assert!(!valid_wave(&wave[..wave.len() - 10], 44_100));
    }

    #[test]
    fn an_empty_and_short_slice_are_rejected() {
        assert!(!valid_wave(&[], 44_100));
        assert!(!valid_wave(&[0u8; 43], 44_100));
    }

    #[test]
    fn a_missing_riff_magic_is_rejected() {
        let mut wave = make_wave(44_100, 10);
        wave[0] = b'X';
        assert!(!valid_wave(&wave, 44_100));
    }

    #[test]
    fn a_missing_wave_marker_is_rejected() {
        let mut wave = make_wave(44_100, 10);
        wave[8] = b'X';
        assert!(!valid_wave(&wave, 44_100));
    }

    #[test]
    fn stereo_is_rejected() {
        let mut wave = make_wave(44_100, 10);
        // Channels live at bytes 22..24 of the fmt chunk.
        wave[22] = 2;
        wave[23] = 0;
        assert!(!valid_wave(&wave, 44_100));
    }

    #[test]
    fn a_wrong_bit_depth_is_rejected() {
        let mut wave = make_wave(44_100, 10);
        wave[34] = 8; // bits per sample
        wave[35] = 0;
        assert!(!valid_wave(&wave, 44_100));
    }

    #[test]
    fn a_non_pcm_format_is_rejected() {
        let mut wave = make_wave(44_100, 10);
        wave[20] = 3; // IEEE float, not PCM
        wave[21] = 0;
        assert!(!valid_wave(&wave, 44_100));
    }

    #[test]
    fn an_empty_data_chunk_is_rejected() {
        let mut wave = make_wave(44_100, 10);
        // Zero the data size and truncate the payload.
        wave[40..44].copy_from_slice(&0u32.to_le_bytes());
        wave.truncate(44);
        assert!(!valid_wave(&wave, 44_100));
    }

    #[test]
    fn an_odd_length_data_chunk_is_rejected() {
        // Every sample is two bytes, so an odd length means a truncated read.
        let mut wave = make_wave(44_100, 10);
        let last = wave.len() - 1;
        wave[40..44].copy_from_slice(&((last - 44) as u32).to_le_bytes());
        wave.truncate(last);
        assert!(!valid_wave(&wave, 44_100));
    }

    #[test]
    fn a_data_chunk_claiming_more_than_arrived_is_rejected() {
        let mut wave = make_wave(44_100, 10);
        // Claim a huge data size.
        wave[40..44].copy_from_slice(&1_000_000u32.to_le_bytes());
        assert!(!valid_wave(&wave, 44_100));
    }

    #[test]
    fn a_data_chunk_of_max_size_runs_to_eof() {
        // Some encoders write 0xffffffff and never seek back to finalise. That
        // is valid, and the payload is whatever arrived.
        let mut wave = make_wave(44_100, 10);
        wave[40..44].copy_from_slice(&0xffff_ffffu32.to_le_bytes());
        assert!(valid_wave(&wave, 44_100));
    }

    #[test]
    fn an_odd_sized_chunk_is_padded_to_a_word_boundary() {
        // Chunks are word-aligned. A fixture with an odd-sized chunk between
        // fmt and data must still be walked correctly.
        let mut wave = Vec::new();
        wave.extend_from_slice(b"RIFF");
        wave.extend_from_slice(&0u32.to_le_bytes()); // size, filled below
        wave.extend_from_slice(b"WAVE");
        wave.extend_from_slice(b"fmt ");
        wave.extend_from_slice(&16u32.to_le_bytes());
        wave.extend_from_slice(&1u16.to_le_bytes());
        wave.extend_from_slice(&1u16.to_le_bytes());
        wave.extend_from_slice(&44_100u32.to_le_bytes());
        wave.extend_from_slice(&88_200u32.to_le_bytes());
        wave.extend_from_slice(&2u16.to_le_bytes());
        wave.extend_from_slice(&16u16.to_le_bytes());
        // An odd-sized LIST chunk: 5 bytes of payload, then one pad byte.
        wave.extend_from_slice(b"LIST");
        wave.extend_from_slice(&5u32.to_le_bytes());
        wave.extend_from_slice(b"hello");
        wave.push(0);
        wave.extend_from_slice(b"data");
        wave.extend_from_slice(&4u32.to_le_bytes());
        wave.extend_from_slice(&[0u8, 0, 1, 0]);
        let riff = (wave.len() - 8) as u32;
        wave[4..8].copy_from_slice(&riff.to_le_bytes());
        assert!(valid_wave(&wave, 44_100));
    }

    #[test]
    fn each_error_carries_the_status_the_api_layer_needs() {
        assert_eq!(SpeechError::InvalidRequest("x".into()).status(), 400);
        assert_eq!(SpeechError::MissingKey("x".into()).status(), 401);
        assert_eq!(SpeechError::BadKey("x".into()).status(), 401);
        assert_eq!(SpeechError::NoCredit("x".into()).status(), 402);
        assert_eq!(SpeechError::RateLimited("x".into()).status(), 429);
        assert_eq!(SpeechError::InvalidResponse("x".into()).status(), 502);
        assert_eq!(SpeechError::Transport("x".into()).status(), 504);
    }

    #[test]
    fn only_a_bad_key_benches_the_credential() {
        assert!(SpeechError::BadKey("x".into()).benches_key());
        // A malformed request is the caller's fault; benching the key for it
        // would take a working engine offline.
        assert!(!SpeechError::InvalidRequest("x".into()).benches_key());
        assert!(!SpeechError::InvalidResponse("x".into()).benches_key());
    }

    #[test]
    fn a_malformed_request_is_identified_as_the_callers_fault() {
        assert!(SpeechError::InvalidRequest("x".into()).is_caller_fault());
        assert!(!SpeechError::BadKey("x".into()).is_caller_fault());
    }

    #[test]
    fn a_missing_key_is_not_the_same_as_a_bad_one() {
        // A missing key is a configuration problem, a bad key is a credential
        // problem. Both answer 401 but only one benches the key.
        assert!(!SpeechError::MissingKey("x".into()).benches_key());
        assert!(SpeechError::BadKey("x".into()).benches_key());
    }
}
