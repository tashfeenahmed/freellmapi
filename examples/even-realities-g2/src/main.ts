// Even Realities G2 Integration - Main Entry Point
// Connects FreeLLMAPI to Even Realities G2 smart glasses via Even Hub SDK

import { createEvenHubClient } from '@evenrealities/even_hub_sdk';
import { createFreeLLMAPIClient } from './freeLLMAPIClient';

/**
 * Configuration interface for the Even Realities G2 integration
 */
export interface EvenG2Config {
  freeLLMAPI: {
    serverUrl: string;
    apiKey: string;
  };
  routing?: 'auto:fast' | 'auto:smart';
  transcription?: {
    endpoint: 'local' | 'phone-side-stt' | 'assemblyai' | 'deepgram';
    language?: string;
  };
  display?: {
    lineWrap?: number; // characters per line for 576px width
    concisePrompt?: boolean;
  };
  gestures?: {
    swipeUp?: 'scroll-up' | 'next-response';
    swipeDown?: 'scroll-down' | 'prev-response';
    longPressRing?: 'start-listening' | 'toggle-mic';
    clickRing?: 'toggle-mic' | 'submit';
  };
}

/**
 * EvenG2 Client - Main class for G2 integration
 */
export class EvenG2Client {
  private config: EvenG2Config;
  private evenHub: ReturnType<typeof createEvenHubClient>;
  private freeLLMAPI: ReturnType<typeof createFreeLLMAPIClient>;
  private isListening: boolean = false;
  private recognition: SpeechRecognition | null = null;

  constructor(config: EvenG2Config) {
    this.config = config;
    this.evenHub = createEvenHubClient();
    this.freeLLMAPI = createFreeLLMAPIClient(config.freeLLMAPI.serverUrl, config.freeLLMAPI.apiKey);
  }

  /**
   * Initialize the G2 client and set up event listeners
   */
  async initialize(): Promise<void> {
    // Set up gesture handlers
    this.setupGestureHandlers();

    // Initialize speech recognition for voice input
    this.initializeSpeechRecognition();

    console.log('Even Realities G2 client initialized');
  }

  /**
   * Set up temple/R1 ring gesture handlers
   */
  private setupGestureHandlers(): void {
    // Long-press ring to start/stop listening
    this.evenHub.on('ring-longpress', async () => {
      if (!this.isListening) {
        await this.startListening();
      } else {
        await this.stopListening();
      }
    });

    // Click ring to toggle microphone
    this.evenHub.on('ring-click', async () => {
      await this.toggleMic();
    });

    // Swipe up/down for scrolling
    this.evenHub.on('swipe-up', () => {
      this.scrollResponse('up');
    });

    this.evenHub.on('swipe-down', () => {
      this.scrollResponse('down');
    });
  }

  /**
   * Initialize speech recognition for audio capture from G2 mics
   */
  private initializeSpeechRecognition(): void {
    // Use the Web Speech API for browser-based recognition
    // In production, this would use the G2's 4-mic array via audioControl
    this.recognition = new (window.SpeechRecognition || window.webkitSpeechRecognition)();
    this.recognition.continuous = true;
    this.recognition.interimResults = false;
    this.recognition.lang = this.config.transcription?.language || 'en-US';

    this.recognition.onresult = (event) => {
      const transcript = event.results[event.results.length - 1][0].transcript;
      this.processTranscript(transcript);
    };

    this.recognition.onerror = (event) => {
      console.error('Speech recognition error:', event.error);
    };
  }

  /**
   * Start listening for voice input
   */
  private async startListening(): Promise<void> {
    if (this.isListening) return;

    try {
      // Capture 16 kHz mono PCM from G2's 4-mic array via audioControl
      const audioStream = await this.evenHub.audioControl.startCapture({
        sampleRate: 16000,
        channels: 1,
        format: 's16le',
        deviceId: 'default' // G2 default microphone
      });

      this.isListening = true;
      console.log('Started audio capture from G2 microphones');

      // Process audio stream - send to transcription endpoint
      this.processAudioStream(audioStream);
    } catch (error) {
      console.error('Failed to start audio capture:', error);
      this.isListening = false;
    }
  }

  /**
   * Process incoming audio stream and send to transcription
   */
  private processAudioStream(stream: any): void {
    // In a real implementation, we would:
    // 1. Chunk the PCM audio
    // 2. Send to configured transcription endpoint
    // 3. Forward transcribed text to /v1/chat/completions

    // For now, simulate with Web Speech API fallback
    if (this.recognition) {
      this.recognition.start();
    }
  }

