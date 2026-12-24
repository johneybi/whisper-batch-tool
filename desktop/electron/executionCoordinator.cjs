function executionError(statusCode, reason, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.reason = reason;
  return error;
}

// Reserve before any asynchronous probe so all entry points share one gate.
function createExecutionCoordinator({
  liveService,
  isClosing = () => false,
  isFileActive = () => false
} = {}) {
  if (typeof liveService?.hasActiveRuns !== "function" || typeof liveService?.createRun !== "function") {
    throw new TypeError("A live service with run creation and status probing is required.");
  }
  let fileReserved = false;
  let liveStarting = 0;

  function state() {
    const fileBusy = fileReserved || Boolean(isFileActive());
    return { fileBusy, liveStarting, busy: fileBusy || liveStarting > 0 };
  }

  function assertOpen() {
    if (isClosing()) {
      throw executionError(503, "closing", "The app is closing and cannot accept a transcription request.");
    }
  }

  function beginFile(runFile) {
    assertOpen();
    if (state().busy) {
      throw executionError(409, "busy", "The app is busy with another transcription task.");
    }
    if (typeof runFile !== "function") throw new TypeError("A file transcription callback is required.");
    fileReserved = true;
    return (async () => {
      try {
        if (await liveService.hasActiveRuns()) {
          throw executionError(409, "live-transcription", "Live transcription is running. Stop it first to avoid GPU memory conflicts.");
        }
        assertOpen();
        return await runFile();
      } finally {
        fileReserved = false;
      }
    })();
  }

  function startLive(payload) {
    assertOpen();
    if (state().fileBusy) {
      throw executionError(409, "file-transcription", "File transcription is running. Stop it before starting live transcription.");
    }
    liveStarting += 1;
    return (async () => {
      try {
        return await liveService.createRun(payload);
      } finally {
        liveStarting -= 1;
      }
    })();
  }

  return { beginFile, startLive, state };
}

module.exports = { createExecutionCoordinator };
