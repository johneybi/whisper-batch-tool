const CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;

function explicitlyEnabled(value) {
  return value === true || value === 1;
}

export function isCanonicalChannelId(value) {
  return typeof value === "string" && CHANNEL_ID_PATTERN.test(value);
}

function isPublicHostname(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host.includes(":")) {
    return !/^(?:0*:)*0*1$/.test(host)
      && !/^(?:0*:)*0*$/.test(host)
      && !/^(?:fc|fd|fe[89ab]|::ffff:)/.test(host);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [first, second] = host.split(".").map(Number);
    return first !== 0 && first !== 10 && first !== 127
      && !(first === 169 && second === 254)
      && !(first === 172 && second >= 16 && second <= 31)
      && !(first === 192 && second === 168)
      && !(first === 100 && second >= 64 && second <= 127)
      && first < 224;
  }
  return host.includes(".") && !/(?:^|\.)(?:localhost|local|internal|lan|home)$/.test(host);
}

export function publicCallbackError(value, enabled = false) {
  const address = typeof value === "string" ? value.trim() : "";
  if (!address) return enabled ? "자동 전사를 켜려면 공개 HTTPS 주소를 입력하세요." : "";
  try {
    const url = new URL(address);
    if (url.protocol !== "https:" || !isPublicHostname(url.hostname)) {
      return "외부에서 접근할 수 있는 공개 HTTPS 주소를 입력하세요. 로컬 주소는 사용할 수 없습니다.";
    }
    if (url.username || url.password || url.search || url.hash) {
      return "콜백 주소에는 계정 정보, 쿼리 문자열, # 부분을 넣지 마세요.";
    }
    return "";
  } catch {
    return "https://로 시작하는 올바른 공개 주소를 입력하세요.";
  }
}

export function buildAutomationSettingsPayload(draft, apiKey = "", clearApiKey = false) {
  const enabled = draft.enabled === true;
  const publicBaseUrl = String(draft.public_base_url || "").trim();
  const addressError = publicCallbackError(publicBaseUrl, enabled);
  if (addressError) throw new Error(addressError);
  const key = String(apiKey || "").trim();
  if (clearApiKey && key) throw new Error("API 키 입력과 삭제 중 하나만 선택하세요.");
  return {
    enabled,
    public_base_url: publicBaseUrl,
    ...(clearApiKey ? { clear_api_key: true } : key ? { api_key: key } : {})
  };
}

export function automationSettingsDraft(settings = {}) {
  return { enabled: settings.enabled === true, public_base_url: settings.public_base_url || "" };
}

export function reconcileAutomationDraft(draft, settings, dirty) {
  return dirty ? draft : automationSettingsDraft(settings);
}

// Never pass server error text to logs. Redact credentials before displaying it.
export function safeAutomationMessage(value, secrets = []) {
  let message = typeof value === "string" ? value : "";
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim()) {
      message = message.split(secret).join("[숨김]");
      message = message.split(secret.trim()).join("[숨김]");
    }
  }
  return message
    .replace(/([?&](?:key|api[_-]?key|access_token|token)=)[^&#\s]+/gi, "$1[숨김]")
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, "[숨김]")
    .replace(/((?:api[_ -]?key|authorization)\s*[:=]\s*)["']?[^"'\s,;&]+["']?/gi, "$1[숨김]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[숨김]");
}

function epochSeconds(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    && Number.isFinite(new Date(value * 1000).getTime()) ? value : null;
}

export function formatAutomationTime(value, options = {}) {
  const seconds = epochSeconds(value);
  if (seconds === null) return "-";
  return new Intl.DateTimeFormat("ko-KR", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    ...options
  }).format(new Date(seconds * 1000));
}

