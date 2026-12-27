#!/usr/bin/env node
/**
 * Environment and prerequisite doctor for Spatial Office.
 * Produces artifacts/p0/doctor.json without leaking secrets or env dumps.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const OUT_PATH = path.join(ROOT, 'artifacts/p0/doctor.json');

function which(bin) {
  const pathDirs = (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

function probeVersion(binPath, args = ['--version']) {
  if (!binPath) return null;
  try {
    const out = execFileSync(binPath, args, {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return out.split(/\r?\n/)[0]?.slice(0, 160) ?? null;
  } catch {
    return null;
  }
}

function readMemInfoGiB() {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    let totalKiB = null;
    let availKiB = null;
    for (const line of raw.split('\n')) {
      if (line.startsWith('MemTotal:')) {
        totalKiB = Number.parseInt(line.split(/\s+/)[1] ?? '', 10);
      } else if (line.startsWith('MemAvailable:')) {
        availKiB = Number.parseInt(line.split(/\s+/)[1] ?? '', 10);
      }
    }
    return {
      totalGiB: totalKiB !== null ? Number((totalKiB / 1024 ** 2).toFixed(2)) : null,
      availableGiB: availKiB !== null ? Number((availKiB / 1024 ** 2).toFixed(2)) : null,
    };
  } catch {
    return { totalGiB: null, availableGiB: null };
  }
}

function readFreeDiskGiB(dir) {
  try {
    const st = fs.statfsSync(dir);
    return Number(((st.bavail * st.bsize) / 1024 ** 3).toFixed(2));
  } catch {
    return null;
  }
}

function readThermalSensors() {
  const sensors = [];
  try {
    const base = '/sys/class/thermal';
    if (fs.existsSync(base)) {
      for (const entry of fs.readdirSync(base)) {
        if (!entry.startsWith('thermal_zone')) continue;
        try {
          const type = fs.readFileSync(path.join(base, entry, 'type'), 'utf8').trim();
          const rawTemp = Number.parseInt(
            fs.readFileSync(path.join(base, entry, 'temp'), 'utf8').trim(),
            10,
          );
          if (Number.isFinite(rawTemp) && rawTemp > -50000 && rawTemp < 200000) {
            sensors.push({
              zone: entry,
              type,
              celsius: Number((rawTemp / 1000).toFixed(1)),
            });
          }
        } catch {
          // ignore unreadable zone
        }
      }
    }
  } catch {
    // ignore
  }
  return sensors.length > 0 ? { available: true, sensors } : { available: false, sensors: [] };
}

function checkPlaywrightCache() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.cache/ms-playwright'),
    path.join(ROOT, 'node_modules/playwright-core/.local-browsers'),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) {
        const entries = fs.readdirSync(dir).filter((e) => !e.startsWith('.'));
        if (entries.length > 0) {
          return { available: true, path: dir, entries };
        }
      }
    } catch {
      // ignore
    }
  }
  return { available: false, path: null, entries: [] };
}

async function checkNodePty() {
  try {
    const mod = await import('node-pty');
    return { available: typeof mod.spawn === 'function', error: null };
  } catch (err) {
    return {
      available: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function atomicWriteJson(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lockExists = fs.existsSync(path.join(ROOT, 'package-lock.json'));

  const nodeBin = process.execPath;
  const npmBin = which('npm');
  const python3Bin = which('python3');
  const gxxBin = which('g++');
  const makeBin = which('make');

  const nodeVersion = process.versions.node;
  const npmVersion = probeVersion(npmBin, ['--version']);

  const cliTools = {};
  for (const name of ['gemini', 'claude', 'codex']) {
    const binPath = which(name);
    cliTools[name] = {
      path: binPath,
      present: Boolean(binPath),
      authVerified: false,
      ptyVerified: false,
    };
  }

  const browsers = {
    chromium: which('chromium'),
    googleChrome: which('google-chrome'),
    playwrightCache: checkPlaywrightCache(),
  };

  const memory = readMemInfoGiB();
  const freeDiskGiB = readFreeDiskGiB(ROOT);
  const thermal = readThermalSensors();
  const nodePty = await checkNodePty();

  const blockers = [];
  if (!lockExists) blockers.push('Missing package-lock.json');
  if (pkg.engines?.node && nodeVersion !== pkg.engines.node) {
    blockers.push(`Node version mismatch: expected ${pkg.engines.node}, got ${nodeVersion}`);
  }
  if (pkg.engines?.npm && npmVersion !== pkg.engines.npm) {
    blockers.push(`npm version mismatch: expected ${pkg.engines.npm}, got ${npmVersion}`);
  }
  if (!gxxBin || !makeBin || !python3Bin) {
    blockers.push('Missing native build prerequisite (g++, make, or python3)');
  }
  if (!nodePty.available) {
    blockers.push(`node-pty unavailable: ${nodePty.error ?? 'unknown error'}`);
  }
  if (memory.availableGiB === null || memory.availableGiB < 2) {
    blockers.push(`Insufficient available memory: ${memory.availableGiB} GiB (min 2 GiB)`);
  }
  if (freeDiskGiB === null || freeDiskGiB < 20) {
    blockers.push(`Insufficient free disk: ${freeDiskGiB} GiB (min 20 GiB)`);
  }

  const report = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    root: ROOT,
    ok: blockers.length === 0,
    blockers,
    host: {
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      cpus: os.cpus().length,
      memory,
      freeDiskGiB,
      thermal,
    },
    toolchain: {
      node: { path: nodeBin, version: nodeVersion, pinned: pkg.engines?.node ?? null },
      npm: { path: npmBin, version: npmVersion, pinned: pkg.engines?.npm ?? null },
      python3: { path: python3Bin, version: probeVersion(python3Bin) },
      gxx: { path: gxxBin, version: probeVersion(gxxBin) },
      make: { path: makeBin, version: probeVersion(makeBin) },
      lockfilePresent: lockExists,
      nodePty,
    },
    cliDiscovery: cliTools,
    browsers,
    note: 'CLI discovery checks executable presence only; no auth, token reads, or live LLM calls performed.',
  };

  atomicWriteJson(OUT_PATH, report);
  process.stdout.write(`Doctor report written to ${OUT_PATH} (ok=${report.ok})\n`);
  if (!report.ok) {
    process.stderr.write(`Doctor blockers: ${blockers.join('; ')}\n`);
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`Doctor failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
