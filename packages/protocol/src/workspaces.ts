import { Type, type Static } from '@sinclair/typebox';
import {
  BoundedIdSchema,
  BoundedNameSchema,
  PositionSchema,
} from './schemas.js';

export const DYNAMIC_ADAPTER_IDS = [
  'shell',
  'claude',
  'gemini',
  'codex',
  'mock',
] as const;
export type DynamicAdapterId = (typeof DYNAMIC_ADAPTER_IDS)[number];

const DynamicAdapterSchema = Type.Union(
  DYNAMIC_ADAPTER_IDS.map((id) => Type.Literal(id)),
);

export const CreateRoomRequestSchema = Type.Object(
  {
    roomId: Type.Optional(BoundedIdSchema),
    agentId: Type.Optional(BoundedIdSchema),
    name: BoundedNameSchema,
    adapter: DynamicAdapterSchema,
    cwd: Type.String({ minLength: 1, maxLength: 1024 }),
    floorKey: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    args: Type.Optional(
      Type.Array(Type.String({ maxLength: 512 }), { maxItems: 32 }),
    ),
    task: Type.Optional(Type.String({ maxLength: 1024 })),
    autoStart: Type.Optional(Type.Boolean()),
    position: Type.Optional(PositionSchema),
  },
  { additionalProperties: false },
);
export type CreateRoomRequest = Static<typeof CreateRoomRequestSchema>;

export const UpdateRoomRequestSchema = Type.Object(
  {
    name: Type.Optional(BoundedNameSchema),
    adapter: Type.Optional(DynamicAdapterSchema),
    cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    floorKey: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 1024 }), Type.Null()]),
    ),
    args: Type.Optional(
      Type.Array(Type.String({ maxLength: 512 }), { maxItems: 32 }),
    ),
    task: Type.Optional(Type.Union([Type.String({ maxLength: 1024 }), Type.Null()])),
    position: Type.Optional(PositionSchema),
  },
  { additionalProperties: false },
);
export type UpdateRoomRequest = Static<typeof UpdateRoomRequestSchema>;

export const WorkspaceEntrySchema = Type.Object(
  {
    name: Type.String(),
    path: Type.String(),
    exists: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type WorkspaceEntry = Static<typeof WorkspaceEntrySchema>;

export const ServerCapabilitiesSchema = Type.Object(
  {
    platform: Type.String(),
    isWindows: Type.Boolean(),
    supportsTmux: Type.Boolean(),
    defaultAdapter: DynamicAdapterSchema,
    installedAdapters: Type.Array(DynamicAdapterSchema),
    defaultWorkspaceRoot: Type.String(),
    allowedRoots: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);
export type ServerCapabilities = Static<typeof ServerCapabilitiesSchema>;
