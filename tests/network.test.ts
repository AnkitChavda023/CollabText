import { describe, expect, it } from "vitest";
import type { ElementId, Operation } from "../packages/crdt/src/index.js";
import { hashDocument } from "../packages/simulator/src/hash.js";
import { SimulatedNetwork } from "../packages/simulator/src/network.js";
import { SimulatedReplica } from "../packages/simulator/src/replica.js";

function createReplicas() {
  const network = new SimulatedNetwork();
  const replicaA = new SimulatedReplica("A", network);
  const replicaB = new SimulatedReplica("B", network);
  const replicaC = new SimulatedReplica("C", network);
  return { network, replicaA, replicaB, replicaC };
}

function deliverMessage(
  network: SimulatedNetwork,
  sourceId: string,
  targetId: string,
  operation: Operation,
): void {
  const index = network.pendingMessages.findIndex(
    (message) =>
      message.sourceId === sourceId &&
      message.targetId === targetId &&
      message.operation === operation,
  );
  expect(index).toBeGreaterThanOrEqual(0);
  expect(network.deliverNext(index)).toBe(true);
}

function expectConvergence(
  replicaA: SimulatedReplica,
  replicaB: SimulatedReplica,
  replicaC: SimulatedReplica,
): void {
  expect(replicaA.getText()).toBe(replicaB.getText());
  expect(replicaB.getText()).toBe(replicaC.getText());
  expect(hashDocument(replicaA.getText())).toBe(hashDocument(replicaB.getText()));
  expect(hashDocument(replicaB.getText())).toBe(hashDocument(replicaC.getText()));
}

describe("SimulatedNetwork", () => {
  it("delivers normal operations between three replicas", () => {
    const { network, replicaA, replicaB, replicaC } = createReplicas();
    const base = replicaA.insert(null, "A");
    network.deliverAll();

    replicaB.insert(base.elementId, "B");
    replicaC.insert(base.elementId, "C");
    network.deliverAll();

    expectConvergence(replicaA, replicaB, replicaC);
    expect(replicaA.getText()).toBe("ABC");
  });

  it("converges when concurrent operations arrive in different orders", () => {
    const { network, replicaA, replicaB, replicaC } = createReplicas();
    const base = replicaA.insert(null, "A");
    network.deliverAll();

    const insertB = replicaB.insert(base.elementId, "B");
    const insertC = replicaC.insert(base.elementId, "C");

    deliverMessage(network, "B", "A", insertB);
    deliverMessage(network, "C", "A", insertC);
    deliverMessage(network, "C", "B", insertC);
    deliverMessage(network, "B", "C", insertB);

    expectConvergence(replicaA, replicaB, replicaC);
    expect(replicaA.getText()).toBe("ABC");
  });

  it("ignores duplicate delivery through CRDT idempotency", () => {
    const { network, replicaA, replicaB, replicaC } = createReplicas();
    const operation = replicaA.insert(null, "A");

    network.duplicatePendingMessage(0, 2);
    network.deliverAll();

    expect(replicaB.getText()).toBe("A");
    expect(replicaC.getText()).toBe("A");
    expect(replicaB.document.elementCount).toBe(1);
    expect(replicaC.document.elementCount).toBe(1);
    expectConvergence(replicaA, replicaB, replicaC);
    expect(operation.type).toBe("insert");
  });

  it("converges after deliberately shuffled delivery", () => {
    const { network, replicaA, replicaB, replicaC } = createReplicas();
    const operations: Operation[] = [];
    let parentId: ElementId | null = null;

    for (const value of ["1", "2", "3", "4", "5"]) {
      const operation = replicaA.insert(parentId, value);
      operations.push(operation);
      parentId = operation.elementId;
    }

    for (const operation of [operations[2], operations[0], operations[4], operations[1], operations[3]]) {
      deliverMessage(network, "A", "B", operation);
    }
    network.deliverAll();

    expectConvergence(replicaA, replicaB, replicaC);
    expect(replicaB.getText()).toBe("12345");
  });

  it("synchronizes a disconnected replica using version summaries", () => {
    const { network, replicaA, replicaB, replicaC } = createReplicas();
    const base = replicaA.insert(null, "A");
    network.deliverAll();
    network.disconnect("C");

    replicaA.insert(base.elementId, "X");
    replicaB.insert(base.elementId, "Y");
    network.deliverAll();

    expect(replicaC.getText()).toBe("A");
    const sources = [replicaA, replicaB];
    for (const source of sources) {
      const missing = source.document.getMissingOperations(
        replicaC.getVersionSummary(),
      );
      for (const operation of missing) {
        network.send(source.id, replicaC.id, operation);
      }
    }

    network.reconnect("C");
    network.deliverAll();

    expectConvergence(replicaA, replicaB, replicaC);
    expect(replicaC.getText()).toBe("AXY");
  });

  it("converges in a larger reordered and duplicated simulation", () => {
    const { network, replicaA, replicaB, replicaC } = createReplicas();
    const base = replicaA.insert(null, "0");
    network.deliverAll();

    let parentA = base.elementId;
    let parentB = base.elementId;
    let parentC = base.elementId;
    for (let index = 1; index <= 10; index++) {
      const operationA = replicaA.insert(parentA, String(index % 10));
      const operationB = replicaB.insert(parentB, String((index + 1) % 10));
      const operationC = replicaC.insert(parentC, String((index + 2) % 10));
      parentA = operationA.elementId;
      parentB = operationB.elementId;
      parentC = operationC.elementId;
    }

    network.duplicatePendingMessage(0, 2);
    network.duplicatePendingMessage(3, 1);
    let step = 0;
    while (network.pendingMessages.length > 0) {
      const index = (step * 7) % network.pendingMessages.length;
      expect(network.deliverNext(index)).toBe(true);
      step++;
    }

    expectConvergence(replicaA, replicaB, replicaC);
    expect(hashDocument(replicaA.getText())).toHaveLength(16);
  });
});