  /**
   * Stop listening for voice input
   */
  private async stopListening(): Promise<void> {
    this.isListening = false;

    // Stop audio capture via Even Hub SDK
    await this.evenHub.audioControl.stopCapture();

    if (this.recognition) {
      this.recognition.stop();
    }

    console.log('Stopped audio capture');
  }

  /**
   * Toggle microphone on/off
   */
  private async toggleMic(): Promise<void> {
    if (this.isListening) {
      await this.stopListening();
    } else {
      await this.startListening();
    }
  }

  /**
   * Process transcribed text and send to FreeLLMAPI
   */
  private async processTranscript(transcript: string): Promise<void> {
    if (!transcript.trim()) return;

    try {
      // Send to FreeLLMAPI /v1/chat/completions
      const response = await this.freeLLMAPI.chat.completions.create({
        model: this.config.routing || 'auto:fast',
        messages: [
          {
            role: 'system',
            content: this.config.display?.concisePrompt
              ? 'You are a helpful AI assistant for Even Realities G2 smart glasses. Provide concise, glanceable answers formatted for a 576×288 monochrome display. Keep responses short and scannable.'
              : 'You are a helpful AI assistant.'
          },
          { role: 'user', content: transcript }
        ]
      });

      // Stream response back to HUD
      this.displayResponse(response.choices[0].message.content || '');
    } catch (error) {
      console.error('Error sending to FreeLLMAPI:', error);
      this.displayResponse('Error: ' + (error instanceof Error ? error.message : 'Unknown error'));
    }
  }

  /**
   * Display response on HUD optimized for 576×288 monochrome display
   */
  private displayResponse(text: string): void {
    // Format for 576×288 display:
    // - Strip markdown
    // - Wrap at specified line length (default: 40 chars)
    // - Use concise system prompt if enabled

    const lineWrap = this.config.display?.lineWrap || 40;
    const plainText = this.stripMarkdown(text);
    const wrapped = this.wrapText(plainText, lineWrap);

    // Simulate HUD display - in production this would render to the G2 WebView
    console.log('=== G2 HUD DISPLAY ===');
    console.log(wrapped);
    console.log('=====================');
  }

  /**
   * Strip markdown from text
   */
  private stripMarkdown(text: string): string {
    return text
      .replace(/\\*\*([^*]*)\\*\\*/g, '$1')  // bold
      .replace(/\\*([^*]*)\\*/g, '$1')  // italic
      .replace(/\\`([^`]*)\\`/g, '$1')  // code inline
      .replace(/\\n\\n/g, '\\n')  // double newlines
      .replace(/\\n/g, ' ');  // single newlines
  }

  /**
   * Wrap text to specified line length
   */
  private wrapText(text: string, lineWrap: number): string {
    const words = text.split(' ');
    const lines: string[] = [];
    let currentLine = '';

    for (const word of words) {
      if (currentLine.length + word.length + 1 > lineWrap) {
        lines.push(currentLine);
        currentLine = word;
      } else {
        if (currentLine) currentLine += ' ';
        currentLine += word;
      }
    }

    if (currentLine) lines.push(currentLine);

    return lines.join('\\n');
  }

  /**
   * Scroll response up or down
   */
  private scrollResponse(direction: 'up' | 'down'): void {
    // In a real implementation, this would scroll the HUD content
    // For now, log the action
    console.log(`Scroll ${direction} through G2 response`);
  }
}

/**
 * Create a FreeLLMAPI client instance
 */
function createFreeLLMAPIClient(serverUrl: string, apiKey: string) {
  // This would use the FreeLLMAPI OpenAI-compatible client
  // For now, we use the native fetch approach
  return {
    async chat(completions: any) {
      const response = await fetch(`${serverUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(completions)
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`FreeLLMAPI error: ${response.status} - ${errorText}`);
      }

      return response.json();
    }
  };
}

/**
 * Example usage
 */
(async () => {
  // Configuration - in production, this would come from user settings
  const config: EvenG2Config = {
    freeLLMAPI: {
      serverUrl: 'http://localhost:3001/v1',
      apiKey: 'freellmapi-your-unified-key'
    },
    routing: 'auto:fast',
    transcription: {
      endpoint: 'local',
      language: 'en-US'
    },
    display: {
      lineWrap: 40,
      concisePrompt: true
    },
    gestures: {
      swipeUp: 'scroll-up',
      swipeDown: 'scroll-down',
      longPressRing: 'start-listening',
      clickRing: 'toggle-mic'
    }
  };

  const client = new EvenG2Client(config);

  try {
    await client.initialize();

    // Example: Process a test transcript
    console.log('Testing transcript processing...');
    await client.processTranscript('What is the weather today?');
  } catch (error) {
    console.error('Failed to initialize Even G2 client:', error);
  }
})();