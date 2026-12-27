import { describe, expect, it } from 'vitest';
import {
  GIB,
  ResourceGuard,
  sampleLinuxTelemetry,
  type ResourceTelemetrySnapshot,
} from '../src/orchestration/resource-guard.js';

function makeTelemetry(
  overrides: Partial<ResourceTelemetrySnapshot> = {},
): ResourceTelemetrySnapshot {
  return {
    sampledAt: new Date().toISOString(),
    ramAvailableBytes: 8 * GIB,
    diskFreeBytes: 60 * GIB,
    cpuCount: 8,
    loadAvg1m: 1.0,
    loadPerCpu: 0.125,
    cpuTempC: 55,
    thermalSensor: 'k10temp',
    acOnline: true,
    sensorUnavailable: false,
    ...overrides,
  };
}

describe('ResourceGuard (zero-token fail-closed policy)', () => {
  it('allows up to maxWorkers (3) under healthy telemetry', () => {
    const guard = new ResourceGuard({
      targetDir: '/tmp',
      sampler: () => makeTelemetry(),
    });
    const d = guard.evaluate();
    expect(d.blocked).toBe(false);
    expect(d.throttled).toBe(false);
    expect(d.allowedWorkers).toBe(3);
    expect(d.reason).toBeNull();
  });

  it('fails closed when available memory is below minMemoryGiB', () => {
    const guard = new ResourceGuard({
      targetDir: '/tmp',
      sampler: () => makeTelemetry({ ramAvailableBytes: 1.5 * GIB }),
    });
    const d = guard.evaluate();
    expect(d.blocked).toBe(true);
    expect(d.allowedWorkers).toBe(0);
    expect(d.reason).toContain('memory-budget');
  });

  it('fails closed when free disk is below minDiskGiB', () => {
    const guard = new ResourceGuard({
      targetDir: '/tmp',
      sampler: () => makeTelemetry({ diskFreeBytes: 12 * GIB }),
    });
    const d = guard.evaluate();
    expect(d.blocked).toBe(true);
    expect(d.allowedWorkers).toBe(0);
    expect(d.reason).toContain('disk-budget');
  });

  it('enforces thermal throttling and hysteresis (pause >=85C, resume <=75C)', () => {
    let temp = 60;
    const guard = new ResourceGuard({
      targetDir: '/tmp',
      sampler: () => makeTelemetry({ cpuTempC: temp }),
    });

    // Normal
    expect(guard.evaluate().allowedWorkers).toBe(3);

    // Reduce threshold (>=80C)
    temp = 81;
    const reduced = guard.evaluate();
    expect(reduced.blocked).toBe(false);
    expect(reduced.throttled).toBe(true);
    expect(reduced.allowedWorkers).toBe(1);

    // Pause threshold (>=85C)
    temp = 86;
    const paused = guard.evaluate();
    expect(paused.blocked).toBe(true);
    expect(paused.cooling).toBe(true);
    expect(paused.allowedWorkers).toBe(0);

    // Hysteresis: still cooling at 78C (> 75C)
    temp = 78;
    const cooling = guard.evaluate();
    expect(cooling.blocked).toBe(true);
    expect(cooling.cooling).toBe(true);
    expect(cooling.allowedWorkers).toBe(0);
    expect(cooling.reason).toContain('thermal-cooling');

    // Resumes at 75C (<= 75C)
    temp = 75;
    const resumed = guard.evaluate();
    expect(resumed.blocked).toBe(false);
    expect(resumed.cooling).toBe(false);
    expect(resumed.allowedWorkers).toBe(3);
  });

  it('throttles and pauses on high loadPerCpu', () => {
    let loadPerCpu = 2.4;
    const guard = new ResourceGuard({
      targetDir: '/tmp',
      sampler: () => makeTelemetry({ loadPerCpu }),
    });

    const throttled = guard.evaluate();
    expect(throttled.blocked).toBe(false);
    expect(throttled.throttled).toBe(true);
    expect(throttled.allowedWorkers).toBe(1);

    loadPerCpu = 3.2;
    const paused = guard.evaluate();
    expect(paused.blocked).toBe(true);
    expect(paused.allowedWorkers).toBe(0);
    expect(paused.reason).toContain('load-pause');
  });

  it('supports requireAc and thermal sensor unavailable fallback vs fail-closed', () => {
    const acGuard = new ResourceGuard({
      targetDir: '/tmp',
      policy: { requireAc: true },
      sampler: () => makeTelemetry({ acOnline: false }),
    });
    expect(acGuard.evaluate().blocked).toBe(true);
    expect(acGuard.evaluate().reason).toBe('ac-power-unavailable');

    const fallbackGuard = new ResourceGuard({
      targetDir: '/tmp',
      sampler: () =>
        makeTelemetry({ cpuTempC: null, thermalSensor: null, sensorUnavailable: true }),
    });
    const fb = fallbackGuard.evaluate();
    expect(fb.blocked).toBe(false);
    expect(fb.allowedWorkers).toBe(2);

    const strictTempGuard = new ResourceGuard({
      targetDir: '/tmp',
      policy: { failClosedOnUnavailableTemp: true },
      sampler: () =>
        makeTelemetry({ cpuTempC: null, thermalSensor: null, sensorUnavailable: true }),
    });
    expect(strictTempGuard.evaluate().blocked).toBe(true);
  });

  it('fails closed if telemetry sampler throws', () => {
    const guard = new ResourceGuard({
      targetDir: '/tmp',
      sampler: () => {
        throw new Error('procfs read failed');
      },
    });
    const d = guard.evaluate();
    expect(d.blocked).toBe(true);
    expect(d.allowedWorkers).toBe(0);
  });

  it('samples live Linux host telemetry without errors', () => {
    const snap = sampleLinuxTelemetry(process.cwd());
    expect(snap.ramAvailableBytes).toBeGreaterThan(0);
    expect(snap.diskFreeBytes).toBeGreaterThan(0);
    expect(snap.cpuCount).toBeGreaterThanOrEqual(1);
    expect(typeof snap.loadAvg1m).toBe('number');
  });
});
