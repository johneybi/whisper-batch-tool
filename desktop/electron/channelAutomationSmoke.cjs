function createChannelAutomationSmoke() {
  const now = Date.now() / 1000;
  const channelId = "UC" + "a".repeat(22);
  const state = {
    settings: { enabled: true, public_base_url: "https://callback.example", api_key_configured: true,
      secret_persistence: "encrypted" },
    connection: { ready: true, execution_ready: true, enabled: true, callback_configured: true,
      public_base_url: "https://callback.example", api_key_configured: true, management_configured: true,
      blocking_reasons: [], last_error: null, next_api_at: 0 },
    channels: [{ channel_id: channelId, enabled: 1, status: "active", lease_expires_at: now + 86400,
      renew_at: now + 69000, last_error: null }],
    videos: [
      { channel_id: channelId, video_id: "AbCdEf012_-", title: "예약 방송 감지 예시", state: "upcoming",
        job_state: null, checked_at: now, scheduled_start_at: now + 900,
        validation: { phase: "waiting_for_live", upcoming_confirmed_at: now, live_confirmed_at: null } },
      { channel_id: channelId, video_id: "zyxWV987654", title: "방송 전환 및 자동 전사 검증 예시", state: "live",
        job_state: "running", run_id: "abcdef123456", checked_at: now,
        validation: { phase: "transition_verified", upcoming_confirmed_at: now - 120,
          live_confirmed_at: now - 60, transcription_started: true } }
    ]
  };
  const copy = () => structuredClone(state);
  return { getState: async () => copy(),
    saveSettings: async (payload) => {
      state.settings = { ...state.settings, enabled: payload.enabled, public_base_url: payload.public_base_url,
        api_key_configured: payload.clear_api_key ? false : state.settings.api_key_configured || Boolean(payload.api_key) };
      state.connection = { ...state.connection, ...state.settings, execution_ready: payload.enabled };
      return copy();
    },
    registerChannel: async ({ channel_id }) => {
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(channel_id)) throw new Error("채널 ID를 확인해주세요.");
      const existing = state.channels.find((row) => row.channel_id === channel_id);
      if (existing) Object.assign(existing, { enabled: 1, status: "subscribing" });
      else state.channels.push({ channel_id, enabled: 1, status: "subscribing" });
      return copy();
    },
    disableChannel: async (channel_id) => {
      const existing = state.channels.find((row) => row.channel_id === channel_id);
      if (existing) Object.assign(existing, { enabled: 0, status: "disabled" });
      return copy();
    },
    stopVideo: async (video_id) => {
      const video = state.videos.find((row) => row.video_id === video_id);
      if (video) video.job_state = "stopped";
      return copy();
    } };
}
module.exports = { createChannelAutomationSmoke };
