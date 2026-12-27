import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';

export interface ProcessIdentity {
  pid: number;
  pgid: number | null;
  sid: number | null;
  startTimeTicks: string | null;
}

/**
 * Parse /proc/<pid>/stat on Linux to extract PGID (field 5), SID (field 6), and starttime (field 22).
 * Handles process names containing spaces or parentheses by finding the last ')'.
 */
export function readLinuxProcStat(
  pid: number,
): { pgid: number; sid: number; startTimeTicks: string; state: string } | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen === -1) return null;
    const afterComm = raw.slice(closeParen + 2).trim().split(/\s+/);
    // afterComm[0] = state (field 3), [1] = ppid (4), [2] = pgrp (5), [3] = session (6), ..., [19] = starttime (22)
    const state = afterComm[0];
    const pgrpStr = afterComm[2];
    const sidStr = afterComm[3];
    const startTimeTicks = afterComm[19];
    if (!state || !pgrpStr || !sidStr || !startTimeTicks) return null;
    const pgid = Number.parseInt(pgrpStr, 10);
    const sid = Number.parseInt(sidStr, 10);
    if (!Number.isInteger(pgid) || pgid <= 0 || !Number.isInteger(sid) || sid <= 0) {
      return null;
    }
    return { pgid, sid, startTimeTicks, state };
  } catch {
    return null;
  }
}

export function captureProcessIdentity(pid: number): ProcessIdentity {
  const stat = readLinuxProcStat(pid);
  return {
    pid,
    pgid: stat?.pgid ?? null,
    sid: stat?.sid ?? null,
    startTimeTicks: stat?.startTimeTicks ?? null,
  };
}

/**
 * Find live non-zombie PIDs belonging to the PTY's owned Linux session (sid === identity.pid).
 * Only scans when identity.sid === identity.pid and differs from our own session ID.
 */
export function findOwnedSessionPids(identity: ProcessIdentity): number[] {
  if (identity.sid === null || identity.sid !== identity.pid || identity.sid <= 1) {
    return [];
  }
  const ownStat = readLinuxProcStat(process.pid);
  if (ownStat && ownStat.sid === identity.sid) {
    return [];
  }
  const matched: number[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (pid <= 1 || pid === process.pid) continue;
    const stat = readLinuxProcStat(pid);
    if (!stat || stat.state === 'Z') continue;
    if (stat.sid === identity.sid) {
      matched.push(pid);
    }
  }
  return matched;
}

/**
 * Verify that `pid` is still alive and matches the originally captured process identity
 * (same startTimeTicks on Linux) to protect against PID reuse.
 */
export function isSameProcessAlive(identity: ProcessIdentity): boolean {
  if (identity.pid <= 0) return false;
  if (identity.startTimeTicks !== null) {
    const current = readLinuxProcStat(identity.pid);
    if (!current) return false;
    if (current.state === 'Z') return false;
    return current.startTimeTicks === identity.startTimeTicks;
  }
  try {
    process.kill(identity.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Send a signal safely to the verified owned process and all remaining processes
 * in its owned PTY process group / session.
 * Never signals PID 1, our own process group/session, or a reused PID.
 */
export function signalOwnedProcess(
  identity: ProcessIdentity,
  signal: NodeJS.Signals,
): boolean {
  if (process.platform === 'win32') {
    if (identity.pid <= 0) return false;
    try {
      const args =
        signal === 'SIGKILL'
          ? ['/PID', String(identity.pid), '/T', '/F']
          : ['/PID', String(identity.pid), '/T'];
      const res = spawnSync('taskkill', args, {
        stdio: 'ignore',
        timeout: 4000,
        windowsHide: true,
      });
      if (res.status === 0) return true;
    } catch {
      // Fall back to process.kill
    }
    try {
      process.kill(identity.pid);
      return true;
    } catch {
      return false;
    }
  }

  let signaled = false;
  const ownStat = readLinuxProcStat(process.pid);
  const ownPgid = ownStat?.pgid ?? null;

  // Signal owned process group if distinct from ours
  if (
    identity.pgid !== null &&
    identity.pgid === identity.pid &&
    identity.pgid > 1 &&
    identity.pgid !== ownPgid
  ) {
    try {
      process.kill(-identity.pgid, signal);
      signaled = true;
    } catch {
      // Group may already be empty
    }
  }

  // Signal verified leader PID if still the same process
  if (isSameProcessAlive(identity)) {
    try {
      process.kill(identity.pid, signal);
      signaled = true;
    } catch {
      // Already exited
    }
  }

  // Signal any remaining descendants in the PTY's own Linux session
  for (const childPid of findOwnedSessionPids(identity)) {
    try {
      process.kill(childPid, signal);
      signaled = true;
    } catch {
      // Already exited
    }
  }

  return signaled;
}

/**
 * Check whether any live process remains in the child's owned process group or PTY session
 * (excluding zombies).
 */
export function hasLiveProcessesInOwnedGroup(identity: ProcessIdentity): boolean {
  if (isSameProcessAlive(identity)) return true;
  if (findOwnedSessionPids(identity).length > 0) return true;
  if (identity.pgid === null || identity.pgid !== identity.pid || identity.pgid <= 1) {
    return false;
  }
  try {
    process.kill(-identity.pgid, 0);
    return true;
  } catch {
    return false;
  }
}
