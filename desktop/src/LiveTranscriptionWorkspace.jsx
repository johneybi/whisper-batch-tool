import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, ArrowLeft, ArrowRight, CalendarClock, Check, ChevronDown, ChevronRight, Copy, Info, ListFilter, Loader2, Play, Plus, Radio, RefreshCw, Rss, Search, Square, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { copyText } from "./clipboard";
import { buildTranscriptBlocks, copyTextForRun, splitTranscriptForCopy, transcriptTimeLabel } from "./liveTranscriptFormatting";
import { ACTIVE_RUN_STATES, isEmptyFailedRun, visibleLiveRuns } from "./liveRunList";
import { ChannelAutomationPanel } from "./ChannelAutomationPanel";
import radioImage from "../electron/splash/SOROK-Radio-Blue.png";
import typewriterImage from "../electron/splash/SOROK-Typewriter-Blue.png";
import "./liveWorkspace.css";

const ACTIVE_STATES = ACTIVE_RUN_STATES;
const TERMINAL_STATES = new Set(["completed", "failed", "stopped"]);
const WORKSPACE_TABS = [
  { id: "live", label: "실시간 작업 현황", Icon: Radio },
  { id: "schedules", label: "예약 목록", Icon: CalendarClock },
  { id: "channels", label: "채널 자동 전사", Icon: Rss }
];
const HISTORY_DATE = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric", weekday: "long" });
const SCHEDULE_DATE = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric", weekday: "short" });
const SCHEDULE_TIME = new Intl.DateTimeFormat("ko-KR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const SCHEDULE_STATUS = { running: "전사 중", pending: "예약 대기", completed: "완료", cancelled: "취소", failed: "실패" };
const RECORDING_LIMITS = [30, 60, 90, 120, 0];

function durationLabel(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const remaining = Math.floor(safe % 60);
  return [hours, minutes, remaining].map((value) => String(value).padStart(2, "0")).join(":");
}

function statusLabel(run) {
  return {
    queued: "대기 중",
    probing: run.source_type === "windows_app" ? "앱 확인 중" : "방송 확인 중",
    capturing: "캡처 중",
    transcribing: "전사 중",
    reconnecting: "재연결 중",
    draining: "마지막 전사 처리 중",
    stopping: "중지 중",
    completed: "완료",
    failed: "실패",
    stopped: "중지됨"
  }[run.status] || run.message || run.status;
}

function statusHint(run) {
  if (run.source_type === "windows_app") {
    if (["failed", "interrupted", "stopped"].includes(run.status) || run.transcribe === false) return run.message;
    if (run.status === "probing") return "선택한 앱과 오디오 캡처를 확인하고 있습니다.";
  }
  if (run.transcript) return "전사문이 들어오고 있습니다. 아래 창에서 내용을 확인하세요.";
  if (run.status === "capturing") return "오디오를 모으는 중입니다. 첫 청크 수집 후 전사문이 표시됩니다.";
  if (run.status === "transcribing") return "전사 엔진이 수집한 오디오를 처리하고 있습니다.";
  if (run.status === "probing") return "YouTube 방송 상태와 오디오 소스를 확인하고 있습니다.";
  if (run.status === "queued") return "다른 전사 작업이 끝날 때까지 대기 중입니다.";
  if (run.status === "reconnecting") return "방송 연결을 다시 시도하고 있습니다.";
  return run.message || statusLabel(run);
}

function historyGroups(runs) {
  const groups = [];
  for (const run of runs) {
    const date = run.created_at ? new Date(run.created_at) : null;
    const validDate = date && Number.isFinite(date.getTime());
    const key = validDate ? date.toDateString() : "unknown";
    if (groups.at(-1)?.key !== key) {
      groups.push({ key, label: validDate ? HISTORY_DATE.format(date) : "날짜 정보 없음", runs: [] });
    }
    groups.at(-1).runs.push(run);
  }
  return groups;
}

function runPreview(run) {
  const text = String(run.transcript || "").trimEnd();
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);
  return lastLine.replace(/^\[\d{2}:\d{2}:\d{2}\s*-\s*\d{2}:\d{2}:\d{2}\]\s*/, "") || statusHint(run);
}

function runTone(run) {
  if (run.status === "failed") return "error";
  if (run.status === "reconnecting" || run.status === "interrupted") return "warning";
  if (["queued", "probing"].includes(run.status)) return "pending";
  return ACTIVE_STATES.has(run.status) ? "live" : "neutral";
}

function getDefaultScheduledDateTime() {
  const now = new Date(Date.now() + 10 * 60 * 1000);
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const hours = String(now.getHours()).padStart(2, "0");
  const minutes = String(now.getMinutes()).padStart(2, "0");
  return {
    date: `${year}-${month}-${day}`,
    time: `${hours}:${minutes}`
  };
}

function updatedAtLabel(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(date);
}

function appInputKey(item) {
  return `${item.pid}:${item.process_started}:${item.window_id}`;
}

