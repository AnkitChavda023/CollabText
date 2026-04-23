import {
  type ElementId,
  RgaDocument,
  type Operation,
  type VersionSummary,
} from "../../crdt/src/index.js";
import type { SimulatedNetwork } from "./network.js";

export class SimulatedReplica {
  public readonly document: RgaDocument;

  public constructor(
    public readonly id: string,
    private readonly network: SimulatedNetwork,
  ) {
    this.document = new RgaDocument(id);
    network.register(this);
  }

  public insert(parentId: ElementId | null, value: string): Operation {
    const operation = this.document.insert(parentId, value);
    this.network.broadcast(this.id, operation);
    return operation;
  }

  public delete(elementId: ElementId): Operation {
    const operation = this.document.delete(elementId);
    this.network.broadcast(this.id, operation);
    return operation;
  }

  public receive(operation: Operation): boolean {
    return this.document.apply(operation);
  }

  public getText(): string {
    return this.document.toString();
  }

  public getVersionSummary(): VersionSummary {
    return this.document.getVersionSummary();
  }
}
