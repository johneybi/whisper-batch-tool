import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { StudioHeader, StudioHelp, StudioLog, StudioPanel, StudioSettings } from "./StudioChrome";
import { LiveTranscriptionWorkspace } from "./LiveTranscriptionWorkspace";
import { FileWorkspace } from "./FileWorkspace";
import { copyText } from "./clipboard";

const defaultFormats = { txt: true, srt: true, vtt: false, json: false, tsv: false };

const mockDesktopApi = {
  addFiles: async () => [],
  addFolder: async () => [],
  selectOutputFolder: async () => "",
  selfTest: async () => ({
    ok: false,
    detail: "Electron 앱에서 실행하면 ffmpeg 상태를 확인합니다."
  }),
  runtimeInfo: async () => ({ label: "Electron 앱에서 실행하면 장치 상태를 확인합니다." }),
  listExtensions: async () => [],
  rendererReady: async () => ({ ready: true }),
  startTranscription: async () => ({ ok: true }),
  cancelTranscription: async () => undefined,
  initializeLiveService: async () => ({ ready: false, detail: "Electron 앱에서 실시간 엔진을 시작합니다." }),
  listLiveRuns: async () => [],
  startLiveTranscription: async () => undefined,
  stopLiveTranscription: async () => undefined,
  listSchedules: async () => [],
  createSchedule: async () => undefined,
  cancelSchedule: async () => undefined,
  deleteSchedule: async () => undefined,
  cancelFileScan: async () => undefined,
  readTextFile: async () => "",
  openPath: async () => undefined,
  showItemInFolder: async () => undefined,
  getPathForFile: () => "",
  resolveDroppedPaths: async () => ({ files: [], skipped: 0 }),
  minimizeWindow: async () => undefined,
  toggleMaximizeWindow: async () => undefined,
  closeWindow: async () => undefined,
  onTranscriptionEvent: () => () => undefined
};

const api = window.whisperDesktop ?? mockDesktopApi;
const isElectronRuntime = Boolean(window.whisperDesktop);

function extensionOf(filePath) {
  const name = filePath.split(/[\\/]/).pop() ?? filePath;
  const ext = name.includes(".") ? name.split(".").pop() : "";
  return ext.toUpperCase() || "MEDIA";
}

function filenameOf(filePath) {
  return filePath.split(/[\\/]/).pop() ?? filePath;
}

function formatLogTime(date = new Date()) {
  return [
    String(date.getHours()).padStart(2, "0"),
    String(date.getMinutes()).padStart(2, "0"),
    String(date.getSeconds()).padStart(2, "0")
  ].join(":");
}

