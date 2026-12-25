// FreeLLMAPI Client for Even Realities G2 Integration
// Provides OpenAI-compatible chat completions endpoint

/**
 * Create a FreeLLMAPI client that connects to a local or LAN-accessible server
 *
 * @param serverUrl - The FreeLLMAPI server base URL (e.g., http://localhost:3001/v1)
 * @param apiKey - The unified FreeLLMAPI API key
 * @returns Client object with chat completions method
 */
export function createFreeLLMAPIClient(serverUrl: string, apiKey: string) {
  /**
   * Send a chat completion request to FreeLLMAPI
   *
   * @param messages - Chat messages in OpenAI format
   * @param options - Optional completion parameters (model, temperature, etc.)
   * @returns Promise resolving to the completion response
   */
  async function chatCompletion(
    messages: Array<{ role: string; content: string }>,
    options: {
      model?: string;
      temperature?: number;
      max_tokens?: number;
      stream?: boolean;
    } = {}
  ): Promise<any> {
    const {
      model = options.routing || 'auto:fast',
      temperature = 0.7,
      max_tokens = 1000,
      stream = false
    } = options;

    const requestBody: any = {
      model,
      messages,
      temperature,
      max_tokens,
      stream
    };

    const response = await fetch(`${serverUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'application/json'
      },
      body: JSON.stringify(requestBody),
      // Note: for streaming, we would use a different approach with readable streams
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`FreeLLMAPI error ${response.status}: ${errorText}`);
    }

    return response.json();
  }

  /**
   * Stream chat completions from FreeLLMAPI
   *
   * @param messages - Chat messages in OpenAI format
   * @param options - Completion options
   * @returns Async generator yielding response chunks
   */
  async function* streamCompletion(
    messages: Array<{ role: string; content: string }>,
    options: {
      model?: string;
      temperature?: number;
      max_tokens?: number;
    } = {}
  ): AsyncGenerator<any> {
    const {
      model = options.routing || 'auto:fast',
      temperature = 0.7,
      max_tokens = 1000
    } = options;

    const requestBody: any = {
      model,
      messages,
      temperature,
      max_tokens,
      stream: true
    };

    const response = await fetch(`${serverUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'application/json'
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`FreeLLMAPI stream error ${response.status}: ${errorText}`);
    }

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      // NDJSON streaming - each line is a separate JSON object
      const chunks = decoder.decode(value);
      const lines = chunks.split('\n').filter(line => line.trim());

      for (const line of lines) {
        try {
          const chunk = JSON.parse(line);
          if (chunk.choices?.[0]?.delta?.content) {
            yield chunk;
          }
        } catch (e) {
          // Skip malformed lines
        }
      }
    }
  }

  return {
    chatCompletion,
    streamCompletion
  };
}
