import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertCircle, Info, Loader2, Plus, RefreshCw, SlidersHorizontal, Square } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  automationReadiness, automationSettingsDraft, automationStatusErrors, buildAutomationSettingsPayload,
  canStopAutomaticVideo, createAutomationRequestQueue, formatAutomationTime, isCanonicalChannelId,
  jobStatePresentation, normalizeChannelAutomationState, publicCallbackError, reconcileAutomationDraft,
  reconcileAutomationErrors, safeAutomationMessage, subscriptionPresentation, validationPresentation,
  videoStatePresentation
} from "./channelAutomationPresentation.js";

function StatusBadge({ status }) {
  const tone = { success: "live", warning: "pending", destructive: "error" }[status.variant] || "neutral";
  return <span className="sorok-live-status" data-tone={tone}>{status.label}</span>;
}

function ErrorNotice({ id, children, onDismiss }) {
  return (
    <div className="sorok-live-alert">
      <p id={id} role="alert" className="min-w-0 whitespace-pre-wrap">{children}</p>
      <Button size="sm" variant="ghost" className="shrink-0" onClick={onDismiss}>오류 확인</Button>
    </div>
  );
}

export function ChannelAutomationPanel({ api, onLog, onRunCreated, onOpenRun, runIds, renderNavigation }) {
  const prefix = useId();
  const [snapshot, setSnapshot] = useState(null);
  const [draft, setDraft] = useState(() => automationSettingsDraft());
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [channelId, setChannelId] = useState("");
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const [channelFilter, setChannelFilter] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState(new Set());
  const [errors, setErrors] = useState({});
  const [statusErrors, setStatusErrors] = useState([]);
  const dirtyRef = useRef(false);
  const apiKeyRef = useRef("");
  const sessionRef = useRef(null);
  const statusErrorsRef = useRef([]);
  const acknowledgedRef = useRef({});
  const seenRunsRef = useRef(null);
  const registrationButton = useRef(null);
  const callbacksRef = useRef({ onLog, onRunCreated });
  callbacksRef.current = { onLog, onRunCreated };
  const available = typeof api?.getChannelAutomationState === "function";
  const readiness = automationReadiness(snapshot, available, errors.refresh);
  const hasMethod = (method) => typeof api?.[method] === "function";

  const acceptSnapshot = useCallback((value, { savedSettings = false, secrets = [] } = {}) => {
    const next = normalizeChannelAutomationState(value, [...secrets, apiKeyRef.current]);
    setSnapshot(next);
    if (savedSettings) {
      dirtyRef.current = false;
      apiKeyRef.current = "";
      setDirty(false);
      setApiKey("");
      setClearApiKey(false);
    }
    setDraft((previous) => reconcileAutomationDraft(previous, next.settings, dirtyRef.current));
    const notices = reconcileAutomationErrors(statusErrorsRef.current, automationStatusErrors(next), acknowledgedRef.current);
    statusErrorsRef.current = notices.errors;
    acknowledgedRef.current = notices.acknowledged;
    setStatusErrors(notices.errors);
    const runIds = new Set(next.videos.map((video) => video.run_id || video.validation?.run_id).filter(Boolean));
    if (seenRunsRef.current) {
      for (const runId of runIds) {
        if (!seenRunsRef.current.has(runId)) {
          // Consumers may refresh their run list; callback failures must not break IPC updates.
          try { Promise.resolve(callbacksRef.current.onRunCreated?.(runId)).catch(() => {}); } catch {}
        }
      }
    }
    seenRunsRef.current = new Set([...(seenRunsRef.current || []), ...runIds]);
  }, []);

  const refreshSnapshot = useCallback(async () => {
    const session = sessionRef.current;
    if (!session?.active || session.queue.busy || typeof api?.getChannelAutomationState !== "function") return;
    setRefreshing(true);
    try {
      await session.queue.run(async () => {
        const next = await api.getChannelAutomationState();
        if (session.active) acceptSnapshot(next);
      });
    } catch (error) {
      if (session.active) setErrors((previous) => ({
        ...previous,
        refresh: safeAutomationMessage(error?.message, [apiKeyRef.current]) || "상태를 읽지 못했습니다. 앱 연결을 확인한 뒤 새로고침하세요."
      }));
    } finally {
      if (session.active) setRefreshing(false);
    }
  }, [api, acceptSnapshot]);

  useEffect(() => {
    const session = { active: true, queue: createAutomationRequestQueue(), pending: new Set() };
    sessionRef.current = session;
    seenRunsRef.current = null;
    setSnapshot(null);
    setPending(new Set());
    setRefreshing(false);
    // This method reads local IPC state only; it never requests a YouTube poll.
    if (available) refreshSnapshot();
    const timer = available ? window.setInterval(refreshSnapshot, 5000) : null;
    return () => {
      session.active = false;
      session.queue.dispose();
      if (timer !== null) window.clearInterval(timer);
    };
  }, [available, refreshSnapshot]);

  function markDirty() {
    dirtyRef.current = true;
    setDirty(true);
  }

  function dismissError(key) {
    setErrors((previous) => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }

  function dismissStatusError(notice) {
    acknowledgedRef.current = { ...acknowledgedRef.current, [notice.id]: notice.message };
    statusErrorsRef.current = statusErrorsRef.current.filter((item) => item.id !== notice.id);
    setStatusErrors(statusErrorsRef.current);
  }

  async function mutate({ keys, method, args, message, errorKey, savedSettings = false, secrets = [], onSuccess }) {
    const session = sessionRef.current;
    if (!session?.active || keys.some((key) => session.pending.has(key))) return;
    if (!available || !hasMethod(method)) {
      setErrors((previous) => ({ ...previous, [errorKey]: "이 기능의 앱 연결이 준비되지 않았습니다. 지원되는 Electron 앱에서 다시 시도하세요." }));
      return;
    }
    keys.forEach((key) => session.pending.add(key));
    setPending(new Set(session.pending));
    try {
      await session.queue.run(async () => {
        const next = await api[method](...args);
        if (!session.active) return;
        acceptSnapshot(next, { savedSettings, secrets });
        dismissError(errorKey);
        onSuccess?.();
        // Fixed product messages only: no credentials or server errors in logs.
        try { callbacksRef.current.onLog?.(message, "success"); } catch {}
      });
    } catch (error) {
      if (session.active) setErrors((previous) => ({
        ...previous,
        [errorKey]: safeAutomationMessage(error?.message, [...secrets, apiKeyRef.current]) || "요청을 처리하지 못했습니다. 앱 연결을 확인하고 다시 시도하세요."
      }));
    } finally {
      keys.forEach((key) => session.pending.delete(key));
      if (session.active) setPending(new Set(session.pending));
    }
  }

  function saveSettings(event) {
    event.preventDefault();
    try {
      const payload = buildAutomationSettingsPayload(draft, apiKey, clearApiKey);
      mutate({
        keys: ["settings"], method: "saveChannelAutomationSettings", args: [payload],
        errorKey: "settings", message: "채널 자동 전사 설정을 저장했습니다.", savedSettings: true, secrets: [apiKey]
      });
    } catch (error) {
      setErrors((previous) => ({ ...previous, settings: safeAutomationMessage(error.message, [apiKey]) }));
    }
  }

  function registerChannel(event) {
    event.preventDefault();
    const canonicalId = channelId.trim();
    if (!isCanonicalChannelId(canonicalId)) {
      setErrors((previous) => ({ ...previous, registration: "UC로 시작하고 뒤에 영문·숫자·_·- 22자가 오는 채널 ID를 입력하세요. @핸들과 URL은 사용할 수 없습니다." }));
      return;
    }
    mutate({
      keys: ["registration", `channel:${canonicalId}`], method: "registerLiveChannel", args: [{ channel_id: canonicalId }],
      errorKey: "registration", message: "채널 등록 및 활성화를 요청했습니다.", onSuccess: closeRegistration
    });
  }

  function closeRegistration() {
    setChannelId("");
    setRegistrationOpen(false);
    dismissError("registration");
    registrationButton.current?.focus();
  }

  const settingsDisabled = !snapshot || !available || !hasMethod("saveChannelAutomationSettings") || pending.has("settings");
  const registrationDisabled = !snapshot || !available || !hasMethod("registerLiveChannel") || pending.has("registration") || pending.has(`channel:${channelId.trim()}`);
  const addressInvalid = Boolean(publicCallbackError(draft.public_base_url, draft.enabled));
  const ready = readiness.variant === "success";
  const channels = snapshot?.channels ?? [];
  const videos = snapshot?.videos ?? [];
  const knownChannelIds = [...new Set([...channels, ...videos].map((item) => item.channel_id))].filter(Boolean);
  const selectedChannel = knownChannelIds.includes(channelFilter) ? channelFilter : "";
  const filteredVideos = selectedChannel ? videos.filter((video) => video.channel_id === selectedChannel) : videos;
  const activeSubscriptions = channels.filter((channel) => subscriptionPresentation(channel, Date.now() / 1000).variant === "success").length;
  const refreshButton = (
    <Button variant="ghost" className="sorok-live-refresh" onClick={refreshSnapshot} disabled={!available || refreshing || pending.size > 0}>
      {refreshing ? <Loader2 aria-hidden="true" size={16} className="animate-spin" /> : <RefreshCw aria-hidden="true" size={16} />}
      새로고침
    </Button>
  );

  return (
    <div className="sorok-live-body sorok-live-channel">
      <aside className="sorok-live-sidebar" aria-labelledby={`${prefix}-settings-title`}>
        <h2 id={`${prefix}-settings-title`}><SlidersHorizontal aria-hidden="true" />자동 전사 설정</h2>
        <form className="sorok-live-form" onSubmit={saveSettings} noValidate aria-busy={pending.has("settings")}>
          <fieldset disabled={settingsDisabled} className="sorok-live-form">
            <legend className="sr-only">자동 전사 연결 설정</legend>
            <div className="sorok-live-toggle-field">
              <label className="sorok-live-between">
                채널 자동 전사 사용
                <input type="checkbox" role="switch" className="sorok-live-switch" checked={draft.enabled} onChange={(event) => {
                  markDirty();
                  setDraft((previous) => ({ ...previous, enabled: event.target.checked }));
                }} />
              </label>
              <p className="sorok-live-note">등록한 채널의 새 영상 알림을 받아 방송 상태를 확인하고 전사를 시작합니다. 알림이 늦거나 누락되면 방송 일부를 놓칠 수 있습니다.</p>
            </div>
            <div className="sorok-live-field">
              <Label htmlFor={`${prefix}-callback`}>공개 HTTPS 콜백 주소</Label>
              <Input id={`${prefix}-callback`} type="url" autoComplete="off" spellCheck={false}
                placeholder="https://callback.example.com" value={draft.public_base_url}
                aria-describedby={`${prefix}-callback-help${errors.settings ? ` ${prefix}-settings-error` : ""}`}
                aria-invalid={Boolean(errors.settings && addressInvalid)}
                onChange={(event) => {
                  markDirty();
                  setDraft((previous) => ({ ...previous, public_base_url: event.target.value }));
                }} />
              <p id={`${prefix}-callback-help`} className="sorok-live-note">외부에서 접근할 수 있어야 방송 알림을 받을 수 있습니다.</p>
            </div>
            <div className="sorok-live-field">
              <div className="sorok-live-between">
                <Label htmlFor={`${prefix}-api-key`}>YouTube Data API 키</Label>
                <span className="sorok-live-note">{snapshot?.settings.api_key_configured ? "키 설정됨" : "키 없음"}</span>
              </div>
              <Input id={`${prefix}-api-key`} name="channel-automation-api-key" type="password" autoComplete="new-password" spellCheck={false}
                value={apiKey} disabled={clearApiKey} placeholder="비워 두면 기존 키 유지" onChange={(event) => {
                  markDirty();
                  apiKeyRef.current = event.target.value;
                  setApiKey(event.target.value);
                }} />
            </div>
            <label className="sorok-live-checkbox">
              <Checkbox checked={clearApiKey} disabled={!snapshot?.settings.api_key_configured && !clearApiKey}
                onChange={(event) => {
                  markDirty();
                  setClearApiKey(event.target.checked);
                  apiKeyRef.current = "";
                  setApiKey("");
                }} />
              저장된 API 키 삭제 (설정 저장 시 적용)
            </label>
          </fieldset>
          {errors.settings && <ErrorNotice id={`${prefix}-settings-error`} onDismiss={() => dismissError("settings")}>{errors.settings}</ErrorNotice>}
          <Button type="submit" className="sorok-live-submit" disabled={settingsDisabled}>
            {pending.has("settings") && <Loader2 aria-hidden="true" size={16} className="animate-spin" />}
            {pending.has("settings") ? "저장 중" : "설정 저장"}
          </Button>
          {dirty && <p className="sorok-live-note" role="status">저장하지 않은 변경사항이 있습니다.</p>}
        </form>
        {snapshot?.settings.secret_persistence === "session" && (
          <p className="sorok-live-side-hint"><Info aria-hidden="true" />API 키는 앱을 종료하면 사라집니다. 다음 실행 때 다시 입력하세요.</p>
        )}
        {snapshot?.settings.secret_persistence === "encrypted" && (
          <p className="sorok-live-side-hint"><Info aria-hidden="true" />API 키는 이 기기에 암호화하여 보관합니다.</p>
        )}
      </aside>

      <section className="sorok-live-main" aria-label="채널 자동 전사">
        {renderNavigation ? renderNavigation(refreshButton) : <div className="sorok-live-navigation">{refreshButton}</div>}
        <div className="sorok-live-scroll sorok-live-content">
          <section aria-labelledby={`${prefix}-channels-title`}>
            <div className="sorok-live-section-heading sorok-live-between">
              <h3 id={`${prefix}-channels-title`}>등록한 채널 <span>{channels.length}</span></h3>
              <Button ref={registrationButton} aria-expanded={registrationOpen} aria-controls={`${prefix}-registration`}
                disabled={registrationDisabled} onClick={() => registrationOpen ? closeRegistration() : setRegistrationOpen(true)}>
                <Plus aria-hidden="true" size={17} />채널 등록
              </Button>
            </div>
            {registrationOpen && (
              <form id={`${prefix}-registration`} className="sorok-live-registration sorok-live-field"
                onSubmit={registerChannel} noValidate aria-busy={pending.has("registration")}>
                <Label htmlFor={`${prefix}-channel-id`}>YouTube 채널 ID</Label>
                <div className="sorok-live-registration-controls">
                  <Input id={`${prefix}-channel-id`} value={channelId} autoFocus autoComplete="off" spellCheck={false}
                    disabled={registrationDisabled} placeholder="UC로 시작하는 24자 채널 ID"
                    aria-invalid={Boolean(errors.registration && !isCanonicalChannelId(channelId.trim()))}
                    aria-describedby={`${prefix}-channel-help${errors.registration ? ` ${prefix}-registration-error` : ""}`}
                    onChange={(event) => setChannelId(event.target.value)} />
                  <Button type="submit" disabled={registrationDisabled}>
                    {pending.has("registration") ? <Loader2 aria-hidden="true" size={16} className="animate-spin" /> : null}
                    {pending.has("registration") ? "등록 중" : "등록"}
                  </Button>
                  <Button variant="ghost" disabled={pending.has("registration")} onClick={closeRegistration}>취소</Button>
                </div>
                <p id={`${prefix}-channel-help`} className="sorok-live-note">기존 채널 ID를 등록하면 다시 활성화합니다.</p>
                {errors.registration && <ErrorNotice id={`${prefix}-registration-error`} onDismiss={() => dismissError("registration")}>{errors.registration}</ErrorNotice>}
              </form>
            )}

            <section className="sorok-live-connection" aria-label="자동 전사 준비 상태">
              <div role="status">
                <p><Info aria-hidden="true" size={16} /><strong>{readiness.title}</strong>
                  {ready && <span>구독 활성 {activeSubscriptions}개 · 외부 콜백 연결은 아직 확인되지 않았어요.</span>}
                </p>
                {!ready && <p className="sorok-live-note">{readiness.hint}</p>}
              </div>
              {readiness.reasons.length > 0 && (
                <ul className="sorok-live-connection-reasons">
                  {readiness.reasons.map((reason) => <li key={reason}>{reason}</li>)}
                </ul>
              )}
              {snapshot?.connection.next_api_at > Date.now() / 1000 && (
                <p className="sorok-live-note">영상 상태 확인 재개 시각 · {formatAutomationTime(snapshot.connection.next_api_at)}</p>
              )}
            </section>
            {errors.refresh && <ErrorNotice onDismiss={() => dismissError("refresh")}>{errors.refresh}</ErrorNotice>}
            {statusErrors.length > 0 && (
              <section className="sorok-live-errors" aria-label="확인이 필요한 오류">
                <h4><AlertCircle aria-hidden="true" size={16} />확인이 필요한 오류</h4>
                {statusErrors.map((notice) => (
                  <ErrorNotice key={notice.id} onDismiss={() => dismissStatusError(notice)}>
                    <strong>{notice.label}</strong><br />{notice.message}
                  </ErrorNotice>
                ))}
              </section>
            )}

            {channels.length ? (
              <ul className="sorok-live-rows">
                {channels.map((channel) => {
                  const key = `channel:${channel.channel_id}`;
                  const busy = pending.has(key);
                  const reenable = !channel.enabled || channel.status === "disabled" || channel.status === "error";
                  const subscription = subscriptionPresentation(channel, Date.now() / 1000);
                  return (
                    <li key={channel.channel_id} className="sorok-live-channel-row">
                      <details className="sorok-live-disclosure">
                        <summary><span>{channel.channel_id}</span></summary>
                        {subscription.hint && <p>{subscription.hint}</p>}
                        <dl className="sorok-live-meta">
                          <div><dt>구독 만료</dt><dd>{formatAutomationTime(channel.lease_expires_at)}</dd></div>
                          <div><dt>갱신 예정</dt><dd>{formatAutomationTime(channel.renew_at)}</dd></div>
                        </dl>
                      </details>
                      <StatusBadge status={subscription} />
                      <div className="sorok-live-actions" aria-busy={busy}>
                        {reenable && (
                          <Button variant="ghost" disabled={busy || !hasMethod("registerLiveChannel")} aria-label={`${channel.channel_id} 다시 활성화`}
                            onClick={() => mutate({ keys: [key], method: "registerLiveChannel", args: [{ channel_id: channel.channel_id }], errorKey: key, message: "채널 재활성화를 요청했습니다." })}>
                            {busy && <Loader2 aria-hidden="true" size={14} className="animate-spin" />}다시 활성화
                          </Button>
                        )}
                        {channel.enabled && channel.status !== "disabled" && (
                          <Button variant="ghost" disabled={busy || !hasMethod("disableLiveChannel")} aria-label={`${channel.channel_id} 비활성화`}
                            onClick={() => mutate({ keys: [key], method: "disableLiveChannel", args: [channel.channel_id], errorKey: key, message: "채널을 비활성화했습니다." })}>
                            {busy && <Loader2 aria-hidden="true" size={14} className="animate-spin" />}비활성화
                          </Button>
                        )}
                      </div>
                      {errors[key] && <ErrorNotice onDismiss={() => dismissError(key)}>{errors[key]}</ErrorNotice>}
                    </li>
                  );
                })}
              </ul>
            ) : <p className="sorok-live-list-empty">{snapshot ? "등록한 채널이 없습니다. YouTube 채널 ID로 새 채널을 추가하세요." : "연결이 준비되면 등록한 채널이 표시됩니다."}</p>}
          </section>

          <section aria-labelledby={`${prefix}-videos-title`} className="sorok-live-management-section">
            <div className="sorok-live-section-heading sorok-live-between">
              <h3 id={`${prefix}-videos-title`}>발견된 영상 <span>{filteredVideos.length}</span></h3>
              <select aria-label="발견된 영상 채널" value={selectedChannel} onChange={(event) => setChannelFilter(event.target.value)}>
                <option value="">전체 채널</option>
                {knownChannelIds.map((id) => <option key={id} value={id}>{id}</option>)}
              </select>
            </div>
            {filteredVideos.length ? (
              <ul className="sorok-live-rows">
                {filteredVideos.map((video) => {
                  const key = `video:${video.video_id}`;
                  const validation = validationPresentation(video.validation);
                  const runId = video.run_id || video.validation?.run_id;
                  const videoState = videoStatePresentation(video.state);
                  const jobState = jobStatePresentation(video.job_state);
                  const state = video.job_state === "running" ? { label: "전사 중", variant: "success" } : videoState;
                  return (
                    <li key={video.video_id} className="sorok-live-video-row">
                      <StatusBadge status={state} />
                      <div className="sorok-live-video-copy">
                        <details className="sorok-live-disclosure">
                          <summary><span>{video.title || "제목 확인 중"}</span></summary>
                          <div className="sorok-live-video-detail">
                            <div className="sorok-live-detail-badges">
                              <Badge variant={videoState.variant}>{videoState.label}</Badge>
                              <Badge variant={jobState.variant}>{jobState.label}</Badge>
                              {validation && <Badge variant={validation.variant}>{validation.label}</Badge>}
                            </div>
                            <dl className="sorok-live-meta">
                              <div><dt>영상 ID</dt><dd>{video.video_id}</dd></div>
                              {video.scheduled_start_at != null && <div><dt>방송 예정</dt><dd>{formatAutomationTime(video.scheduled_start_at)}</dd></div>}
                              {video.validation?.upcoming_confirmed_at != null && <div><dt>예약 첫 확인</dt><dd>{formatAutomationTime(video.validation.upcoming_confirmed_at)}</dd></div>}
                              {video.validation?.live_confirmed_at != null && <div><dt>라이브 첫 확인</dt><dd>{formatAutomationTime(video.validation.live_confirmed_at)}</dd></div>}
                              {runId && <div><dt>전사 작업</dt><dd>{runId}</dd></div>}
                            </dl>
                          </div>
                        </details>
                        <p className="sorok-live-note">{video.channel_id} · 최근 확인 {formatAutomationTime(video.checked_at)}</p>
                      </div>
                      <div className="sorok-live-actions">
                        {onOpenRun && runIds?.has(runId) && (
                          <Button variant="ghost" className="sorok-live-link" onClick={() => onOpenRun(runId)}>전사문 보기</Button>
                        )}
                        {canStopAutomaticVideo(video) && (
                          <Button variant="ghost" disabled={pending.has(key) || !hasMethod("stopAutomaticVideo")}
                            aria-label={`${video.title || video.video_id} 자동 전사 중지`} aria-busy={pending.has(key)}
                            onClick={() => mutate({ keys: [key], method: "stopAutomaticVideo", args: [video.video_id], errorKey: key, message: "자동 전사 중지를 요청했습니다." })}>
                            {pending.has(key) ? <Loader2 aria-hidden="true" size={14} className="animate-spin" /> : <Square aria-hidden="true" size={12} />}
                            {pending.has(key) ? "중지 요청 중" : "중지"}
                          </Button>
                        )}
                      </div>
                      {errors[key] && <ErrorNotice onDismiss={() => dismissError(key)}>{errors[key]}</ErrorNotice>}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="sorok-live-list-empty">
                {selectedChannel ? "선택한 채널에서 발견된 영상이 없습니다."
                  : snapshot ? "발견된 영상이 없습니다. 활성 채널의 알림이 도착하면 여기에 표시됩니다."
                  : "연결이 준비되면 발견된 영상과 전사 작업이 표시됩니다."}
              </p>
            )}
          </section>
        </div>
      </section>
    </div>
  );
}
