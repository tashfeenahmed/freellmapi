import { describe, expect, it } from 'vitest';
import { isLinuxGpuCrash, linuxLaunchFlags, nextLinuxStepAfterCrash } from '../gpu-recovery-linux.js';
import type { GpuRecoveryState } from '../gpu-recovery.js';

// #2360: on some Linux hosts (containers, VMs, a driver Chromium's GPU
// process can't use) the GPU process fails to launch repeatedly and Chromium
// kills the whole app with "GPU process isn't usable. Goodbye." — no window
// ever shows, and nothing short of a relaunch with different flags recovers.

const at = (step: GpuRecoveryState['step']): GpuRecoveryState => ({ version: '1.0.0', step });
const gone = (over: Partial<{ type: string; reason: string; exitCode: number }> = {}) => ({
  type: 'GPU',
  reason: 'crashed',
  exitCode: -1,
  ...over,
});

describe('linux gpu recovery state', () => {
  it('escalates no state -> no-sandbox -> no-gpu, then stops', () => {
    expect(nextLinuxStepAfterCrash(null)).toBe('no-sandbox');
    expect(nextLinuxStepAfterCrash(at('no-sandbox'))).toBe('no-gpu');
    expect(nextLinuxStepAfterCrash(at('no-gpu'))).toBeNull();
  });

  it('maps each step to launch switches', () => {
    expect(linuxLaunchFlags(null)).toEqual({ disableGpuSandbox: false, disableHardwareAcceleration: false });
    expect(linuxLaunchFlags(at('no-sandbox'))).toEqual({ disableGpuSandbox: true, disableHardwareAcceleration: false });
    expect(linuxLaunchFlags(at('no-gpu'))).toEqual({ disableGpuSandbox: true, disableHardwareAcceleration: true });
  });

  it('only treats abnormal GPU exits as crashes', () => {
    expect(isLinuxGpuCrash(gone())).toBe(true);
    expect(isLinuxGpuCrash(gone({ reason: 'launch-failed' }))).toBe(true);
    expect(isLinuxGpuCrash(gone({ reason: 'abnormal-exit' }))).toBe(true);
    expect(isLinuxGpuCrash(gone({ reason: 'clean-exit' }))).toBe(false);
    expect(isLinuxGpuCrash(gone({ type: 'Utility' }))).toBe(false);
  });
});
