import { describe, expect, it } from "vitest";
import {
  RgaDocument,
  isOperation,
  type Operation,
} from "../packages/crdt/src/index.js";

describe("operation validation", () => {
  it("accepts well-formed operations", () => {
    const document = new RgaDocument("A");
    const insert = document.insert(null, "A");
    const remove = document.delete(insert.elementId);

    expect(isOperation(insert)).toBe(true);
    expect(isOperation(remove)).toBe(true);
    expect(isOperation({ type: "delete", elementId: insert.elementId })).toBe(true);
  });

  it("rejects malformed operations", () => {
    const bad: unknown[] = [
      null,
      "insert",
      { type: "move" },
      { type: "insert", elementId: { replicaId: "A", counter: 0 }, parentId: null, value: "x" },
      { type: "insert", elementId: { replicaId: "A:1", counter: 1 }, parentId: null, value: "x" },
      { type: "insert", elementId: { replicaId: "A", counter: 1 }, parentId: null, value: "xy" },
      { type: "insert", elementId: { replicaId: "A", counter: 1 }, parentId: null, value: "" },
      { type: "insert", elementId: { replicaId: "A", counter: 1 }, parentId: undefined, value: "x" },
      { type: "insert", elementId: { replicaId: "A", counter: 1 }, parentId: { replicaId: "A", counter: 1 }, value: "x" },
      { type: "insert", elementId: { replicaId: "A", counter: 1 }, parentId: null, value: "x", timestamp: -1 },
      { type: "delete", elementId: { replicaId: "A", counter: 1.5 } },
      { type: "delete", elementId: { replicaId: "A", counter: 1 }, operationId: "x" },
    ];

    for (const candidate of bad) {
      expect(isOperation(candidate)).toBe(false);
    }
  });

  it("refuses to apply a malformed operation", () => {
    const document = new RgaDocument("A");

    expect(() => document.apply({ type: "insert" } as unknown as Operation)).toThrow(
      "Invalid operation",
    );
    expect(document.elementCount).toBe(0);
  });
});

describe("unicode characters", () => {
  it("accepts a surrogate-pair character as one insert", () => {
    const document = new RgaDocument("A");
    document.insert(null, "😀");

    expect(document.toString()).toBe("😀");
    expect(document.elementCount).toBe(1);
  });

  it("still rejects two characters", () => {
    const document = new RgaDocument("A");

    expect(() => document.insert(null, "😀😀")).toThrow(
      "RGA insert currently accepts exactly one character",
    );
  });
});

describe("text editing helpers", () => {
  it("inserts text at the start, middle and end", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "ac");
    document.insertTextAt(1, "b");
    document.insertTextAt(3, "d");
    document.insertTextAt(0, ">");

    expect(document.toString()).toBe(">abcd");
  });

  it("inserts before an existing character written by the same replica", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "AB");
    document.insertTextAt(1, "X");

    expect(document.toString()).toBe("AXB");
  });

  it("deletes a range of visible characters", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "hello world");
    const operations = document.deleteRangeAt(5, 6);

    expect(operations).toHaveLength(6);
    expect(document.toString()).toBe("hello");
    expect(document.tombstoneCount).toBe(6);
  });

  it("rejects out-of-range edits", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "ab");

    expect(() => document.insertTextAt(3, "x")).toThrow(RangeError);
    expect(() => document.insertTextAt(-1, "x")).toThrow(RangeError);
    expect(() => document.deleteRangeAt(1, 2)).toThrow(RangeError);
  });

  it("converges when two replicas type at the same position concurrently", () => {
    const replicaA = new RgaDocument("A");
    const replicaB = new RgaDocument("B");
    for (const operation of replicaA.insertTextAt(0, "ab")) {
      replicaB.apply(operation);
    }

    const fromA = replicaA.insertTextAt(1, "X");
    const fromB = replicaB.insertTextAt(1, "Y");
    for (const operation of fromB) {
      replicaA.apply(operation);
    }
    for (const operation of fromA) {
      replicaB.apply(operation);
    }

    expect(replicaA.toString()).toBe(replicaB.toString());
    expect(replicaA.toString()).toHaveLength(4);
    expect(replicaA.toString().startsWith("a")).toBe(true);
    expect(replicaA.toString().endsWith("b")).toBe(true);
  });

  it("handles long documents without exhausting the stack", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "x".repeat(20000));

    expect(document.toString()).toHaveLength(20000);
  });
});

describe("snapshots", () => {
  it("restores the same text, history and counters", () => {
    const original = new RgaDocument("A");
    original.insertTextAt(0, "hello");
    original.deleteRangeAt(0, 1);

    const restored = RgaDocument.fromSnapshot(
      JSON.parse(JSON.stringify(original.toSnapshot())),
    );

    expect(restored.toString()).toBe("ello");
    expect(restored.getVersionSummary()).toEqual(original.getVersionSummary());
    expect(restored.tombstoneCount).toBe(1);

    const next = restored.insertTextAt(4, "!")[0];
    expect(next.elementId.counter).toBe(7);
    expect(restored.toString()).toBe("ello!");
  });

  it("can restore under a different replica id", () => {
    const original = new RgaDocument("A");
    original.insertTextAt(0, "ab");

    const restored = RgaDocument.fromSnapshot(original.toSnapshot(), "B");
    const operation = restored.insertTextAt(2, "c")[0];

    expect(operation.elementId).toEqual({ replicaId: "B", counter: 1 });
    expect(restored.toString()).toBe("abc");
  });
});

describe("tombstone compaction", () => {
  it("removes leaf tombstones that every replica has seen", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "abc");
    document.deleteRangeAt(1, 2);

    const removed = document.compactTombstones(document.getVersionSummary());

    expect(removed).toBe(2);
    expect(document.toString()).toBe("a");
    expect(document.elementCount).toBe(1);
    expect(document.tombstoneCount).toBe(0);
  });

  it("keeps tombstones that still have children", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "abc");
    document.deleteRangeAt(0, 1);

    const removed = document.compactTombstones(document.getVersionSummary());

    expect(removed).toBe(0);
    expect(document.toString()).toBe("bc");
  });

  it("keeps tombstones that the stable summary does not cover", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "ab");
    const stable = document.getVersionSummary();
    document.deleteRangeAt(1, 1);

    expect(document.compactTombstones(stable)).toBe(0);
    expect(document.tombstoneCount).toBe(1);
  });

  it("still ignores a duplicate of a compacted insert", () => {
    const document = new RgaDocument("A");
    const [first] = document.insertTextAt(0, "a");
    document.deleteRangeAt(0, 1);
    document.compactTombstones(document.getVersionSummary());

    expect(document.apply(first)).toBe(false);
    expect(document.toString()).toBe("");
  });
});
