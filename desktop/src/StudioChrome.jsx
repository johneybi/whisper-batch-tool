import React, { useEffect, useRef, useState } from "react";
import {
  Activity, CircleHelp, FileAudio, Laptop, Loader2, Minus, PanelBottomClose, Radio,
  Search, Settings, ShieldCheck, Square, X
} from "lucide-react";
import wordmark from "./brand/sorok-wave-refined.svg";
import { ExtensionSettings } from "./ExtensionSettings";

function WindowAction({ label, icon: Icon, onClick }) {
  return (
    <button type="button" title={label} aria-label={label} onClick={onClick}>
      <Icon size={17} />
    </button>
  );
}

function deviceStatus(info) {
  if (info.error || info.installed === false) return "장치 확인 필요";
  if (info.cudaAvailable) return "CUDA 준비됨";
  if (info.mpsAvailable) return "MPS 준비됨";
  return info.checking ? "장치 확인 중" : "CPU 모드";
}

export function StudioHeader({ api, mode, setMode, openPanel, ffmpeg, runtimeInfo }) {
  const [trayAvailable, setTrayAvailable] = useState(false);
  useEffect(() => {
    api.trayAvailable?.().then(setTrayAvailable);
  }, [api]);
  return (
    <header className="studio-titlebar">
      <h1>
        <img src={import.meta.env.BASE_URL + "sorok-icon.svg"} width="56" height="56" alt="" draggable={false} />
        <img src={wordmark} width="116" alt="" draggable={false} />
        <span className="sr-only">SOROK</span>
      </h1>
      <nav className="studio-no-drag mode-tabs" aria-label="작업 공간">
        <button aria-current={mode === "file" ? "page" : undefined} onClick={() => setMode("file")}>
          <FileAudio size={19} /> 일반 파일 전사
        </button>
        <button aria-current={mode === "live" ? "page" : undefined} onClick={() => setMode("live")}>
          <Radio size={20} /> 실시간 전사
        </button>
      </nav>
      <div className="studio-no-drag title-actions">
        <WindowAction icon={Settings} label="설정" onClick={() => openPanel("settings")} />
        <WindowAction icon={CircleHelp} label="도움말" onClick={() => openPanel("help")} />
        <span className="window-divider" />
        {trayAvailable && <WindowAction icon={PanelBottomClose} label="시스템 트레이로 최소화" onClick={() => api.hideToTray()} />}
        <WindowAction icon={Minus} label="최소화" onClick={() => api.minimizeWindow()} />
        <WindowAction icon={Square} label="최대화 또는 복원" onClick={() => api.toggleMaximizeWindow()} />
        <WindowAction icon={X} label="닫기" onClick={() => api.closeWindow()} />
      </div>
      <div className="studio-no-drag runtime-status">
        <span data-ffmpeg={ffmpeg.state} title={ffmpeg.detail}>
          {ffmpeg.state === "checking" ? <Loader2 size={15} className="animate-spin" /> : <i />}
          FFmpeg {{ checking: "확인 중", ok: "준비됨", missing: "확인 필요" }[ffmpeg.state]}
        </span>
        <span><ShieldCheck size={17} /> {api.primaryWorktree ? "주 사용 워크트리" : api.isolatedDevelopment ? "개발 워크트리" : "로컬 처리"}</span>
        {(!api.isolatedDevelopment || mode === "file") && <span title={runtimeInfo.error || runtimeInfo.label}><Laptop size={17} /> {deviceStatus(runtimeInfo)}</span>}
      </div>
    </header>
  );
}

const panels = {
  settings: { title: "설정", icon: Settings },
  help: { title: "도움말", icon: CircleHelp },
  log: { title: "활동 기록", icon: Activity },
  commands: { title: "빠른 실행", icon: Search }
};

