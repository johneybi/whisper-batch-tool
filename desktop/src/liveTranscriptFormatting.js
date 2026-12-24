export function timestampToSeconds(value) {
  const parts = String(value || "").split(":").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return 0;
  return (parts[0] * 3600) + (parts[1] * 60) + parts[2];
}

export function transcriptTimeLabel(seconds) {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const minutes = Math.floor(safe / 60);
  const remaining = safe % 60;
  return `${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`;
}

export function buildTranscriptBlocks(transcript, { group = true } = {}) {
  const blocks = [];
  let current = null;
  let lastTimestampMinute = -1;

  String(transcript || "").split("\n").forEach((line, index) => {
    const matched = line.match(/^\[(\d{2}:\d{2}:\d{2})\s*-\s*(\d{2}:\d{2}:\d{2})\]\s*(.+)$/);
    if (!matched) return;
    const startSeconds = timestampToSeconds(matched[1]);
    const endSeconds = timestampToSeconds(matched[2]);
    const text = matched[3].trim();
    if (!text) return;
    const minute = Math.floor(startSeconds / 60);
    const needsNewBlock = !group || !current || minute !== current.minute || (current.text.length + text.length > 140);
    if (needsNewBlock) {
      current = {
        id: `${startSeconds}-${index}`,
        startSeconds,
        endSeconds,
        minute,
        showTimestamp: !group || minute !== lastTimestampMinute,
        text
      };
      blocks.push(current);
      lastTimestampMinute = minute;
      return;
    }
    current.text = `${current.text} ${text}`;
    current.endSeconds = endSeconds;
  });

  return blocks;
}

export const TRANSCRIPT_COPY_CHUNK_CHAR_LIMIT = 12000;

function formatTranscriptBlockForCopy(block, forceTimestamp = false) {
  const timestamp = (forceTimestamp || block.showTimestamp) ? `${transcriptTimeLabel(block.startSeconds)}\n` : "";
  return `${timestamp}${block.text}`;
}

export function copyTextForRun(run) {
  const body = buildTranscriptBlocks(run.transcript)
    .map((block, index) => formatTranscriptBlockForCopy(block, index === 0))
    .join("\n\n") || String(run.transcript || "").trim();
  return [run.title || "YouTube live", body].filter(Boolean).join("\n\n");
}

export function splitTranscriptForCopy(run, maxChars = TRANSCRIPT_COPY_CHUNK_CHAR_LIMIT) {
  const blocks = buildTranscriptBlocks(run.transcript);
  if (blocks.length === 0) return [];

  const chunks = [];
  let currentBlocks = [];
  let currentChars = 0;

  blocks.forEach((block) => {
    const blockText = formatTranscriptBlockForCopy(block, currentBlocks.length === 0);
    const separatorChars = currentBlocks.length > 0 ? 2 : 0;
    if (currentBlocks.length > 0 && currentChars + separatorChars + blockText.length > maxChars) {
      chunks.push(currentBlocks);
      currentBlocks = [];
      currentChars = 0;
    }
    currentBlocks.push(block);
    currentChars += (currentBlocks.length > 1 ? 2 : 0) + formatTranscriptBlockForCopy(block, currentBlocks.length === 1).length;
  });
  if (currentBlocks.length > 0) chunks.push(currentBlocks);

  const total = chunks.length;
  return chunks.map((chunk, index) => {
    const body = chunk
      .map((block, blockIndex) => formatTranscriptBlockForCopy(block, blockIndex === 0))
      .join("\n\n");
    return {
      index: index + 1,
      total,
      text: [
        run.title || "YouTube live",
        `전사문 ${index + 1}/${total}부`,
        body
      ].join("\n\n"),
      charCount: body.length
    };
  });
}
