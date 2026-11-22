import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { initDb, getUnifiedApiKey } from '../../db/index.js';
import { gatewayConfig } from '../../services/agent-runtime.js';

const saved = { HOST: process.env.HOST, PORT: process.env.PORT };

function withEnv(host: string | undefined, port = '4123') {
  if (host === undefined) delete process.env.HOST;
  else process.env.HOST = host;
  process.env.PORT = port;
  return gatewayConfig();
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('gatewayConfig', () => {
  it('calls the local IPv4 loopback when the server listens on a wildcard', () => {
    for (const host of [undefined, '', '0.0.0.0', '::', '[::]']) {
      expect(withEnv(host).gatewayUrl).toBe('http://127.0.0.1:4123/v1');
    }
  });

  it('calls a concrete configured address, bracketing IPv6', () => {
    expect(withEnv('::1').gatewayUrl).toBe('http://[::1]:4123/v1');
    expect(withEnv('192.168.1.20', '3001').gatewayUrl).toBe('http://192.168.1.20:3001/v1');
    expect(withEnv('127.0.0.1').gatewayUrl).toBe('http://127.0.0.1:4123/v1');
  });

  it('uses the unified API key', () => {
    expect(withEnv(undefined).apiKey).toBe(getUnifiedApiKey());
    expect(getUnifiedApiKey()).toMatch(/\S/);
  });
});