// Whitelist the snapshot fields: a returned credential must never enter UI state.
export function normalizeChannelAutomationState(value, secrets = []) {
  if (!value || !value.settings || !value.connection
    || !Array.isArray(value.channels) || !Array.isArray(value.videos)) {
    throw new Error("채널 자동 전사 상태를 읽지 못했습니다. 앱 연결을 확인한 뒤 다시 시도하세요.");
  }
  const text = (input) => safeAutomationMessage(input, secrets);
  const settings = value.settings;
  const connection = value.connection;
  return {
    settings: {
      enabled: settings.enabled === true,
      public_base_url: text(settings.public_base_url),
      api_key_configured: settings.api_key_configured === true,
      secret_persistence: ["encrypted", "session"].includes(settings.secret_persistence) ? settings.secret_persistence : null
    },
    connection: {
      ready: connection.ready === true,
      callback_configured: connection.callback_configured === true,
      api_key_configured: connection.api_key_configured === true,
      management_configured: connection.management_configured === true,
      enabled: connection.enabled === true,
      blocking_reasons: (Array.isArray(connection.blocking_reasons) ? connection.blocking_reasons : [])
        .filter((reason) => reason && typeof reason === "object")
        .map((reason) => ({ code: text(reason.code), message: text(reason.message) })),
      last_error: text(connection.last_error),
      next_api_at: epochSeconds(connection.next_api_at)
    },
    channels: value.channels.filter((channel) => channel && typeof channel.channel_id === "string").map((channel) => ({
      channel_id: text(channel.channel_id), enabled: explicitlyEnabled(channel.enabled), status: text(channel.status),
      pending_mode: ["subscribe", "unsubscribe"].includes(channel.pending_mode) ? channel.pending_mode : null,
      lease_expires_at: epochSeconds(channel.lease_expires_at), renew_at: epochSeconds(channel.renew_at),
      last_error: text(channel.last_error)
    })),
    videos: value.videos.filter((video) => video && typeof video.video_id === "string").map((video) => ({
      video_id: text(video.video_id), channel_id: text(video.channel_id), title: text(video.title),
      state: text(video.state), job_state: text(video.job_state), run_id: text(video.run_id),
      checked_at: epochSeconds(video.checked_at), scheduled_start_at: epochSeconds(video.scheduled_start_at),
      last_error: text(video.last_error),
      validation: video.validation && typeof video.validation === "object" ? {
        phase: text(video.validation.phase),
        upcoming_confirmed_at: epochSeconds(video.validation.upcoming_confirmed_at),
        live_confirmed_at: epochSeconds(video.validation.live_confirmed_at),
        run_id: text(video.validation.run_id), transcription_started: video.validation.transcription_started === true
      } : null
    }))
  };
}

export function automationReadiness(state, available = true, snapshotError = "") {
  if (!available) return {
    title: "데스크톱 연결 필요", variant: "warning",
    hint: "채널 자동 전사 연결이 준비되지 않았습니다. 지원되는 Electron 앱에서 설정을 확인하세요.", reasons: []
  };
  if (!state && snapshotError) return {
    title: "상태 확인 실패", variant: "destructive", hint: "아래 오류를 확인하고 앱 연결을 준비한 뒤 새로고침하세요.", reasons: []
  };
  if (!state) return { title: "상태 확인 중", variant: "outline", hint: "저장된 설정과 채널 상태를 읽고 있습니다.", reasons: [] };
  const { settings, connection } = state;
  const reasons = connection.blocking_reasons.map((reason) => ({
    code: reason.code, message: reason.message || "자동 전사 설정과 앱 연결을 확인하세요."
  }));
  const addReason = (code, message) => {
    if (!reasons.some((reason) => reason.code === code || reason.message === message)) reasons.push({ code, message });
  };
  if (!connection.callback_configured) addReason("callback_required", "공개 HTTPS 콜백 주소를 입력하고 설정을 저장하세요.");
  if (!connection.api_key_configured) addReason("api_key_required", "YouTube Data API 키를 입력하고 설정을 저장하세요.");
  if (!connection.management_configured) addReason("management_required", "앱의 채널 자동 전사 연결을 준비한 뒤 새로고침하세요.");
  if (!settings.enabled) return {
    title: "자동 전사 꺼짐", variant: "secondary", hint: "자동 전사 사용을 켜고 설정을 저장하면 등록한 채널을 확인합니다.", reasons
  };
  if (!connection.ready && connection.last_error) return {
    title: "연결 오류", variant: "destructive", hint: "아래 오류와 준비 항목을 확인한 뒤 다시 시도하세요.", reasons
  };
  if (reasons.length) return { title: "설정 필요", variant: "warning", hint: "다음 항목을 준비해야 자동 전사를 시작할 수 있습니다.", reasons };
  if (!connection.ready || !connection.enabled) return {
    title: "연결 준비 중", variant: "warning", hint: "설정이 적용되고 있는지 앱 연결과 채널 구독 상태를 확인하세요.", reasons
  };
  return { title: "자동 전사 준비됨", variant: "success", hint: "등록한 채널의 구독 상태와 발견된 영상을 확인하세요.", reasons };
}

export function subscriptionPresentation(channel, nowSeconds) {
  const lease = epochSeconds(channel.lease_expires_at);
  const retainedLease = lease !== null && typeof nowSeconds === "number" && lease > nowSeconds;
  const leaseHint = retainedLease && (channel.status === "error" || channel.status === "subscribing" || channel.pending_mode === "subscribe")
    ? "기존 구독의 유효기간이 남아 있습니다. 새 구독·갱신의 확인 상태와 오류를 함께 확인하세요." : "";
  // Disabling automation and confirming the remote unsubscribe are separate states.
  if (channel.status === "unsubscribing" || channel.pending_mode === "unsubscribe") {
    return { label: "해지 확인 대기", variant: "warning", hint: "채널 자동 전사는 꺼져 있으며 구독 해지 확인을 기다립니다." };
  }
  if (channel.status === "disabled") return { label: "비활성", variant: "secondary" };
  if (channel.status === "error") return { label: "구독 오류", variant: "destructive", hint: leaseHint };
  if (!explicitlyEnabled(channel.enabled)) return { label: "비활성", variant: "secondary" };
  if (channel.status === "subscribing" || channel.pending_mode === "subscribe") {
    return { label: "구독 확인 대기", variant: "warning", hint: leaseHint };
  }
  return {
    idle: { label: "구독 준비 중", variant: "outline" },
    pending: { label: "구독 확인 대기", variant: "warning" },
    active: { label: "구독 활성", variant: "success" }
  }[channel.status] || { label: "구독 상태 확인 필요", variant: "outline" };
}

