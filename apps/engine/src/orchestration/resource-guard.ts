/**
 * Cross-platform Host Resource Guard for Spatial Office (zero LLM calls).
 * Uses Linux `/proc/meminfo`, `/proc/loadavg`, `statfs`, `/sys/class/hwmon`,
 * and `/sys/class/power_supply` on Linux, with `os.freemem()`/`os.loadavg()`
 * fallbacks on Windows and macOS.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GIB = 1024 ** 3;

export const DEFAULT_THERMAL_SENSORS = [
  'k10temp',
  'coretemp',
  'zenpower',
  'acpitz',
] as const;

export interface ResourceTelemetrySnapshot {
  sampledAt: string;
  ramAvailableBytes: number;
  diskFreeBytes: number;
  cpuCount: number;
  loadAvg1m: number;
  loadPerCpu: number;
  cpuTempC: number | null;
  thermalSensor: string | null;
  acOnline: boolean | null;
  sensorUnavailable: boolean;
}

export interface ResourcePolicy {
  /** Hard cap on concurrent workers (max 3 per architecture baseline). */
  maxWorkers: number;
  /** Minimum MemAvailable in GiB required to dispatch new work. */
  minMemoryGiB: number;
  /** Minimum free disk space in GiB required on runtime/workspace volume. */
  minDiskGiB: number;
  /** Maximum 1-minute load average per logical CPU before throttling/pausing. */
  maxLoadPerCpu: number;
  /** Pause new dispatch when CPU temp >= thermalPauseC (default 85°C per docs/OPERATIONS.md). */
  thermalPauseC: number;
  /** Resume dispatch after thermal pause only when CPU temp <= thermalResumeC (default 75°C). */
  thermalResumeC: number;
  /** Reduce concurrency to 1 when CPU temp >= thermalReduceC (default 80°C). */
  thermalReduceC: number;
  /** If true, require AC mains power online (fail closed if on battery or unknown). */
  requireAc: boolean;
  /** If true, fail closed when no thermal sensor can be read. Default false (bounded concurrency fallback). */
  failClosedOnUnavailableTemp: boolean;
  /** Thermal hwmon sensor names to probe. */
  thermalSensors: readonly string[];
}

export const DEFAULT_RESOURCE_POLICY: ResourcePolicy = {
  maxWorkers: 3,
  minMemoryGiB: 2,
  minDiskGiB: 20,
  maxLoadPerCpu: 2.0,
  thermalPauseC: 85,
  thermalResumeC: 75,
  thermalReduceC: 80,
  requireAc: false,
  failClosedOnUnavailableTemp: false,
  thermalSensors: DEFAULT_THERMAL_SENSORS,
};

export interface ResourceDecision {
  allowedWorkers: number;
  blocked: boolean;
  throttled: boolean;
  cooling: boolean;
  reason: string | null;
  telemetry: ResourceTelemetrySnapshot;
}

export type TelemetrySampler = (
  targetDir: string,
  thermalSensors: readonly string[],
) => ResourceTelemetrySnapshot;

