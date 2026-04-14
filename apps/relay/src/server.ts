import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import {
  ProtocolError,
  createSyncResponse,
  isAuthoredBy,
  parseClientId,
  parseOperationsRequest,
  parsePresenceRequest,
  parseSyncRequest,
  type OperationsResponse,
  type ServerEvent,
} from "../../../packages/protocol/src/index.js";
import { roleFor, type Role, type TokenTable } from "./auth.js";
import { Metrics, silentLogger, type Logger } from "./logger.js";
import { Room } from "./room.js";
import type { RoomStore } from "./store.js";

export type RelayOptions = {
  store: RoomStore;
  tokens?: TokenTable | null;
  publicDir?: string;
  distDir?: string;
  logger?: Logger;
  keepAliveMs?: number;
  maxBodyBytes?: number;
};

export type Relay = {
  server: Server;
  metrics: Metrics;
  close(): Promise<void>;
};

class HttpError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const routePattern =
  /^\/api\/rooms\/([A-Za-z0-9_-]{1,64})\/(events|sync|ops|presence)$/;

export function createRelay(options: RelayOptions): Relay {
  const tokens = options.tokens ?? null;
  const logger = options.logger ?? silentLogger;
  const keepAliveMs = options.keepAliveMs ?? 15000;
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const publicDir = resolve(options.publicDir ?? "apps/web/public");
  const distDir = resolve(options.distDir ?? "dist");
  const metrics = new Metrics();
  const rooms = new Map<string, Promise<Room>>();
  const timers = new Set<NodeJS.Timeout>();

  function getRoom(roomId: string): Promise<Room> {
    let room = rooms.get(roomId);
    if (room === undefined) {
      room = options.store
        .load(roomId)
        .then((snapshot) => new Room(roomId, snapshot, options.store, logger));
      rooms.set(roomId, room);
      room.catch(() => rooms.delete(roomId));
    }
    return room;
  }

  function extractToken(request: IncomingMessage, url: URL): string | null {
    const header = request.headers.authorization;
    if (header !== undefined && header.startsWith("Bearer ")) {
      return header.slice("Bearer ".length).trim();
    }
    return url.searchParams.get("token");
  }

  function requireRole(request: IncomingMessage, url: URL, needed: Role): Role {
    const role = roleFor(tokens, extractToken(request, url));
    if (role === null) {
      throw new HttpError(401, "A valid token is required");
    }
    if (needed === "edit" && role !== "edit") {
      throw new HttpError(403, "This token cannot edit");
    }
    return role;
  }

  async function readJson(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > maxBodyBytes) {
        throw new HttpError(413, "Request body is too large");
      }
      chunks.push(chunk as Buffer);
    }

    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new HttpError(400, "Body must be valid JSON");
    }
  }

  function sendJson(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify(body));
  }

  async function serveStatic(
    response: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const isDist = pathname.startsWith("/dist/");
    const root = isDist ? distDir : publicDir;
    const relative = isDist ? pathname.slice("/dist".length) : pathname;
    const target = resolve(
      root,
      `.${relative === "/" ? "/index.html" : relative}`,
    );
    if (!target.startsWith(root + sep)) {
      throw new HttpError(404, "Not found");
    }

    try {
      const content = await readFile(target);
      response.writeHead(200, {
        "Content-Type": contentTypes[extname(target)] ?? "application/octet-stream",
      });
      response.end(content);
    } catch {
      throw new HttpError(404, "Not found");
    }
  }

  async function openEventStream(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    roomId: string,
  ): Promise<void> {
    const role = requireRole(request, url, "view");
    const clientId = parseClientId(url.searchParams.get("clientId"));
    const name =
      (url.searchParams.get("name") ?? clientId).trim().slice(0, 40) || clientId;
    const room = await getRoom(roomId);

    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const client = {
      clientId,
      name,
      role,
      send(event: ServerEvent): void {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      },
    };

    const keepAlive = setInterval(() => response.write(": ping\n\n"), keepAliveMs);
    timers.add(keepAlive);
    metrics.increment("streams_opened");
    metrics.increment("streams_active");

    request.on("close", () => {
      clearInterval(keepAlive);
      timers.delete(keepAlive);
      room.leave(client);
      metrics.increment("streams_active", -1);
      logger("stream_closed", { room: roomId, clientId });
    });

    room.join(client);
    logger("stream_opened", { room: roomId, clientId });
  }

  async function handleApi(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    roomId: string,
    action: string,
  ): Promise<void> {
    if (action === "events") {
      if (request.method !== "GET") {
        throw new HttpError(405, "Use GET");
      }
      await openEventStream(request, response, url, roomId);
      return;
    }

    if (request.method !== "POST") {
      throw new HttpError(405, "Use POST");
    }
    requireRole(request, url, action === "ops" ? "edit" : "view");
    const body = await readJson(request);
    const room = await getRoom(roomId);

    if (action === "sync") {
      const { summary } = parseSyncRequest(body);
      sendJson(response, 200, createSyncResponse(room.document, summary));
      return;
    }

    if (action === "presence") {
      const { clientId, cursor } = parsePresenceRequest(body);
      room.setCursor(clientId, cursor);
      sendJson(response, 200, { ok: true });
      return;
    }

    const { clientId, operations } = parseOperationsRequest(body);
    if (!operations.every((operation) => isAuthoredBy(operation, clientId))) {
      metrics.increment("operations_rejected", operations.length);
      throw new HttpError(403, "Operations must be authored by the sending client");
    }

    const accepted = room.applyFrom(clientId, operations);
    metrics.increment("operations_accepted", accepted);
    const result: OperationsResponse = {
      accepted,
      summary: room.document.getVersionSummary(),
    };
    sendJson(response, 200, result);
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");

    if (url.pathname === "/health") {
      sendJson(response, 200, { status: "ok" });
      return;
    }

    if (url.pathname === "/metrics") {
      sendJson(response, 200, { ...metrics.snapshot(), rooms: rooms.size });
      return;
    }

    const route = routePattern.exec(url.pathname);
    if (route !== null) {
      await handleApi(request, response, url, route[1], route[2]);
      return;
    }

    if (request.method !== "GET") {
      throw new HttpError(405, "Use GET");
    }
    await serveStatic(response, url.pathname);
  }

  const server = createServer((request, response) => {
    const started = Date.now();
    metrics.increment("requests");
    response.on("finish", () => {
      logger("request", {
        method: request.method,
        path: request.url?.split("?")[0],
        status: response.statusCode,
        ms: Date.now() - started,
      });
    });

    handle(request, response).catch((error: unknown) => {
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof ProtocolError
            ? 400
            : 500;
      if (status === 500) {
        logger("unhandled_error", { error: String(error) });
      }
      metrics.increment("errors");
      if (!response.headersSent) {
        sendJson(response, status, {
          error: status === 500 ? "Internal error" : (error as Error).message,
        });
      } else {
        response.end();
      }
    });
  });

  return {
    server,
    metrics,
    async close(): Promise<void> {
      for (const timer of timers) {
        clearInterval(timer);
      }
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      const loaded = await Promise.allSettled(rooms.values());
      for (const result of loaded) {
        if (result.status === "fulfilled") {
          await result.value.flush();
        }
      }
    },
  };
}
