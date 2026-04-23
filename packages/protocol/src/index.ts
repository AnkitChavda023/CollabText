import {
  isElementId,
  isOperation,
  type ElementId,
  type Operation,
  type ReplicaId,
  type RgaDocument,
  type VersionSummary,
} from "../../crdt/src/index.js";

export const maxBatchSize = 5000;

export type PresenceEntry = {
  clientId: ReplicaId;
  name: string;
  cursor: number | null;
};

export type SyncRequest = {
  clientId: ReplicaId;
  summary: VersionSummary;
};

export type SyncResponse = {
  operations: Operation[];
  summary: VersionSummary;
};

export type OperationsRequest = {
  clientId: ReplicaId;
  operations: Operation[];
};

export type OperationsResponse = {
  accepted: number;
  summary: VersionSummary;
};

export type PresenceRequest = {
  clientId: ReplicaId;
  cursor: number | null;
};

export type ServerEvent =
  | { type: "hello"; summary: VersionSummary; presence: PresenceEntry[] }
  | { type: "ops"; operations: Operation[] }
  | { type: "presence"; presence: PresenceEntry[] };

export class ProtocolError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseClientId(value: unknown): ReplicaId {
  if (!isElementId({ replicaId: value, counter: 1 })) {
    throw new ProtocolError("clientId is invalid");
  }
  return value as ReplicaId;
}

export function parseSummary(value: unknown): VersionSummary {
  if (!isRecord(value)) {
    throw new ProtocolError("summary must be an object");
  }

  const summary: VersionSummary = {};
  for (const [replicaId, sequence] of Object.entries(value)) {
    parseClientId(replicaId);
    if (
      !isRecord(sequence) ||
      !Number.isSafeInteger(sequence.contiguousPrefix) ||
      (sequence.contiguousPrefix as number) < 0 ||
      !Array.isArray(sequence.additional) ||
      sequence.additional.length > maxBatchSize * 10 ||
      !sequence.additional.every(
        (counter) => Number.isSafeInteger(counter) && counter > 0,
      )
    ) {
      throw new ProtocolError(`summary for ${replicaId} is invalid`);
    }
    summary[replicaId] = {
      contiguousPrefix: sequence.contiguousPrefix as number,
      additional: sequence.additional as number[],
    };
  }
  return summary;
}

export function parseOperations(
  value: unknown,
  limit: number = maxBatchSize,
): Operation[] {
  if (!Array.isArray(value)) {
    throw new ProtocolError("operations must be an array");
  }
  if (value.length > limit) {
    throw new ProtocolError(`at most ${maxBatchSize} operations per request`);
  }
  if (!value.every(isOperation)) {
    throw new ProtocolError("operations contain a malformed entry");
  }
  return value;
}

export function parseSyncRequest(value: unknown): SyncRequest {
  if (!isRecord(value)) {
    throw new ProtocolError("body must be an object");
  }
  return {
    clientId: parseClientId(value.clientId),
    summary: parseSummary(value.summary),
  };
}

export function parseOperationsRequest(value: unknown): OperationsRequest {
  if (!isRecord(value)) {
    throw new ProtocolError("body must be an object");
  }
  return {
    clientId: parseClientId(value.clientId),
    operations: parseOperations(value.operations),
  };
}

export function parsePresenceRequest(value: unknown): PresenceRequest {
  if (!isRecord(value)) {
    throw new ProtocolError("body must be an object");
  }
  const cursor = value.cursor;
  if (
    cursor !== null &&
    !(typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0)
  ) {
    throw new ProtocolError("cursor must be null or a non-negative integer");
  }
  return { clientId: parseClientId(value.clientId), cursor };
}

export function parseSyncResponse(value: unknown): SyncResponse {
  if (!isRecord(value)) {
    throw new ProtocolError("response must be an object");
  }
  return {
    operations: parseOperations(value.operations, Infinity),
    summary: parseSummary(value.summary),
  };
}

export function parseOperationsResponse(value: unknown): OperationsResponse {
  if (!isRecord(value) || typeof value.accepted !== "number") {
    throw new ProtocolError("response is invalid");
  }
  return {
    accepted: value.accepted,
    summary: parseSummary(value.summary),
  };
}

export function parseServerEvent(value: unknown): ServerEvent {
  if (!isRecord(value)) {
    throw new ProtocolError("event must be an object");
  }

  if (value.type === "ops") {
    return { type: "ops", operations: parseOperations(value.operations, Infinity) };
  }
  if (value.type === "presence") {
    return { type: "presence", presence: parsePresence(value.presence) };
  }
  if (value.type === "hello") {
    return {
      type: "hello",
      summary: parseSummary(value.summary),
      presence: parsePresence(value.presence),
    };
  }
  throw new ProtocolError("unknown event type");
}

function parsePresence(value: unknown): PresenceEntry[] {
  if (!Array.isArray(value)) {
    throw new ProtocolError("presence must be an array");
  }
  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      !(entry.cursor === null || Number.isSafeInteger(entry.cursor))
    ) {
      throw new ProtocolError("presence entry is invalid");
    }
    return {
      clientId: parseClientId(entry.clientId),
      name: entry.name,
      cursor: entry.cursor as number | null,
    };
  });
}

export function createSyncResponse(
  document: RgaDocument,
  remoteSummary: VersionSummary,
): SyncResponse {
  return {
    operations: document.getMissingOperations(remoteSummary),
    summary: document.getVersionSummary(),
  };
}

export function operationAuthor(operation: Operation): ElementId | null {
  if (operation.type === "insert") {
    return operation.elementId;
  }
  return operation.operationId ?? null;
}

export function isAuthoredBy(operation: Operation, clientId: ReplicaId): boolean {
  return operationAuthor(operation)?.replicaId === clientId;
}
