const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("whisperDesktop", {
  isolatedDevelopment: process.argv.includes("--isolated-worktree"),
  primaryWorktree: process.argv.includes("--primary-worktree"),
  writeClipboardText: (text) => ipcRenderer.invoke("clipboard:writeText", text),
  addFiles: () => ipcRenderer.invoke("dialog:addFiles"),
  addFolder: (recursive) => ipcRenderer.invoke("dialog:addFolder", recursive),
  resolveDroppedPaths: (paths, recursive) => ipcRenderer.invoke("files:resolveDroppedPaths", paths, recursive),
  cancelFileScan: () => ipcRenderer.invoke("files:cancelResolve"),
  selectOutputFolder: () => ipcRenderer.invoke("dialog:selectOutputFolder"),
  selfTest: () => ipcRenderer.invoke("app:selfTest"),
  runtimeInfo: () => ipcRenderer.invoke("app:runtimeInfo"),
  listExtensions: () => ipcRenderer.invoke("extensions:list"),
  installExtension: (id) => ipcRenderer.invoke("extensions:install", id),
  setExtensionEnabled: (id, enabled) => ipcRenderer.invoke("extensions:setEnabled", id, enabled),
  openExtensionGuide: (id) => ipcRenderer.invoke("extensions:guide", id),
  openPersonalizationDeveloperGuide: () => ipcRenderer.invoke("personalization:developerGuide"),
  openPersonalizationFolder: () => ipcRenderer.invoke("personalization:folder"),
  rendererReady: () => ipcRenderer.invoke("app:rendererReady"),
  startTranscription: (payload) => ipcRenderer.invoke("transcription:start", payload),
  cancelTranscription: () => ipcRenderer.invoke("transcription:cancel"),
  initializeLiveService: () => ipcRenderer.invoke("live:initialize"),
  listLiveRuns: (includeHistory = false) => ipcRenderer.invoke("live:listRuns", includeHistory === true),
  startLiveTranscription: (payload) => ipcRenderer.invoke("live:start", payload),
  stopLiveTranscription: (runId) => ipcRenderer.invoke("live:stop", runId),
  listAsrOptions: () => ipcRenderer.invoke("live:asrOptions"),
  listAppInputs: () => ipcRenderer.invoke("live:appInputs"),
  getZoomChat: (runId) => ipcRenderer.invoke("live:chat", runId),
  importZoomChat: (runId, offsetSeconds) => ipcRenderer.invoke("live:importChat", runId, offsetSeconds),
  openAppRecordingFolder: (runId) => ipcRenderer.invoke("live:recordingFolder", runId),
  getChannelAutomationState: () => ipcRenderer.invoke("automation:state"),
  saveChannelAutomationSettings: (payload) => ipcRenderer.invoke("automation:settings", payload),
  registerLiveChannel: (payload) => ipcRenderer.invoke("automation:register", payload),
  disableLiveChannel: (channelId) => ipcRenderer.invoke("automation:disable", channelId),
  stopAutomaticVideo: (videoId) => ipcRenderer.invoke("automation:stopVideo", videoId),
  listSchedules: () => ipcRenderer.invoke("schedule:list"),
  createSchedule: (payload) => ipcRenderer.invoke("schedule:create", payload),
  cancelSchedule: (scheduleId) => ipcRenderer.invoke("schedule:cancel", scheduleId),
  deleteSchedule: (scheduleId) => ipcRenderer.invoke("schedule:delete", scheduleId),
  readTextFile: (filePath) => ipcRenderer.invoke("fs:readTextFile", filePath),
  openPath: (folderPath) => ipcRenderer.invoke("shell:openPath", folderPath),
  showItemInFolder: (filePath) => ipcRenderer.invoke("shell:showItemInFolder", filePath),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  minimizeWindow: () => ipcRenderer.invoke("window:minimize"),
  trayAvailable: () => ipcRenderer.invoke("window:trayAvailable"),
  hideToTray: () => ipcRenderer.invoke("window:hideToTray"),
  onLiveEngineChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("live:engineChanged", listener);
    return () => ipcRenderer.removeListener("live:engineChanged", listener);
  },
  toggleMaximizeWindow: () => ipcRenderer.invoke("window:toggleMaximize"),
  closeWindow: () => ipcRenderer.invoke("window:close"),
  onTranscriptionEvent: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on("transcription:event", listener);
    return () => ipcRenderer.removeListener("transcription:event", listener);
  }
});
