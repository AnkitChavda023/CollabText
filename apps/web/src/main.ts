import {
  RgaDocument,
  isOperation,
  type Operation,
} from "../../../packages/crdt/src/index.js";
import type { PresenceEntry } from "../../../packages/protocol/src/index.js";
import { RelayConnection, type ConnectionStatus } from "./connection.js";
import {
  applyTextChange,
  captureCaret,
  diffText,
  restoreCaret,
  toCodePointIndex,
  toUtf16Index,
} from "./editor-model.js";

function readStorage(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(storage: Storage, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    return;
  }
}

function createClientId(): string {
  const existing = readStorage(sessionStorage, "collabtext:replica");
  if (existing !== null) {
    return existing;
  }

  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const id = `r${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  writeStorage(sessionStorage, "collabtext:replica", id);
  return id;
}

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const params = new URLSearchParams(location.search);
const room = /^[A-Za-z0-9_-]{1,64}$/.test(params.get("room") ?? "")
  ? (params.get("room") as string)
  : "lobby";
const token = params.get("token") ?? "";
const clientId = createClientId();
const name =
  params.get("name") ??
  readStorage(localStorage, "collabtext:name") ??
  `Guest-${clientId.slice(-4)}`;
writeStorage(localStorage, "collabtext:name", name);

const editor = element<HTMLTextAreaElement>("editor");
const status = element<HTMLElement>("status");
const presenceList = element<HTMLUListElement>("presence");
const roomInput = element<HTMLInputElement>("room");
const nameInput = element<HTMLInputElement>("name");
const tokenInput = element<HTMLInputElement>("token");
const connectButton = element<HTMLButtonElement>("connect");

roomInput.value = room;
nameInput.value = name;
tokenInput.value = token;

const snapshotKey = `collabtext:snapshot:${room}`;

function loadDocument(): RgaDocument {
  const stored = readStorage(localStorage, snapshotKey);
  if (stored !== null) {
    try {
      const operations = JSON.parse(stored) as unknown;
      if (Array.isArray(operations) && operations.every(isOperation)) {
        return RgaDocument.fromSnapshot({ replicaId: clientId, operations }, clientId);
      }
    } catch {
      return new RgaDocument(clientId);
    }
  }
  return new RgaDocument(clientId);
}

const doc = loadDocument();
let lastText = doc.toString();
editor.value = lastText;

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePersist(): void {
  if (persistTimer !== null) {
    return;
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    writeStorage(localStorage, snapshotKey, JSON.stringify(doc.getOperations()));
  }, 500);
}

function renderPresence(entries: PresenceEntry[]): void {
  presenceList.replaceChildren();
  for (const entry of entries) {
    const item = document.createElement("li");
    const label = entry.clientId === clientId ? `${entry.name} (you)` : entry.name;
    item.textContent =
      entry.cursor === null ? label : `${label} - cursor at ${entry.cursor}`;
    presenceList.appendChild(item);
  }
}

function renderStatus(value: ConnectionStatus): void {
  const labels: Record<ConnectionStatus, string> = {
    connecting: "Connecting...",
    online: "Online",
    offline: "Offline - retrying",
    unauthorized: "Not authorized for this room",
  };
  status.textContent = labels[value];
  status.dataset.state = value;
  editor.readOnly = value === "unauthorized";
}

function applyRemote(operations: Operation[]): void {
  const selectionStart = toCodePointIndex(editor.value, editor.selectionStart);
  const selectionEnd = toCodePointIndex(editor.value, editor.selectionEnd);
  const startAnchor = captureCaret(doc, selectionStart);
  const endAnchor = captureCaret(doc, selectionEnd);

  let changed = false;
  for (const operation of operations) {
    if (doc.apply(operation)) {
      changed = true;
    }
  }
  if (!changed) {
    return;
  }

  const text = doc.toString();
  if (text !== editor.value) {
    editor.value = text;
    const start = restoreCaret(doc, startAnchor, selectionStart);
    const end = restoreCaret(doc, endAnchor, selectionEnd);
    editor.setSelectionRange(toUtf16Index(text, start), toUtf16Index(text, end));
  }
  lastText = text;
  schedulePersist();
}

const connection = new RelayConnection({
  room,
  clientId,
  name,
  token,
  document: doc,
  applyRemote,
  onPresence: renderPresence,
  onStatus: renderStatus,
});

let cursorTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleCursorUpdate(): void {
  if (cursorTimer !== null) {
    clearTimeout(cursorTimer);
  }
  cursorTimer = setTimeout(() => {
    cursorTimer = null;
    connection.sendCursor(toCodePointIndex(editor.value, editor.selectionStart));
  }, 150);
}

editor.addEventListener("input", () => {
  const change = diffText(lastText, editor.value);
  if (change !== null) {
    applyTextChange(doc, change);
    lastText = doc.toString();
    schedulePersist();
    connection.notifyLocalChange();
  }
  scheduleCursorUpdate();
});

for (const eventName of ["keyup", "click", "focus"]) {
  editor.addEventListener(eventName, scheduleCursorUpdate);
}

connectButton.addEventListener("click", () => {
  const next = new URLSearchParams({
    room: roomInput.value.trim() || "lobby",
    name: nameInput.value.trim(),
  });
  if (tokenInput.value !== "") {
    next.set("token", tokenInput.value);
  }
  location.search = next.toString();
});

window.addEventListener("beforeunload", () => {
  writeStorage(localStorage, snapshotKey, JSON.stringify(doc.getOperations()));
  connection.stop();
});

connection.start();
