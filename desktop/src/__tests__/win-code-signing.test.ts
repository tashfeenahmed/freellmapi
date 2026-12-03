import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs build script, no types
import sign, { applySignedInnerFiles, collectSignableFile, injectSignedFile, isSetupInstaller, isUninstaller } from '../../scripts/win-sign-hook.mjs';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { createYargs, configureBuildCommand, normalizeOptions } = require('electron-builder/out/builder.js');
const { validateConfiguration, doMergeConfigs } = require('app-builder-lib/out/util/config/config.js');

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '../..');
const repoRoot = resolve(here, '../../..');
const ebConfig = yaml.load(readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8')) as Record<string, any>;
const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as Record<string, any>;

type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; shell?: string; with?: Record<string, unknown> };
const workflow = yaml.load(readFileSync(join(repoRoot, '.github/workflows/desktop-release.yml'), 'utf8')) as {
  jobs: {
    build: { steps: Step[] };
    publish: { needs: string[]; steps: Step[] };
  };
};

describe('Windows electron-builder metadata and config', () => {
  it('sets PE metadata fields without hardcoding publisherName for unsigned builds', () => {
    expect(ebConfig.productName).toBe('FreeLLMAPI');
    expect(ebConfig.copyright).toMatch(/Copyright/);
    expect(pkg.author?.name).toBe('Tash Ahmed');
    expect(pkg.description).toMatch(/^[\x20-\x7E]+$/);
    expect(ebConfig.win.requestedExecutionLevel).toBe('asInvoker');
    expect(ebConfig.win.signAndEditExecutable).toBe(true);
    expect(ebConfig.win.signtoolOptions?.signingHashAlgorithms).toEqual(['sha256']);
    expect(ebConfig.nsis.unicode).toBe(true);
    // Unsigned builds must not embed publisherName in app-update.yml, or unsigned -> unsigned updates fail.
    expect(ebConfig.win.publisherName).toBeUndefined();
    expect(ebConfig.win.signtoolOptions?.publisherName).toBeUndefined();
    expect(ebConfig.win.signtoolOptions?.sign).toBeUndefined();
  });

  it('passes electron-builder schema validation for both unsigned and SignPath-signed overrides', async () => {
    await expect(validateConfiguration(ebConfig, () => {})).resolves.toBeUndefined();

    const parsed = configureBuildCommand(createYargs()).parse([
      '--win',
      '--x64',
      '-c.win.signtoolOptions.sign=./scripts/win-sign-hook.mjs',
      '-c.win.signtoolOptions.publisherName=SignPath Foundation',
    ]);
    const normalized = normalizeOptions(parsed);
    const merged = doMergeConfigs([ebConfig, normalized.config]);

    await expect(validateConfiguration(merged, () => {})).resolves.toBeUndefined();
    expect(merged.win.signtoolOptions).toEqual({
      signingHashAlgorithms: ['sha256'],
      sign: './scripts/win-sign-hook.mjs',
      publisherName: 'SignPath Foundation',
    });
  });
});

