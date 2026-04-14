import {
  type Operation,
  type ReplicaId,
  type RgaDocument,
  type VersionSummary,
} from "../../../packages/crdt/src/index.js";
import {
  isAuthoredBy,
  parseOperationsResponse,
  parseServerEvent,
  parseSyncResponse,
  type PresenceEntry,
} from "../../../packages/protocol/src/index.js";

export type ConnectionStatus =
  | "connecting"
  | "online"
  | "offline"
  | "unauthorized";

export type ConnectionOptions = {
  room: string;
  clientId: ReplicaId;
  name: string;
  token: string;
  document: RgaDocument;
  applyRemote(operations: Operation[]): void;
  onPresence(entries: PresenceEntry[]): void;
  onStatus(status: ConnectionStatus): void;
};

class HttpFailure extends Error {
  public constructor(public readonly status: number) {
    super(`Request failed with status ${status}`);
  }
}

const pushBatchSize = 1000;
const initialRetryDelay = 1000;
const maxRetryDelay = 15000;

export class RelayConnection {
  private source: EventSource | null = null;
  private serverSummary: VersionSummary = {};
  private pushing = false;
  private pushAgain = false;
  private retryDelay = initialRetryDelay;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  public constructor(private readonly options: ConnectionOptions) {}

  public start(): void {
    this.stopped = false;
    this.options.onStatus("connecting");
    const query = new URLSearchParams({
      clientId: this.options.clientId,
      name: this.options.name,
      token: this.options.token,
    });
    const source = new EventSource(
      `/api/rooms/${this.options.room}/events?${query.toString()}`,
    );
    this.source = source;

    source.onopen = () => {
      this.options.onStatus("online");
      void this.run(() => this.syncAndPush());
    };

    source.onmessage = (message: MessageEvent<string>) => {
      try {
        const event = parseServerEvent(JSON.parse(message.data));
        if (event.type === "ops") {
          this.options.applyRemote(event.operations);
        } else if (event.type === "presence" || event.type === "hello") {
          this.options.onPresence(event.presence);
        }
      } catch {
        this.options.onStatus("offline");
      }
    };

    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) {
        this.options.onStatus("unauthorized");
      } else {
        this.options.onStatus("connecting");
      }
    };
  }

  public stop(): void {
    this.stopped = true;
    this.source?.close();
    this.source = null;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  public notifyLocalChange(): void {
    void this.run(() => this.push());
  }

  public sendCursor(cursor: number | null): void {
    this.post("presence", { clientId: this.options.clientId, cursor }).catch(
      () => undefined,
    );
  }

  private async syncAndPush(): Promise<void> {
    const response = parseSyncResponse(
      await this.post("sync", {
        clientId: this.options.clientId,
        summary: this.options.document.getVersionSummary(),
      }),
    );
    this.serverSummary = response.summary;
    if (response.operations.length > 0) {
      this.options.applyRemote(response.operations);
    }
    await this.push();
  }

  private async push(): Promise<void> {
    if (this.pushing) {
      this.pushAgain = true;
      return;
    }

    this.pushing = true;
    try {
      do {
        this.pushAgain = false;
        const pending = this.options.document
          .getMissingOperations(this.serverSummary)
          .filter((operation) => isAuthoredBy(operation, this.options.clientId));

        for (let start = 0; start < pending.length; start += pushBatchSize) {
          const result = parseOperationsResponse(
            await this.post("ops", {
              clientId: this.options.clientId,
              operations: pending.slice(start, start + pushBatchSize),
            }),
          );
          this.serverSummary = result.summary;
        }
      } while (this.pushAgain);
    } finally {
      this.pushing = false;
    }
  }

  private async run(task: () => Promise<void>): Promise<void> {
    try {
      await task();
      this.retryDelay = initialRetryDelay;
    } catch (error) {
      this.handleFailure(error);
    }
  }

  private handleFailure(error: unknown): void {
    if (
      error instanceof HttpFailure &&
      (error.status === 401 || error.status === 403)
    ) {
      this.options.onStatus("unauthorized");
      return;
    }

    this.options.onStatus("offline");
    if (this.stopped || this.retryTimer !== null) {
      return;
    }

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.run(() => this.syncAndPush());
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, maxRetryDelay);
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.options.token !== "") {
      headers.Authorization = `Bearer ${this.options.token}`;
    }

    const response = await fetch(`/api/rooms/${this.options.room}/${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new HttpFailure(response.status);
    }
    return response.json();
  }
}
