function createChannelAutomationController({ getSettings, liveService, automaticTranscription,
  isClosing = () => false, isSmoke = () => false }) {
  let mutation = Promise.resolve();

  function assertOpen() {
    if (isClosing()) throw new Error("앱을 종료하고 있어 설정을 변경할 수 없습니다.");
  }

  function reconcile(connection) {
    if (!isClosing() && !isSmoke() && connection.execution_ready) automaticTranscription.start();
    else automaticTranscription.stop();
  }

  async function readState() {
    assertOpen();
    const settings = getSettings().getPublic();
    try {
      const [connection, subscriptions, videos] = await Promise.all([
        liveService.getAutomationSettings(), liveService.listChannels(), liveService.listAutomaticVideos()
      ]);
      assertOpen();
      reconcile(connection);
      return { settings: { ...settings, enabled: connection.enabled,
        public_base_url: connection.public_base_url, api_key_configured: connection.api_key_configured },
        connection, channels: subscriptions.channels, videos };
    } catch (error) {
      if (error.statusCode === 401 || error.statusCode === 404) {
        throw new Error("연결된 라이브 엔진의 설정이 현재 앱과 다릅니다. 앱과 라이브 엔진을 함께 다시 시작해주세요.");
      }
      throw error;
    }
  }

  function mutate(callback) {
    const pending = mutation.catch(() => undefined).then(async () => {
      assertOpen();
      return callback();
    });
    mutation = pending;
    return pending;
  }

  async function getState() {
    await mutation.catch(() => undefined);
    return readState();
  }

  function saveSettings(payload) {
    return mutate(async () => {
      const settings = getSettings();
      const previous = settings.getRuntime();
      const prepared = settings.prepare(payload);
      // Stop admitting automatic jobs before changing the detector settings.
      // Existing runs remain controllable through their normal stop button.
      automaticTranscription.stop();
      let connection;
      try {
        connection = await liveService.configureAutomation(prepared);
        assertOpen();
        settings.save(prepared);
      } catch (error) {
        try {
          const restored = await liveService.configureAutomation(previous);
          reconcile(restored);
        } catch {
          automaticTranscription.stop();
        }
        throw error;
      }
      reconcile(connection);
      return readState();
    });
  }

  return { getState, saveSettings,
    registerChannel: (payload) => mutate(async () => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)
          || Object.keys(payload).some((key) => key !== "channel_id")) throw new Error("채널 ID를 확인해주세요.");
      await liveService.registerChannel(payload.channel_id);
      return readState();
    }),
    disableChannel: (channelId) => mutate(async () => {
      await liveService.disableChannel(channelId);
      return readState();
    }),
    stopVideo: (videoId) => mutate(async () => {
      await liveService.stopAutomaticVideo(videoId);
      return readState();
    }) };
}

module.exports = { createChannelAutomationController };
