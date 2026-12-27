import type {
  CreateRoomRequest,
  RoomState,
  ServerCapabilities,
  UpdateRoomRequest,
  WorkspaceEntry,
} from '@spatial-office/protocol';

export interface RoomMutationResponse {
  ok: boolean;
  code: string;
  message: string;
  room: RoomState | null;
}

export interface RoomDeleteResponse {
  ok: boolean;
  code: string;
  message: string;
  roomId: string;
}

export interface PersistedFloorItem {
  floorKey: string;
  cwd: string;
  label: string;
  sortOrder: number;
}

export interface EngineSettingsResponse {
  ok: true;
  autoResumeOnBoot: boolean;
  lastRunningRoomIds: string[];
}

export interface ResumeSessionResponse {
  ok: true;
  resumed: string[];
  failed: Array<{ roomId: string; message: string }>;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const msg =
      typeof data.message === 'string'
        ? data.message
        : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export function createRoom(body: CreateRoomRequest): Promise<RoomMutationResponse> {
  return requestJson<RoomMutationResponse>('/api/rooms', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function updateRoom(
  roomId: string,
  body: UpdateRoomRequest,
): Promise<RoomMutationResponse> {
  return requestJson<RoomMutationResponse>(
    `/api/rooms/${encodeURIComponent(roomId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    },
  );
}

export function deleteRoom(roomId: string): Promise<RoomDeleteResponse> {
  return requestJson<RoomDeleteResponse>(
    `/api/rooms/${encodeURIComponent(roomId)}`,
    { method: 'DELETE' },
  );
}

export function stopRoomHttp(
  roomId: string,
  runId: string,
  expectedVersion?: number,
): Promise<RoomMutationResponse> {
  return requestJson<RoomMutationResponse>(
    `/api/rooms/${encodeURIComponent(roomId)}/stop`,
    {
      method: 'POST',
      body: JSON.stringify({
        runId,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      }),
    },
  );
}

export async function fetchWorkspaces(): Promise<WorkspaceEntry[]> {
  const data = await requestJson<{ ok: true; workspaces: WorkspaceEntry[] }>(
    '/api/workspaces',
  );
  return data.workspaces;
}

export async function fetchServerCapabilities(): Promise<ServerCapabilities> {
  const data = await requestJson<{ ok: true; capabilities: ServerCapabilities }>(
    '/api/capabilities',
  );
  return data.capabilities;
}

export async function fetchPersistedFloors(): Promise<PersistedFloorItem[]> {
  const data = await requestJson<{ ok: true; floors: PersistedFloorItem[] }>(
    '/api/floors',
  );
  return data.floors;
}

export async function upsertPersistedFloor(
  cwd: string,
  label: string,
  floorKey?: string,
): Promise<{ floorKey: string; floors: PersistedFloorItem[] }> {
  const data = await requestJson<{
    ok: true;
    floorKey: string;
    floors: PersistedFloorItem[];
  }>('/api/floors', {
    method: 'PUT',
    body: JSON.stringify({
      cwd,
      label,
      ...(floorKey ? { floorKey } : {}),
    }),
  });
  return { floorKey: data.floorKey, floors: data.floors };
}

export async function deletePersistedFloor(
  floorKey: string,
): Promise<PersistedFloorItem[]> {
  const data = await requestJson<{ ok: true; floors: PersistedFloorItem[] }>(
    `/api/floors?key=${encodeURIComponent(floorKey)}`,
    { method: 'DELETE' },
  );
  return data.floors;
}

export function fetchEngineSettings(): Promise<EngineSettingsResponse> {
  return requestJson<EngineSettingsResponse>('/api/settings');
}

export function updateEngineSettings(patch: {
  autoResumeOnBoot?: boolean;
}): Promise<EngineSettingsResponse> {
  return requestJson<EngineSettingsResponse>('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function resumeEngineSession(): Promise<ResumeSessionResponse> {
  return requestJson<ResumeSessionResponse>('/api/session/resume', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}
