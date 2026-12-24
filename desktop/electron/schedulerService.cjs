const fs = require("node:fs");
const path = require("node:path");
const { validateLiveRunPayload } = require("./liveService.cjs");
const { createUpcomingLiveProbe, youtubeVideoId } = require("./upcomingLiveProbe.cjs");

function generateScheduleId() {
  return "sched_" + Date.now().toString(36) + "_" + Math.random().toString(36).substring(2, 7);
}

function sameSource(first, second) {
  if (first === second) return true;
  const videoId = youtubeVideoId(first);
  return videoId !== null && videoId === youtubeVideoId(second);
}

function validateSchedulePayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Schedule payload must be an object.");
  }
  const livePayload = validateLiveRunPayload({
    source_url: value.source_url,
    title: value.title,
    chunk_seconds: value.chunk_seconds,
    start_from_beginning: value.start_from_beginning,
    ...(value.asr_backend !== undefined ? { asr_backend: value.asr_backend } : {})
  });

  const type = value.type === "upcoming" ? "upcoming" : "time";
  let scheduledAt = null;

  if (type === "time") {
    if (!value.scheduled_at) {
      throw new Error("A start date and time is required for scheduled transcription.");
    }
    const parsedDate = new Date(value.scheduled_at);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new Error("Invalid start date and time format.");
    }
    scheduledAt = parsedDate.toISOString();
  }

  const maxMinutes = Number(value.max_minutes ?? 60);
  if (!Number.isInteger(maxMinutes) || maxMinutes < 0 || maxMinutes > 1440) {
    throw new Error("Max recording duration must be an integer between 0 and 1440 minutes.");
  }

  return {
    ...livePayload,
    type,
    scheduled_at: scheduledAt,
    max_minutes: maxMinutes
  };
}

