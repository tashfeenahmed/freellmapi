import { describe, it, expect, afterEach, vi } from 'vitest';
import { generateSetupCode } from '../../lib/setup-code.js';

// The boot log must tell the truth about who needs the code. In the official
// Docker image a browser on the host reaches the container from a bridge
// address, not loopback, so it needs the code too (routes/auth.ts gate).

const ORIGINAL_INSTALL_METHOD = process.env.FREELLMAPI_INSTALL_METHOD;

function captureLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  return { lines, restore: () => spy.mockRestore() };
}

afterEach(() => {
  if (ORIGINAL_INSTALL_METHOD === undefined) delete process.env.FREELLMAPI_INSTALL_METHOD;
  else process.env.FREELLMAPI_INSTALL_METHOD = ORIGINAL_INSTALL_METHOD;
});

describe('first-run setup code log', () => {
  it('keeps the greppable "First-run setup code: <code>" line', () => {
    delete process.env.FREELLMAPI_INSTALL_METHOD;
    const log = captureLog();
    try {
      const code = generateSetupCode();
      expect(log.lines).toContain('  First-run setup code: ' + code);
    } finally {
      log.restore();
    }
  });

  it('outside Docker, says a browser on this machine can skip the code', () => {
    delete process.env.FREELLMAPI_INSTALL_METHOD;
    const log = captureLog();
    try {
      generateSetupCode();
      const text = log.lines.join('\n');
      expect(text).toMatch(/browser on this machine can finish setup without it/);
      expect(text).not.toMatch(/docker compose logs/);
    } finally {
      log.restore();
    }
  });

  it('in the Docker image, says every browser needs the code and where to find it again', () => {
    process.env.FREELLMAPI_INSTALL_METHOD = 'docker';
    const log = captureLog();
    try {
      const code = generateSetupCode();
      const text = log.lines.join('\n');
      expect(log.lines).toContain('  First-run setup code: ' + code);
      expect(text).not.toMatch(/without it/);
      expect(text).toMatch(/even one on this machine/);
      expect(text).toMatch(/docker compose logs freellmapi/);
      expect(text).not.toMatch(/—/);
    } finally {
      log.restore();
    }
  });
});
