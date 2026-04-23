import { describe, expect, it } from "vitest";
import { RgaDocument } from "../packages/crdt/src/index.js";
import {
  applyTextChange,
  captureCaret,
  diffText,
  restoreCaret,
  toCodePointIndex,
  toUtf16Index,
} from "../apps/web/src/editor-model.js";

describe("diffText", () => {
  it("returns null when nothing changed", () => {
    expect(diffText("abc", "abc")).toBeNull();
  });

  it("detects insertions, deletions and replacements", () => {
    expect(diffText("ac", "abc")).toEqual({ start: 1, deleteCount: 0, insertText: "b" });
    expect(diffText("abc", "ac")).toEqual({ start: 1, deleteCount: 1, insertText: "" });
    expect(diffText("abc", "aXc")).toEqual({ start: 1, deleteCount: 1, insertText: "X" });
    expect(diffText("", "hi")).toEqual({ start: 0, deleteCount: 0, insertText: "hi" });
  });

  it("counts surrogate pairs as one character", () => {
    expect(diffText("a😀b", "ab")).toEqual({ start: 1, deleteCount: 1, insertText: "" });
  });
});

describe("applyTextChange", () => {
  it("makes the document match the edited text", () => {
    const document = new RgaDocument("A");
    let text = "";
    for (const next of ["hello", "hello world", "hullo world", "hullo", "", "😀x"]) {
      const change = diffText(text, next);
      if (change !== null) {
        applyTextChange(document, change);
      }
      text = next;
      expect(document.toString()).toBe(next);
    }
  });

  it("returns operations another replica can apply", () => {
    const source = new RgaDocument("A");
    const target = new RgaDocument("B");
    const change = diffText("", "abc");
    for (const operation of applyTextChange(source, change!)) {
      target.apply(operation);
    }

    expect(target.toString()).toBe("abc");
  });
});

describe("caret mapping", () => {
  it("converts between UTF-16 and code point indexes", () => {
    expect(toCodePointIndex("a😀b", 3)).toBe(2);
    expect(toUtf16Index("a😀b", 2)).toBe(3);
  });

  it("keeps the caret after the same character when text is inserted before it", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "abc");
    const anchor = captureCaret(document, 2);

    document.insertTextAt(0, "XY");

    expect(restoreCaret(document, anchor, 2)).toBe(4);
  });

  it("falls back when the anchored character was deleted", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "abc");
    const anchor = captureCaret(document, 2);

    document.deleteRangeAt(1, 1);

    expect(restoreCaret(document, anchor, 2)).toBe(2);
  });

  it("restores the start of the document", () => {
    const document = new RgaDocument("A");
    document.insertTextAt(0, "abc");

    expect(restoreCaret(document, captureCaret(document, 0), 0)).toBe(0);
  });
});