function createSchedulerManager({
  liveService,
  startRun = (payload) => liveService.createRun(payload),
  storagePath,
  fsImpl = fs,
  checkIntervalMs = 5000,
  probeUpcoming = createUpcomingLiveProbe(),
  probeIntervalMs = 15000,
  powerSaveBlockerImpl = null,
  onLog = () => undefined
} = {}) {
  let timer = null;
  let powerSaveBlockerId = null;
  let inFlight = false;
  let submitting = false;
  let activeProbe = null;
  let stopped = false;
  let generation = 0;
  const nextProbeAt = new Map();

  function defaultStoragePath() {
    const projectRoot = liveService?.readiness?.()?.projectRoot;
    if (projectRoot) {
      return path.join(projectRoot, "data", "schedules.json");
    }
    return path.resolve(__dirname, "..", "..", "services", "live-engine", "data", "schedules.json");
  }

  const resolvedStoragePath = storagePath || defaultStoragePath();

  function loadSchedules() {
    try {
      if (!fsImpl.existsSync(resolvedStoragePath)) {
        return [];
      }
      const data = fsImpl.readFileSync(resolvedStoragePath, "utf8");
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      onLog("Failed to load schedules: " + err.message);
      return [];
    }
  }

  function saveSchedules(schedules) {
    try {
      const dir = path.dirname(resolvedStoragePath);
      if (!fsImpl.existsSync(dir)) {
        fsImpl.mkdirSync(dir, { recursive: true });
      }
      fsImpl.writeFileSync(resolvedStoragePath, JSON.stringify(schedules, null, 2), "utf8");
    } catch (err) {
      onLog("Failed to save schedules: " + err.message);
      throw err;
    }
  }

  function updatePowerSaveBlocker(schedules) {
    if (!powerSaveBlockerImpl) return;
    const hasActiveRunning = schedules.some((s) => s.status === "running");
    if (hasActiveRunning && powerSaveBlockerId === null) {
      try {
        powerSaveBlockerId = powerSaveBlockerImpl.start("prevent-app-suspension");
      } catch (err) {
        onLog("Failed to start powerSaveBlocker: " + err.message);
      }
    } else if (!hasActiveRunning && powerSaveBlockerId !== null) {
      try {
        if (powerSaveBlockerImpl.isStarted(powerSaveBlockerId)) {
          powerSaveBlockerImpl.stop(powerSaveBlockerId);
        }
      } catch (err) {
        onLog("Failed to stop powerSaveBlocker: " + err.message);
      } finally {
        powerSaveBlockerId = null;
      }
    }
  }

  function listSchedules() {
    return loadSchedules();
  }

  function findUnchangedSchedule(schedules, expected) {
    return schedules.find((item) => item.id === expected.id && item.status === expected.status
      && item.live_run_id === expected.live_run_id);
  }

  function updateSchedule(expected, changes) {
    // Async probes must not commit their old list over user edits.
    const schedules = loadSchedules();
    const current = findUnchangedSchedule(schedules, expected);
    if (!current) return null;
    Object.assign(current, changes);
    saveSchedules(schedules);
    updatePowerSaveBlocker(schedules);
    return current;
  }

  async function stopRunQuietly(runId) {
    try {
      await liveService.stopRun(runId);
      return true;
    } catch (error) {
      onLog(`예약 실행 중지 실패 (${runId}): ${error.message}`);
      return false;
    }
  }

  function createSchedule(payload) {
    const validated = validateSchedulePayload(payload);
    const schedules = loadSchedules();
    if (validated.type === "upcoming") {
      const existing = schedules.find((item) => item.type === "upcoming"
        && (item.status === "pending" || item.status === "running")
        && sameSource(item.source_url, validated.source_url));
      if (existing) return existing;
    }

    const schedule = {
      id: generateScheduleId(),
      ...validated,
      status: "pending", // 'pending' | 'running' | 'completed' | 'cancelled' | 'failed'
      live_run_id: null,
      created_at: new Date().toISOString(),
      started_at: null,
      ended_at: null,
      error_message: null
    };

    schedules.unshift(schedule);
    saveSchedules(schedules);
    onLog(`예약 등록 완료: ${schedule.title || schedule.source_url} (${schedule.type === "time" ? schedule.scheduled_at : "방송 시작 감지"})`);
    return schedule;
  }

  function cancelProbe(scheduleId) {
    nextProbeAt.delete(scheduleId);
    if (activeProbe?.scheduleId === scheduleId) activeProbe.controller.abort();
  }

  function cancelSchedule(scheduleId) {
    const schedules = loadSchedules();
    const target = schedules.find((s) => s.id === scheduleId);
    if (!target) {
      throw new Error("Schedule not found: " + scheduleId);
    }
    const runToStop = target.status === "running" ? target.live_run_id : null;
    target.status = "cancelled";
    target.ended_at = new Date().toISOString();
    saveSchedules(schedules);
    cancelProbe(scheduleId);
    updatePowerSaveBlocker(schedules);
    if (runToStop) void stopRunQuietly(runToStop);
    onLog(`예약 취소됨: ${target.title || target.source_url}`);
    return target;
  }

  function deleteSchedule(scheduleId) {
    let schedules = loadSchedules();
    const target = schedules.find((s) => s.id === scheduleId);
    const runToStop = target?.status === "running" ? target.live_run_id : null;
    schedules = schedules.filter((s) => s.id !== scheduleId);
    saveSchedules(schedules);
    cancelProbe(scheduleId);
    updatePowerSaveBlocker(schedules);
    if (runToStop) void stopRunQuietly(runToStop);
    return true;
  }

  function isCurrent(tickGeneration) {
    return !stopped && tickGeneration === generation;
  }

  async function submitPending(schedule, tickGeneration, videoId) {
    if (submitting || !isCurrent(tickGeneration)) return;
    const schedules = loadSchedules();
    if (!findUnchangedSchedule(schedules, schedule)) return;

    // A /live link can move to another video between detection and submission.
    const sourceUrl = videoId && youtubeVideoId(schedule.source_url) !== videoId
      ? `https://www.youtube.com/watch?v=${videoId}` : schedule.source_url;
    const duplicate = schedules.some((item) => item.status === "running"
      && (schedule.type === "upcoming" || item.type === "upcoming")
      && sameSource(item.live_source_url || item.source_url, sourceUrl));
    if (duplicate) {
      updateSchedule(schedule, {
        status: "cancelled",
        ended_at: new Date().toISOString(),
        error_message: "같은 방송의 예약 전사가 이미 실행 중입니다."
      });
      return;
    }

    submitting = true;
    try {
      const run = await startRun({
        source_url: sourceUrl,
        title: schedule.title,
        chunk_seconds: schedule.chunk_seconds,
        start_from_beginning: schedule.start_from_beginning,
        ...(schedule.asr_backend !== undefined ? { asr_backend: schedule.asr_backend } : {})
      });
      if (typeof run?.id !== "string" || !run.id) throw new Error("전사 실행 ID를 받지 못했습니다.");
      let updated;
      try {
        if (isCurrent(tickGeneration)) {
          updated = updateSchedule(schedule, {
            status: "running",
            live_run_id: run.id,
            started_at: new Date().toISOString(),
            ...(sourceUrl !== schedule.source_url ? { live_source_url: sourceUrl } : {})
          });
        }
      } catch (error) {
        await stopRunQuietly(run.id);
        throw error;
      }
      if (!updated) {
        // Cancellation/deletion may occur after the start request was sent.
        await stopRunQuietly(run.id);
        return;
      }
      onLog(`예약 전사 시작됨: ${schedule.title || schedule.source_url} (run_id: ${run.id})`);
    } catch (error) {
      onLog(`예약 전사 시작 시도 중 대기/오류: ${error.message}`);
    } finally {
      submitting = false;
    }
  }

  async function checkUpcoming(tickGeneration) {
    if (activeProbe || !isCurrent(tickGeneration)) return;
    const [schedule] = loadSchedules()
      .filter((item) => item.status === "pending" && item.type === "upcoming")
      .sort((a, b) => (nextProbeAt.get(a.id) ?? 0) - (nextProbeAt.get(b.id) ?? 0));
    if (!schedule || (nextProbeAt.get(schedule.id) ?? 0) > Date.now()) return;

    const controller = new AbortController();
    activeProbe = { scheduleId: schedule.id, controller };
    try {
      const videoId = await probeUpcoming(schedule.source_url, { signal: controller.signal });
      if (videoId && !controller.signal.aborted) await submitPending(schedule, tickGeneration, videoId);
    } catch (error) {
      if (!controller.signal.aborted) onLog(`예약 방송 상태 확인 실패, 다시 확인합니다: ${error.message}`);
    } finally {
      if (!controller.signal.aborted && isCurrent(tickGeneration)
        && findUnchangedSchedule(loadSchedules(), schedule)) {
        nextProbeAt.set(schedule.id, Date.now() + probeIntervalMs);
      } else {
        nextProbeAt.delete(schedule.id);
      }
      activeProbe = null;
    }
  }

  async function checkScheduledRuns(tickGeneration) {
    if (inFlight || stopped) return;
    inFlight = true;
    try {
      const now = new Date();
      const schedules = loadSchedules().filter((item) => item.status === "running"
        || (item.status === "pending" && item.type === "time"));
      let liveRuns = [];
      // listRuns can initialize the engine. Check it only when tracking an accepted run.
      if (schedules.some((item) => item.status === "running" && item.live_run_id)) {
        try {
          const runs = await liveService.listRuns();
          if (Array.isArray(runs)) liveRuns = runs;
        } catch {
          // The live engine is temporarily unavailable.
        }
      }

      for (const original of schedules) {
        if (!isCurrent(tickGeneration)) return;
        const schedule = findUnchangedSchedule(loadSchedules(), original);
        if (!schedule) continue;
        if (schedule.status === "pending" && schedule.type === "time") {
          if (schedule.scheduled_at && now >= new Date(schedule.scheduled_at)) {
            await submitPending(schedule, tickGeneration);
          }
        } else if (schedule.status === "running") {
          const startedAt = schedule.started_at ? new Date(schedule.started_at) : null;
          const maxMinutes = Number(schedule.max_minutes || 0);

          // Check if max recording duration reached
          if (startedAt && maxMinutes > 0) {
            const elapsedMinutes = (now.getTime() - startedAt.getTime()) / (60 * 1000);
            if (elapsedMinutes >= maxMinutes) {
              if (schedule.live_run_id) {
                if (!await stopRunQuietly(schedule.live_run_id)) continue;
              }
              if (!isCurrent(tickGeneration)) return;
              const updated = updateSchedule(schedule, {
                status: "completed",
                ended_at: new Date().toISOString()
              });
              if (updated) {
                onLog(`최대 녹화 시간(${maxMinutes}분) 도달로 예약 전사 종료: ${schedule.title || schedule.source_url}`);
              }
              continue;
            }
          }

          // Check status of the live run in the live engine
          if (schedule.live_run_id) {
            const liveRun = liveRuns.find((r) => r.id === schedule.live_run_id);
            if (liveRun) {
              if (liveRun.status === "completed" || liveRun.status === "stopped") {
                updateSchedule(schedule, {
                  status: "completed",
                  ended_at: new Date().toISOString()
                });
              } else if (liveRun.status === "failed") {
                updateSchedule(schedule, {
                  status: "failed",
                  ended_at: new Date().toISOString(),
                  error_message: liveRun.message || "전사 작업 실패"
                });
              }
            }
          }
        }
      }

    } catch (err) {
      onLog("Scheduler tick error: " + err.message);
    } finally {
      inFlight = false;
    }
  }

  async function tick() {
    const tickGeneration = generation;
    await Promise.all([checkScheduledRuns(tickGeneration), checkUpcoming(tickGeneration)]);
  }

  function start() {
    if (timer) return;
    stopped = false;
    generation += 1;
    timer = setInterval(tick, checkIntervalMs);
    tick();
  }

  function stop() {
    stopped = true;
    generation += 1;
    activeProbe?.controller.abort();
    nextProbeAt.clear();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    updatePowerSaveBlocker([]);
  }

  return {
    start,
    stop,
    tick,
    listSchedules,
    createSchedule,
    cancelSchedule,
    deleteSchedule,
    loadSchedules,
    saveSchedules
  };
}

module.exports = {
  generateScheduleId,
  validateSchedulePayload,
  createSchedulerManager
};
