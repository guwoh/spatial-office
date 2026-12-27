import { Type, type Static, type TSchema } from '@sinclair/typebox';
import {
  COMMAND_RESULT_CODES,
  MAX_ID_LENGTH,
  MAX_MESSAGE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
  MAX_TERMINAL_ROWS,
  MAX_TERMINAL_SNAPSHOT_BYTES,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  MISSION_STATES,
  PROCESS_STATUSES,
  PROMPT_KINDS,
  PROTOCOL_VERSION,
  ROOM_STATUSES,
  TASK_STATUSES,
  TERMINAL_FORMATS,
} from './enums.js';

const Nullable = <T extends TSchema>(schema: T) =>
  Type.Union([schema, Type.Null()]);

const StringEnum = <T extends readonly string[]>(values: T) =>
  Type.Union(values.map((v) => Type.Literal(v)));

export const BoundedIdSchema = Type.String({
  minLength: 1,
  maxLength: MAX_ID_LENGTH,
});

export const BoundedNameSchema = Type.String({
  minLength: 1,
  maxLength: MAX_NAME_LENGTH,
});

export const IsoDateTimeSchema = Type.String({
  format: 'date-time',
  maxLength: 64,
});

export const RoomStatusSchema = StringEnum(ROOM_STATUSES);
export const ProcessStatusSchema = StringEnum(PROCESS_STATUSES);
export const TaskStatusSchema = StringEnum(TASK_STATUSES);
export const PromptKindSchema = StringEnum(PROMPT_KINDS);
export const TerminalFormatSchema = StringEnum(TERMINAL_FORMATS);
export const CommandResultCodeSchema = StringEnum(COMMAND_RESULT_CODES);
export const MissionStateSchema = StringEnum(MISSION_STATES);

export const ProcessStateSchema = Type.Object(
  {
    pid: Nullable(Type.Integer({ minimum: 1 })),
    status: ProcessStatusSchema,
    startedAt: Nullable(IsoDateTimeSchema),
    exitCode: Nullable(Type.Integer()),
  },
  { additionalProperties: false },
);
export type ProcessState = Static<typeof ProcessStateSchema>;

export const TaskStateSchema = Type.Object(
  {
    id: Nullable(BoundedIdSchema),
    name: Nullable(BoundedNameSchema),
    status: TaskStatusSchema,
    startedAt: Nullable(IsoDateTimeSchema),
    progress: Nullable(Type.Number({ minimum: 0, maximum: 100 })),
  },
  { additionalProperties: false },
);
export type TaskState = Static<typeof TaskStateSchema>;

export const ActivityStateSchema = Type.Object(
  {
    lastOutputAt: Nullable(IsoDateTimeSchema),
    lastFileChangeAt: Nullable(IsoDateTimeSchema),
    lastHeartbeatAt: Nullable(IsoDateTimeSchema),
    filesChanged: Type.Integer({ minimum: 0 }),
    stallSuspected: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type ActivityState = Static<typeof ActivityStateSchema>;

export const PendingInputSchema = Type.Object(
  {
    id: BoundedIdSchema,
    kind: PromptKindSchema,
    message: Type.String({ minLength: 1, maxLength: MAX_MESSAGE_LENGTH }),
    options: Type.Array(Type.String({ minLength: 1, maxLength: MAX_ID_LENGTH }), {
      maxItems: 32,
    }),
    detectedAt: IsoDateTimeSchema,
  },
  { additionalProperties: false },
);
export type PendingInput = Static<typeof PendingInputSchema>;

export const PositionSchema = Type.Object(
  {
    x: Type.Integer({ minimum: 0, maximum: 1000 }),
    y: Type.Integer({ minimum: 0, maximum: 1000 }),
  },
  { additionalProperties: false },
);
export type Position = Static<typeof PositionSchema>;

export const RoomStateSchema = Type.Object(
  {
    roomId: BoundedIdSchema,
    agentId: BoundedIdSchema,
    runId: Nullable(BoundedIdSchema),
    name: BoundedNameSchema,
    adapter: BoundedIdSchema,
    cwd: Type.Optional(Nullable(Type.String({ maxLength: 1024 }))),
    floorKey: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 1024 }))),
    launchArgs: Type.Optional(
      Type.Array(Type.String({ maxLength: 512 }), { maxItems: 32 }),
    ),
    defaultProfileId: Type.Optional(Nullable(BoundedIdSchema)),
    version: Type.Integer({ minimum: 0 }),
    status: RoomStatusSchema,
    statusReason: Nullable(Type.String({ maxLength: 256 })),
    process: ProcessStateSchema,
    task: TaskStateSchema,
    activity: ActivityStateSchema,
    pendingInput: Nullable(PendingInputSchema),
    position: PositionSchema,
  },
  { additionalProperties: false },
);
export type RoomState = Static<typeof RoomStateSchema>;

