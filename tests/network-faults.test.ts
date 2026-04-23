import { describe, expect, it } from "vitest";
import type { ElementId } from "../packages/crdt/src/index.js";
import { SimulatedNetwork } from "../packages/simulator/src/network.js";
import { SimulatedReplica } from "../packages/simulator/src/replica.js";

function setup(network: SimulatedNetwork) {
  return {
    a: new SimulatedReplica("A", network),
    b: new SimulatedReplica("B", network),
    c: new SimulatedReplica("C", network),
  };
}

describe("simulated packet loss", () => {
  it("drops messages deterministically for a given seed", () => {
    const run = () => {
      const network = new SimulatedNetwork({ lossRate: 0.5, seed: 7 });
      const { a } = setup(network);
      for (let index = 0; index < 20; index++) {
        a.insert(null, "x");
      }
      return network.droppedMessages.map((message) => message.id);
    };

    expect(run()).toEqual(run());
    expect(run().length).toBeGreaterThan(0);
  });

  it("converges after dropped messages are retried", () => {
    const network = new SimulatedNetwork({ lossRate: 0.6, seed: 3 });
    const { a, b, c } = setup(network);

    let parent: ElementId | null = null;
    for (const character of "hello") {
      parent = a.insert(parent, character).elementId;
    }
    network.deliverAll();
    expect(network.droppedMessages.length).toBeGreaterThan(0);

    network.retryDropped();
    network.deliverAll();

    expect(a.getText()).toBe("hello");
    expect(b.getText()).toBe("hello");
    expect(c.getText()).toBe("hello");
  });

  it("rejects an invalid loss rate", () => {
    expect(() => new SimulatedNetwork({ lossRate: 2 })).toThrow("lossRate");
  });
});

describe("simulated latency", () => {
  it("holds messages until enough time has passed", () => {
    const network = new SimulatedNetwork({ minLatency: 3, maxLatency: 3 });
    const { a, b } = setup(network);
    a.insert(null, "x");

    expect(network.deliverDue()).toBe(0);
    expect(b.getText()).toBe("");

    network.advance(2);
    expect(network.deliverDue()).toBe(0);

    network.advance(1);
    expect(network.deliverDue()).toBe(2);
    expect(b.getText()).toBe("x");
    expect(network.now).toBe(3);
  });

  it("rejects negative time steps", () => {
    const network = new SimulatedNetwork();

    expect(() => network.advance(-1)).toThrow("ticks");
  });
});
