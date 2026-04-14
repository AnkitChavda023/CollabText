import {
  RgaDocument,
  type DocumentSnapshot,
  type Operation,
  type ReplicaId,
} from "../../../packages/crdt/src/index.js";
import type { PresenceEntry, ServerEvent } from "../../../packages/protocol/src/index.js";
import type { Role } from "./auth.js";
import type { Logger } from "./logger.js";
import type { RoomStore } from "./store.js";

export type RoomClient = {
  clientId: ReplicaId;
  name: string;
  role: Role;
  send(event: ServerEvent): void;
};

export class Room {
  public readonly document: RgaDocument;
  private readonly clients = new Map<ReplicaId, RoomClient>();
  private readonly cursors = new Map<ReplicaId, number | null>();
  private saving: Promise<void> = Promise.resolve();

  public constructor(
    public readonly id: string,
    snapshot: DocumentSnapshot | null,
    private readonly store: RoomStore,
    private readonly logger: Logger,
  ) {
    this.document =
      snapshot === null
        ? new RgaDocument("relay")
        : RgaDocument.fromSnapshot(snapshot, "relay");
  }

  public get clientCount(): number {
    return this.clients.size;
  }

  public join(client: RoomClient): void {
    this.clients.set(client.clientId, client);
    this.cursors.set(client.clientId, null);
    client.send({
      type: "hello",
      summary: this.document.getVersionSummary(),
      presence: this.presence(),
    });
    this.broadcastPresence();
  }

  public leave(client: RoomClient): void {
    if (this.clients.get(client.clientId) !== client) {
      return;
    }
    this.clients.delete(client.clientId);
    this.cursors.delete(client.clientId);
    this.broadcastPresence();
  }

  public setCursor(clientId: ReplicaId, cursor: number | null): void {
    if (!this.clients.has(clientId)) {
      return;
    }
    this.cursors.set(clientId, cursor);
    this.broadcastPresence();
  }

  public applyFrom(clientId: ReplicaId, operations: Operation[]): number {
    const accepted: Operation[] = [];
    for (const operation of operations) {
      if (this.document.apply(operation)) {
        accepted.push(operation);
      }
    }

    if (accepted.length > 0) {
      for (const client of this.clients.values()) {
        if (client.clientId !== clientId) {
          client.send({ type: "ops", operations: accepted });
        }
      }
      void this.persist();
    }
    return accepted.length;
  }

  public presence(): PresenceEntry[] {
    return [...this.clients.values()].map((client) => ({
      clientId: client.clientId,
      name: client.name,
      cursor: this.cursors.get(client.clientId) ?? null,
    }));
  }

  public persist(): Promise<void> {
    this.saving = this.saving
      .then(() => this.store.save(this.id, this.document.toSnapshot()))
      .catch((error: unknown) => {
        this.logger("persist_failed", { room: this.id, error: String(error) });
      });
    return this.saving;
  }

  public flush(): Promise<void> {
    return this.saving;
  }

  private broadcastPresence(): void {
    const event: ServerEvent = { type: "presence", presence: this.presence() };
    for (const client of this.clients.values()) {
      client.send(event);
    }
  }
}
