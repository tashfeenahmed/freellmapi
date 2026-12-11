// Linux GPU-process recovery.
//
// On some Linux hosts (containers, VMs, restricted sandboxes, or a driver
// Chromium's GPU process just can't use) the GPU process fails to launch
// repeatedly and Chromium gives up with a FATAL
//   GPU process isn't usable. Goodbye.
// which kills the whole app, not just the GPU child — so there is no window
// to click into, with no error the user ever sees (#2360). Unlike the Windows
// LPAC/ACL case (gpu-recovery.ts, #1759) there is no folder permission to
// repair here: the fallback is simply to stop asking Chromium for hardware
// acceleration.
//
//   1. 'no-sandbox' relaunch with --disable-gpu-sandbox (Chromium's own GPU
//                    sandbox, distinct from the Linux chrome-sandbox SUID
//                    helper) in case that layer is what the host rejects.
//   2. 'no-gpu'      still crashing with the sandbox off: disable hardware
//                    acceleration outright (the bundled swiftshader libs
//                    render in software instead).
//
// The state is keyed to the app version (shared `GpuRecoveryState` from
// gpu-recovery.ts), so every update starts clean on the default, fully
// accelerated path.
//
// Kept free of electron imports so the state machine is unit-tested on any OS.

import type { ChildProcessGone, GpuRecoveryState } from './gpu-recovery.js';

export type LinuxGpuRecoveryStep = 'no-sandbox' | 'no-gpu';

export interface LinuxLaunchFlags {
  disableGpuSandbox: boolean;
  disableHardwareAcceleration: boolean;
}

export function linuxLaunchFlags(state: GpuRecoveryState | null): LinuxLaunchFlags {
  switch (state?.step) {
    case 'no-sandbox':
      return { disableGpuSandbox: true, disableHardwareAcceleration: false };
    case 'no-gpu':
      return { disableGpuSandbox: true, disableHardwareAcceleration: true };
    default:
      return { disableGpuSandbox: false, disableHardwareAcceleration: false };
  }
}

/** Only an abnormal Linux GPU process exit is ours to handle. */
export function isLinuxGpuCrash(details: ChildProcessGone): boolean {
  if (details.type !== 'GPU') return false;
  return details.reason === 'crashed' || details.reason === 'launch-failed' || details.reason === 'abnormal-exit';
}

/**
 * The step to persist after a GPU crash in a run that used `state`, or null
 * when there is nothing left to try (the crash is then left to Chromium).
 */
export function nextLinuxStepAfterCrash(state: GpuRecoveryState | null): LinuxGpuRecoveryStep | null {
  switch (state?.step) {
    case undefined:
      return 'no-sandbox';
    case 'no-sandbox':
      return 'no-gpu';
    default:
      return null;
  }
}