function readTrimmed(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * Sample live Linux host telemetry from /proc and /sys/class.
 * Fails closed on memory/disk read errors by returning 0 bytes.
 */
export function sampleLinuxTelemetry(
  targetDir: string,
  thermalSensors: readonly string[] = DEFAULT_THERMAL_SENSORS,
): ResourceTelemetrySnapshot {
  const sampledAt = new Date().toISOString();
  const sensorSet = new Set(thermalSensors);

  // 1. Memory (/proc/meminfo -> MemAvailable on Linux, os.freemem() fallback on Windows/macOS)
  let ramAvailableBytes = 0;
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    for (const line of meminfo.split('\n')) {
      if (line.startsWith('MemAvailable:')) {
        const parts = line.trim().split(/\s+/);
        const kb = Number.parseInt(parts[1] ?? '0', 10);
        if (Number.isFinite(kb) && kb > 0) {
          ramAvailableBytes = kb * 1024;
        }
        break;
      }
    }
  } catch {
    ramAvailableBytes = process.platform === 'linux' ? 0 : os.freemem();
  }

  // 2. Disk free bytes on targetDir
  let diskFreeBytes = 0;
  try {
    const stat = fs.statfsSync(fs.existsSync(targetDir) ? targetDir : path.dirname(targetDir));
    diskFreeBytes = Number(stat.bavail) * Number(stat.bsize);
  } catch {
    diskFreeBytes = 0;
  }

  // 3. CPU count & 1-minute load average
  const cpuCount = Math.max(1, os.cpus().length);
  const loadAvg1m = os.loadavg()[0] ?? 0;
  const loadPerCpu = Number((loadAvg1m / cpuCount).toFixed(3));

  // 4. Thermal sensors (/sys/class/hwmon/hwmon*)
  let cpuTempC: number | null = null;
  let thermalSensor: string | null = null;
  const hwmonRoot = '/sys/class/hwmon';
  try {
    if (fs.existsSync(hwmonRoot)) {
      for (const entry of fs.readdirSync(hwmonRoot)) {
        if (!entry.startsWith('hwmon')) continue;
        const dir = path.join(hwmonRoot, entry);
        const name = readTrimmed(path.join(dir, 'name'));
        if (!name || !sensorSet.has(name)) continue;
        const raw = readTrimmed(path.join(dir, 'temp1_input'));
        if (raw && /^-?\d+$/.test(raw)) {
          const tempC = Number.parseInt(raw, 10) / 1000;
          if (cpuTempC === null || tempC > cpuTempC) {
            cpuTempC = Number(tempC.toFixed(1));
            thermalSensor = name;
          }
        }
      }
    }
  } catch {
    cpuTempC = null;
    thermalSensor = null;
  }

  // 5. AC power supply (/sys/class/power_supply/*)
  let acOnline: boolean | null = null;
  const psRoot = '/sys/class/power_supply';
  try {
    if (fs.existsSync(psRoot)) {
      const onlineValues: string[] = [];
      for (const entry of fs.readdirSync(psRoot)) {
        const dir = path.join(psRoot, entry);
        const type = readTrimmed(path.join(dir, 'type'));
        if (type === 'Mains' || type === 'USB' || type === 'USB_C' || type === 'USB_PD') {
          const val = readTrimmed(path.join(dir, 'online'));
          if (val !== null) onlineValues.push(val);
        }
      }
      if (onlineValues.includes('1')) {
        acOnline = true;
      } else if (onlineValues.includes('0')) {
        acOnline = false;
      }
    }
  } catch {
    acOnline = null;
  }

  return {
    sampledAt,
    ramAvailableBytes,
    diskFreeBytes,
    cpuCount,
    loadAvg1m: Number(loadAvg1m.toFixed(2)),
    loadPerCpu,
    cpuTempC,
    thermalSensor,
    acOnline,
    sensorUnavailable: cpuTempC === null,
  };
}

export class ResourceGuard {
  readonly policy: ResourcePolicy;
  private readonly targetDir: string;
  private readonly sampler: TelemetrySampler;
  private cooling = false;
  private lastDecision: ResourceDecision | null = null;

  constructor(options: {
    targetDir: string;
    policy?: Partial<ResourcePolicy>;
    sampler?: TelemetrySampler;
  }) {
    const merged: ResourcePolicy = {
      ...DEFAULT_RESOURCE_POLICY,
      ...(options.policy ?? {}),
    };
    if (merged.maxWorkers < 1 || merged.maxWorkers > 3) {
      throw new Error(`maxWorkers must be between 1 and 3 (got ${merged.maxWorkers})`);
    }
    if (merged.minMemoryGiB <= 0 || merged.minDiskGiB <= 0) {
      throw new Error('minMemoryGiB and minDiskGiB must be positive');
    }
    if (!(0 < merged.thermalResumeC && merged.thermalResumeC <= merged.thermalReduceC && merged.thermalReduceC <= merged.thermalPauseC && merged.thermalPauseC <= 100)) {
      throw new Error('Expected 0 < thermalResumeC <= thermalReduceC <= thermalPauseC <= 100');
    }
    this.policy = merged;
    this.targetDir = options.targetDir;
    this.sampler = options.sampler ?? sampleLinuxTelemetry;
  }

  getLastDecision(): ResourceDecision | null {
    return this.lastDecision;
  }

  isCooling(): boolean {
    return this.cooling;
  }

  evaluate(manualPause = false): ResourceDecision {
    let telemetry: ResourceTelemetrySnapshot;
    try {
      telemetry = this.sampler(this.targetDir, this.policy.thermalSensors);
    } catch {
      telemetry = {
        sampledAt: new Date().toISOString(),
        ramAvailableBytes: 0,
        diskFreeBytes: 0,
        cpuCount: Math.max(1, os.cpus().length),
        loadAvg1m: 0,
        loadPerCpu: 0,
        cpuTempC: null,
        thermalSensor: null,
        acOnline: null,
        sensorUnavailable: true,
      };
    }

    const decision = this.decide(telemetry, manualPause);
    this.lastDecision = decision;
    return decision;
  }

