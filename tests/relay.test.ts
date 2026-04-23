import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RgaDocument } from "../packages/crdt/src/index.js";
import {
  parseOperations,
  parseServerEvent,
  parseSummary,
  type ServerEvent,
} from "../packages/protocol/src/index.js";
import { parseTokens, roleFor } from "../apps/relay/src/auth.js";
import { createRelay, type Relay } from "../apps/relay/src/server.js";
import { FileStore, MemoryStore, type RoomStore } from "../apps/relay/src/store.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startRelay(
  store: RoomStore = new MemoryStore(),
  tokens = parseTokens(undefined),
): Promise<{ relay: Relay; url: string }> {
  const relay = createRelay({ store, tokens, keepAliveMs: 60000 });
  await new Promise<void>((done) => relay.server.listen(0, "127.0.0.1", done));
  const port = (relay.server.address() as AddressInfo).port;
  cleanups.push(() => relay.close());
  return { relay, url: `http://127.0.0.1:${port}` };
}

async function post(
  url: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function openStream(url: string, query: string) {
  const controller = new AbortController();
  cleanups.push(async () => controller.abort());
  const response = await fetch(`${url}/api/rooms/${query}`, {
    signal: controller.signal,
  });
  const events: ServerEvent[] = [];
  const waiters: Array<() => void> = [];

  const pump = (async () => {
    if (response.body === null) {
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (chunk.startsWith("data: ")) {
            events.push(parseServerEvent(JSON.parse(chunk.slice(6))));
            waiters.splice(0).forEach((wake) => wake());
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      return;
    }
  })();

  async function waitFor(predicate: (events: ServerEvent[]) => boolean): Promise<void> {
    while (!predicate(events)) {
      await new Promise<void>((wake) => waiters.push(wake));
    }
  }

  return { response, events, waitFor, pump };
}

describe("relay HTTP API", () => {
  it("reports health and serves metrics", async () => {
    const { url } = await startRelay();

    const health = await (await fetch(`${url}/health`)).json();
    const metrics = await (await fetch(`${url}/metrics`)).json();

    expect(health).toEqual({ status: "ok" });
    expect(metrics.requests).toBeGreaterThanOrEqual(1);
  });

  it("rejects malformed bodies and unknown routes", async () => {
    const { url } = await startRelay();

    expect((await post(url, "/api/rooms/r1/ops", "{not json")).status).toBe(400);
    expect(
      (await post(url, "/api/rooms/r1/ops", { clientId: "a", operations: [{ type: "x" }] }))
        .status,
    ).toBe(400);
    expect((await post(url, "/api/rooms/r1/sync", { clientId: "a:b", summary: {} })).status).toBe(
      400,
    );
    expect((await fetch(`${url}/api/rooms/r1/ops`)).status).toBe(405);
    expect((await fetch(`${url}/missing.html`)).status).toBe(404);
    expect((await fetch(`${url}/dist/../package.json`)).status).toBe(404);
  });

  it("rejects bodies over the size limit", async () => {
    const relay = createRelay({ store: new MemoryStore(), maxBodyBytes: 50 });
    await new Promise<void>((done) => relay.server.listen(0, "127.0.0.1", done));
    cleanups.push(() => relay.close());
    const port = (relay.server.address() as AddressInfo).port;

    const result = await post(`http://127.0.0.1:${port}`, "/api/rooms/r1/ops", {
      clientId: "a",
      operations: [],
      padding: "x".repeat(200),
    });

    expect(result.status).toBe(413);
  });

  it("accepts operations, answers sync requests and ignores duplicates", async () => {
    const { url } = await startRelay();
    const author = new RgaDocument("alice");
    const operations = author.insertTextAt(0, "hi");

    const first = await post(url, "/api/rooms/r1/ops", { clientId: "alice", operations });
    const second = await post(url, "/api/rooms/r1/ops", { clientId: "alice", operations });
    const sync = await post(url, "/api/rooms/r1/sync", { clientId: "bob", summary: {} });

    expect(first.body.accepted).toBe(2);
    expect(second.body.accepted).toBe(0);

    const replica = new RgaDocument("bob");
    for (const operation of parseOperations(sync.body.operations)) {
      replica.apply(operation);
    }
    expect(replica.toString()).toBe("hi");
    expect(parseSummary(sync.body.summary)).toEqual(author.getVersionSummary());
  });

  it("only returns operations missing from the supplied summary", async () => {
    const { url } = await startRelay();
    const author = new RgaDocument("alice");
    const operations = author.insertTextAt(0, "abc");
    await post(url, "/api/rooms/r1/ops", { clientId: "alice", operations });

    const sync = await post(url, "/api/rooms/r1/sync", {
      clientId: "bob",
      summary: { alice: { contiguousPrefix: 2, additional: [] } },
    });

    expect(sync.body.operations).toHaveLength(1);
  });

  it("rejects operations authored by a different client", async () => {
    const { url, relay } = await startRelay();
    const author = new RgaDocument("alice");
    const operations = author.insertTextAt(0, "hi");

    const result = await post(url, "/api/rooms/r1/ops", { clientId: "mallory", operations });
    const deleteWithoutAuthor = await post(url, "/api/rooms/r1/ops", {
      clientId: "mallory",
      operations: [{ type: "delete", elementId: { replicaId: "alice", counter: 1 } }],
    });

    expect(result.status).toBe(403);
    expect(deleteWithoutAuthor.status).toBe(403);
    expect(relay.metrics.snapshot().operations_rejected).toBe(3);
    const sync = await post(url, "/api/rooms/r1/sync", { clientId: "bob", summary: {} });
    expect(sync.body.operations).toEqual([]);
  });
});

describe("relay authorization", () => {
  it("parses token tables and resolves roles", () => {
    const tokens = parseTokens("secret:edit, look:view");

    expect(roleFor(tokens, "secret")).toBe("edit");
    expect(roleFor(tokens, "look")).toBe("view");
    expect(roleFor(tokens, "nope")).toBeNull();
    expect(roleFor(tokens, null)).toBeNull();
    expect(roleFor(null, null)).toBe("edit");
    expect(parseTokens("")).toBeNull();
    expect(() => parseTokens("broken")).toThrow();
    expect(() => parseTokens("a:admin")).toThrow();
  });

  it("requires a token and enforces view-only permissions", async () => {
    const { url } = await startRelay(new MemoryStore(), parseTokens("secret:edit,look:view"));
    const operations = new RgaDocument("alice").insertTextAt(0, "x");
    const body = { clientId: "alice", operations };

    const anonymous = await post(url, "/api/rooms/r1/ops", body);
    const viewer = await post(url, "/api/rooms/r1/ops", body, { Authorization: "Bearer look" });
    const editor = await post(url, "/api/rooms/r1/ops", body, { Authorization: "Bearer secret" });
    const viewerSync = await post(
      url,
      "/api/rooms/r1/sync",
      { clientId: "bob", summary: {} },
      { Authorization: "Bearer look" },
    );
    const streamWithoutToken = await fetch(`${url}/api/rooms/r1/events?clientId=bob`);

    expect(anonymous.status).toBe(401);
    expect(viewer.status).toBe(403);
    expect(editor.status).toBe(200);
    expect(viewerSync.status).toBe(200);
    expect(viewerSync.body.operations).toHaveLength(1);
    expect(streamWithoutToken.status).toBe(401);
  });
});

describe("relay live updates", () => {
  it("broadcasts accepted operations and presence to other clients", async () => {
    const { url } = await startRelay();
    const bob = await openStream(url, "r1/events?clientId=bob&name=Bob");
    await bob.waitFor((events) => events.some((event) => event.type === "hello"));

    const carol = await openStream(url, "r1/events?clientId=carol&name=Carol");
    await bob.waitFor((events) =>
      events.some(
        (event) => event.type === "presence" && event.presence.length === 2,
      ),
    );

    await post(url, "/api/rooms/r1/presence", { clientId: "carol", cursor: 4 });
    await bob.waitFor((events) =>
      events.some(
        (event) =>
          event.type === "presence" &&
          event.presence.some((entry) => entry.clientId === "carol" && entry.cursor === 4),
      ),
    );

    const operations = new RgaDocument("carol").insertTextAt(0, "yo");
    await post(url, "/api/rooms/r1/ops", { clientId: "carol", operations });
    await bob.waitFor((events) => events.some((event) => event.type === "ops"));

    const received = bob.events.find((event) => event.type === "ops");
    expect(received).toEqual({ type: "ops", operations });
    expect(carol.events.some((event) => event.type === "ops")).toBe(false);
  });

  it("removes a client from presence when its stream closes", async () => {
    const { url } = await startRelay();
    const bob = await openStream(url, "r1/events?clientId=bob");
    const controller = new AbortController();
    const carolResponse = await fetch(`${url}/api/rooms/r1/events?clientId=carol`, {
      signal: controller.signal,
    });
    expect(carolResponse.status).toBe(200);
    await bob.waitFor((events) =>
      events.some((event) => event.type === "presence" && event.presence.length === 2),
    );

    controller.abort();

    await bob.waitFor((events) => {
      const last = [...events].reverse().find((event) => event.type === "presence");
      return last?.type === "presence" && last.presence.length === 1;
    });
  });

  it("rejects an invalid client id on the stream", async () => {
    const { url } = await startRelay();

    const response = await fetch(`${url}/api/rooms/r1/events?clientId=bad:id`);

    expect(response.status).toBe(400);
  });
});

describe("relay persistence", () => {
  it("restores a room from disk after a restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "collabtext-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));

    const first = await startRelay(new FileStore(directory));
    const author = new RgaDocument("alice");
    const operations = author.insertTextAt(0, "saved");
    await post(first.url, "/api/rooms/notes/ops", { clientId: "alice", operations });
    await first.relay.close();

    const stored = JSON.parse(await readFile(join(directory, "notes.json"), "utf8"));
    expect(stored.operations).toHaveLength(5);

    const second = await startRelay(new FileStore(directory));
    const sync = await post(second.url, "/api/rooms/notes/sync", {
      clientId: "bob",
      summary: {},
    });
    const replica = new RgaDocument("bob");
    for (const operation of parseOperations(sync.body.operations)) {
      replica.apply(operation);
    }

    expect(replica.toString()).toBe("saved");
  });

  it("returns null for a room that was never stored", async () => {
    const directory = await mkdtemp(join(tmpdir(), "collabtext-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));

    expect(await new FileStore(directory).load("unknown")).toBeNull();
  });
});

describe("offline catch-up through the relay", () => {
  it("lets a client that missed updates sync and push its own work", async () => {
    const { url } = await startRelay();
    const alice = new RgaDocument("alice");
    const bob = new RgaDocument("bob");

    const aliceOps = alice.insertTextAt(0, "hello");
    await post(url, "/api/rooms/r1/ops", { clientId: "alice", operations: aliceOps });

    const bobEdit = bob.insertTextAt(0, "BOB");

    const sync = await post(url, "/api/rooms/r1/sync", {
      clientId: "bob",
      summary: bob.getVersionSummary(),
    });
    for (const operation of parseOperations(sync.body.operations)) {
      bob.apply(operation);
    }
    const missingOnServer = bob.getMissingOperations(parseSummary(sync.body.summary));
    await post(url, "/api/rooms/r1/ops", { clientId: "bob", operations: missingOnServer });
    const aliceSync = await post(url, "/api/rooms/r1/sync", {
      clientId: "alice",
      summary: alice.getVersionSummary(),
    });
    for (const operation of parseOperations(aliceSync.body.operations)) {
      alice.apply(operation);
    }

    expect(missingOnServer).toEqual(bobEdit);
    expect(alice.toString()).toBe(bob.toString());
    expect(alice.toString()).toHaveLength(8);
  });
});
