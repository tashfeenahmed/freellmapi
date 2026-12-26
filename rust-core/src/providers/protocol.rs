//! Wire protocols.
//!
//! A provider's *protocol* is what determines which requests it can actually
//! serve. Capabilities are derived from the protocol rather than declared per
//! provider, so a search endpoint cannot end up advertising chat support just
//! because someone wrote `chat: true` in a registry entry.

use crate::domain::ProviderCapabilities;

/// The wire format a provider speaks.
///
/// The variants that end in a request shape (`OpenAiChatCompletions`,
/// `AnthropicMessages`, `CohereChat`, `GoogleGenerateContent`) are chat
/// protocols. The rest are single-purpose APIs that happen to live in the same
/// provider directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Protocol {
    /// `POST /chat/completions`, OpenAI's wire format.
    OpenAiChatCompletions,
    /// `POST /v1/messages`, Anthropic's native format.
    AnthropicMessages,
    /// `POST /v1/chat`, Cohere's native format.
    CohereChat,
    /// `POST /v1beta/models/{model}:generateContent`, Google's native format.
    GoogleGenerateContent,
    /// Cloudflare Workers AI's OpenAI-compatible surface.
    WorkersAi,
    /// ModelScope's OpenAI-compatible surface.
    ModelScope,
    /// AIHorde's asynchronous job API.
    AIHorde,
    /// Hugging Face Spaces.
    HFSpaces,
    /// Apify actor runs.
    Apify,
    /// Puter's driver-call gateway.
    Puter,
    /// Pinecone embeddings, indexes and reranking.
    Pinecone,
    /// Jamai's knowledge-table API.
    Jamai,
    /// Image understanding.
    Vision,
    /// Audio, image and video generation.
    Media,
    /// Text to speech and speech to text.
    Speech,
    /// Web search and crawling.
    Search,
    /// A decision endpoint that returns a choice rather than a completion.
    DecisionOnly,
    /// Not yet classified. Deliberately not assumed to be anything.
    Unknown,
}

impl Protocol {
    /// A stable identifier, for logs and the migration inventory.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenAiChatCompletions => "openai-chat-completions",
            Self::AnthropicMessages => "anthropic-messages",
            Self::CohereChat => "cohere-chat",
            Self::GoogleGenerateContent => "google-generate-content",
            Self::WorkersAi => "cloudflare-workers-ai",
            Self::ModelScope => "modelscope",
            Self::AIHorde => "aihorde",
            Self::HFSpaces => "hf-spaces",
            Self::Apify => "apify",
            Self::Puter => "puter",
            Self::Pinecone => "pinecone",
            Self::Jamai => "jamai",
            Self::Vision => "vision",
            Self::Media => "media",
            Self::Speech => "speech",
            Self::Search => "search",
            Self::DecisionOnly => "decision-only",
            Self::Unknown => "unknown",
        }
    }

    /// Whether this protocol serves chat completions at all.
    pub fn is_chat(self) -> bool {
        matches!(
            self,
            Self::OpenAiChatCompletions
                | Self::AnthropicMessages
                | Self::CohereChat
                | Self::GoogleGenerateContent
                | Self::WorkersAi
                | Self::ModelScope
                | Self::AIHorde
                | Self::HFSpaces
                | Self::Apify
                | Self::Puter
                | Self::Jamai
                | Self::DecisionOnly
        )
    }

    /// Whether the Rust core has an adapter for this protocol.
    ///
    /// This is the single source of truth for "migrated": a provider whose
    /// protocol has no adapter is not migrated, however complete its registry
    /// entry looks.
    pub fn has_adapter(self) -> bool {
        matches!(self, Self::OpenAiChatCompletions)
    }

    /// The Rust expression that builds this protocol's capabilities.
    ///
    /// The catalog generator emits this, so a spec's declared capabilities are
    /// derived from its protocol rather than hand-written per provider. Without
    /// it the generator would emit a constant and the two would drift.
    pub fn capabilities_literal(self) -> &'static str {
        match self {
            Self::None | Self::Unknown | Self::Search | Self::DecisionOnly => {
                "ProviderCapabilities::none()"
            }
            Self::Media => {
                "ProviderCapabilities { media: true, ..ProviderCapabilities::none() }"
            }
            Self::Vision => {
                "ProviderCapabilities { vision: true, ..ProviderCapabilities::none() }"
            }
            Self::Pinecone => {
                "ProviderCapabilities { embeddings: true, ..ProviderCapabilities::none() }"
            }
            // Speech has no adapter yet: chat is claimed because the wire
            // format is conversational, but nothing can serve it today.
            Self::Speech => {
                "ProviderCapabilities { chat: true, ..ProviderCapabilities::none() }"
            }
            Self::OpenAiChatCompletions => "ProviderCapabilities::openai_compatible()",
            // The remaining protocols are chat surfaces with the key-management
            // flags the router depends on.
            _ => "ProviderCapabilities { chat: true, key_validation: true, key_polling: true, ..ProviderCapabilities::none() }",
        }
    }

    /// The capabilities a provider speaking this protocol can genuinely offer.
    ///
    /// Derived, not declared. A provider that cannot stream is not given
    /// `streaming: true` because the protocol does not stream.
    pub fn capabilities(self) -> ProviderCapabilities {
        let mut caps = ProviderCapabilities::none();

        if !self.is_chat() {
            return caps;
        }

        caps.chat = true;
        caps.key_validation = true;
        caps.key_polling = true;

        // Only the protocols that define an SSE stream can stream.
        caps.streaming = matches!(
            self,
            Self::OpenAiChatCompletions
                | Self::AnthropicMessages
                | Self::CohereChat
                | Self::GoogleGenerateContent
                | Self::WorkersAi
        );

        // Tool calling is a chat-protocol extension; the OpenAI-compatible
        // surface is the one the Rust adapter implements.
        caps.tools = matches!(
            self,
            Self::OpenAiChatCompletions | Self::AnthropicMessages | Self::GoogleGenerateContent
        );

        caps.embeddings = matches!(self, Self::Pinecone);
        // Vision is deliberately not claimed for OpenAI-compatible endpoints:
        // whether a request can carry images depends on the model, not the
        // provider, so the adapter decides that per request instead.
        caps.vision = matches!(self, Self::Vision);
        caps.media = matches!(self, Self::Media);
        caps.quota_probe = matches!(self, Self::OpenAiChatCompletions);

        caps
    }
}

impl std::fmt::Display for Protocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}
