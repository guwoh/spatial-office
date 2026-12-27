import type { RoomState } from '@spatial-office/protocol';

export interface CustomFloorSpec {
  key?: string;
  cwd: string;
  label: string;
}

export function getFloorSpecKey(spec: CustomFloorSpec): string {
  if (spec.key && spec.key.trim().length > 0) {
    return normalizeFloorKey(spec.key);
  }
  return normalizeFloorKey(spec.cwd);
}

export interface FloorGroup {
  key: string;
  floorNumber: number;
  label: string;
  cwd: string;
  rooms: RoomState[];
  workingCount: number;
  waitingCount: number;
  errorCount: number;
  isCustom?: boolean;
}

export const CUSTOM_FLOORS_STORAGE_KEY = 'sas.customFloors';

export function normalizeFloorKey(cwd: string | null | undefined): string {
  const trimmed = (cwd ?? '').trim();
  if (!trimmed) return 'default';
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:\\`;
  }
  const cleaned = trimmed.replace(/[\\/]+$/, '');
  return cleaned || 'default';
}

export function getRoomFloorKey(room: RoomState): string {
  if (room.floorKey && room.floorKey.trim().length > 0) {
    return normalizeFloorKey(room.floorKey);
  }
  return normalizeFloorKey(room.cwd);
}

export function folderLabel(cwd: string): string {
  const trimmed = cwd.trim();
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:\\`;
  }
  const cleaned = trimmed.replace(/[\\/]+$/, '');
  if (!cleaned) return 'Workspace';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

export function loadCustomFloors(): CustomFloorSpec[] {
  try {
    const raw = window.localStorage.getItem(CUSTOM_FLOORS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: CustomFloorSpec[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as { key?: unknown; cwd?: unknown; label?: unknown };
      const cwd = String(obj.cwd ?? '').trim();
      if (!cwd) continue;
      const rawKey = typeof obj.key === 'string' && obj.key.trim() ? obj.key.trim() : cwd;
      const key = normalizeFloorKey(rawKey);
      if (seen.has(key)) continue;
      seen.add(key);
      const label = String(obj.label ?? '').trim() || folderLabel(cwd);
      out.push({ key, cwd, label });
    }
    return out;
  } catch {
    return [];
  }
}

export function saveCustomFloors(floors: CustomFloorSpec[]): void {
  try {
    window.localStorage.setItem(CUSTOM_FLOORS_STORAGE_KEY, JSON.stringify(floors));
  } catch {
    // Ignore storage errors
  }
}

/**
 * Group rooms into building floors by workspace directory (`cwd`), merged with any
 * user-created persistent custom floors (including empty floors waiting for terminals).
 * Each project/department gets its own floor (1F, 2F, 3F...).
 */
export function groupRoomsIntoFloors(
  rooms: RoomState[],
  customFloors: CustomFloorSpec[] = [],
): FloorGroup[] {
  const map = new Map<string, { cwd: string; label: string; rooms: RoomState[]; isCustom: boolean }>();
  const order: string[] = [];

  // 1. Seed canonical floor order from persisted customFloors FIRST (so 1F, 2F, 3F NEVER swap when adding rooms!)
  for (const cf of customFloors) {
    const key = getFloorSpecKey(cf);
    if (map.has(key)) {
      const existing = map.get(key)!;
      if (cf.label.trim()) existing.label = cf.label.trim();
      continue;
    }
    map.set(key, {
      cwd: cf.cwd,
      label: cf.label.trim() || folderLabel(cf.cwd),
      rooms: [],
      isCustom: true,
    });
    order.push(key);
  }

  // 2. Group rooms into their matching floor; any brand-new cwd not yet in customFloors
  //    is appended in deterministic cwd order (NEVER dependent on random roomId UUIDs!).
  const extraKeys = new Set<string>();
  for (const room of rooms) {
    const key = getRoomFloorKey(room);
    let entry = map.get(key);
    if (!entry) {
      entry = {
        cwd: room.cwd || key,
        label: folderLabel(key),
        rooms: [],
        isCustom: false,
      };
      map.set(key, entry);
      extraKeys.add(key);
    }
    entry.rooms.push(room);
  }

  const sortedExtras = Array.from(extraKeys).sort((a, b) => {
    if (a === 'default') return -1;
    if (b === 'default') return 1;
    return a.localeCompare(b);
  });
  order.push(...sortedExtras);

  return order.map((key, idx) => {
    const entry = map.get(key)!;
    return {
      key,
      floorNumber: idx + 1,
      label: entry.label,
      cwd: entry.cwd,
      rooms: entry.rooms,
      workingCount: entry.rooms.filter((r) => r.status === 'WORKING').length,
      waitingCount: entry.rooms.filter((r) => r.status === 'WAITING_INPUT').length,
      errorCount: entry.rooms.filter((r) => r.status === 'ERROR').length,
      isCustom: entry.isCustom,
    };
  });
}

/**
 * Assign compact square-ring isometric grid positions (2x2 -> 3x2 -> 3x3) for a floor's rooms
 * so every floor renders as one cohesive, balanced studio level regardless of global coords.
 */
export function assignLocalFloorPositions(rooms: RoomState[]): RoomState[] {
  const slots: Array<{ x: number; y: number }> = [];
  for (let ring = 0; slots.length < Math.max(rooms.length, 4); ring += 1) {
    for (let y = 0; y < ring; y += 1) {
      slots.push({ x: ring, y });
    }
    for (let x = 0; x < ring; x += 1) {
      slots.push({ x, y: ring });
    }
    slots.push({ x: ring, y: ring });
  }
  return rooms.map((room, i) => ({
    ...room,
    position: slots[i] ?? { x: i, y: 0 },
  }));
}