export function videoStatePresentation(state) {
  return {
    new: { label: "발견됨", variant: "outline" },
    discovered: { label: "발견됨", variant: "outline" },
    upcoming: { label: "방송 예정", variant: "warning" },
    live: { label: "방송 중", variant: "success" },
    ended: { label: "방송 종료", variant: "secondary" },
    regular: { label: "일반 영상", variant: "secondary" },
    unavailable: { label: "영상 접근 불가", variant: "destructive" },
    expired: { label: "확인 기간 만료", variant: "secondary" }
  }[state] || { label: "영상 상태 확인 필요", variant: "outline" };
}

const STOPPABLE_JOB_STATES = new Set(["queued", "pending", "starting", "running", "probing", "capturing", "transcribing", "reconnecting", "draining"]);

export function canStopAutomaticVideo(video) {
  return STOPPABLE_JOB_STATES.has(video.job_state);
}

export function jobStatePresentation(state) {
  const label = {
    queued: "전사 대기", pending: "전사 대기", starting: "전사 시작 중", running: "전사 진행 중",
    probing: "방송 확인 중", capturing: "오디오 수집 중", transcribing: "전사 중",
    reconnecting: "재연결 중", draining: "마지막 전사 처리 중", stopping: "중지 중",
    stopped: "사용자 중지", interrupted: "전사 중단됨", completed: "전사 완료", failed: "전사 실패",
    expired: "작업 기간 만료", cancelled: "작업 취소", skipped: "전사 건너뜀"
  }[state];
  return {
    label: label || (state ? "작업 상태 확인 필요" : "전사 작업 없음"),
    variant: ["failed", "interrupted"].includes(state) ? "destructive" : STOPPABLE_JOB_STATES.has(state) ? "outline" : "secondary"
  };
}

export function validationPresentation(validation) {
  if (!validation) return null;
  if (validation.phase === "transition_verified") {
    const upcoming = epochSeconds(validation.upcoming_confirmed_at);
    const live = epochSeconds(validation.live_confirmed_at);
    return upcoming !== null && live !== null && live >= upcoming && validation.transcription_started === true
      ? { label: "예약 → 라이브 → 전사 확인", variant: "success" }
      : { label: "전이 검증 정보 확인 필요", variant: "warning" };
  }
  return {
    discovered: { label: "발견 기록", variant: "secondary" },
    waiting_for_live: { label: "라이브 전환 대기", variant: "outline" },
    live_confirmed: { label: "라이브 확인", variant: "outline" },
    transcribing: { label: "전사 시작 확인", variant: "outline" }
  }[validation.phase] || { label: "검증 진행 상태 확인 필요", variant: "outline" };
}

export function automationStatusErrors(state) {
  return [
    { id: "connection", label: "자동 전사 연결", message: state.connection.last_error },
    ...state.channels.map((channel) => ({ id: `channel:${channel.channel_id}`, label: `채널 ${channel.channel_id}`, message: channel.last_error })),
    ...state.videos.map((video) => ({ id: `video:${video.video_id}`, label: video.title || `영상 ${video.video_id}`, message: video.last_error }))
  ].filter((notice) => notice.message);
}

// A successful background refresh must not erase an unacknowledged error.
export function reconcileAutomationErrors(previous, incoming, acknowledged = {}) {
  const active = new Map(incoming.map((notice) => [notice.id, notice.message]));
  const acknowledgments = Object.fromEntries(Object.entries(acknowledged).filter(([id, message]) => active.get(id) === message));
  const notices = new Map(previous.map((notice) => [notice.id, notice]));
  for (const notice of incoming) {
    if (acknowledgments[notice.id] !== notice.message) notices.set(notice.id, notice);
  }
  return { errors: [...notices.values()], acknowledged: acknowledgments };
}

// All IPC snapshots and mutations share one queue. Cleanup skips queued work.
export function createAutomationRequestQueue() {
  let tail = Promise.resolve();
  let pending = 0;
  let disposed = false;
  return {
    get busy() { return pending > 0; },
    run(task) {
      if (disposed) return Promise.resolve(undefined);
      pending += 1;
      const result = tail.then(() => disposed ? undefined : task());
      tail = result.catch(() => undefined);
      return result.finally(() => { pending -= 1; });
    },
    dispose() { disposed = true; }
  };
}