describe('win-sign-hook.mjs two-pass SignPath signing', () => {
  it('classifies NSIS setup installers and uninstallers accurately', () => {
    expect(isSetupInstaller('C:\\dist\\FreeLLMAPI-Setup-0.16.57.exe')).toBe(true);
    expect(isSetupInstaller('/tmp/FreeLLMAPI.exe')).toBe(false);
    expect(isUninstaller('C:\\dist\\__uninstaller-nsis-freellmapi-desktop.exe')).toBe(true);
    expect(isUninstaller('C:\\dist\\FreeLLMAPI.exe')).toBe(false);
  });

  it('stages app + uninstaller in Pass 1, applies signed app, and injects signed uninstaller in Pass 2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'win-sign-hook-test-'));
    try {
      const unpackedDir = join(dir, 'win-unpacked');
      const stageDir = join(dir, 'stage');
      const signedDir = join(dir, 'signed');
      mkdirSync(unpackedDir, { recursive: true });
      mkdirSync(signedDir, { recursive: true });

      const appExe = join(unpackedDir, 'FreeLLMAPI.exe');
      const uninstExe = join(dir, '__uninstaller-nsis-freellmapi-desktop.exe');
      const setupExe = join(dir, 'FreeLLMAPI-Setup-0.16.57.exe');
      writeFileSync(appExe, 'unsigned-app');
      writeFileSync(uninstExe, 'unsigned-uninstaller');
      writeFileSync(setupExe, 'unsigned-setup');

      // Pass 1: collect mode
      const collectEnv = { WIN_SIGN_MODE: 'collect', WIN_SIGN_STAGE_DIR: stageDir };
      await sign({ path: appExe, isNest: false }, collectEnv);
      await sign({ path: appExe, isNest: true }, collectEnv); // ignored nested dual-sign call
      await sign({ path: uninstExe, isNest: false }, collectEnv);
      await sign({ path: setupExe, isNest: false }, collectEnv);

      expect(readFileSync(join(stageDir, 'FreeLLMAPI.exe'), 'utf8')).toBe('unsigned-app');
      expect(readFileSync(join(stageDir, '__uninstaller-nsis-freellmapi-desktop.exe'), 'utf8')).toBe('unsigned-uninstaller');
      expect(() => readFileSync(join(stageDir, 'FreeLLMAPI-Setup-0.16.57.exe'))).toThrow();

      // Simulate SignPath returning signed copies
      writeFileSync(join(signedDir, 'FreeLLMAPI.exe'), 'signed-app');
      writeFileSync(join(signedDir, '__uninstaller-nsis-freellmapi-desktop.exe'), 'signed-uninstaller');

      // Between passes: copy signed inner app back into win-unpacked
      const applied = applySignedInnerFiles(signedDir, stageDir);
      expect(applied).toEqual([resolve(appExe)]);
      expect(readFileSync(appExe, 'utf8')).toBe('signed-app');

      // Pass 2: inject mode replaces freshly generated uninstaller, defers setup exe
      writeFileSync(uninstExe, 'regenerated-unsigned-uninstaller');
      const injectEnv = { WIN_SIGN_MODE: 'inject', WIN_SIGN_SIGNED_DIR: signedDir };
      await sign({ path: uninstExe, isNest: false }, injectEnv);
      await sign({ path: setupExe, isNest: false }, injectEnv);

      expect(readFileSync(uninstExe, 'utf8')).toBe('signed-uninstaller');
      expect(readFileSync(setupExe, 'utf8')).toBe('unsigned-setup');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails loudly when SignPath output is missing a staged binary or mode is invalid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'win-sign-hook-err-'));
    try {
      const stageDir = join(dir, 'stage');
      const signedDir = join(dir, 'signed');
      mkdirSync(signedDir, { recursive: true });
      const appExe = join(dir, 'FreeLLMAPI.exe');
      const uninstExe = join(dir, '__uninstaller-nsis-freellmapi-desktop.exe');
      writeFileSync(appExe, 'app');
      writeFileSync(uninstExe, 'uninst');

      collectSignableFile(appExe, stageDir);
      collectSignableFile(uninstExe, stageDir);
      writeFileSync(join(signedDir, 'FreeLLMAPI.exe'), 'signed-app');
      // Missing signed uninstaller
      expect(() => applySignedInnerFiles(signedDir, stageDir)).toThrow(/missing __uninstaller-nsis-freellmapi-desktop\.exe/i);
      expect(() => injectSignedFile(uninstExe, signedDir)).toThrow(/no signed replacement/i);
      await expect(sign({ path: appExe }, {})).rejects.toThrow(/unsupported WIN_SIGN_MODE/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('desktop-release.yml Windows signing workflow', () => {
  const buildSteps = workflow.jobs.build.steps;
  const winCreds = buildSteps.find((s) => s.id === 'wincreds')!;
  const signSteps = buildSteps.filter((s) => s.uses?.startsWith('signpath/github-action-submit-signing-request@'));

  it('wires optional SignPath signing, verification, and checksum publishing cleanly', () => {
    expect(winCreds).toBeDefined();
    expect(winCreds.if).toBe("runner.os == 'Windows' && startsWith(github.ref, 'refs/tags/')");

    // Two SignPath signing submissions (inner app + uninstaller, then NSIS setup), both pinned to a 40-char SHA.
    expect(signSteps).toHaveLength(2);
    for (const step of signSteps) {
      expect(step.if).toBe("steps.wincreds.outputs.signed == 'true'");
      expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }

    const smokeIdx = buildSteps.findIndex((s) => s.name === 'Smoke-test Windows GPU sandbox recovery');
    const verifyIdx = buildSteps.findIndex((s) => s.name === 'Verify Windows code signatures');
    expect(verifyIdx).toBeGreaterThan(smokeIdx);
    expect(buildSteps[verifyIdx].if).toBe("steps.wincreds.outputs.signed == 'true'");
    expect(buildSteps[verifyIdx].run).toContain('verify-win-signatures.ps1');

    // Verify script checks signtool verify /pa /v, Get-AuthenticodeSignature, and app-update.yml publisherName.
    const verifyScript = readFileSync(join(desktopRoot, 'scripts/verify-win-signatures.ps1'), 'utf8');
    expect(verifyScript).toContain('verify /pa /v');
    expect(verifyScript).toContain('Get-AuthenticodeSignature');
    expect(verifyScript).toContain('Uninstall FreeLLMAPI.exe');
    expect(verifyScript).toContain('publisherName:');

    // Microsoft Store MSIX build stays clean (never --prepackaged with a non-Store signature).
    const msixStep = buildSteps.find((s) => s.name === 'Package Microsoft Store MSIX')!;
    expect(msixStep.run).not.toContain('--prepackaged');

    // Publish job attaches SHA256SUMS.txt and updates release notes while keeping existing job dependencies.
    expect(workflow.jobs.publish.needs).toEqual(['build', 'macos-release']);
    const checksumStep = workflow.jobs.publish.steps.find((s) => s.name === 'Attach SHA-256 checksums and update release notes')!;
    expect(checksumStep.run).toContain('release-checksums.mjs');
    expect(checksumStep.run).toContain('SHA256SUMS.txt');
  });

  describe.skipIf(process.platform === 'win32')('Validate Windows signing credentials shell behavior', () => {
    function runWinCreds(envOverrides: Record<string, string>) {
      const dir = mkdtempSync(join(tmpdir(), 'wincreds-test-'));
      const outFile = join(dir, 'github-output');
      writeFileSync(outFile, '');
      try {
        const res = spawnSync('bash', ['-c', winCreds.run!], {
          env: {
            PATH: process.env.PATH ?? '',
            GITHUB_OUTPUT: outFile,
            ...envOverrides,
          },
          encoding: 'utf8',
          timeout: 5000,
        });
        if (res.error) throw res.error;
        return {
          status: res.status,
          stdout: res.stdout,
          output: readFileSync(outFile, 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('warns and falls back to unsigned when SIGNPATH_API_TOKEN is absent', () => {
      const res = runWinCreds({ SIGNPATH_API_TOKEN: '', SIGNPATH_ORGANIZATION_ID: '' });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('::warning::');
      expect(res.output).toContain('signed=false');
    });

    it('fails fast when SIGNPATH_API_TOKEN is set without SIGNPATH_ORGANIZATION_ID', () => {
      const res = runWinCreds({ SIGNPATH_API_TOKEN: 'dummy-token', SIGNPATH_ORGANIZATION_ID: '' });
      expect(res.status).toBe(1);
      expect(res.stdout).toContain('::error::');
    });

    it('enables signing when both SIGNPATH_API_TOKEN and SIGNPATH_ORGANIZATION_ID are set', () => {
      const res = runWinCreds({ SIGNPATH_API_TOKEN: 'dummy-token', SIGNPATH_ORGANIZATION_ID: 'org-guid' });
      expect(res.status).toBe(0);
      expect(res.output).toContain('signed=true');
    });
  });
});
