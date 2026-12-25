# Even Realities G2 Integration

**FreeLLMAPI integration for Even Realities G2 smart glasses**

![Even Realities G2](repo-assets/even-realities-g2.png)

## Overview

This example provides a lightweight client/plugin for [Even Realities G2](https://evenrealities.com/g2) smart glasses that connects directly to a user's local or LAN-accessible FreeLLMAPI `/v1` endpoint.

The Even Realities G2 is a heads-up display (576×288 monochrome green micro-LED per eye, 4-mic array, temple/R1 ring touchpads) that runs third-party apps as lightweight HTML/JS WebViews on the paired phone via Even Hub.

Since FreeLLMAPI already aggregates free-tier chat and audio endpoints behind a single local-first `/v1` OpenAI-compatible API with smart routing (auto:fast, auto:smart) and automatic failover, it is an ideal backend for a hands-free, privacy-focused AI assistant on the G2.

## Features

- **Settings UI**: Configure the FreeLLMAPI server URL (local LAN IP or Tailscale/tunnel URL) and unified API key
- **Routing strategy**: Select auto:fast (low latency) or auto:smart (balanced capability)
- **Voice Input**: Capture 16 kHz mono PCM audio from the G2's 4-mic array via `audioControl` in `@evenrealities/even_hub_sdk`
- **HUD Display**: Streamed/paginated plain-text responses formatted for 576×288 monochrome display
- **Gesture Support**: Swipe-up/swipe-down on temples or R1 ring to scroll through longer responses
- **Dashboard Widget**: Minimal Even Hub Widget showing FreeLLMAPI router health or daily quota headroom

## Prerequisites

- Even Realities G2 smart glasses with paired phone running Even Hub
- FreeLLMAPI server running (local or LAN-accessible)
- Unified FreeLLMAPI API key
- `@evenrealities/even_hub_sdk` package

## Installation

```bash
# Install the Even Hub SDK
npm install @evenrealities/even_hub_sdk

# Or using EvenHub CLI
npx evenhub-cli install
```

## Configuration

Create a configuration file `even-g2-config.json`:

```json
{
  "freeLLMAPI": {
    "serverUrl": "http://localhost:3001/v1",  // or LAN IP / Tailscale URL
    "apiKey": "freellmapi-your-unified-key"
  },
  "routing": "auto:fast",  // or "auto:smart"
  "transcription": {
    "endpoint": "local",  // or "phone-side-stt", "assemblyai", etc.
    "language": "en-US"
  },
  "display": {
    "theme": "monochrome-green",
    "lineWrap": 40,  // characters per line for 576px width
    "concisePrompt": true  // optional: shorter system prompt for glanceable answers
  },
  "gestures": {
    "swipeUp": "scroll-up",
    "swipeDown": "scroll-down",
    "longPressRing": "start-listening",
    "clickRing": "toggle-mic"
  }
}
```

## Usage

### Voice-to-Text Flow

1. User long-presses the temple/R1 ring to start audio capture
2. SDK captures 16 kHz mono PCM from the 4-mic array
3. Audio is sent to a transcription endpoint (phone-side STT or configured service)
4. The transcribed text is forwarded to `/v1/chat/completions`
5. Response is streamed back to the HUD

### HUD Display

Responses are formatted for the 576×288 display:

- Short line wraps (default: 40 characters)
- Markdown stripped to plain text
- Concise system prompt option for glanceable answers
- Streamed responses shown paragraph-by-paragraph

### Gesture Controls

- **Swipe up** (temples/R1 ring): Scroll up through long responses
- **Swipe down**: Scroll down
- **Long-press ring**: Start/stop voice input
- **Click ring**: Toggle microphone on/off

## Dashboard Widget (Optional)

A minimal Even Hub Widget showing:

- Current FreeLLMAPI router health status
- Daily quota headroom
- Model routing statistics

## Development

This example lives in `examples/even-realities-g2/` and can be tested using the Even Hub simulator:

```bash
# Start the Even Hub simulator
npx evenhub-simulator

# Then run the example
npm run dev
```

## References

- [Even Hub SDK](https://www.npmjs.com/package/@evenrealities/even_hub_sdk): npm package for G2 integration
- [EvenHub Simulator](https://www.npmjs.com/package/@evenrealities/evenhub-simulator): Full development and testing without physical glasses
- [Even Hub Docs](https://hub.evenrealities.com/docs/get-started/overview): Official documentation
- [FreeLLMAPI API Docs](https://freellmapi.co/docs): API reference for /v1 endpoints