export function StudioPanel({ panel, onClose, children }) {
  const dialog = useRef(null);
  const { title, icon: Icon } = panels[panel];
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  return (
    <dialog className="studio-panel" data-panel={panel} ref={dialog} aria-labelledby="panel-title"
      onCancel={onClose} onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}>
      <div className="panel-layout">
        <div className="panel-heading">
          <Icon size={19} className="text-primary" />
          <h2 id="panel-title">{title}</h2>
          <WindowAction icon={X} label={title + " 닫기"} onClick={onClose} />
        </div>
        <div className="panel-content">{children}</div>
      </div>
    </dialog>
  );
}

function FileSettings({ options, setOptions }) {
  function update(key, value) {
    setOptions(previous => ({ ...previous, [key]: value }));
  }
  return (
    <>
      <label className="setting-row">
        처리 장치
        <select value={options.device} onChange={event => update("device", event.target.value)}>
          <option value="auto">자동 선택</option>
          <option value="cpu">CPU</option>
          <option value="cuda">NVIDIA GPU (CUDA)</option>
          <option value="mps">Apple Silicon (MPS)</option>
        </select>
      </label>
      <label className="setting-row">
        <span>이전 문맥 이어 쓰기<small>긴 녹음에서 같은 문장이 반복될 때는 꺼 주세요.</small></span>
        <input type="checkbox" role="switch" checked={options.condition_on_previous_text}
          onChange={event => update("condition_on_previous_text", event.target.checked)} />
      </label>
      <label className="setting-row">
        <span>기존 결과 덮어쓰기<small>끄면 같은 이름의 결과에 번호를 붙여 새로 저장합니다.</small></span>
        <input type="checkbox" role="switch" checked={options.overwrite}
          onChange={event => update("overwrite", event.target.checked)} />
      </label>
    </>
  );
}

function LiveSettings({ liveDefaults, setLiveDefaults }) {
  function update(key, value) {
    setLiveDefaults(previous => ({ ...previous, [key]: value }));
  }
  return (
    <>
      <label className="setting-row">
        시작 위치
        <select value={liveDefaults.startFromBeginning ? "start" : "now"}
          onChange={event => update("startFromBeginning", event.target.value === "start")}>
          <option value="start">처음부터</option>
          <option value="now">현재부터</option>
        </select>
      </label>
      <label className="setting-row">
        전사 갱신 간격
        <select value={liveDefaults.chunkSeconds} onChange={event => update("chunkSeconds", Number(event.target.value))}>
          {[10, 15, 30, 60].map(seconds => <option key={seconds} value={seconds}>{seconds}초</option>)}
        </select>
      </label>
      <label className="setting-row">
        예약 시 최대 녹화 시간
        <select value={liveDefaults.maxMinutes} onChange={event => update("maxMinutes", Number(event.target.value))}>
          {[30, 60, 90, 120, 0].map(minutes =>
            <option key={minutes} value={minutes}>{minutes ? minutes + "분" : "무제한"}</option>)}
        </select>
      </label>
    </>
  );
}

export function StudioSettings({ api, mode, options, setOptions, runtimeInfo, ffmpeg, liveDefaults, setLiveDefaults, liveEngine }) {
  const [section, setSection] = useState(mode);
  return (
    <>
      <div className="settings-tabs" role="group" aria-label="설정 대상">
        <button aria-pressed={section === "file"} onClick={() => setSection("file")}>파일 전사</button>
        <button aria-pressed={section === "live"} onClick={() => setSection("live")}>실시간 전사</button>
        <button aria-pressed={section === "extensions"} onClick={() => setSection("extensions")}>개인화 기능</button>
      </div>
      {section === "extensions" ? <ExtensionSettings api={api} /> : <>
        {section === "file"
          ? <FileSettings options={options} setOptions={setOptions} />
          : <LiveSettings liveDefaults={liveDefaults} setLiveDefaults={setLiveDefaults} />}
        <p className="mt-3 text-sm">설정은 앱을 종료할 때까지 새 작업에 적용됩니다.</p>
        <h3>실행 환경</h3>
        <dl className="runtime-details">
          <dt>전사 장치</dt><dd>{runtimeInfo.error || runtimeInfo.label}</dd>
          <dt>FFmpeg</dt><dd>{ffmpeg.detail}</dd>
          {section === "live" && liveEngine?.detail && <><dt>실시간 엔진</dt><dd>{liveEngine.detail}</dd></>}
        </dl>
      </>}
    </>
  );
}

