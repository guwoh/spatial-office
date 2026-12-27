import type { RoomStatus } from '@spatial-office/protocol';

export interface StatusVisualMeta {
  label: string;
  shortCode: string;
  glyph: string;
  accentHex: number;
  accentCss: string;
  floorTint: number;
  screenHex: number;
  badgeBgCss: string;
}

export const STATUS_META: Record<RoomStatus, StatusVisualMeta> = {
  CLOSED: {
    label: 'Closed',
    shortCode: 'OFF',
    glyph: '○',
    accentHex: 0x6e7681,
    accentCss: '#8b949e',
    floorTint: 0x161b22,
    screenHex: 0x12161c,
    badgeBgCss: 'rgba(110, 118, 129, 0.22)',
  },
  STARTING: {
    label: 'Starting',
    shortCode: 'INIT',
    glyph: '◔',
    accentHex: 0x58a6ff,
    accentCss: '#79c0ff',
    floorTint: 0x172436,
    screenHex: 0x1f4b7a,
    badgeBgCss: 'rgba(88, 166, 255, 0.2)',
  },
  IDLE: {
    label: 'Idle',
    shortCode: 'IDLE',
    glyph: '●',
    accentHex: 0x2dd4bf,
    accentCss: '#5eead4',
    floorTint: 0x132629,
    screenHex: 0x164e4b,
    badgeBgCss: 'rgba(45, 212, 191, 0.2)',
  },
  WORKING: {
    label: 'Working',
    shortCode: 'WORK',
    glyph: '⚙',
    accentHex: 0x3b82f6,
    accentCss: '#60a5fa',
    floorTint: 0x152540,
    screenHex: 0x1d4ed8,
    badgeBgCss: 'rgba(59, 130, 246, 0.24)',
  },
  WAITING_INPUT: {
    label: 'Waiting Input',
    shortCode: 'WAIT!',
    glyph: '▲',
    accentHex: 0xf59e0b,
    accentCss: '#fbbf24',
    floorTint: 0x332611,
    screenHex: 0xb45309,
    badgeBgCss: 'rgba(245, 158, 11, 0.24)',
  },
  STALLED: {
    label: 'Suspected Stall',
    shortCode: 'STALL',
    glyph: '⏸',
    accentHex: 0xf97316,
    accentCss: '#fb923c',
    floorTint: 0x331f12,
    screenHex: 0x9a3412,
    badgeBgCss: 'rgba(249, 115, 22, 0.24)',
  },
  DONE: {
    label: 'Done',
    shortCode: 'DONE',
    glyph: '✓',
    accentHex: 0x22c55e,
    accentCss: '#4ade80',
    floorTint: 0x142b1d,
    screenHex: 0x15803d,
    badgeBgCss: 'rgba(34, 197, 94, 0.24)',
  },
  ERROR: {
    label: 'Error',
    shortCode: 'ERR',
    glyph: '✕',
    accentHex: 0xef4444,
    accentCss: '#f87171',
    floorTint: 0x361618,
    screenHex: 0x991b1b,
    badgeBgCss: 'rgba(239, 68, 68, 0.24)',
  },
};

export function getStatusMeta(status: string): StatusVisualMeta {
  return STATUS_META[status as RoomStatus] ?? STATUS_META.CLOSED;
}

export function formatElapsed(startedAt: string | null | undefined, nowMs: number): string {
  if (!startedAt) return '--';
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return '--';
  const totalSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toISOString().slice(11, 19) + 'Z';
}
