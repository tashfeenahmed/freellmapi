// Electron wiring for the GPU-process recovery state machines: Windows
// LPAC/ACL (gpu-recovery.ts, #1759) and Linux no-fallback GPU crashes
// (gpu-recovery-linux.ts, #2360).
import { execFile } from 'node:child_process';
import path from 'node:path';
import { app } from 'electron';
import { loadConfig, saveConfig } from './config.js';
import {
  GPU_SANDBOX_CRASH_EXIT_CODE,
  aclGrantArgs,
  currentState,
  isGpuCrash,
  launchFlags,
  nextStepAfterCrash,
  type ChildProcessGone,
  type GpuRecoveryState,
  type GpuRecoveryStep,
} from './gpu-recovery.js';
import { isLinuxGpuCrash, linuxLaunchFlags, nextLinuxStepAfterCrash } from './gpu-recovery-linux.js';

// A GPU crash with another exit code may be a one-off that Chromium recovers
// from by itself, so only a burst of them at startup triggers a relaunch.
const STARTUP_WINDOW_MS = 60_000;
const CRASHES_BEFORE_RELAUNCH = 3;

function persistStep(step: GpuRecoveryStep): void {
  saveConfig({ ...loadConfig(), gpuRecovery: { version: app.getVersion(), step } });
}

/** Relaunches on the next `details` that looks like a GPU crash per `next`, up to the step it returns. */
function watchForGpuCrashes(
  state: GpuRecoveryState | null,
  isCrash: (details: ChildProcessGone) => boolean,
  next: (state: GpuRecoveryState | null) => GpuRecoveryStep | null,
  isSandboxCrash: (details: ChildProcessGone) => boolean,
): void {
  const startedAt = Date.now();
  let crashes = 0;
  let handled = false;
  app.on('child-process-gone', (_event, details) => {
    if (handled || !isCrash(details)) return;
    crashes += 1;
    const burst = Date.now() - startedAt < STARTUP_WINDOW_MS && crashes >= CRASHES_BEFORE_RELAUNCH;
    if (!isSandboxCrash(details) && !burst) return;

    const nextStep = next(state);
    console.warn(
      `[gpu] GPU process gone (reason=${details.reason}, exit_code=${details.exitCode}); ` +
        (nextStep ? `relaunching with recovery step "${nextStep}"` : 'no recovery step left'),
    );
    if (!nextStep) return;
    handled = true;
    persistStep(nextStep);
    app.relaunch();
    app.exit(0);
  });
}

function installWindowsGpuRecovery(state: GpuRecoveryState | null): void {
  const flags = launchFlags('win32', state);

  if (flags.disableGpuSandbox) {
    app.commandLine.appendSwitch('disable-gpu-sandbox');
    console.log(`[gpu] recovery step "${state?.step}": GPU sandbox disabled for this run`);
  }
  if (flags.disableHardwareAcceleration) {
    app.disableHardwareAcceleration();
    console.log('[gpu] recovery step "no-gpu": hardware acceleration disabled for this run');
  }

  if (flags.repairAcl && app.isPackaged) {
    const dir = path.dirname(process.execPath);
    app.whenReady().then(() => {
      execFile('icacls', aclGrantArgs(dir), { windowsHide: true, timeout: 120_000 }, (err, _out, stderr) => {
        if (err) {
          console.warn(`[gpu] could not grant the GPU sandbox read access to ${dir}:`, stderr || err.message);
          persistStep('no-sandbox');
          return;
        }
        console.log(`[gpu] granted the GPU sandbox read access to ${dir}; the next launch runs sandboxed`);
        persistStep('repaired');
      });
    });
  }

  watchForGpuCrashes(
    state,
    (details) => isGpuCrash('win32', details),
    nextStepAfterCrash,
    (details) => details.exitCode === GPU_SANDBOX_CRASH_EXIT_CODE,
  );
}

function installLinuxGpuRecovery(state: GpuRecoveryState | null): void {
  const flags = linuxLaunchFlags(state);

  if (flags.disableGpuSandbox) {
    app.commandLine.appendSwitch('disable-gpu-sandbox');
    console.log(`[gpu] recovery step "${state?.step}": GPU sandbox disabled for this run`);
  }
  if (flags.disableHardwareAcceleration) {
    app.disableHardwareAcceleration();
    console.log('[gpu] recovery step "no-gpu": hardware acceleration disabled for this run');
  }

  // Unlike Windows (a burst the app can outlast while still starting up),
  // "GPU process isn't usable. Goodbye." is the *main* process aborting after
  // a handful of launch failures a few milliseconds apart — there is no
  // window to have shown yet either way, so treat the very first one as
  // reason enough to relaunch with the next fallback instead of waiting for a
  // burst that may never finish reporting before Chromium gives up.
  watchForGpuCrashes(state, isLinuxGpuCrash, nextLinuxStepAfterCrash, () => true);
}

/** Call once, before app 'ready'. A no-op on macOS. */
export function installGpuRecovery(): void {
  if (process.platform !== 'win32' && process.platform !== 'linux') return;

  const version = app.getVersion();
  const state = currentState(loadConfig().gpuRecovery, version);

  if (process.platform === 'win32') installWindowsGpuRecovery(state);
  else installLinuxGpuRecovery(state);
}
