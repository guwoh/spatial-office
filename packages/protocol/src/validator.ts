import AjvModule, { type ErrorObject, type ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import {
  ClientCommandSchema,
  RoomStateSchema,
  ServerMessageSchema,
  type ClientCommand,
  type RoomPatchPayload,
  type RoomState,
  type ServerMessage,
} from './schemas.js';
import {
  CreateRoomRequestSchema,
  UpdateRoomRequestSchema,
  type CreateRoomRequest,
  type UpdateRoomRequest,
} from './workspaces.js';

const Ajv = AjvModule.default ?? AjvModule;
const addFormats = addFormatsModule.default ?? addFormatsModule;

const ajv = new Ajv({
  allErrors: true,
  strict: true,
  allowUnionTypes: true,
});
addFormats(ajv);

const roomStateValidator = ajv.compile<RoomState>(RoomStateSchema);
const serverMessageValidator = ajv.compile<ServerMessage>(ServerMessageSchema);
const clientCommandValidator = ajv.compile<ClientCommand>(ClientCommandSchema);
const createRoomValidator = ajv.compile<CreateRoomRequest>(CreateRoomRequestSchema);
const updateRoomValidator = ajv.compile<UpdateRoomRequest>(UpdateRoomRequestSchema);

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

function formatErrors(errors: ErrorObject[] | null | undefined): string[] {
  if (!errors || errors.length === 0) {
    return ['Unknown schema validation error'];
  }
  return errors.map((e) => {
    const loc = e.instancePath || '/';
    return `${loc} ${e.message ?? 'invalid'}`;
  });
}

function runValidator<T>(
  validator: ValidateFunction<T>,
  input: unknown,
): ValidationResult<T> {
  if (validator(input)) {
    return { ok: true, value: input };
  }
  return { ok: false, errors: formatErrors(validator.errors) };
}

export function validateRoomState(input: unknown): ValidationResult<RoomState> {
  return runValidator(roomStateValidator, input);
}

export function validateServerMessage(
  input: unknown,
): ValidationResult<ServerMessage> {
  return runValidator(serverMessageValidator, input);
}

export function validateClientCommand(
  input: unknown,
): ValidationResult<ClientCommand> {
  return runValidator(clientCommandValidator, input);
}

export function validateCreateRoomRequest(
  input: unknown,
): ValidationResult<CreateRoomRequest> {
  return runValidator(createRoomValidator, input);
}

export function validateUpdateRoomRequest(
  input: unknown,
): ValidationResult<UpdateRoomRequest> {
  return runValidator(updateRoomValidator, input);
}

export function applyRoomPatch(
  current: RoomState,
  patch: RoomPatchPayload,
): RoomState {
  if (patch.baseVersion !== current.version) {
    throw new Error(
      `Room patch baseVersion mismatch: expected ${current.version}, got ${patch.baseVersion}`,
    );
  }
  if (patch.version <= patch.baseVersion) {
    throw new Error(
      `Room patch version must advance: base=${patch.baseVersion}, version=${patch.version}`,
    );
  }

  const next: RoomState = {
    ...current,
    version: patch.version,
  };

  const { changes } = patch;
  if (changes.runId !== undefined) next.runId = changes.runId;
  if (changes.name !== undefined) next.name = changes.name;
  if (changes.adapter !== undefined) next.adapter = changes.adapter;
  if (changes.cwd !== undefined) next.cwd = changes.cwd;
  if (changes.floorKey !== undefined) next.floorKey = changes.floorKey;
  if (changes.launchArgs !== undefined) next.launchArgs = [...changes.launchArgs];
  if (changes.defaultProfileId !== undefined) {
    next.defaultProfileId = changes.defaultProfileId;
  }
  if (changes.status !== undefined) next.status = changes.status;
  if (changes.statusReason !== undefined) next.statusReason = changes.statusReason;
  if (changes.process !== undefined) next.process = { ...changes.process };
  if (changes.task !== undefined) next.task = { ...changes.task };
  if (changes.activity !== undefined) next.activity = { ...changes.activity };
  if (changes.pendingInput !== undefined) {
    next.pendingInput = changes.pendingInput
      ? { ...changes.pendingInput, options: [...changes.pendingInput.options] }
      : null;
  }
  if (changes.position !== undefined) next.position = { ...changes.position };

  return next;
}
