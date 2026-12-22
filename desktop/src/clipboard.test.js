import test from "node:test";
import assert from "node:assert/strict";

import { copyText } from "./clipboard.js";

function replaceGlobal(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  });
}

function browserFixture(t, { writeText, copied = true, copyError } = {}) {
  const state = { removed: false, focusRestored: false, value: "", commands: [] };
  const textarea = {
    style: {},
    setAttribute: () => undefined,
    focus: () => undefined,
    select: () => { state.value = textarea.value; },
    remove: () => { state.removed = true; }
  };
  replaceGlobal(t, "navigator", { clipboard: writeText ? { writeText } : undefined });
  replaceGlobal(t, "document", {
    activeElement: { focus: () => { state.focusRestored = true; } },
    body: { appendChild: () => undefined },
    createElement: () => textarea,
    execCommand: (command) => {
      state.commands.push(command);
      if (copyError) throw copyError;
      return copied;
    }
  });
  return state;
}

test("desktop copy preserves long Korean text and bypasses browser permissions", async (t) => {
  const state = browserFixture(t, { writeText: async () => { throw new Error("Permission denied"); } });
  const text = `혁별이 방송\n\n${" 긴 전사문입니다.\n".repeat(8000)}  `;
  let written;
  await copyText(text, { writeClipboardText: async (value) => { written = value; } });
  assert.equal(written, text);
  assert.deepEqual(state.commands, []);
});

test("desktop copy reports a native write failure", async () => {
  await assert.rejects(copyText("방송", {
    writeClipboardText: async () => { throw new Error("Native clipboard unavailable"); }
  }), /Native clipboard unavailable/);
});

test("browser copy uses the standard API when available", async (t) => {
  let written;
  const state = browserFixture(t, { writeText: async (value) => { written = value; } });
  await copyText("제목\n\n전사문", {});
  assert.equal(written, "제목\n\n전사문");
  assert.deepEqual(state.commands, []);
});

test("a rejected browser clipboard write falls back and restores focus", async (t) => {
  const state = browserFixture(t, { writeText: async () => { throw new Error("Document is not focused"); } });
  await copyText("제목\n\n전사문", {});
  assert.equal(state.value, "제목\n\n전사문");
  assert.deepEqual(state.commands, ["copy"]);
  assert.equal(state.removed, true);
  assert.equal(state.focusRestored, true);
});

test("legacy copy reports failure and always removes its temporary field", async (t) => {
  const state = browserFixture(t, { copied: false });
  await assert.rejects(copyText("방송", {}), /클립보드에 복사하지 못했습니다/);
  assert.equal(state.removed, true);
  assert.equal(state.focusRestored, true);
});

test("legacy copy cleans up even when the browser throws", async (t) => {
  const state = browserFixture(t, { copyError: new Error("Copy denied") });
  await assert.rejects(copyText("방송", {}), /Copy denied/);
  assert.equal(state.removed, true);
  assert.equal(state.focusRestored, true);
});