function App() {
  const [mode, setMode] = useState(api.isolatedDevelopment ? "live" : "file");
  const [files, setFiles] = useState([]);
  const [selectedFilePath, setSelectedFilePath] = useState("");
  const [ffmpeg, setFfmpeg] = useState({ state: "checking", detail: "확인 중" });
  const [runtimeInfo, setRuntimeInfo] = useState({ label: "장치 확인 중", checking: true });
  const [logs, setLogs] = useState([]);
  const [running, setRunning] = useState(false);
  const [batchStatus, setBatchStatus] = useState("idle");
  const [currentFile, setCurrentFile] = useState("");
  const [progress, setProgress] = useState({ value: 0, total: 0 });
  const [activePreset, setActivePreset] = useState("balanced");
  const [searchQuery, setSearchQuery] = useState("");
  const [dropActive, setDropActive] = useState(false);
  const [fileScan, setFileScan] = useState({ active: false, label: "" });
  const [panel, setPanel] = useState(null);
  const [liveDefaults, setLiveDefaults] = useState({ chunkSeconds: 10, startFromBeginning: true, maxMinutes: 60 });
  const [liveEngine, setLiveEngine] = useState(null);
  const [activeOutputPath, setActiveOutputPath] = useState("");
  const [previewContent, setPreviewContent] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const dropDepth = useRef(0);
  const [options, setOptions] = useState({
    model_name: "small",
    language: "ko",
    task: "transcribe",
    device: "auto",
    outputLocation: "source",
    output_dir: "",
    output_formats: defaultFormats,
    condition_on_previous_text: false,
    overwrite: false,
    recursive: true
  });

  const totalSize = useMemo(() => {
    return files.reduce((sum, file) => sum + (Number(file.sizeMb) || 0), 0);
  }, [files]);

  const outputFormats = useMemo(() => {
    return Object.entries(options.output_formats)
      .filter(([, enabled]) => enabled)
      .map(([format]) => format.toUpperCase());
  }, [options.output_formats]);

  const selectedFile = useMemo(() => {
    return files.find((file) => file.path === selectedFilePath) ?? files[0] ?? null;
  }, [files, selectedFilePath]);

  const visibleFiles = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return files;
    return files.filter((file) => file.name.toLowerCase().includes(query) || file.format.toLowerCase().includes(query));
  }, [files, searchQuery]);

  const percent = progress.total ? Math.round((progress.value / progress.total) * 100) : 0;
  const lastLog = logs[logs.length - 1];
  const queuedFiles = useMemo(() => files.filter((file) => file.status === "waiting"), [files]);
  const batchStatusLabel = {
    idle: "전사 대기", running: "전사 중", completed: "전사 완료",
    partial: "일부 실패", failed: "전사 실패", canceled: "전사 취소"
  }[batchStatus];
  const batchStatusDetail = {
    running: `현재 파일 · ${currentFile || selectedFile?.name || "준비 중"}`,
    completed: "최근 작업이 완료되었습니다.",
    partial: "실패한 파일을 선택해 오류를 확인하고 다시 시도하세요.",
    failed: "파일별 상태와 오류를 확인하세요.",
    canceled: "대기 중인 파일은 다시 시작할 수 있습니다."
  }[batchStatus];
  const outputEntries = selectedFile?.outputFiles?.map((filePath) => ({
    path: filePath,
    label: extensionOf(filePath)
  })) ?? [];
  const previewText = previewContent || selectedFile?.previewText || "";
  const commands = [
    { label: "파일 추가", action: addFiles, disabled: fileScan.active },
    { label: "폴더 추가", action: addFolder, disabled: fileScan.active },
    { label: "파일 전사 시작", action: startTranscription, disabled: !queuedFiles.length || running || fileScan.active },
    { label: "저장 폴더 열기", action: openOutputFolder, disabled: !files.length && !options.output_dir },
    { label: "완료한 파일 목록에서 지우기", action: clearCompleted, disabled: !files.some(file => file.status === "done") },
    { label: options.overwrite ? "덮어쓰기 끄기" : "덮어쓰기 켜기", action: () => setOptions(previous => ({ ...previous, overwrite: !previous.overwrite })) }
  ];

  useEffect(() => {
    api.selfTest()
      .then((result) => {
        setFfmpeg({ state: result.ok ? "ok" : "missing", detail: result.detail });
        addLog(result.ok ? "FFmpeg 준비됨" : `FFmpeg 확인 실패 · ${result.detail}`, result.ok ? "success" : "error");
      })
      .catch((error) => {
        setFfmpeg({ state: "missing", detail: error.message });
        addLog(`ffmpeg 확인 실패: ${error.message}`, "error");
      });

    api.runtimeInfo()
      .then((result) => {
        setRuntimeInfo(result);
        addLog(`전사 장치 · ${result.label}`);
      })
      .catch((error) => {
        setRuntimeInfo({ label: "장치를 확인할 수 없습니다", error: error.message });
        addLog(`전사 장치 확인 실패 · ${error.message}`, "warn");
      });

    const unsubscribe = api.onTranscriptionEvent((message) => {
      if (message.type === "agent-job-started") {
        const externalFiles = Array.isArray(message.payload?.files) ? message.payload.files : [];
        const jobOptions = message.payload?.options || {};
        if (Object.keys(jobOptions).length) {
          const selectedFormats = new Set(jobOptions.output_formats || []);
          setOptions((previous) => ({
            ...previous,
            model_name: jobOptions.model_name ?? previous.model_name,
            language: jobOptions.language ?? previous.language,
            task: jobOptions.task ?? previous.task,
            device: jobOptions.device ?? previous.device,
            outputLocation: jobOptions.output_dir ? "custom" : "source",
            output_dir: jobOptions.output_dir || "",
            output_formats: Object.fromEntries(
              Object.keys(defaultFormats).map((format) => [format, selectedFormats.has(format)])
            ),
            condition_on_previous_text: Boolean(jobOptions.condition_on_previous_text),
            overwrite: Boolean(jobOptions.overwrite)
          }));
        }
        setMode("file");
        setRunning(true);
        setBatchStatus("running");
        setCurrentFile("");
        setProgress({ value: 0, total: externalFiles.length });
        setActiveOutputPath("");
        setPreviewContent("");
        setFiles((previous) => {
          const next = previous.slice();
          for (const filePath of externalFiles) {
            const index = next.findIndex((file) => file.path === filePath);
            const item = {
              path: filePath,
              name: filenameOf(filePath),
              format: extensionOf(filePath),
              sizeMb: "",
              status: "waiting",
              frameProgress: 0,
              outputFiles: undefined,
              previewText: "",
              elapsedSeconds: undefined,
              error: ""
            };
            if (index < 0) next.push(item);
            else next[index] = { ...next[index], ...item };
          }
          return next;
        });
        if (externalFiles[0]) setSelectedFilePath(externalFiles[0]);
        addLog("Codex 요청 전사 시작 · " + externalFiles.length + "개 파일");
      } else if (message.type === "agent-job-finished") {
        setRunning(false);
        setCurrentFile("");
        const payload = message.payload || {};
        const result = payload.result || {};
        const summary = result.summary || {};
        if (payload.status === "completed" && Number(summary.failed) > 0) {
          setBatchStatus(Number(summary.succeeded) > 0 ? "partial" : "failed");
          addLog(
            "Codex 전사 완료 · 성공 " + (summary.succeeded || 0) + "개, 실패 " + summary.failed + "개",
            Number(summary.succeeded) > 0 ? "warn" : "error"
          );
        } else if (payload.status === "completed") {
          setBatchStatus("completed");
          addLog("Codex 요청 전사가 완료되었습니다.", "success");
        } else if (payload.status === "canceled") {
          setBatchStatus("canceled");
          addLog("Codex 요청 전사가 취소되었습니다.", "warn");
        } else {
          setBatchStatus("failed");
          addLog("Codex 요청 전사 실패: " + (payload.error || "Unknown error"), "error");
        }
      } else if (message.type === "log") {
        addLog(message.payload);
      } else if (message.type === "status") {
        setCurrentFile(message.payload.file);
        setSelectedFilePath(message.payload.path || message.payload.file);
        addLog(message.payload.file + " 전사 시작");
      } else if (message.type === "progress") {
        setProgress({ value: message.payload.value, total: message.payload.total });
      } else if (message.type === "frame-progress") {
        const frameTotal = Math.max(Number(message.payload.total) || 1, 1);
        const frameCurrent = Math.max(0, Math.min(Number(message.payload.current) || 0, frameTotal));
        const framePercent = Math.round((frameCurrent / frameTotal) * 100);
        const fileIndex = Math.max(Number(message.payload.index) || 0, 0);
        setProgress({
          value: fileIndex + (frameCurrent / frameTotal),
          total: Math.max(Number(message.payload.batchTotal) || 0, fileIndex + 1)
        });
        setFiles((previous) => previous.map((file, index) => (
          (message.payload.path ? file.path === message.payload.path : index === message.payload.index)
            ? { ...file, status: "running", frameProgress: framePercent }
            : file
        )));
      } else if (message.type === "file-state") {
        if (message.payload.state === "failed") {
          setSelectedFilePath(message.payload.path || "");
          addLog(filenameOf(message.payload.path || "File") + " 실패: " + (message.payload.error || "Unknown error"), "error");
        }
        setFiles((previous) => previous.map((file, index) => (
          (message.payload.path ? file.path === message.payload.path : index === message.payload.index)
            ? {
                ...file,
                status: message.payload.state,
                frameProgress: message.payload.state === "done" ? 100 : message.payload.state === "running" ? 0 : file.frameProgress,
                outputFiles: message.payload.outputFiles ?? file.outputFiles,
                previewText: message.payload.previewText ?? file.previewText,
                elapsedSeconds: message.payload.elapsedSeconds ?? file.elapsedSeconds,
                error: message.payload.error ?? ""
              }
            : file
        )));
      }
    });

    api.rendererReady()
      .then((result) => {
        if (result && !result.ready) {
          addLog("Codex 전사 연결을 시작하지 못했습니다: " + (result.detail || "unknown error"), "warn");
        }
      })
      .catch((error) => addLog("Codex 전사 연결 오류: " + error.message, "warn"));

    return unsubscribe;
  }, []);

  useEffect(() => {
    const firstOutput = selectedFile?.outputFiles?.[0] ?? "";
    setActiveOutputPath((current) => {
      if (!firstOutput) return "";
      if (selectedFile?.outputFiles?.includes(current)) return current;
      return firstOutput;
    });
    if (!firstOutput) {
      setPreviewContent("");
    }
  }, [selectedFile?.path, selectedFile?.outputFiles]);

  useEffect(() => {
    let canceled = false;

    async function loadPreviewFile() {
      if (!activeOutputPath) {
        setPreviewContent("");
        return;
      }

      setPreviewLoading(true);
      try {
        const content = await api.readTextFile(activeOutputPath);
        if (!canceled) setPreviewContent(content);
      } catch (error) {
        if (!canceled) {
          setPreviewContent("");
          addLog(`Preview 읽기 실패: ${error.message}`, "warn");
        }
      } finally {
        if (!canceled) setPreviewLoading(false);
      }
    }

    loadPreviewFile();
    return () => {
      canceled = true;
    };
  }, [activeOutputPath]);

  useEffect(() => {
    function onKeyDown(event) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPanel(current => current === "commands" ? null : "commands");
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function addLog(message, level = "info") {
    const time = formatLogTime();
    setLogs((previous) => [...previous.slice(-199), { time, message, level }]);
  }

  function normalizeFileItem(item) {
    const filePath = typeof item === "string" ? item : item.path;
    if (!filePath) return null;

    return {
      path: filePath,
      name: typeof item === "string" ? filenameOf(filePath) : item.name,
      format: typeof item === "string" ? extensionOf(filePath) : item.format,
      sizeMb: typeof item === "string" ? "" : item.sizeMb,
      status: "waiting",
      frameProgress: 0
    };
  }

  function appendFiles(items) {
    const seen = new Set(files.map(file => file.path));
    const added = [];
    for (const item of items) {
      const file = normalizeFileItem(item);
      if (!file || seen.has(file.path)) continue;
      seen.add(file.path);
      added.push(file);
    }
    if (!added.length) return added;
    setFiles(previous => {
      const existing = new Set(previous.map(file => file.path));
      return previous.concat(added.filter(file => !existing.has(file.path)));
    });
    setSelectedFilePath(current => current || added[0].path);
    return added;
  }

  async function selectMedia(folder) {
    setFileScan({ active: true, label: folder ? "폴더 확인 중" : "파일 선택 중" });
    try {
      const selected = folder ? await api.addFolder(options.recursive) : await api.addFiles();
      const added = appendFiles(selected);
      if (added.length) addLog(`${added.length}개 파일 추가`, "success");
    } catch (error) {
      addLog(`파일을 추가할 수 없습니다. ${error.message}`, "error");
    } finally {
      setFileScan({ active: false, label: "" });
    }
  }

  function addFiles() {
    return selectMedia(false);
  }

  function addFolder() {
    return selectMedia(true);
  }

  async function handleDrop(event) {
    event.preventDefault();
    dropDepth.current = 0;
    setDropActive(false);

    const droppedPaths = Array.from(event.dataTransfer.files)
      .map((file) => api.getPathForFile?.(file) || file.path)
      .filter(Boolean);

    if (!droppedPaths.length) {
      addLog(
        isElectronRuntime
          ? "드롭된 항목의 파일 경로를 읽지 못했습니다. 파일 추가 또는 폴더 추가를 사용해 주세요."
          : "브라우저 미리보기에서는 OS 파일 경로를 받을 수 없습니다. Electron 앱에서 드래그하거나 파일 추가를 사용해 주세요.",
        "warn"
      );
      return;
    }

    let resolved;
    setFileScan({ active: true, label: "추가한 파일 확인 중" });
    try {
      resolved = await api.resolveDroppedPaths(droppedPaths, options.recursive);
    } catch (error) {
      addLog(`드롭한 파일을 읽지 못했습니다. ${error.message}`, "error");
      setFileScan({ active: false, label: "" });
      return;
    }

    setFileScan({ active: false, label: "" });
    const resolvedFiles = resolved.files ?? [];
    const skipped = resolved.skipped ?? 0;

    if (!resolvedFiles.length) {
      addLog(`추가할 수 있는 미디어 파일이 없습니다.${skipped ? ` ${skipped}개 항목을 제외했습니다.` : ""}`, "warn");
      return;
    }

    const added = appendFiles(resolvedFiles);
    addLog(`${added.length}개 파일 추가${skipped ? ` · ${skipped}개 항목 제외` : ""} · 중복 파일은 자동 제외`, added.length ? "success" : "warn");
  }

  async function cancelFileScan() {
    await api.cancelFileScan?.();
    setFileScan({ active: false, label: "" });
    addLog("파일 탐색을 취소했습니다.", "warn");
  }

  function handleDragEnter(event) {
    event.preventDefault();
    if (!Array.from(event.dataTransfer.types ?? []).includes("Files")) return;
    dropDepth.current += 1;
    setDropActive(true);
  }

  function handleDragOver(event) {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
    setDropActive(true);
  }

  function handleDragLeave(event) {
    event.preventDefault();
    dropDepth.current = Math.max(0, dropDepth.current - 1);
    if (dropDepth.current === 0) {
      setDropActive(false);
    }
  }

  function removeFile(index) {
    setFiles((previous) => {
      const target = previous[index];
      const next = previous.filter((_file, fileIndex) => fileIndex !== index);
      if (target?.path === selectedFilePath) {
        setSelectedFilePath(next[0]?.path ?? "");
      }
      return next;
    });
  }

  function clearCompleted() {
    setFiles((previous) => {
      const next = previous.filter((file) => file.status !== "done");
      if (!next.some((file) => file.path === selectedFilePath)) {
        setSelectedFilePath(next[0]?.path ?? "");
      }
      return next;
    });
    addLog("완료된 파일을 큐에서 정리했습니다.");
  }

  function requeueSelectedFile() {
    if (!selectedFile) return;
    setFiles((previous) => previous.map((file) => (
      file.path === selectedFile.path
        ? { ...file, status: "waiting", frameProgress: 0, error: "", outputFiles: undefined, previewText: "", elapsedSeconds: undefined }
        : file
    )));
    setActiveOutputPath("");
    setPreviewContent("");
    addLog(`${selectedFile.name} 파일을 다시 대기 상태로 돌렸습니다.`);
  }

  async function chooseOutputFolder() {
    const folder = await api.selectOutputFolder();
    if (folder) {
      setOptions((previous) => ({ ...previous, outputLocation: "custom", output_dir: folder }));
    }
  }

  function selectedFormats() {
    return Object.entries(options.output_formats)
      .filter(([, enabled]) => enabled)
      .map(([format]) => format);
  }

  function applyPreset(preset) {
    setActivePreset(preset.id);
    setOptions((previous) => ({ ...previous, ...preset.options }));
    addLog(`${preset.label} 프리셋 적용`);
  }

  async function copyPreviewText() {
    const text = previewText.trim();
    if (!text) {
      addLog("복사할 전사 결과가 아직 없습니다.", "warn");
      return;
    }

    try {
      await copyText(text, api);
      addLog(`${selectedFile.name} 전사 결과를 클립보드에 복사했습니다.`, "success");
    } catch (error) {
      addLog(`복사 실패: ${error.message || "클립보드에 복사하지 못했습니다."}`, "error");
    }
  }

  async function startTranscription() {
    if (!files.length) {
      addLog("전사를 시작할 파일을 먼저 추가해 주세요.", "warn");
      return;
    }

    if (!queuedFiles.length) {
      addLog("대기 중인 파일이 없습니다. 실패한 파일을 다시 대기열에 넣거나 새 파일을 추가하세요.", "warn");
      return;
    }

    const formats = selectedFormats();
    if (!formats.length) {
      addLog("출력 형식을 하나 이상 선택해 주세요.", "warn");
      return;
    }

    setRunning(true);
    setBatchStatus("running");
    setCurrentFile("");
    setProgress({ value: 0, total: queuedFiles.length });
    setActiveOutputPath("");
    setPreviewContent("");
    setFiles((previous) => previous.map((file) => (
      queuedFiles.some((queued) => queued.path === file.path)
        ? {
            ...file,
            status: "waiting",
            frameProgress: 0,
            outputFiles: undefined,
            previewText: "",
            elapsedSeconds: undefined,
            error: ""
          }
        : file
    )));
    addLog(`배치 전사 시작 · ${queuedFiles.length}개 대기 파일 · ${outputFormats.join(", ")}`);

    try {
      const result = await api.startTranscription({
        files: queuedFiles.map((file) => file.path),
        options: {
          model_name: options.model_name,
          language: options.language,
          task: options.task,
          device: options.device,
          output_formats: formats,
          output_dir: options.outputLocation === "custom" ? options.output_dir : null,
          condition_on_previous_text: options.condition_on_previous_text,
          overwrite: options.overwrite
        }
      });

      if (result?.canceled) {
        setBatchStatus("canceled");
        setFiles((previous) => previous.map((file) => (
          file.status === "running"
            ? { ...file, status: "canceled", error: "사용자가 배치 작업을 취소했습니다." }
            : file
        )));
        setCurrentFile("");
        addLog("전사를 취소했습니다. 대기 중인 파일은 다시 시작할 수 있습니다.", "warn");
        return;
      }

      const failedFiles = result?.failed_files ?? [];
      const successfulFiles = result?.successful_files ?? [];
      if (failedFiles.length) {
        setBatchStatus(successfulFiles.length ? "partial" : "failed");
        const firstFailure = failedFiles[0];
        const firstFailureName = filenameOf(firstFailure?.path || "File");
        const firstFailureMessage = firstFailure?.error || "Unknown error";
        addLog(`${failedFiles.length}개 파일 실패 · ${firstFailureName}: ${firstFailureMessage}`, successfulFiles.length ? "warn" : "error");
      } else {
        setBatchStatus("completed");
        addLog("모든 작업이 완료되었습니다.", "success");
      }
    } catch (error) {
      setBatchStatus("failed");
      addLog(`전사 실패: ${error.message}`, "error");
    } finally {
      setRunning(false);
    }
  }

  async function cancelTranscription() {
    try {
      // The original start request reports the final outcome, including a late completion.
      await api.cancelTranscription();
    } catch (error) {
      addLog(`전사를 취소하지 못했습니다. ${error.message}`, "error");
    }
  }

  function openOutputFolder() {
    const target = options.outputLocation === "custom" && options.output_dir
      ? options.output_dir
      : selectedFile?.path?.replace(/[\\/][^\\/]+$/, "") ?? files[0]?.path?.replace(/[\\/][^\\/]+$/, "");
    if (target) api.openPath(target);
  }

  function openSelectedOutput() {
    const firstOutput = activeOutputPath || selectedFile?.outputFiles?.[0];
    if (firstOutput) {
      api.showItemInFolder?.(firstOutput) ?? api.openPath(firstOutput);
      return;
    }

    openOutputFolder();
  }

  return (
    <main className="studio">
      <StudioHeader api={api} mode={mode} setMode={setMode} openPanel={setPanel}
        ffmpeg={ffmpeg} runtimeInfo={runtimeInfo} />
      {mode === "live" ? (
        <LiveTranscriptionWorkspace api={api} onLog={addLog} liveDefaults={liveDefaults}
          onOpenSettings={service => {
            setLiveEngine(service);
            setPanel("settings");
          }}
          onOpenLog={() => setPanel("log")} />
      ) : (
        <FileWorkspace
          files={files}
          visibleFiles={visibleFiles}
          queuedFiles={queuedFiles}
          totalSize={totalSize}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          dropActive={dropActive}
          fileScan={fileScan}
          handleDragEnter={handleDragEnter}
          handleDragOver={handleDragOver}
          handleDragLeave={handleDragLeave}
          handleDrop={handleDrop}
          addFiles={addFiles}
          addFolder={addFolder}
          cancelFileScan={cancelFileScan}
          removeFile={removeFile}
          clearCompleted={clearCompleted}
          options={options}
          setOptions={setOptions}
          outputFormats={outputFormats}
          activePreset={activePreset}
          applyPreset={applyPreset}
          chooseOutputFolder={chooseOutputFolder}
          openOutputFolder={openOutputFolder}
          onOpenSettings={() => setPanel("settings")}
          running={running}
          batchStatus={batchStatus}
          batchStatusLabel={batchStatusLabel}
          batchStatusDetail={batchStatusDetail}
          currentFile={currentFile}
          percent={percent}
          startTranscription={startTranscription}
          cancelTranscription={cancelTranscription}
          selectedFile={selectedFile}
          setSelectedFilePath={setSelectedFilePath}
          outputEntries={outputEntries}
          activeOutputPath={activeOutputPath}
          setActiveOutputPath={setActiveOutputPath}
          previewText={previewText}
          previewLoading={previewLoading}
          copyPreviewText={copyPreviewText}
          openSelectedOutput={openSelectedOutput}
          requeueSelectedFile={requeueSelectedFile}
          lastLog={lastLog}
          logOpen={panel === "log"}
          onOpenLog={() => setPanel("log")}
        />
      )}
      {panel && (
        <StudioPanel key={panel} panel={panel} onClose={() => setPanel(null)}>
          {panel === "settings" && (
            <StudioSettings api={api} mode={mode} options={options} setOptions={setOptions} runtimeInfo={runtimeInfo} ffmpeg={ffmpeg}
              liveDefaults={liveDefaults} setLiveDefaults={setLiveDefaults} liveEngine={liveEngine} />
          )}
          {panel === "help" && <StudioHelp />}
          {panel === "log" && <StudioLog logs={logs} />}
          {panel === "commands" && commands.map(command => (
            <button key={command.label} disabled={command.disabled}
              className="block w-full rounded-lg p-3 text-left enabled:hover:bg-muted disabled:opacity-45"
              onClick={() => {
                setPanel(null);
                setMode("file");
                command.action();
              }}>
              {command.label}
            </button>
          ))}
        </StudioPanel>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);