export const RoomPatchChangesSchema = Type.Object(
  {
    runId: Type.Optional(Nullable(BoundedIdSchema)),
    name: Type.Optional(BoundedNameSchema),
    adapter: Type.Optional(BoundedIdSchema),
    cwd: Type.Optional(Nullable(Type.String({ maxLength: 1024 }))),
    floorKey: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 1024 }))),
    launchArgs: Type.Optional(
      Type.Array(Type.String({ maxLength: 512 }), { maxItems: 32 }),
    ),
    defaultProfileId: Type.Optional(Nullable(BoundedIdSchema)),
    status: Type.Optional(RoomStatusSchema),
    statusReason: Type.Optional(Nullable(Type.String({ maxLength: 256 }))),
    process: Type.Optional(ProcessStateSchema),
    task: Type.Optional(TaskStateSchema),
    activity: Type.Optional(ActivityStateSchema),
    pendingInput: Type.Optional(Nullable(PendingInputSchema)),
    position: Type.Optional(PositionSchema),
  },
  { additionalProperties: false },
);
export type RoomPatchChanges = Static<typeof RoomPatchChangesSchema>;

export const MissionTaskSummarySchema = Type.Object(
  {
    id: BoundedIdSchema,
    name: BoundedNameSchema,
    status: TaskStatusSchema,
    roomId: Nullable(BoundedIdSchema),
    dependsOn: Type.Array(BoundedIdSchema, { maxItems: 64 }),
    attempts: Type.Integer({ minimum: 0 }),
    exitCode: Nullable(Type.Integer()),
    gatePassed: Nullable(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type MissionTaskSummary = Static<typeof MissionTaskSummarySchema>;

// --- Server Messages ---

const ServerEventBase = {
  protocolVersion: Type.Literal(PROTOCOL_VERSION),
  eventId: BoundedIdSchema,
  sequence: Type.Integer({ minimum: 0 }),
  engineInstanceId: BoundedIdSchema,
  timestamp: IsoDateTimeSchema,
};

const TerminalEventBase = {
  protocolVersion: Type.Literal(PROTOCOL_VERSION),
  eventId: BoundedIdSchema,
  engineInstanceId: BoundedIdSchema,
  timestamp: IsoDateTimeSchema,
  roomId: BoundedIdSchema,
  runId: BoundedIdSchema,
};

export const EngineSnapshotMessageSchema = Type.Object(
  {
    ...ServerEventBase,
    type: Type.Literal('engine.snapshot'),
    payload: Type.Object(
      {
        rooms: Type.Array(RoomStateSchema, { maxItems: 256 }),
        baselineSequence: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const EngineHeartbeatMessageSchema = Type.Object(
  {
    ...ServerEventBase,
    type: Type.Literal('engine.heartbeat'),
    payload: Type.Object(
      {
        serverTime: IsoDateTimeSchema,
        uptimeMs: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const RoomCreatedMessageSchema = Type.Object(
  {
    ...ServerEventBase,
    type: Type.Literal('room.created'),
    roomId: BoundedIdSchema,
    runId: Type.Optional(Nullable(BoundedIdSchema)),
    payload: Type.Object(
      {
        room: RoomStateSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const RoomRemovedMessageSchema = Type.Object(
  {
    ...ServerEventBase,
    type: Type.Literal('room.removed'),
    roomId: BoundedIdSchema,
    payload: Type.Object(
      {
        roomId: BoundedIdSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const RoomPatchPayloadSchema = Type.Object(
  {
    baseVersion: Type.Integer({ minimum: 0 }),
    version: Type.Integer({ minimum: 0 }),
    changes: RoomPatchChangesSchema,
  },
  { additionalProperties: false },
);
export type RoomPatchPayload = Static<typeof RoomPatchPayloadSchema>;

export const RoomPatchMessageSchema = Type.Object(
  {
    ...ServerEventBase,
    type: Type.Literal('room.patch'),
    roomId: BoundedIdSchema,
    runId: Type.Optional(Nullable(BoundedIdSchema)),
    payload: RoomPatchPayloadSchema,
  },
  { additionalProperties: false },
);

export const CommandResultMessageSchema = Type.Object(
  {
    ...ServerEventBase,
    type: Type.Literal('command.result'),
    roomId: Type.Optional(BoundedIdSchema),
    runId: Type.Optional(Nullable(BoundedIdSchema)),
    payload: Type.Object(
      {
        requestId: BoundedIdSchema,
        ok: Type.Boolean(),
        code: CommandResultCodeSchema,
        message: Type.String({ maxLength: MAX_MESSAGE_LENGTH }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const MissionPatchMessageSchema = Type.Object(
  {
    ...ServerEventBase,
    type: Type.Literal('mission.patch'),
    payload: Type.Object(
      {
        missionId: BoundedIdSchema,
        version: Type.Integer({ minimum: 0 }),
        state: MissionStateSchema,
        tasks: Type.Array(MissionTaskSummarySchema, { maxItems: 256 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const TerminalSnapshotMessageSchema = Type.Object(
  {
    ...TerminalEventBase,
    type: Type.Literal('terminal.snapshot'),
    payload: Type.Object(
      {
        roomId: BoundedIdSchema,
        runId: BoundedIdSchema,
        throughSeq: Type.Integer({ minimum: 0 }),
        data: Type.String({ maxLength: MAX_TERMINAL_SNAPSHOT_BYTES }),
        format: TerminalFormatSchema,
        truncated: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const TerminalOutputMessageSchema = Type.Object(
  {
    ...TerminalEventBase,
    type: Type.Literal('terminal.output'),
    payload: Type.Object(
      {
        roomId: BoundedIdSchema,
        runId: BoundedIdSchema,
        outputSeq: Type.Integer({ minimum: 0 }),
        data: Type.String({ maxLength: MAX_TERMINAL_OUTPUT_CHUNK_BYTES }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const TerminalGapMessageSchema = Type.Object(
  {
    ...TerminalEventBase,
    type: Type.Literal('terminal.gap'),
    payload: Type.Object(
      {
        roomId: BoundedIdSchema,
        runId: BoundedIdSchema,
        reason: Type.String({ minLength: 1, maxLength: 256 }),
        fromSeq: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ServerMessageSchema = Type.Union([
  EngineSnapshotMessageSchema,
  EngineHeartbeatMessageSchema,
  RoomCreatedMessageSchema,
  RoomRemovedMessageSchema,
  RoomPatchMessageSchema,
  CommandResultMessageSchema,
  MissionPatchMessageSchema,
  TerminalSnapshotMessageSchema,
  TerminalOutputMessageSchema,
  TerminalGapMessageSchema,
]);
export type ServerMessage = Static<typeof ServerMessageSchema>;

// --- Client Commands ---

const ClientCommandBase = {
  protocolVersion: Type.Literal(PROTOCOL_VERSION),
  requestId: BoundedIdSchema,
};

export const RoomStartCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('room.start'),
    roomId: BoundedIdSchema,
    payload: Type.Object(
      {
        profileId: BoundedIdSchema,
        expectedVersion: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const RoomStopCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('room.stop'),
    roomId: BoundedIdSchema,
    runId: BoundedIdSchema,
    payload: Type.Object(
      {
        expectedVersion: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const RoomRestartCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('room.restart'),
    roomId: BoundedIdSchema,
    runId: Type.Optional(Nullable(BoundedIdSchema)),
    payload: Type.Object(
      {
        expectedVersion: Type.Integer({ minimum: 0 }),
        profileId: Type.Optional(BoundedIdSchema),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const TerminalSubscribeCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('terminal.subscribe'),
    roomId: BoundedIdSchema,
    runId: Type.Optional(Nullable(BoundedIdSchema)),
    payload: Type.Object(
      {
        lastOutputSeq: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const TerminalUnsubscribeCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('terminal.unsubscribe'),
    roomId: BoundedIdSchema,
    payload: Type.Object({}, { additionalProperties: false }),
  },
  { additionalProperties: false },
);

export const TerminalInputCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('terminal.input'),
    roomId: BoundedIdSchema,
    runId: BoundedIdSchema,
    payload: Type.Object(
      {
        data: Type.String({
          minLength: 1,
          maxLength: MAX_TERMINAL_INPUT_BYTES,
        }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const TerminalResizeCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('terminal.resize'),
    roomId: BoundedIdSchema,
    runId: BoundedIdSchema,
    payload: Type.Object(
      {
        cols: Type.Integer({
          minimum: MIN_TERMINAL_COLS,
          maximum: MAX_TERMINAL_COLS,
        }),
        rows: Type.Integer({
          minimum: MIN_TERMINAL_ROWS,
          maximum: MAX_TERMINAL_ROWS,
        }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const PromptRespondCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('prompt.respond'),
    roomId: BoundedIdSchema,
    runId: BoundedIdSchema,
    payload: Type.Object(
      {
        promptId: BoundedIdSchema,
        option: Type.String({ minLength: 1, maxLength: MAX_ID_LENGTH }),
        expectedVersion: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const EngineResyncCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('engine.resync'),
    payload: Type.Object(
      {
        lastSequence: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const MissionStartCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('mission.start'),
    payload: Type.Object(
      {
        missionProfile: BoundedIdSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const MissionStatusCommandSchema = Type.Object(
  {
    ...ClientCommandBase,
    type: Type.Literal('mission.status'),
    payload: Type.Object(
      {
        missionId: Type.Optional(BoundedIdSchema),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ClientCommandSchema = Type.Union([
  RoomStartCommandSchema,
  RoomStopCommandSchema,
  RoomRestartCommandSchema,
  TerminalSubscribeCommandSchema,
  TerminalUnsubscribeCommandSchema,
  TerminalInputCommandSchema,
  TerminalResizeCommandSchema,
  PromptRespondCommandSchema,
  EngineResyncCommandSchema,
  MissionStartCommandSchema,
  MissionStatusCommandSchema,
]);
export type ClientCommand = Static<typeof ClientCommandSchema>;
