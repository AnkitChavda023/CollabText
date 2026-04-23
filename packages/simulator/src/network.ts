import type { Operation } from "../../crdt/src/index.js";

export type SimulatedMessage = {
  id: number;
  sourceId: string;
  targetId: string;
  operation: Operation;
  deliverAt: number;
};

export type NetworkOptions = {
  lossRate?: number;
  seed?: number;
  minLatency?: number;
  maxLatency?: number;
};

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ReplicaEndpoint {
  readonly id: string;
  receive(operation: Operation): boolean;
}

export class SimulatedNetwork {
  private readonly replicas = new Map<string, ReplicaEndpoint>();
  private readonly connected = new Set<string>();
  private readonly queue: SimulatedMessage[] = [];
  private readonly dropped: SimulatedMessage[] = [];
  private readonly random: () => number;
  private readonly lossRate: number;
  private readonly minLatency: number;
  private readonly maxLatency: number;
  private clock = 0;
  private nextMessageId = 1;

  public constructor(options: NetworkOptions = {}) {
    this.lossRate = options.lossRate ?? 0;
    this.minLatency = options.minLatency ?? 0;
    this.maxLatency = Math.max(options.maxLatency ?? 0, this.minLatency);
    this.random = createRandom(options.seed ?? 1);
    if (this.lossRate < 0 || this.lossRate > 1) {
      throw new Error("lossRate must be between 0 and 1");
    }
  }

  public register(replica: ReplicaEndpoint): void {
    if (this.replicas.has(replica.id)) {
      throw new Error(`Replica "${replica.id}" is already registered`);
    }

    this.replicas.set(replica.id, replica);
    this.connected.add(replica.id);
  }

  public broadcast(
    sourceId: string,
    operation: Operation,
  ): void {
    this.assertRegistered(sourceId);
    for (const targetId of this.replicas.keys()) {
      if (targetId !== sourceId) {
        this.send(sourceId, targetId, operation);
      }
    }
  }

  public send(
    sourceId: string,
    targetId: string,
    operation: Operation,
  ): void {
    this.assertRegistered(sourceId);
    this.assertRegistered(targetId);
    const message: SimulatedMessage = {
      id: this.nextMessageId++,
      sourceId,
      targetId,
      operation,
      deliverAt: this.clock + this.pickLatency(),
    };

    if (this.lossRate > 0 && this.random() < this.lossRate) {
      this.dropped.push(message);
      return;
    }
    this.queue.push(message);
  }

  public advance(ticks = 1): void {
    if (!Number.isInteger(ticks) || ticks < 0) {
      throw new Error("ticks must be a non-negative integer");
    }
    this.clock += ticks;
  }

  public deliverDue(): number {
    let delivered = 0;
    let madeProgress = true;
    while (madeProgress) {
      madeProgress = false;
      for (let index = 0; index < this.queue.length; index++) {
        if (this.queue[index].deliverAt <= this.clock && this.deliverNext(index)) {
          delivered++;
          madeProgress = true;
          break;
        }
      }
    }
    return delivered;
  }

  public retryDropped(): number {
    const retried = this.dropped.splice(0, this.dropped.length);
    for (const message of retried) {
      this.queue.push({
        ...message,
        id: this.nextMessageId++,
        deliverAt: this.clock + this.pickLatency(),
      });
    }
    return retried.length;
  }

  public disconnect(replicaId: string): void {
    this.assertRegistered(replicaId);
    this.connected.delete(replicaId);
  }

  public reconnect(replicaId: string): void {
    this.assertRegistered(replicaId);
    this.connected.add(replicaId);
  }

  public duplicatePendingMessage(index: number, copies = 1): void {
    const message = this.queue[index];
    if (message === undefined) {
      throw new Error(`No pending message at index ${index}`);
    }
    if (!Number.isInteger(copies) || copies < 1) {
      throw new Error("copies must be a positive integer");
    }

    for (let copy = 0; copy < copies; copy++) {
      this.queue.splice(index + 1 + copy, 0, {
        ...message,
        id: this.nextMessageId++,
      });
    }
  }

  public deliverNext(index = 0): boolean {
    const message = this.queue[index];
    if (message === undefined || !this.connected.has(message.targetId)) {
      return false;
    }

    this.queue.splice(index, 1);
    this.replicas.get(message.targetId)!.receive(message.operation);
    return true;
  }

  public deliverAll(): number {
    let delivered = 0;
    let madeProgress = true;
    while (madeProgress) {
      madeProgress = false;
      for (let index = this.queue.length - 1; index >= 0; index--) {
        if (this.deliverNext(index)) {
          delivered++;
          madeProgress = true;
        }
      }
    }
    return delivered;
  }

  public get now(): number {
    return this.clock;
  }

  public get droppedMessages(): readonly SimulatedMessage[] {
    return this.dropped;
  }

  public get pendingMessages(): readonly SimulatedMessage[] {
    return this.queue;
  }

  private pickLatency(): number {
    const span = this.maxLatency - this.minLatency;
    return this.minLatency + Math.floor(this.random() * (span + 1));
  }

  private assertRegistered(replicaId: string): void {
    if (!this.replicas.has(replicaId)) {
      throw new Error(`Replica "${replicaId}" is not registered`);
    }
  }
}
