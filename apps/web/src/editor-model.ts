import {
  type ElementId,
  type Operation,
  type RgaDocument,
} from "../../../packages/crdt/src/index.js";

export type TextChange = {
  start: number;
  deleteCount: number;
  insertText: string;
};

export function diffText(before: string, after: string): TextChange | null {
  const oldChars = Array.from(before);
  const newChars = Array.from(after);

  let start = 0;
  while (
    start < oldChars.length &&
    start < newChars.length &&
    oldChars[start] === newChars[start]
  ) {
    start++;
  }

  let oldEnd = oldChars.length;
  let newEnd = newChars.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldChars[oldEnd - 1] === newChars[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  if (start === oldEnd && start === newEnd) {
    return null;
  }

  return {
    start,
    deleteCount: oldEnd - start,
    insertText: newChars.slice(start, newEnd).join(""),
  };
}

export function applyTextChange(
  document: RgaDocument,
  change: TextChange,
): Operation[] {
  const deletes = document.deleteRangeAt(change.start, change.deleteCount);
  const inserts = document.insertTextAt(change.start, change.insertText);
  return [...deletes, ...inserts];
}

export function toCodePointIndex(text: string, utf16Index: number): number {
  return Array.from(text.slice(0, utf16Index)).length;
}

export function toUtf16Index(text: string, codePointIndex: number): number {
  return Array.from(text).slice(0, codePointIndex).join("").length;
}

export function captureCaret(
  document: RgaDocument,
  caret: number,
): ElementId | null {
  if (caret <= 0) {
    return null;
  }
  return document.getVisibleElementIds()[caret - 1] ?? null;
}

export function restoreCaret(
  document: RgaDocument,
  anchor: ElementId | null,
  fallback: number,
): number {
  const visible = document.getVisibleElementIds();
  if (anchor === null) {
    return 0;
  }

  const index = visible.findIndex(
    (id) => id.replicaId === anchor.replicaId && id.counter === anchor.counter,
  );
  return index === -1 ? Math.min(fallback, visible.length) : index + 1;
}