const helpTopics = [
  ["시스템 트레이에 두기", "최소화 왼쪽의 트레이 버튼을 누르면 창을 숨기고 전사를 계속합니다. 트레이의 소록 아이콘을 누르면 창이 열립니다. 우클릭하면 작업 중지, 실시간 엔진 제어, 앱 종료를 선택할 수 있습니다."],
  ["파일이나 폴더 추가", "오디오와 동영상을 작업 대기열에 놓거나 파일 추가를 누르세요. 하위 폴더 포함을 켜면 폴더 안의 미디어도 함께 찾습니다."],
  ["입력 언어와 영어 번역", "입력 언어는 녹음에서 사용하는 언어입니다. 여러 언어의 파일을 함께 처리할 때는 자동 감지를 선택하세요. 영어 번역 프리셋은 영어로 전사문과 자막을 만듭니다."],
  ["전사 결과 저장과 복사", "TXT, SRT, VTT, JSON, TSV 중 필요한 형식을 고르세요. 전사가 끝나면 파일을 선택해 결과를 읽거나 복사할 수 있습니다."],
  ["실시간 전사와 예약", "YouTube 주소로 바로 시작하거나 시간을 지정해 예약하세요. 파일 전사와 실시간 전사는 한 번에 한 종류만 실행할 수 있습니다."],
  ["채널 자동 전사", "실시간 전사에서 채널 자동 전사를 열어 연결 상태를 확인하세요. 공개 HTTPS 콜백 주소와 YouTube API 키를 설정하고 채널 ID를 등록하세요."],
  ["단축키", `${navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl"} + K로 빠른 실행을 열고 Esc로 열린 패널을 닫습니다.`]
];

function PanelSearch({ label, query, onChange }) {
  return (
    <label className="panel-search">
      <Search size={16} />
      <input type="search" placeholder={label} aria-label={label} value={query}
        onChange={event => onChange(event.target.value)} />
    </label>
  );
}

export function StudioHelp() {
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const topics = helpTopics.filter(([title, content]) => (title + content).toLowerCase().includes(search));
  return (
    <>
      <PanelSearch label="도움말 검색" query={query} onChange={setQuery} />
      {!topics.length && <p>일치하는 도움말이 없습니다.</p>}
      {topics.map(([title, content]) => (
        <details key={title} open={Boolean(search)}>
          <summary>{title}</summary>
          <p>{content}</p>
        </details>
      ))}
    </>
  );
}

const levels = { info: "정보", success: "성공", warn: "주의", error: "오류" };

export function StudioLog({ logs }) {
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState("");
  const search = query.trim().toLowerCase();
  const matches = logs.filter(log => (!level || log.level === level)
    && (log.time + " " + log.message).toLowerCase().includes(search));
  return (
    <>
      <div className="flex items-start gap-3">
        <PanelSearch label="활동 기록 검색" query={query} onChange={setQuery} />
        <select aria-label="활동 상태" value={level} onChange={event => setLevel(event.target.value)}>
          <option value="">전체 상태</option>
          {Object.entries(levels).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select>
      </div>
      <div role="log" className="divide-y divide-border">
        {!matches.length && <p>{logs.length ? "일치하는 기록이 없습니다." : "아직 기록이 없습니다."}</p>}
        {matches.reverse().map((log, index) => (
          <div key={index} className="grid grid-cols-[68px_34px_1fr] gap-3 py-3 text-sm">
            <time className="text-muted-foreground tabular-nums">{log.time}</time>
            <span className={({ error: "text-red-700", warn: "text-amber-700", success: "text-emerald-700" })[log.level]}>
              {levels[log.level]}
            </span>
            <span>{log.message}</span>
          </div>
        ))}
      </div>
    </>
  );
}