  private decide(
    telemetry: ResourceTelemetrySnapshot,
    manualPause: boolean,
  ): ResourceDecision {
    if (manualPause) {
      return {
        allowedWorkers: 0,
        blocked: true,
        throttled: true,
        cooling: this.cooling,
        reason: 'manual-pause',
        telemetry,
      };
    }

    // Fail closed on memory budget
    const minMemBytes = this.policy.minMemoryGiB * GIB;
    if (telemetry.ramAvailableBytes < minMemBytes) {
      return {
        allowedWorkers: 0,
        blocked: true,
        throttled: true,
        cooling: this.cooling,
        reason: `memory-budget (${(telemetry.ramAvailableBytes / GIB).toFixed(2)} GiB < ${this.policy.minMemoryGiB} GiB)`,
        telemetry,
      };
    }

    // Fail closed on disk budget
    const minDiskBytes = this.policy.minDiskGiB * GIB;
    if (telemetry.diskFreeBytes < minDiskBytes) {
      return {
        allowedWorkers: 0,
        blocked: true,
        throttled: true,
        cooling: this.cooling,
        reason: `disk-budget (${(telemetry.diskFreeBytes / GIB).toFixed(2)} GiB < ${this.policy.minDiskGiB} GiB)`,
        telemetry,
      };
    }

    // Optional AC requirement
    if (this.policy.requireAc && telemetry.acOnline !== true) {
      return {
        allowedWorkers: 0,
        blocked: true,
        throttled: true,
        cooling: this.cooling,
        reason: 'ac-power-unavailable',
        telemetry,
      };
    }

    // Thermal hysteresis: pause >= thermalPauseC (85C), resume <= thermalResumeC (75C)
    if (telemetry.cpuTempC === null) {
      if (this.policy.failClosedOnUnavailableTemp) {
        return {
          allowedWorkers: 0,
          blocked: true,
          throttled: true,
          cooling: this.cooling,
          reason: 'thermal-sensor-unavailable',
          telemetry,
        };
      }
      // Graceful bounded fallback under sensor uncertainty (cap at min(2, maxWorkers))
      const fallbackWorkers = Math.min(2, this.policy.maxWorkers);
      if (telemetry.loadPerCpu > this.policy.maxLoadPerCpu) {
        return {
          allowedWorkers: 1,
          blocked: false,
          throttled: true,
          cooling: false,
          reason: `load-throttled (${telemetry.loadPerCpu.toFixed(2)} > ${this.policy.maxLoadPerCpu})`,
          telemetry,
        };
      }
      return {
        allowedWorkers: fallbackWorkers,
        blocked: false,
        throttled: fallbackWorkers < this.policy.maxWorkers,
        cooling: false,
        reason: 'thermal-sensor-unavailable-bounded-fallback',
        telemetry,
      };
    }

    if (telemetry.cpuTempC >= this.policy.thermalPauseC) {
      this.cooling = true;
      return {
        allowedWorkers: 0,
        blocked: true,
        throttled: true,
        cooling: true,
        reason: `thermal-pause (${telemetry.cpuTempC}°C >= ${this.policy.thermalPauseC}°C)`,
        telemetry,
      };
    }

    if (this.cooling) {
      if (telemetry.cpuTempC > this.policy.thermalResumeC) {
        return {
          allowedWorkers: 0,
          blocked: true,
          throttled: true,
          cooling: true,
          reason: `thermal-cooling (${telemetry.cpuTempC}°C > ${this.policy.thermalResumeC}°C)`,
          telemetry,
        };
      }
      this.cooling = false;
    }

    if (telemetry.cpuTempC >= this.policy.thermalReduceC) {
      return {
        allowedWorkers: 1,
        blocked: false,
        throttled: true,
        cooling: false,
        reason: `thermal-throttled (${telemetry.cpuTempC}°C >= ${this.policy.thermalReduceC}°C)`,
        telemetry,
      };
    }

    // Load throttling
    if (telemetry.loadPerCpu >= this.policy.maxLoadPerCpu * 1.5) {
      return {
        allowedWorkers: 0,
        blocked: true,
        throttled: true,
        cooling: false,
        reason: `load-pause (${telemetry.loadPerCpu.toFixed(2)} >= ${(this.policy.maxLoadPerCpu * 1.5).toFixed(2)})`,
        telemetry,
      };
    }

    if (telemetry.loadPerCpu > this.policy.maxLoadPerCpu) {
      return {
        allowedWorkers: 1,
        blocked: false,
        throttled: true,
        cooling: false,
        reason: `load-throttled (${telemetry.loadPerCpu.toFixed(2)} > ${this.policy.maxLoadPerCpu})`,
        telemetry,
      };
    }

    return {
      allowedWorkers: this.policy.maxWorkers,
      blocked: false,
      throttled: false,
      cooling: false,
      reason: null,
      telemetry,
    };
  }
}
