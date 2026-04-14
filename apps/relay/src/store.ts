import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isOperation, type DocumentSnapshot } from "../../../packages/crdt/src/index.js";

export interface RoomStore {
  load(roomId: string): Promise<DocumentSnapshot | null>;
  save(roomId: string, snapshot: DocumentSnapshot): Promise<void>;
}

export function parseSnapshot(value: unknown): DocumentSnapshot {
  const candidate = value as Partial<DocumentSnapshot> | null;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    typeof candidate.replicaId !== "string" ||
    !Array.isArray(candidate.operations) ||
    !candidate.operations.every(isOperation)
  ) {
    throw new Error("Stored snapshot is malformed");
  }
  return { replicaId: candidate.replicaId, operations: candidate.operations };
}

export class MemoryStore implements RoomStore {
  private readonly snapshots = new Map<string, DocumentSnapshot>();

  public async load(roomId: string): Promise<DocumentSnapshot | null> {
    return this.snapshots.get(roomId) ?? null;
  }

  public async save(roomId: string, snapshot: DocumentSnapshot): Promise<void> {
    this.snapshots.set(roomId, structuredClone(snapshot));
  }
}

export class FileStore implements RoomStore {
  public constructor(private readonly directory: string) {}

  public async load(roomId: string): Promise<DocumentSnapshot | null> {
    try {
      const text = await readFile(this.pathFor(roomId), "utf8");
      return parseSnapshot(JSON.parse(text));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  public async save(roomId: string, snapshot: DocumentSnapshot): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const target = this.pathFor(roomId);
    const temporary = `${target}.tmp`;
    await writeFile(temporary, JSON.stringify(snapshot), "utf8");
    await rename(temporary, target);
  }

  private pathFor(roomId: string): string {
    return join(this.directory, `${roomId}.json`);
  }
}
