export const PROTOCOL_VERSION = 1 as const;

export const MAX_ID_LENGTH = 128;
export const MAX_NAME_LENGTH = 128;
export const MAX_MESSAGE_LENGTH = 4096;
export const MAX_TERMINAL_INPUT_BYTES = 16384;
export const MAX_TERMINAL_OUTPUT_CHUNK_BYTES = 65536;
export const MAX_TERMINAL_SNAPSHOT_BYTES = 524288;
export const MIN_TERMINAL_COLS = 20;
export const MAX_TERMINAL_COLS = 300;
export const MIN_TERMINAL_ROWS = 5;
export const MAX_TERMINAL_ROWS = 120;

export const ROOM_STATUSES = [
  'CLOSED',
  'STARTING',
  'IDLE',
  'WORKING',
  'WAITING_INPUT',
  'STALLED',
  'DONE',
  'ERROR',
] as const;
export type RoomStatus = (typeof ROOM_STATUSES)[number];

export const PROCESS_STATUSES = [
  'STOPPED',
  'STARTING',
  'RUNNING',
  'EXITED',
  'FAILED',
] as const;
export type ProcessStatus = (typeof PROCESS_STATUSES)[number];

export const TASK_STATUSES = [
  'NONE',
  'QUEUED',
  'RUNNING',
  'WAITING_INPUT',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'INTERRUPTED',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const PROMPT_KINDS = [
  'CONFIRMATION',
  'CHOICE',
  'FREE_TEXT',
  'UNKNOWN',
] as const;
export type PromptKind = (typeof PROMPT_KINDS)[number];

export const TERMINAL_FORMATS = ['ansi', 'serialized'] as const;
export type TerminalFormat = (typeof TERMINAL_FORMATS)[number];

export const COMMAND_RESULT_CODES = [
  'OK',
  'INVALID_SCHEMA',
  'UNAUTHORIZED',
  'BAD_ORIGIN',
  'UNKNOWN_ROOM',
  'STALE_RUN',
  'STALE_VERSION',
  'STALE_PROMPT',
  'INVALID_OPTION',
  'ALREADY_RUNNING',
  'NOT_RUNNING',
  'RATE_LIMITED',
  'UNSUPPORTED',
  'INTERNAL_ERROR',
] as const;
export type CommandResultCode = (typeof COMMAND_RESULT_CODES)[number];

export const MISSION_STATES = [
  'PENDING',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'INTERRUPTED',
] as const;
export type MissionState = (typeof MISSION_STATES)[number];
