import React from "react";
import {
  Activity, AudioLines, Check, ChevronRight, CircleGauge, ClipboardCopy, FolderOpen,
  FolderPlus, Languages, ListFilter, LoaderCircle, Play, Plus, RotateCcw, Search,
  Settings, SlidersHorizontal, Square, Trash2, X, Zap
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import typewriterImage from "../electron/splash/SOROK-Typewriter-Blue.png";
import "./fileWorkspace.css";

const presetItems = [
  {
    id: "fast",
    label: "빠른 전사",
    description: "가벼운 초안 작업",
    icon: Zap,
    options: { model_name: "base", task: "transcribe", condition_on_previous_text: false }
  },
  {
    id: "balanced",
    label: "균형",
    description: "속도와 정확도 균형",
    icon: Settings,
    options: { model_name: "small", task: "transcribe", condition_on_previous_text: false }
  },
  {
    id: "accurate",
    label: "정확도 우선",
    description: "긴 파일과 회의록에 적합",
    icon: CircleGauge,
    options: { model_name: "medium", task: "transcribe", condition_on_previous_text: false }
  },
  {
    id: "translate",
    label: "영어 번역",
    description: "영어 텍스트와 자막 생성",
    icon: Languages,
    options: { model_name: "small", task: "translate", condition_on_previous_text: false }
  }
];

const models = ["tiny", "base", "small", "medium", "large", "large-v2", "large-v3"];
const languages = {
  "": "자동 감지",
  ko: "한국어", en: "영어", ja: "일본어", zh: "중국어", es: "스페인어", fr: "프랑스어",
  de: "독일어", ru: "러시아어", vi: "베트남어", th: "태국어", id: "인도네시아어"
};
const fileStatusLabels = {
  waiting: "대기",
  running: "전사 중",
  done: "완료",
  failed: "실패",
  canceled: "취소"
};
function MediaFolder() {
  return (
    <div className="fw-folder-art" aria-hidden="true">
      <div className="fw-folder-back" />
      <div className="fw-folder-sheet fw-folder-audio"><AudioLines size={36} /></div>
      <div className="fw-folder-sheet fw-folder-video"><Play size={25} /></div>
      <div className="fw-folder-front"><i /><i /><i /><i /><i /></div>
    </div>
  );
}

export function FileWorkspace({
  files,
  visibleFiles,
  queuedFiles,
  totalSize,
  searchQuery,
  setSearchQuery,
  dropActive,
  fileScan,
  handleDragEnter,
  handleDragOver,
  handleDragLeave,
  handleDrop,
  addFiles,
  addFolder,
  cancelFileScan,
  removeFile,
  clearCompleted,
  options,
  setOptions,
  outputFormats,
  activePreset,
  applyPreset,
  chooseOutputFolder,
  openOutputFolder,
  onOpenSettings,
  running,
  batchStatus,
  batchStatusLabel,
  batchStatusDetail,
  currentFile,
  percent,
  startTranscription,
  cancelTranscription,
  selectedFile,
  setSelectedFilePath,
  outputEntries,
  activeOutputPath,
  setActiveOutputPath,
  previewText,
  previewLoading,
  copyPreviewText,
  openSelectedOutput,
  requeueSelectedFile,
  lastLog,
  logOpen,
  onOpenLog
}) {
  const hasFiles = files.length > 0;
  const doneCount = files.filter((file) => file.status === "done").length;
  const activeOutput = outputEntries.find((entry) => entry.path === activeOutputPath);
  const loadingResult = outputEntries.length > 0 && (previewLoading || !activeOutput);
  const selectedStatus = selectedFile?.status;
  const hasResult = selectedStatus === "done" || outputEntries.length > 0;
  const canCopy = hasResult && !loadingResult && Boolean(previewText?.trim());
  const showError = selectedStatus === "failed" || selectedStatus === "canceled";
  const showWriting = running && !hasResult && !showError;
  const writingFile = files.find((file) => file.status === "running");
  const writingPercent = writingFile?.frameProgress ?? 0;
  const canOpenFolder = hasFiles || (options.outputLocation === "custom" && Boolean(options.output_dir));
  const canStart = !running && !fileScan.active && queuedFiles.length > 0 && outputFormats.length > 0;

  return (
    <div className="file-workspace">
      <aside className="fw-settings" aria-labelledby="fw-settings-title">
        <h2 id="fw-settings-title"><SlidersHorizontal size={21} /> 전사 설정</h2>
        <div className="fw-settings-scroll">
          <fieldset className="fw-field" disabled={running}>
            <legend>프리셋</legend>
            <div className="fw-presets">
              {presetItems.map((preset) => {
                const Icon = preset.icon;
                const active = activePreset === preset.id && options.model_name === preset.options.model_name
                  && options.task === preset.options.task;
                return (
                  <button key={preset.id} className="fw-preset" type="button" aria-pressed={active} onClick={() => applyPreset(preset)}>
                    <Icon size={19} aria-hidden="true" />
                    <span><strong>{preset.label}</strong><small>{preset.options.model_name} · {preset.description}</small></span>
                    {active && <Check size={18} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
            {options.task === "translate" && <p className="fw-field-note">음성을 영어로 번역해 텍스트와 자막을 만듭니다.</p>}
          </fieldset>

          <div className="fw-selects">
            <label className="fw-field">
              모델
              <select disabled={running} value={options.model_name} onChange={(event) => {
                const model = event.currentTarget.value;
                setOptions((previous) => ({ ...previous, model_name: model }));
              }}>
                {models.map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
            </label>
            <label className="fw-field">
              입력 언어
              <select disabled={running} value={options.language} onChange={(event) => {
                const language = event.currentTarget.value;
                setOptions((previous) => ({ ...previous, language }));
              }}>
                {Object.entries(languages).map(([code, label]) => (
                  <option key={code || "auto"} value={code}>{code ? `${label} (${code})` : label}</option>
                ))}
              </select>
            </label>
          </div>

          <fieldset className="fw-field" disabled={running}>
            <legend>출력 형식</legend>
            <div className="fw-formats">
              {Object.entries(options.output_formats).map(([format, enabled]) => (
                <Button
                  key={format}
                  variant="outline"
                  aria-pressed={enabled}
                  onClick={() => setOptions((previous) => ({
                    ...previous,
                    output_formats: { ...previous.output_formats, [format]: !previous.output_formats[format] }
                  }))}
                >
                  {format.toUpperCase()}
                </Button>
              ))}
            </div>
            {!outputFormats.length && <p className="fw-field-note">출력 형식을 하나 이상 선택하세요.</p>}
          </fieldset>

          <fieldset className="fw-field" disabled={running}>
            <legend>저장 위치</legend>
            <div className="fw-save-location">
              <Button
                variant="ghost"
                aria-pressed={options.outputLocation === "source"}
                onClick={() => setOptions((previous) => ({ ...previous, outputLocation: "source" }))}
              >
                <FolderOpen size={16} /> 원본과 같은 폴더
              </Button>
              <Button variant="ghost" aria-pressed={options.outputLocation === "custom"} onClick={chooseOutputFolder}>
                폴더 지정
              </Button>
            </div>
            {options.outputLocation === "custom" && options.output_dir && (
              <p className="fw-save-path fw-truncate" title={options.output_dir}>{options.output_dir}</p>
            )}
          </fieldset>

          <div className="fw-settings-links">
            <Button className="fw-advanced" variant="ghost" onClick={() => onOpenSettings()}>
              <Settings size={17} /> 고급 설정 <ChevronRight size={16} />
            </Button>
            {canOpenFolder && (
              <Button className="fw-advanced" variant="ghost" onClick={openOutputFolder}>
                <FolderOpen size={17} /> 저장 폴더 열기 <ChevronRight size={16} />
              </Button>
            )}
          </div>
        </div>

        <Button className="fw-start" disabled={!canStart} onClick={startTranscription}>
          {running ? <LoaderCircle className="fw-spinner" size={18} /> : <Play size={18} />}
          {running ? "전사 중" : "전사 시작"}
        </Button>
      </aside>

      <section className="fw-stage" aria-labelledby="fw-queue-title">
        <div className="fw-queue-heading">
          <h2 id="fw-queue-title">작업 대기열 <span>{files.length}</span></h2>
          {hasFiles && (
            <div className="fw-toolbar">
              <div className="fw-search">
                <Search size={16} aria-hidden="true" />
                <Input type="search" aria-label="대기열 검색" placeholder="파일 검색" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} />
              </div>
              <Button size="sm" variant="ghost" disabled={!doneCount} onClick={clearCompleted}>
                <Trash2 size={15} /> 완료 항목 정리
              </Button>
            </div>
          )}
        </div>

        <div className="fw-queue-area" data-empty={!hasFiles}>
          <div
            className="fw-drop"
            data-active={dropActive}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {!hasFiles && (
              <div className="fw-drop-intro">
                <MediaFolder />
                <h3>{dropActive ? "파일이나 폴더를 놓아 추가하세요" : "오디오나 동영상을 여기에 놓으세요"}</h3>
                <p>MP3, WAV, M4A, MP4, MOV, MKV 등 지원</p>
              </div>
            )}
            <div className="fw-drop-actions">
              <Button size="lg" disabled={fileScan.active} onClick={addFiles}><Plus size={17} /> 파일 추가</Button>
              <Button size="lg" variant="outline" disabled={fileScan.active} onClick={addFolder}><FolderPlus size={17} /> 폴더 추가</Button>
            </div>
            <label className="fw-recursive">
              <input type="checkbox" checked={options.recursive} disabled={fileScan.active} onChange={(event) => {
                const recursive = event.currentTarget.checked;
                setOptions((previous) => ({ ...previous, recursive }));
              }} />
              하위 폴더 포함
            </label>
          </div>

          {fileScan.active && (
            <div className="fw-scanning">
              <span role="status"><LoaderCircle className="fw-spinner" size={16} /> {fileScan.label}</span>
              <Button size="sm" variant="outline" onClick={cancelFileScan}><Square size={13} /> 추가 취소</Button>
            </div>
          )}

          {hasFiles && (visibleFiles.length ? (
            <ul className="fw-queue" aria-label="전사 대기열">
              {visibleFiles.map((file) => {
                const selected = selectedFile?.path === file.path;
                const inProgress = file.status === "running";
                const showPercent = inProgress && Number.isFinite(file.frameProgress);
                return (
                  <li className="fw-queue-row" key={file.path} data-selected={selected}>
                    <button
                      className="fw-queue-name"
                      type="button"
                      aria-current={selected || undefined}
                      title={file.path}
                      onClick={() => setSelectedFilePath(file.path)}
                    >
                      <strong className="fw-truncate">{file.name}</strong>
                      <small>{[file.format, file.sizeMb !== "" && file.sizeMb != null && `${file.sizeMb} MB`].filter(Boolean).join(" · ")}</small>
                    </button>
                    <div>
                      <span className="fw-state" data-status={file.status}>
                        {fileStatusLabels[file.status] ?? fileStatusLabels.waiting}{showPercent && ` ${file.frameProgress}%`}
                      </span>
                    </div>
                    <Button className="fw-view-result" variant="outline" disabled={file.status !== "done"} onClick={() => setSelectedFilePath(file.path)}>
                      결과 보기
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`${file.name} 제거`}
                      title="목록에서 제거"
                      disabled={inProgress || (running && file.status === "waiting")}
                      onClick={() => {
                        const index = files.findIndex((item) => item.path === file.path);
                        if (index !== -1) removeFile(index);
                      }}
                    >
                      <X size={17} />
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="fw-no-matches">
              <p>검색어와 일치하는 파일이 없습니다.</p>
              <Button size="sm" variant="outline" onClick={() => setSearchQuery("")}>검색어 지우기</Button>
            </div>
          ))}

          <div className="fw-queue-summary">
            <div className="fw-batch" title={batchStatus === "idle" ? undefined : batchStatusDetail}>
              {(batchStatus !== "idle" || !hasFiles) && <strong>{batchStatusLabel}</strong>}
              {hasFiles && <span>대기 {queuedFiles.length}개 · 완료 {doneCount}개</span>}
              {running && (
                <div className="fw-batch-progress">
                  <progress aria-label="전체 전사 진행률" value={percent} max={100} />
                  <span>{percent}%</span>
                </div>
              )}
            </div>
            <div className="fw-summary-actions">
              <span className="fw-job-config">{[hasFiles && `${Math.round(totalSize)} MB`, options.model_name, outputFormats.join(", ")].filter(Boolean).join(" · ")}</span>
              {running && <Button size="sm" variant="outline" onClick={cancelTranscription}><Square size={13} /> 전사 취소</Button>}
            </div>
          </div>
        </div>

        <section className="fw-preview" aria-labelledby="fw-preview-title">
          <div className="fw-preview-heading">
            <h2 id="fw-preview-title">결과 미리보기</h2>
            <div className="fw-toolbar">
              {hasResult && (
                <Button size="sm" variant="outline" disabled={outputEntries.length > 0 && !activeOutput} onClick={openSelectedOutput}>
                  <FolderOpen size={16} /> 결과 위치
                </Button>
              )}
              <Button size="sm" variant="outline" disabled={!canCopy} onClick={copyPreviewText}><ClipboardCopy size={16} /> 복사</Button>
            </div>
          </div>

          {(showWriting || showError) ? (
            <div className="fw-writing" data-error={showError}>
              <img src={typewriterImage} alt="" />
              <div className="fw-writing-copy">
                <h3>{showError ? (selectedStatus === "canceled" ? "전사가 취소됐어요" : "전사가 중단됐어요") : `전사 중 ${writingPercent}%`}</h3>
                <p className="fw-truncate" title={showError ? selectedFile.name : writingFile?.name || currentFile}>
                  {showError ? selectedFile.name : writingFile?.name || currentFile || "파일 준비 중"}
                </p>
                {showError
                  ? <p className="fw-error-detail">{selectedFile.error || "대기열에 다시 추가하고 전사를 시작하세요."}</p>
                  : <progress aria-label="현재 파일 전사 진행률" value={writingPercent} max={100} />}
              </div>
              {showError && <Button variant="outline" onClick={requeueSelectedFile}><RotateCcw size={16} /> 다시 시도</Button>}
            </div>
          ) : hasResult ? (
            <div className="fw-result">
              <div className="fw-result-info">
                <strong className="fw-truncate" title={selectedFile?.name}>{selectedFile?.name}</strong>
                {outputEntries.length > 0 && (
                  <div className="fw-result-formats" role="group" aria-label="결과 형식">
                    {outputEntries.map((entry) => (
                      <Button
                        key={entry.path}
                        size="sm"
                        variant="outline"
                        aria-pressed={entry.path === (activeOutput?.path ?? outputEntries[0].path)}
                        onClick={() => setActiveOutputPath(entry.path)}
                      >
                        {entry.label}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
              <div className="fw-result-text" tabIndex={0} role="region" aria-label="전사 결과 본문" aria-busy={loadingResult}>
                {loadingResult ? <p role="status">결과를 불러오는 중이에요.</p> : (
                  previewText ? <pre>{previewText}</pre> : <p>미리볼 텍스트가 없습니다.</p>
                )}
              </div>
            </div>
          ) : (
            <p className="fw-preview-empty">완료된 파일을 선택하면 전사문이 여기에 표시됩니다.</p>
          )}
        </section>
      </section>

      <footer className="fw-footer">
        <div className="fw-activity">
          <strong><Activity size={17} /> 파일 전사</strong>
          {lastLog?.time && <time>{lastLog.time}</time>}
          <span className={cn("fw-truncate", lastLog?.level === "error" && "fw-log-error")} title={lastLog?.message}>
            {lastLog?.message ?? "로컬 전사 도구 확인 중"}
          </span>
        </div>
        <Button variant="ghost" size="sm" aria-expanded={logOpen} onClick={() => onOpenLog()}>
          <ListFilter size={17} /> 활동 기록
        </Button>
      </footer>
    </div>
  );
}
