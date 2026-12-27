import type { RoomPatchChanges, RoomState } from '@spatial-office/protocol';

function shallowEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Compute minimal RoomPatchChanges between two authoritative RoomState snapshots.
 * Nested objects replace atomically per docs/PROTOCOL.md.
 */
export function computeRoomPatchChanges(
  prev: RoomState,
  next: RoomState,
): RoomPatchChanges {
  const changes: RoomPatchChanges = {};

  if (prev.runId !== next.runId) {
    changes.runId = next.runId;
  }
  if (prev.name !== next.name) {
    changes.name = next.name;
  }
  if (prev.adapter !== next.adapter) {
    changes.adapter = next.adapter;
  }
  if (prev.cwd !== next.cwd) {
    changes.cwd = next.cwd ?? null;
  }
  if (prev.floorKey !== next.floorKey) {
    changes.floorKey = next.floorKey ?? null;
  }
  if (!shallowEqualJson(prev.launchArgs, next.launchArgs)) {
    changes.launchArgs = next.launchArgs ? [...next.launchArgs] : [];
  }
  if (prev.defaultProfileId !== next.defaultProfileId) {
    changes.defaultProfileId = next.defaultProfileId ?? null;
  }
  if (prev.status !== next.status) {
    changes.status = next.status;
  }
  if (prev.statusReason !== next.statusReason) {
    changes.statusReason = next.statusReason;
  }
  if (!shallowEqualJson(prev.process, next.process)) {
    changes.process = { ...next.process };
  }
  if (!shallowEqualJson(prev.task, next.task)) {
    changes.task = { ...next.task };
  }
  if (!shallowEqualJson(prev.activity, next.activity)) {
    changes.activity = { ...next.activity };
  }
  if (!shallowEqualJson(prev.pendingInput, next.pendingInput)) {
    changes.pendingInput = next.pendingInput
      ? { ...next.pendingInput, options: [...next.pendingInput.options] }
      : null;
  }
  if (!shallowEqualJson(prev.position, next.position)) {
    changes.position = { ...next.position };
  }

  return changes;
}