export function LiveTranscriptionWorkspace({
  api, onLog, onOpenSettings, onOpenLog,
  liveDefaults: { chunkSeconds: defaultChunkSeconds = 10, startFromBeginning: defaultStartFromBeginning = true, maxMinutes: defaultMaxMinutes = 60 } = {}
}) {
  const [service, setService] = useState({ ready: false, running: false, loading: true, detail: "실시간 엔진 시작 중..." });
  const [engineRevision, setEngineRevision] = useState(0);
  useEffect(() => api.onLiveEngineChanged?.(() => setEngineRevision(value => value + 1)), [api]);
  const [runs, setRuns] = useState([]);
  const [showEmptyFailures, setShowEmptyFailures] = useState(false);
  const [visibleRunLimit, setVisibleRunLimit] = useState(50);
  const [historyQuery, setHistoryQuery] = useState("");
  const [scheduleFilter, setScheduleFilter] = useState("all");
  const [schedules, setSchedules] = useState([]);
  const [activeTab, setActiveTab] = useState("live");

  const [execMode, setExecMode] = useState("instant");
  const [scheduleType, setScheduleType] = useState("time");
  const defaultDt = useMemo(() => getDefaultScheduledDateTime(), []);
  const [scheduledDate, setScheduledDate] = useState(defaultDt.date);
  const [scheduledTime, setScheduledTime] = useState(defaultDt.time);
  const [maxMinutes, setMaxMinutes] = useState(defaultMaxMinutes);
  const [customMaxMinutes, setCustomMaxMinutes] = useState(!RECORDING_LIMITS.includes(defaultMaxMinutes));

  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceType, setSourceType] = useState("youtube");
  const [appInputs, setAppInputs] = useState({ available: false, windows: [], detail: "앱 목록을 불러오고 있습니다." });
  const [appKey, setAppKey] = useState("");
  const [asrOptions, setAsrOptions] = useState([]);
  const [asrBackend, setAsrBackend] = useState("");
  const [recordAudio, setRecordAudio] = useState(true);
  const [recordVideo, setRecordVideo] = useState(false);
  const [transcribe, setTranscribe] = useState(true);
  const [chatEvents, setChatEvents] = useState([]);
  const [chatOffset, setChatOffset] = useState(0);
  const [chatMessage, setChatMessage] = useState("");
  const [chatImporting, setChatImporting] = useState(false);
  const [chunkSeconds, setChunkSeconds] = useState(defaultChunkSeconds);
  const [startFromBeginning, setStartFromBeginning] = useState(defaultStartFromBeginning);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [copyError, setCopyError] = useState("");
  const sourceInput = useRef(null);
  const returnTab = useRef("live");
  const liveList = useRef(null);
  const listScrollTop = useRef(0);
  const pendingListFocus = useRef(null);
  const runButtons = useRef(new Map());
  const readerHeading = useRef(null);
  const refreshVersion = useRef(0);
  const appliedRefreshVersion = useRef(0);
  const transcriptRefs = useRef(new Map());
  const transcriptScrollState = useRef(new Map());
  const previousTranscriptByRun = useRef(new Map());
  const incomingHighlightTimer = useRef(null);
  const [recentBlockIds, setRecentBlockIds] = useState(new Set());
  const [selectedRunId, setSelectedRunId] = useState(null);
  const [copiedRunId, setCopiedRunId] = useState(null);
  const copyFeedbackTimer = useRef(null);
  const [copiedChunkKey, setCopiedChunkKey] = useState(null);
  const copyChunkFeedbackTimer = useRef(null);

  const runIds = useMemo(() => new Set(runs.map((run) => run.id)), [runs]);
  const emptyFailureCount = useMemo(() => runs.filter(isEmptyFailedRun).length, [runs]);
  const listedRuns = useMemo(() => visibleLiveRuns(runs, { showEmptyFailures }), [runs, showEmptyFailures]);
  const activeRuns = listedRuns.filter((run) => ACTIVE_STATES.has(run.status));
  const query = historyQuery.trim().toLocaleLowerCase("ko-KR");
  const historyRuns = useMemo(() => listedRuns.filter((run) => !ACTIVE_STATES.has(run.status) && (!query
    || [run.title, run.transcript].some((value) => String(value || "").toLocaleLowerCase("ko-KR").includes(query)))), [listedRuns, query]);
  const plannedSchedules = schedules.filter((item) => item.status === "pending" || item.status === "running");
  const pastSchedules = schedules.filter((item) => item.status !== "pending" && item.status !== "running"
    && (scheduleFilter === "all" || item.status === scheduleFilter));
  const lastRunUpdate = activeRuns.reduce((latest, run) => Math.max(latest, Date.parse(run.updated_at) || 0), 0);
  const selectedRun = useMemo(() => runs.find((run) => run.id === selectedRunId) || null, [runs, selectedRunId]);
  const currentChatRun = useRef(null);
  const chatRevision = useRef(0);
  currentChatRun.current = selectedRunId;
  const selectedTranscript = selectedRun?.transcript;
  const selectedBlocks = useMemo(() => buildTranscriptBlocks(selectedTranscript), [selectedTranscript]);
  const isAppInput = sourceType === "windows_app";
  const selectedInput = appInputs.windows.find(item => appInputKey(item) === appKey);
  const selectedBackend = asrOptions.find(item => item.backend === (asrBackend || service.asr?.backend));
  const hasAppChat = selectedRun?.source_type === "windows_app" && Boolean(selectedRun.capture_started_at);
  const liveAppChat = hasAppChat && ACTIVE_STATES.has(selectedRun.status);
  const timeline = useMemo(() => {
    if (!chatEvents.length) return selectedBlocks;
    return [...buildTranscriptBlocks(selectedTranscript, { group: false }), ...chatEvents.map((event, index) => ({
      id: `chat-${index}`, startSeconds: event.time_seconds, showTimestamp: true, text: event.text, sender: event.sender, chat: true
    }))].sort((a, b) => a.startSeconds - b.startSeconds);
  }, [selectedBlocks, selectedTranscript, chatEvents]);
  const selectedRunCopyChunks = useMemo(() => selectedRun ? splitTranscriptForCopy(selectedRun) : [], [selectedRun]);

  const refreshAppInputs = useCallback(async () => {
    try {
      const result = await api.listAppInputs();
      setAppInputs(result);
      setAppKey(previous => result.windows.some(item => appInputKey(item) === previous) ? previous : "");
    } catch (inputError) {
      setAppInputs({ available: false, windows: [], detail: inputError.message });
      setAppKey("");
    }
  }, [api]);

  useEffect(() => {
    if (service.ready && isAppInput) void refreshAppInputs();
  }, [service.ready, isAppInput, refreshAppInputs]);

  useEffect(() => {
    if (!service.ready || !api.listAsrOptions) return;
    let disposed = false;
    api.listAsrOptions().then(options => { if (!disposed) setAsrOptions(options); })
      .catch(() => { if (!disposed) setAsrOptions([]); });
    return () => { disposed = true; };
  }, [api, service.ready, engineRevision]);

  useEffect(() => {
    let disposed = false;
    const revision = ++chatRevision.current;
    setChatEvents([]);
    setChatOffset(0);
    setChatMessage("");
    if (hasAppChat && api.getZoomChat) api.getZoomChat(selectedRunId)
      .then(events => { if (!disposed && revision === chatRevision.current) setChatEvents(events); })
      .catch(error => { if (!disposed && revision === chatRevision.current) setChatMessage(error.message); });
    return () => { disposed = true; };
  }, [api, selectedRunId, hasAppChat]);

  useEffect(() => {
    if (!liveAppChat || !api.getZoomChat) return;
    let disposed = false;
    const timer = window.setInterval(() => {
      if (chatImporting) return;
      const revision = ++chatRevision.current;
      api.getZoomChat(selectedRunId).then(events => {
        if (!disposed && revision === chatRevision.current) setChatEvents(events);
      }).catch(error => { if (!disposed && revision === chatRevision.current) setChatMessage(error.message); });
    }, 2500);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [api, liveAppChat, selectedRunId, chatImporting]);

  async function importSelectedChat() {
    const runId = selectedRunId;
    ++chatRevision.current;
    setChatImporting(true);
    setChatMessage("");
    try {
      const result = await api.importZoomChat(runId, Number(chatOffset));
      if (result && currentChatRun.current === runId) {
        setChatEvents(result.events);
        setChatMessage(result.parsed_count ? `공개 메시지 ${result.parsed_count}개 가져옴 · 총 ${result.events.length}개` : "공개 메시지를 찾지 못했습니다. 수신 범위가 Everyone으로 명시된 메시지만 가져옵니다.");
      }
    } catch (chatError) {
      if (currentChatRun.current === runId) setChatMessage(chatError.message);
    } finally {
      setChatImporting(false);
    }
  }

  useEffect(() => setChunkSeconds(defaultChunkSeconds), [defaultChunkSeconds]);
  useEffect(() => setStartFromBeginning(defaultStartFromBeginning), [defaultStartFromBeginning]);
  useEffect(() => {
    setMaxMinutes(defaultMaxMinutes);
    setCustomMaxMinutes(!RECORDING_LIMITS.includes(defaultMaxMinutes));
  }, [defaultMaxMinutes]);

  useLayoutEffect(() => {
    if (activeTab !== "live") return;
    if (selectedRunId) {
      readerHeading.current?.focus({ preventScroll: true });
      return;
    }
    if (!liveList.current) return;
    liveList.current.scrollTop = listScrollTop.current;
    runButtons.current.get(pendingListFocus.current)?.focus({ preventScroll: true });
    pendingListFocus.current = null;
  }, [activeTab, selectedRunId]);

  const captureTranscriptScroll = useCallback(() => {
    transcriptRefs.current.forEach((element, runId) => {
      if (!element) return;
      const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
      transcriptScrollState.current.set(runId, {
        scrollTop: element.scrollTop,
        followTail: distanceFromBottom <= 24
      });
    });
  }, []);

  useLayoutEffect(() => {
    const element = transcriptRefs.current.get(selectedRunId);
    const previous = transcriptScrollState.current.get(selectedRunId);
    if (element && previous) element.scrollTop = previous.followTail ? element.scrollHeight : previous.scrollTop;
  }, [selectedRunId, selectedTranscript]);

  const markIncomingTranscriptBlocks = useCallback((nextRuns) => {
    const incomingIds = [];
    nextRuns.forEach((run) => {
      const previousTranscript = previousTranscriptByRun.current.get(run.id);
      const nextTranscript = String(run.transcript || "");
      if (previousTranscript && nextTranscript.length > previousTranscript.length) {
        buildTranscriptBlocks(nextTranscript).slice(-2).forEach((block) => incomingIds.push(block.id));
      }
      previousTranscriptByRun.current.set(run.id, nextTranscript);
    });
    if (incomingIds.length === 0) return;
    setRecentBlockIds(new Set(incomingIds));
    if (incomingHighlightTimer.current) window.clearTimeout(incomingHighlightTimer.current);
    incomingHighlightTimer.current = window.setTimeout(() => setRecentBlockIds(new Set()), 2400);
  }, []);
  const refreshData = useCallback(async (includeHistory = false) => {
    const version = ++refreshVersion.current;
    const [nextRuns, nextSchedules] = await Promise.allSettled([api.listLiveRuns(includeHistory === true), api.listSchedules?.()]);
    if (version <= appliedRefreshVersion.current) return;
    appliedRefreshVersion.current = version;
    if (nextRuns.status === "fulfilled") {
      markIncomingTranscriptBlocks(nextRuns.value);
      captureTranscriptScroll();
      setRuns(previous => {
        if (includeHistory === true) return nextRuns.value;
        const currentIds = new Set(nextRuns.value.map(run => run.id));
        return [...nextRuns.value, ...previous.filter(run => !currentIds.has(run.id) && !ACTIVE_STATES.has(run.status))];
      });
    }
    if (nextSchedules.status === "fulfilled" && nextSchedules.value) setSchedules(nextSchedules.value);
    setRefreshError([nextRuns, nextSchedules].find((result) => result.status === "rejected")?.reason?.message || "");
  }, [api, captureTranscriptScroll, markIncomingTranscriptBlocks]);

  useEffect(() => {
    let disposed = false;
    let timer;
    setRefreshError("");
    setError("");
    api.initializeLiveService()
      .then(async (state) => {
        if (disposed) return;
        setService({ ...state, loading: false, detail: state.detail || (state.running ? "실시간 엔진 준비 완료" : "실시간 엔진을 시작하지 못했습니다.") });
        if (state.paused) {
          return api.listSchedules?.().then(items => {
            if (!disposed) setSchedules(items);
          }).catch(error => {
            if (!disposed) setRefreshError(error.message);
          });
        }
        if (!state.ready) return;
        await refreshData(true);
        if (disposed) return;
        timer = window.setInterval(refreshData, 1500);
      })
      .catch((initializeError) => {
        if (disposed) return;
        setService({ ready: false, running: false, loading: false, detail: initializeError.message });
        setError(initializeError.message);
      });
    return () => {
      disposed = true;
      appliedRefreshVersion.current = refreshVersion.current;
      if (timer) window.clearInterval(timer);
      if (incomingHighlightTimer.current) window.clearTimeout(incomingHighlightTimer.current);
      if (copyFeedbackTimer.current) window.clearTimeout(copyFeedbackTimer.current);
      if (copyChunkFeedbackTimer.current) window.clearTimeout(copyChunkFeedbackTimer.current);
    };
  }, [api, refreshData, engineRevision]);

  async function handleFormSubmit(event) {
    event.preventDefault();
    if (isAppInput ? !selectedInput : !sourceUrl.trim()) return;

    setSubmitting(true);
    setError("");

    if (execMode === "instant" || isAppInput) {
      try {
        const run = await api.startLiveTranscription({
          ...(isAppInput ? { source_type: "windows_app", app_input: selectedInput, record_audio: recordAudio || recordVideo,
            record_video: recordVideo, transcribe } : { source_url: sourceUrl }),
          ...(asrBackend && (!isAppInput || transcribe) ? { asr_backend: asrBackend } : {}),
          chunk_seconds: Number(chunkSeconds),
          start_from_beginning: startFromBeginning
        });
        appliedRefreshVersion.current = refreshVersion.current;
        captureTranscriptScroll();
        setRuns((previous) => [run, ...previous.filter((item) => item.id !== run.id)]);
        setSourceUrl("");
        setActiveTab("live");
        onLog?.(`실시간 전사 시작: ${run.title || run.source_url}`, "success");
      } catch (startError) {
        setError(startError.message);
        onLog?.(`실시간 전사 시작 실패: ${startError.message}`, "error");
      } finally {
        setSubmitting(false);
      }
    } else {
      try {
        let scheduledAt = null;
        if (scheduleType === "time") {
          const dtString = `${scheduledDate}T${scheduledTime}:00`;
          const parsed = new Date(dtString);
          if (Number.isNaN(parsed.getTime())) {
            throw new Error("올바른 예약 날짜와 시간을 입력해주세요.");
          }
          scheduledAt = parsed.toISOString();
        }

        const newSched = await api.createSchedule({
          source_url: sourceUrl,
          type: scheduleType,
          scheduled_at: scheduledAt,
          max_minutes: Number(maxMinutes),
          chunk_seconds: Number(chunkSeconds),
          start_from_beginning: startFromBeginning,
          ...(asrBackend ? { asr_backend: asrBackend } : {})
        });

        appliedRefreshVersion.current = refreshVersion.current;
        setSchedules((prev) => [newSched, ...prev.filter((item) => item.id !== newSched.id)]);
        setSourceUrl("");
        setActiveTab("schedules");
        onLog?.(`예약 등록 완료: ${newSched.source_url}`, "success");
      } catch (schedError) {
        setError(schedError.message);
        onLog?.(`예약 등록 실패: ${schedError.message}`, "error");
      } finally {
        setSubmitting(false);
      }
    }
  }

  async function stopRun(runId) {
    try {
      const run = await api.stopLiveTranscription(runId);
      appliedRefreshVersion.current = refreshVersion.current;
      captureTranscriptScroll();
      setRuns((previous) => previous.map((item) => item.id === run.id ? run : item));
      onLog?.(`실시간 전사 중지 요청: ${run.title}`, "warn");
    } catch (stopError) {
      setError(stopError.message);
    }
  }

  async function handleCancelSchedule(scheduleId) {
    try {
      await api.cancelSchedule(scheduleId);
      appliedRefreshVersion.current = refreshVersion.current;
      refreshData();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleDeleteSchedule(scheduleId) {
    try {
      await api.deleteSchedule(scheduleId);
      appliedRefreshVersion.current = refreshVersion.current;
      refreshData();
    } catch (err) {
      setError(err.message);
    }
  }
  async function copyRun(run) {
    setCopyError("");
    try {
      await copyText(copyTextForRun(run), api);
      setCopiedRunId(run.id);
      if (copyFeedbackTimer.current) window.clearTimeout(copyFeedbackTimer.current);
      copyFeedbackTimer.current = window.setTimeout(() => setCopiedRunId(null), 1800);
      onLog?.(`제목과 전사문을 복사했습니다: ${run.title || "YouTube live"}`, "success");
    } catch (copyError) {
      const message = copyError.message || "클립보드에 복사하지 못했습니다.";
      setCopyError(message);
      onLog?.(`복사 실패: ${message}`, "error");
    }
  }

  async function copyRunChunk(run, chunk) {
    setCopyError("");
    try {
      await copyText(chunk.text, api);
      const chunkKey = `${run.id}:${chunk.index}`;
      setCopiedChunkKey(chunkKey);
      if (copyChunkFeedbackTimer.current) window.clearTimeout(copyChunkFeedbackTimer.current);
      copyChunkFeedbackTimer.current = window.setTimeout(() => setCopiedChunkKey(null), 1800);
      onLog?.(`${run.title || "YouTube live"} ${chunk.index}/${chunk.total}부를 복사했습니다.`, "success");
    } catch (copyError) {
      const message = copyError.message || "클립보드에 복사하지 못했습니다.";
      setCopyError(message);
      onLog?.(`복사 실패: ${message}`, "error");
    }
  }

  function openRun(runId) {
    returnTab.current = activeTab;
    listScrollTop.current = liveList.current?.scrollTop ?? listScrollTop.current;
    pendingListFocus.current = activeTab === "live" ? runId : null;
    setCopyError("");
    setSelectedRunId(runId);
    setActiveTab("live");
  }

  function rememberRunButton(runId, element) {
    if (element) runButtons.current.set(runId, element);
    else runButtons.current.delete(runId);
  }

  function switchTab(tab) {
    if (liveList.current) listScrollTop.current = liveList.current.scrollTop;
    setActiveTab(tab);
    setSelectedRunId(null);
    if (tab === "schedules") { setSourceType("youtube"); setExecMode("schedule"); }
    if (tab === "live") setExecMode("instant");
  }

  function startNewSchedule() {
    setSourceType("youtube");
    setExecMode("schedule");
    sourceInput.current?.focus();
  }

  function renderNavigation(action) {
    return (
      <div className="sorok-live-navigation">
        <nav aria-label="실시간 전사 화면">
          {WORKSPACE_TABS.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              data-current={activeTab === id}
              aria-current={id !== "channels" && activeTab === id ? "page" : undefined}
              aria-pressed={id === "channels" ? activeTab === id : undefined}
              onClick={() => switchTab(id)}
            >
              <Icon aria-hidden="true" />{label}
            </button>
          ))}
        </nav>
        {action}
      </div>
    );
  }

  const scheduleRow = (schedule) => {
    const scheduled = schedule.scheduled_at ? new Date(schedule.scheduled_at) : null;
    const timeSpecified = schedule.type === "time";
    const validDate = scheduled && Number.isFinite(scheduled.getTime());
    const { status } = schedule;
    const past = status !== "pending" && status !== "running";
    const tone = { running: "live", pending: "pending", failed: "error" }[status] || "neutral";
    const title = schedule.title || schedule.source_url;
    return (
      <li key={schedule.id} className="sorok-live-schedule-row">
        <div className="sorok-live-slot">
          {timeSpecified ? (
            validDate ? <><time dateTime={schedule.scheduled_at}>{SCHEDULE_TIME.format(scheduled)}</time><small>{SCHEDULE_DATE.format(scheduled)}</small></> : "시간 미정"
          ) : <span><Radio aria-hidden="true" />방송 시작 시</span>}
        </div>
        <div className="sorok-live-row-copy">
          <h4 title={title}>{title}</h4>
          {schedule.error_message
            ? <p className="sorok-live-error-text" title={schedule.error_message}>{schedule.error_message}</p>
            : <p>{timeSpecified ? "시간 지정" : "자동 감지"} · {schedule.max_minutes > 0 ? `최대 ${schedule.max_minutes}분` : "시간 제한 없음"}</p>}
        </div>
        <span className="sorok-live-status" data-tone={tone}>{status === "pending" && !timeSpecified ? "감지 대기" : SCHEDULE_STATUS[status] || "상태 확인 필요"}</span>
        <div className="sorok-live-actions">
          {runIds.has(schedule.live_run_id) && (
            <Button variant="ghost" className="sorok-live-link" aria-label="전사 보기" onClick={() => openRun(schedule.live_run_id)}>전사문 보기</Button>
          )}
          {status === "pending" && <Button variant="ghost" onClick={() => handleCancelSchedule(schedule.id)}>예약 취소</Button>}
          {past && (
            <Button variant="ghost" size="icon" aria-label={`예약 삭제 ${title}`} title="예약 삭제" onClick={() => handleDeleteSchedule(schedule.id)}>
              <Trash2 aria-hidden="true" size={17} />
            </Button>
          )}
        </div>
      </li>
    );
  };

  const hasTranscript = Boolean(String(selectedTranscript || "").trim());
  const reconnectingCount = activeRuns.filter((run) => run.status === "reconnecting").length;
  const runningCount = activeRuns.length - reconnectingCount;
  const engineLabel = service.loading ? "엔진 시작 중" : service.paused ? "엔진 중지됨" : service.ready ? "엔진 준비됨" : "엔진 확인 필요";
  const outputPath = service.projectRoot ? `${service.projectRoot}/data/knowledge` : "";
  const startMode = (
    <fieldset className="sorok-live-field">
      <legend>실행 방식</legend>
      <div className="sorok-live-segments">
        <button type="button" aria-pressed={execMode === "instant"} onClick={() => setExecMode("instant")}><Play aria-hidden="true" />바로 전사</button>
        <button type="button" aria-pressed={execMode === "schedule"} onClick={() => setExecMode("schedule")}><CalendarClock aria-hidden="true" />예약 전사</button>
      </div>
    </fieldset>
  );

  return (
    <div className="sorok-live">
      {activeTab === "channels" ? (
        <ChannelAutomationPanel api={api} onLog={onLog} onRunCreated={refreshData} onOpenRun={openRun} runIds={runIds} renderNavigation={renderNavigation} />
      ) : (
        <div className="sorok-live-body">
          <aside className="sorok-live-sidebar" aria-labelledby="sorok-live-start-heading">
            <div>
              <div className="sorok-live-between">
                <h2 id="sorok-live-start-heading"><Radio aria-hidden="true" />실시간 전사</h2>
                {onOpenSettings ? (
                  <button type="button" className="sorok-live-engine" data-ready={service.ready} title={service.detail} onClick={() => onOpenSettings(service)}>{engineLabel}</button>
                ) : <span className="sorok-live-engine" data-ready={service.ready} title={service.detail}>{engineLabel}</span>}
              </div>
              <p className="sorok-live-note">{service.asr?.max_captures ? `동시 수집 ${service.asr.max_captures}개` : "YouTube 및 Windows 앱 오디오를 전사합니다."}</p>
            </div>
            <form className="sorok-live-form" onSubmit={handleFormSubmit} aria-busy={submitting}>
              <fieldset className="sorok-live-field">
                <legend>입력 소스</legend>
                <div className="sorok-live-segments">
                  <button type="button" aria-pressed={!isAppInput} onClick={() => setSourceType("youtube")}>YouTube</button>
                  <button type="button" aria-pressed={isAppInput} onClick={() => { setSourceType("windows_app"); setExecMode("instant"); }}>Windows 앱</button>
                </div>
              </fieldset>
              {!isAppInput && startMode}
              {isAppInput ? <>
                <div className="sorok-live-field">
                  <div className="sorok-live-between"><Label htmlFor="live-app-input">앱 / 창 선택</Label>
                    <Button type="button" variant="ghost" size="sm" onClick={refreshAppInputs} disabled={!service.ready}><RefreshCw size={14} />목록 갱신</Button>
                  </div>
                  <select id="live-app-input" value={appKey} onChange={event => setAppKey(event.target.value)} required>
                    <option value="">Zoom 등 실행 중인 앱 선택</option>
                    {appInputs.windows.map(item => <option key={appInputKey(item)} value={appInputKey(item)}>{item.app} · {item.title}</option>)}
                  </select>
                  <p className="sorok-live-note" role="status">{appInputs.detail}</p>
                </div>
                <fieldset className="sorok-live-field">
                  <legend>수집 옵션</legend>
                  <label className="sorok-live-checkbox"><input type="checkbox" checked={transcribe} onChange={event => setTranscribe(event.target.checked)} />실시간 전사</label>
                  <label className="sorok-live-checkbox"><input type="checkbox" checked={recordAudio || recordVideo} disabled={recordVideo} onChange={event => setRecordAudio(event.target.checked)} />오디오 저장 (WAV)</label>
                  <label className="sorok-live-checkbox"><input type="checkbox" checked={recordVideo} onChange={event => setRecordVideo(event.target.checked)} />선택한 창 영상 녹화 (MKV)</label>
                  {recordVideo && <p className="sorok-live-note">창을 열어 두세요. 앱 재생 오디오도 함께 보관됩니다.</p>}
                </fieldset>
              </> : <div className="sorok-live-field">
                <Label htmlFor="live-source-url">YouTube URL</Label>
                <Input ref={sourceInput} id="live-source-url" type="url" required value={sourceUrl}
                  onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://youtu.be/…" />
              </div>}
              {(!isAppInput || transcribe) && <div className="sorok-live-field">
                <Label htmlFor="live-asr-backend">전사 엔진</Label>
                <select id="live-asr-backend" value={asrBackend} onChange={event => setAsrBackend(event.target.value)}>
                  <option value="">기본값 {service.asr?.backend === "cohere_nano" ? "(Cohere Nano)" : service.asr?.backend === "whisper" ? "(Whisper)" : ""}</option>
                  {asrOptions.map(option => <option key={option.backend} value={option.backend} disabled={!option.available}>{option.backend === "cohere_nano" ? "Cohere Nano · ONNX CUDA" : "Whisper"}{option.available ? "" : " · 사용 불가"}</option>)}
                </select>
                {selectedBackend && <p className="sorok-live-note">{selectedBackend.detail}</p>}
                {asrOptions.filter(option => !option.available && option.backend !== selectedBackend?.backend).map(option => <p key={option.backend} className="sorok-live-note">{option.backend === "cohere_nano" ? "Cohere Nano" : "Whisper"} · {option.detail}</p>)}
              </div>}
              {!isAppInput && execMode === "schedule" && (
                <>
                  <fieldset className="sorok-live-field">
                    <legend>예약 유형</legend>
                    <div className="sorok-live-segments">
                      <button type="button" aria-pressed={scheduleType === "time"} onClick={() => setScheduleType("time")}>시간 지정</button>
                      <button type="button" aria-pressed={scheduleType === "upcoming"} onClick={() => setScheduleType("upcoming")}>방송 시작 감지</button>
                    </div>
                  </fieldset>
                  {scheduleType === "time" && (
                    <fieldset className="sorok-live-field">
                      <legend>예약 시작 일시</legend>
                      <div className="sorok-live-date">
                        <Input type="date" aria-label="시작 날짜" required value={scheduledDate} onChange={(event) => setScheduledDate(event.target.value)} />
                        <Input type="time" aria-label="시작 시간" required value={scheduledTime} onChange={(event) => setScheduledTime(event.target.value)} />
                      </div>
                    </fieldset>
                  )}
                  <div className="sorok-live-field">
                    <Label htmlFor="sched-max-minutes">최대 녹화 시간 (분)</Label>
                    <div className="sorok-live-date">
                      <select id="sched-max-minutes" value={customMaxMinutes ? "custom" : maxMinutes}
                        onChange={(event) => {
                          const custom = event.target.value === "custom";
                          setCustomMaxMinutes(custom);
                          if (!custom) setMaxMinutes(Number(event.target.value));
                        }}>
                        {RECORDING_LIMITS.map((minutes) => <option key={minutes} value={minutes}>{minutes ? `${minutes}분` : "무제한"}</option>)}
                        <option value="custom">직접 입력</option>
                      </select>
                      {customMaxMinutes && (
                        <Input aria-label="최대 녹화 시간 직접 입력 (분)" type="number" min="0" max="1440" step="1" required
                          value={maxMinutes} onChange={(event) => setMaxMinutes(event.target.value === "" ? "" : Number(event.target.value))} />
                      )}
                    </div>
                  </div>
                </>
              )}
              {!isAppInput && <fieldset className="sorok-live-field">
                <legend>시작 위치</legend>
                <div className="sorok-live-segments">
                  <button type="button" aria-pressed={startFromBeginning} onClick={() => setStartFromBeginning(true)}>처음부터</button>
                  <button type="button" aria-pressed={!startFromBeginning} onClick={() => setStartFromBeginning(false)}>현재부터</button>
                </div>
              </fieldset>}
              <div className="sorok-live-field">
                <Label htmlFor="live-chunk-seconds">전사 갱신 간격</Label>
                <select id="live-chunk-seconds" value={chunkSeconds} onChange={(event) => setChunkSeconds(Number(event.target.value))}>
                  <option value={10}>10초 · 빠른 갱신</option>
                  <option value={15}>15초 · 표준</option>
                  <option value={30}>30초 · 안정적</option>
                  <option value={60}>60초 · 긴 문맥</option>
                  {![10, 15, 30, 60].includes(defaultChunkSeconds) && <option value={defaultChunkSeconds}>{defaultChunkSeconds}초</option>}
                </select>
              </div>
              <Button className="sorok-live-submit" disabled={!service.ready || submitting
                || (isAppInput ? (!appInputs.available || !selectedInput || !(transcribe || recordAudio || recordVideo)) : !sourceUrl.trim())
                || ((!isAppInput || transcribe) && selectedBackend?.available === false)} type="submit">
                {submitting && <Loader2 aria-hidden="true" className="animate-spin" size={16} />}
                {isAppInput ? "앱 수집 시작" : execMode === "schedule" ? "예약 등록하기" : "전사 시작"}
              </Button>
            </form>
            {!service.ready && !service.loading && <p className="sorok-live-note" role="status">{service.detail}</p>}
            <p className="sorok-live-side-hint"><Info aria-hidden="true" />실시간 전사가 진행되는 동안에는 일반 파일 전사를 시작할 수 없습니다.</p>
          </aside>

          <section className="sorok-live-main" aria-label="방송 전사">
            {renderNavigation(
              !selectedRun && <Button variant="ghost" className="sorok-live-refresh" onClick={() => refreshData(true)} disabled={!service.ready}>
                <RefreshCw aria-hidden="true" size={16} />새로고침
              </Button>
            )}
            {(error || refreshError) && (
              <div className="sorok-live-alert sorok-live-main-alert" role="alert">
                <span>{error || refreshError}</span>
                <Button variant="ghost" size="sm" onClick={() => error ? setError("") : setRefreshError("")}>확인</Button>
              </div>
            )}
            {activeTab === "schedules" ? (
              <div className="sorok-live-scroll sorok-live-content">
                <section aria-label="진행 및 대기">
                  <div className="sorok-live-section-heading sorok-live-between">
                    <h3>진행 및 대기 <span>{plannedSchedules.length}</span></h3>
                    <Button variant="ghost" className="sorok-live-link" onClick={startNewSchedule}><Plus size={16} aria-hidden="true" />새 예약</Button>
                  </div>
                  {plannedSchedules.length ? <ul className="sorok-live-rows">{plannedSchedules.map(scheduleRow)}</ul>
                    : <p className="sorok-live-list-empty">진행 중이거나 대기 중인 예약이 없습니다.</p>}
                </section>
                <section className="sorok-live-management-section" aria-label="지난 예약">
                  <div className="sorok-live-section-heading sorok-live-between">
                    <h3>지난 예약 <span>{pastSchedules.length}</span></h3>
                    <select aria-label="지난 예약 상태" value={scheduleFilter} onChange={(event) => setScheduleFilter(event.target.value)}>
                      <option value="all">전체 상태</option>
                      <option value="completed">완료</option><option value="cancelled">취소</option><option value="failed">실패</option>
                    </select>
                  </div>
                  {pastSchedules.length ? <ul className="sorok-live-rows">{pastSchedules.map(scheduleRow)}</ul>
                    : <p className="sorok-live-list-empty">{scheduleFilter === "all" ? "지난 예약이 없습니다." : "선택한 상태의 예약이 없습니다."}</p>}
                </section>
              </div>
            ) : selectedRun ? (
              <div className="sorok-live-reader" key={selectedRun.id}>
                <div className="sorok-live-reader-tools">
                  <div className="sorok-live-reader-identity">
                    <Button variant="ghost" aria-label="목록으로" onClick={() => {
                      setSelectedRunId(null);
                      setActiveTab(returnTab.current);
                    }}><ArrowLeft aria-hidden="true" size={16} />목록</Button>
                    <span className="sorok-live-status" data-tone={runTone(selectedRun)}>{statusLabel(selectedRun)}</span>
                    {selectedRun.author && <span className="sorok-live-reader-author" title={selectedRun.author}>{selectedRun.author}</span>}
                  </div>
                  <div className="sorok-live-actions">
                    {!TERMINAL_STATES.has(selectedRun.status) && selectedRun.status !== "stopping" && !(selectedRun.source_type === "windows_app" && selectedRun.status === "interrupted") && (
                      <Button variant="ghost" disabled={!service.ready} onClick={() => stopRun(selectedRun.id)}>
                        <Square aria-hidden="true" size={13} />{selectedRun.status === "interrupted" ? "이어받기 취소" : "중지"}
                      </Button>
                    )}
                    {selectedBlocks.length > 1 && (
                      <Button variant="ghost" className="sorok-live-link" onClick={() => {
                        const element = transcriptRefs.current.get(selectedRun.id);
                        if (element) element.scrollTop = element.scrollHeight;
                      }}><ArrowDownToLine aria-hidden="true" size={16} />최신으로</Button>
                    )}
                    {selectedRunCopyChunks.length > 1 && (
                      <details className="sorok-live-copy-menu">
                        <summary>분할 복사 <ChevronDown aria-hidden="true" size={15} /></summary>
                        <div>
                          <p>파트당 약 12,000자</p>
                          {selectedRunCopyChunks.map((chunk) => {
                            const chunkKey = `${selectedRun.id}:${chunk.index}`;
                            return (
                              <Button key={chunkKey} variant="ghost" size="sm" onClick={() => copyRunChunk(selectedRun, chunk)}
                                title={`약 ${chunk.charCount.toLocaleString()}자`}>
                                {copiedChunkKey === chunkKey ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                                {chunk.index}부 {copiedChunkKey === chunkKey ? "복사됨" : "복사"}
                              </Button>
                            );
                          })}
                        </div>
                      </details>
                    )}
                    {(hasTranscript || (selectedRun.transcribe !== false && TERMINAL_STATES.has(selectedRun.status))) && (
                      <Button aria-label="제목 + 내용 복사" onClick={() => copyRun(selectedRun)}>
                        {copiedRunId === selectedRun.id ? <Check aria-hidden="true" size={16} /> : <Copy aria-hidden="true" size={16} />}
                        {copiedRunId === selectedRun.id ? "복사됨" : "전체 복사"}
                      </Button>
                    )}
                  </div>
                </div>
                {copyError && <p className="sorok-live-alert" role="alert">{copyError}</p>}
                <div className="sorok-live-reader-heading">
                  <h2 ref={readerHeading} tabIndex={-1}>{selectedRun.title || "실시간 작업"}</h2>
                  {(hasTranscript || selectedRun.source_type === "windows_app") && (
                    <dl>
                      <div><dt>수집 시간</dt><dd>{durationLabel(selectedRun.captured_seconds)}</dd></div>
                      <div><dt>완료 청크</dt><dd>{selectedRun.chunk_count || 0}개</dd></div>
                      <div><dt>마지막 갱신</dt><dd>{updatedAtLabel(selectedRun.updated_at)}</dd></div>
                      {selectedRun.asr_backend && <div><dt>전사 엔진</dt><dd>{selectedRun.asr_backend === "cohere_nano" ? "Cohere Nano" : "Whisper"}</dd></div>}
                    </dl>
                  )}
                  {selectedRun.source_type === "windows_app" && <div className="live-app-recording">
                    {selectedRun.capture_started_at && <Button type="button" variant="outline" size="sm" onClick={() => api.openAppRecordingFolder(selectedRun.id).catch(error => setError(error.message))}>저장 폴더 열기</Button>}
                    {selectedRun.audio_path && <span>오디오 저장 완료</span>}
                    {selectedRun.video_path && <span>창 영상 저장 완료</span>}
                    {selectedRun.recording_warning && <p role="status">{selectedRun.recording_warning}</p>}
                    {["failed", "interrupted"].includes(selectedRun.status) && <p role="alert">{selectedRun.message}</p>}
                  </div>}
                  {hasAppChat && <div className="live-chat-import">
                    <Label htmlFor="chat-offset">Zoom 공개 채팅 시간 보정 (초)</Label>
                    <div className="live-chat-controls">
                      <Input id="chat-offset" type="number" min="-86400" max="86400" step="1" value={chatOffset} onChange={event => setChatOffset(event.target.value)} />
                      <Button type="button" variant="outline" size="sm" disabled={chatImporting || chatOffset === "" || !Number.isInteger(Number(chatOffset)) || Math.abs(Number(chatOffset)) > 86400} onClick={importSelectedChat}>저장 채팅 가져오기</Button>
                    </div>
                    <p className="sorok-live-note">Zoom 채팅의 경과 시간 + 보정값 = 녹화 시간. 회의 시작 1분 뒤 녹화를 시작했다면 -60초를 입력하세요.</p>
                    {chatMessage && <p role="status" className="sorok-live-note">{chatMessage}</p>}
                  </div>}
                </div>
                <div className="sorok-live-reader-scroll" tabIndex={0} aria-label="전사문"
                  ref={(element) => {
                    if (element) transcriptRefs.current.set(selectedRun.id, element);
                    else transcriptRefs.current.delete(selectedRun.id);
                  }}
                  onScroll={(event) => {
                    const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
                    transcriptScrollState.current.set(selectedRun.id, { scrollTop, followTail: scrollHeight - scrollTop - clientHeight <= 24 });
                  }}>
                  {timeline.length ? timeline.map((block) => (
                    <div key={block.id} className={`sorok-live-transcript-line${block.chat ? " live-public-chat-line" : ""}`} data-recent={recentBlockIds.has(block.id)}>
                      {block.showTimestamp && (
                        <time title={`정확한 시작 시각 ${durationLabel(block.startSeconds)}`}>{transcriptTimeLabel(block.startSeconds)}</time>
                      )}
                      <p>{block.chat && <strong>공개 채팅 · {block.sender}　</strong>}{block.text}</p>
                    </div>
                  )) : hasTranscript ? <p className="sorok-live-raw-transcript">{selectedTranscript}</p> : (
                    <div className="sorok-live-reader-empty" role="status">
                      <img src={selectedRun.status === "transcribing" ? typewriterImage : radioImage} alt="" />
                      <h3>{ACTIVE_STATES.has(selectedRun.status) && selectedRun.transcribe !== false ? "첫 전사문을 준비하고 있어요" : statusLabel(selectedRun)}</h3>
                      <p>{statusHint(selectedRun)}</p>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="sorok-live-scroll sorok-live-content" ref={liveList}>
                {activeRuns.length ? (
                  <section aria-label="진행 중인 방송">
                    <div className="sorok-live-section-heading sorok-live-between">
                      <h3>진행 중 <span>{activeRuns.length}</span></h3>
                      {lastRunUpdate > 0 && <p className="sorok-live-note">마지막 갱신　{updatedAtLabel(lastRunUpdate)}</p>}
                    </div>
                    <ul className="sorok-live-rows">
                      {activeRuns.map((run) => (
                        <li key={run.id} className="sorok-live-stream-row">
                          <span className="sorok-live-status" data-tone={runTone(run)}>{statusLabel(run)}</span>
                          <div className="sorok-live-row-copy">
                            <h4 title={run.title}>{run.title || "YouTube 방송"}</h4>
                            <p>{run.author && `${run.author} · `}{runPreview(run)}</p>
                          </div>
                          <span className="sorok-live-duration">{durationLabel(run.captured_seconds)}</span>
                          <div className="sorok-live-actions">
                            <Button ref={(element) => rememberRunButton(run.id, element)} variant="ghost" className="sorok-live-link" onClick={() => openRun(run.id)}>{run.source_type === "windows_app" ? "작업 보기" : "전사문 보기"} <ArrowRight aria-hidden="true" size={15} /></Button>
                            <Button variant="ghost" disabled={run.status === "stopping"} onClick={() => stopRun(run.id)}><Square aria-hidden="true" size={12} />중지</Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : (
                  <div className="sorok-live-empty">
                    <img src={radioImage} alt="" />
                    <div><h3>진행 중인 작업이 없어요</h3><p className="sorok-live-note">YouTube URL 또는 Windows 앱을 선택해 수집을 시작하세요.</p></div>
                  </div>
                )}
                <section className="sorok-live-history" aria-label="완료 기록">
                  <div className="sorok-live-section-heading sorok-live-between">
                    <h3>완료 기록 <span>{historyRuns.length}</span></h3>
                    <label className="sorok-live-search">
                      <Search aria-hidden="true" size={16} />
                      <Input type="search" aria-label="제목 또는 전사문 검색" placeholder="제목 또는 전사문 검색" value={historyQuery}
                        onChange={(event) => { setHistoryQuery(event.target.value); setVisibleRunLimit(50); }} />
                    </label>
                  </div>
                  {emptyFailureCount > 0 && (
                    <label className="sorok-live-checkbox sorok-live-note">
                      <input type="checkbox" checked={showEmptyFailures}
                        onChange={(event) => { setShowEmptyFailures(event.target.checked); setVisibleRunLimit(50); }} />
                      결과 없는 실패 작업 {emptyFailureCount.toLocaleString()}개 표시 (기록 보존)
                    </label>
                  )}
                  {historyGroups(historyRuns.slice(0, visibleRunLimit)).map((group) => (
                    <section key={group.key} className="sorok-live-history-group">
                      <h4>{group.label}</h4>
                      <ul>
                        {group.runs.map((run) => (
                          <li key={run.id}>
                            <button type="button" className="sorok-live-history-row" onClick={() => openRun(run.id)}
                              ref={(element) => rememberRunButton(run.id, element)}>
                              <span className="sorok-live-row-copy">
                                <strong title={run.title}>{run.title || "YouTube 방송"}</strong>
                                <small>{runPreview(run)}</small>
                              </span>
                              {run.status !== "completed" && <span className="sorok-live-status" data-tone={runTone(run)}>{statusLabel(run)}</span>}
                              <span className="sorok-live-duration">{durationLabel(run.captured_seconds)}</span>
                              <ChevronRight aria-hidden="true" size={16} />
                            </button>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ))}
                  {historyRuns.length === 0 && <p className="sorok-live-list-empty">{query ? "검색 결과가 없습니다." : "완료 기록이 없습니다."}</p>}
                  {historyRuns.length > visibleRunLimit && (
                    <Button variant="outline" onClick={() => setVisibleRunLimit((limit) => limit + 50)}>이전 작업 50개 더 보기</Button>
                  )}
                </section>
              </div>
            )}
          </section>
        </div>
      )}
      <footer className="sorok-live-footer">
        <div className="sorok-live-footer-status">
          <Radio aria-hidden="true" size={16} /><strong>실시간 전사</strong>
          <span className="sorok-live-footer-detail">
            {runningCount ? <span className="sorok-live-status" data-tone="live">작업 {runningCount}개 처리 중</span> : null}
            {reconnectingCount ? <span className="sorok-live-status" data-tone="warning">{reconnectingCount}개 재연결 중</span> : null}
            {!activeRuns.length && "입력 대기 중"}
            {plannedSchedules.length > 0 && <span>예약 {plannedSchedules.length}건</span>}
          </span>
        </div>
        {onOpenLog ? (
          <Button variant="ghost" onClick={() => onOpenLog()}><ListFilter aria-hidden="true" size={16} />활동 기록</Button>
        ) : outputPath && <span className="sorok-live-output" title={outputPath}>출력 위치 · {outputPath}</span>}
      </footer>
    </div>
  );
}
