export type ReplicaId = string;

export type ElementId = {
  replicaId: ReplicaId;
  counter: number;
};

export type InsertOperation = {
  type: "insert";
  elementId: ElementId;
  parentId: ElementId | null;
  value: string;
  timestamp?: number;
};

export type DeleteOperation = {
  type: "delete";
  elementId: ElementId;
  operationId?: ElementId;
};

export type Operation = InsertOperation | DeleteOperation;

export type ReplicaSequence = {
  contiguousPrefix: number;
  additional: number[];
};

export type VersionSummary = Record<ReplicaId, ReplicaSequence>;

export type DocumentSnapshot = {
  replicaId: ReplicaId;
  operations: Operation[];
};

type Element = InsertOperation & {
  deleted: boolean;
};

const rootKey = "HEAD";
const replicaIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

function idKey(id: ElementId | null): string {
  return id === null ? rootKey : `${id.replicaId}:${id.counter}`;
}

function compareIds(left: ElementId, right: ElementId): number {
  const replicaOrder = left.replicaId.localeCompare(right.replicaId);
  return replicaOrder !== 0 ? replicaOrder : left.counter - right.counter;
}

function timestampOf(operation: InsertOperation): number {
  return operation.timestamp ?? operation.elementId.counter;
}

function compareSiblings(left: InsertOperation, right: InsertOperation): number {
  const byTimestamp = timestampOf(right) - timestampOf(left);
  return byTimestamp !== 0
    ? byTimestamp
    : compareIds(left.elementId, right.elementId);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isElementId(value: unknown): value is ElementId {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const candidate = value as Partial<ElementId>;
  return (
    typeof candidate.replicaId === "string" &&
    replicaIdPattern.test(candidate.replicaId) &&
    isPositiveInteger(candidate.counter)
  );
}

export function isOperation(value: unknown): value is Operation {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;

  if (candidate.type === "insert") {
    if (
      !isElementId(candidate.elementId) ||
      !(candidate.parentId === null || isElementId(candidate.parentId)) ||
      typeof candidate.value !== "string" ||
      Array.from(candidate.value).length !== 1 ||
      !(candidate.timestamp === undefined || isPositiveInteger(candidate.timestamp))
    ) {
      return false;
    }

    return (
      candidate.parentId === null ||
      idKey(candidate.parentId) !== idKey(candidate.elementId)
    );
  }

  if (candidate.type === "delete") {
    return (
      isElementId(candidate.elementId) &&
      (candidate.operationId === undefined || isElementId(candidate.operationId))
    );
  }

  return false;
}

export class RgaDocument {
  private elements = new Map<string, Element>();
  private children = new Map<string, ElementId[]>();
  private deletedBeforeInsert = new Set<string>();
  private operations = new Map<string, Operation>();
  private nextCounter = 1;
  private clock = 0;

  public constructor(public replicaId: ReplicaId) {}

  public static fromSnapshot(
    snapshot: DocumentSnapshot,
    replicaId: ReplicaId = snapshot.replicaId,
  ): RgaDocument {
    const document = new RgaDocument(replicaId);
    for (const operation of snapshot.operations) {
      document.apply(operation);
    }
    return document;
  }

  public insert(parentId: ElementId | null, value: string): InsertOperation {
    if (Array.from(value).length !== 1) {
      throw new Error("RGA insert currently accepts exactly one character");
    }

    const operation: InsertOperation = {
      type: "insert",
      elementId: { replicaId: this.replicaId, counter: this.nextCounter++ },
      parentId,
      value,
      timestamp: this.clock + 1,
    };
    this.apply(operation);
    return operation;
  }

  public delete(elementId: ElementId): DeleteOperation {
    const operation: DeleteOperation = {
      type: "delete",
      elementId,
      operationId: {
        replicaId: this.replicaId,
        counter: this.nextCounter++,
      },
    };
    this.apply(operation);
    return operation;
  }

  public insertTextAt(index: number, text: string): InsertOperation[] {
    const visible = this.getVisibleElementIds();
    if (!Number.isInteger(index) || index < 0 || index > visible.length) {
      throw new RangeError(`Index ${index} is outside the document`);
    }

    let parentId: ElementId | null = index === 0 ? null : visible[index - 1];
    const operations: InsertOperation[] = [];
    for (const character of Array.from(text)) {
      const operation = this.insert(parentId, character);
      operations.push(operation);
      parentId = operation.elementId;
    }
    return operations;
  }

  public deleteRangeAt(index: number, count: number): DeleteOperation[] {
    const visible = this.getVisibleElementIds();
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(count) ||
      index < 0 ||
      count < 0 ||
      index + count > visible.length
    ) {
      throw new RangeError(`Range ${index}+${count} is outside the document`);
    }

    return visible
      .slice(index, index + count)
      .map((elementId) => this.delete(elementId));
  }

  public apply(operation: Operation): boolean {
    if (!isOperation(operation)) {
      throw new Error("Invalid operation");
    }

    const operationKey = this.operationKey(operation);
    if (this.operations.has(operationKey)) {
      return false;
    }

    this.operations.set(operationKey, operation);
    const operationId = this.operationId(operation);
    if (
      operationId.replicaId === this.replicaId &&
      operationId.counter >= this.nextCounter
    ) {
      this.nextCounter = operationId.counter + 1;
    }
    if (operation.type === "delete") {
      return this.applyDelete(operation.elementId);
    }

    return this.applyInsert(operation);
  }

  public toString(): string {
    return this.linearizedElements()
      .filter((element) => !element.deleted)
      .map((element) => element.value)
      .join("");
  }

  public getVisibleElementIds(): ElementId[] {
    return this.linearizedElements()
      .filter((element) => !element.deleted)
      .map((element) => element.elementId);
  }

  public getOperations(): Operation[] {
    return [...this.operations.values()];
  }

  public toSnapshot(): DocumentSnapshot {
    return { replicaId: this.replicaId, operations: this.getOperations() };
  }

  public compactTombstones(stable: VersionSummary): number {
    const deleteOperations = new Map<string, ElementId[]>();
    for (const operation of this.operations.values()) {
      if (operation.type === "delete") {
        const key = idKey(operation.elementId);
        const ids = deleteOperations.get(key) ?? [];
        ids.push(this.operationId(operation));
        deleteOperations.set(key, ids);
      }
    }

    let removed = 0;
    let progress = true;
    while (progress) {
      progress = false;
      for (const [key, element] of this.elements) {
        const isLeaf = (this.children.get(key)?.length ?? 0) === 0;
        const deleters = deleteOperations.get(key) ?? [];
        if (
          !element.deleted ||
          !isLeaf ||
          !this.summaryContains(stable, element.elementId) ||
          deleters.length === 0 ||
          !deleters.every((id) => this.summaryContains(stable, id))
        ) {
          continue;
        }

        this.elements.delete(key);
        this.children.delete(key);
        const parentKey = idKey(element.parentId);
        const siblings = (this.children.get(parentKey) ?? []).filter(
          (id) => idKey(id) !== key,
        );
        this.children.set(parentKey, siblings);
        removed++;
        progress = true;
      }
    }

    return removed;
  }

  public get elementCount(): number {
    return this.elements.size;
  }

  public get tombstoneCount(): number {
    return [...this.elements.values()].filter((element) => element.deleted)
      .length;
  }

  public hasOperation(operationId: ElementId): boolean {
    return (
      this.operations.has(`insert:${idKey(operationId)}`) ||
      this.operations.has(`delete:${idKey(operationId)}`)
    );
  }

  public getVersionSummary(): VersionSummary {
    const countersByReplica = new Map<ReplicaId, number[]>();
    for (const operation of this.operations.values()) {
      const operationId = this.operationId(operation);
      const counters = countersByReplica.get(operationId.replicaId) ?? [];
      counters.push(operationId.counter);
      countersByReplica.set(operationId.replicaId, counters);
    }

    const summary: VersionSummary = {};
    for (const [replicaId, counters] of countersByReplica) {
      const uniqueCounters = [...new Set(counters)].sort((left, right) => left - right);
      const known = new Set(uniqueCounters);
      let contiguousPrefix = 0;
      while (known.has(contiguousPrefix + 1)) {
        contiguousPrefix++;
      }

      summary[replicaId] = {
        contiguousPrefix,
        additional: uniqueCounters.filter((counter) => counter > contiguousPrefix),
      };
    }
    return summary;
  }

  public getMissingOperations(summary: VersionSummary): Operation[] {
    return [...this.operations.values()].filter(
      (operation) => !this.summaryContains(summary, this.operationId(operation)),
    );
  }

  private operationId(operation: Operation): ElementId {
    return operation.type === "insert"
      ? operation.elementId
      : (operation.operationId ?? operation.elementId);
  }

  private operationKey(operation: Operation): string {
    return `${operation.type}:${idKey(this.operationId(operation))}`;
  }

  private summaryContains(summary: VersionSummary, operationId: ElementId): boolean {
    const replicaSummary = summary[operationId.replicaId];
    if (replicaSummary === undefined) {
      return false;
    }

    return (
      operationId.counter <= replicaSummary.contiguousPrefix ||
      replicaSummary.additional.includes(operationId.counter)
    );
  }

  private applyInsert(operation: InsertOperation): boolean {
    const key = idKey(operation.elementId);
    if (this.elements.has(key)) {
      return false;
    }

    const element: Element = {
      ...operation,
      deleted: this.deletedBeforeInsert.has(key),
    };
    this.elements.set(key, element);
    this.clock = Math.max(this.clock, timestampOf(operation));

    const parentKey = idKey(operation.parentId);
    const siblings = this.children.get(parentKey) ?? [];
    siblings.push(operation.elementId);
    siblings.sort((left, right) =>
      compareSiblings(
        this.elements.get(idKey(left))!,
        this.elements.get(idKey(right))!,
      ),
    );
    this.children.set(parentKey, siblings);
    return true;
  }

  private applyDelete(elementId: ElementId): boolean {
    const key = idKey(elementId);
    const element = this.elements.get(key);

    if (element === undefined) {
      const wasAlreadyPending = this.deletedBeforeInsert.has(key);
      this.deletedBeforeInsert.add(key);
      return !wasAlreadyPending;
    }

    if (element.deleted) {
      return false;
    }

    element.deleted = true;
    return true;
  }

  private linearizedElements(): Element[] {
    const result: Element[] = [];
    const stack: ElementId[] = [...(this.children.get(rootKey) ?? [])].reverse();

    while (stack.length > 0) {
      const id = stack.pop()!;
      const element = this.elements.get(idKey(id));
      if (element === undefined) {
        continue;
      }

      result.push(element);
      const childIds = this.children.get(idKey(id)) ?? [];
      for (let index = childIds.length - 1; index >= 0; index--) {
        stack.push(childIds[index]);
      }
    }

    return result;
  }
}
