import test from "node:test";
import assert from "node:assert/strict";

import { copyTextForRun, splitTranscriptForCopy } from "./liveTranscriptFormatting.js";

test("copyTextForRun keeps the first timestamp for each minute", () => {
  const copied = copyTextForRun({
    title: "라이브 방송",
    transcript: [
      "[00:00:02 - 00:00:05] 첫 문장",
      "[00:00:06 - 00:00:09] 같은 분의 이어지는 문장",
      "[00:01:00 - 00:01:04] 다음 분의 문장"
    ].join("\n")
  });

  assert.equal(
    copied,
    [
      "라이브 방송",
      "",
      "00:02",
      "첫 문장 같은 분의 이어지는 문장",
      "",
      "01:00",
      "다음 분의 문장"
    ].join("\n")
  );
});

test("splitTranscriptForCopy creates self-contained parts", () => {
  const chunks = splitTranscriptForCopy({
    title: "긴 라이브 방송",
    transcript: [
      "[00:00:02 - 00:00:05] 첫 번째 문장",
      "[00:01:02 - 00:01:05] 두 번째 문장",
      "[00:02:02 - 00:02:05] 세 번째 문장"
    ].join("\n")
  }, 20);

  assert.equal(chunks.length, 3);
  assert.match(chunks[0].text, /긴 라이브 방송/);
  assert.match(chunks[0].text, /전사문 1\/3부/);
  assert.match(chunks[0].text, /00:02/);
  assert.doesNotMatch(chunks[0].text, /01:02/);
  assert.match(chunks[2].text, /전사문 3\/3부/);
  assert.match(chunks[2].text, /02:02/);
});
