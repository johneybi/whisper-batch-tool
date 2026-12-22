import React, { useEffect, useRef, useState } from "react";
import { BookOpen, CheckCircle2, Download, ExternalLink, FolderOpen, Loader2, Puzzle } from "lucide-react";

const permissions = {
  "transcripts.public.read": "공개 방송 전사 읽기",
  "transcripts.private.read": "개인 앱·회의 전사 읽기",
  "transcripts.files.read": "완료된 파일 전사 읽기",
  "chat.public.read": "가져온 공개 채팅 읽기",
  "audio.retained.read": "보존된 원음 읽기",
  "audio.review.request": "원음 구간 재전사 요청"
};

function runtimeStatus(extension) {
  if (!extension.installed) return "설치 필요";
  if (!extension.enabled) return "비활성화됨";
  if (!extension.configured) return "설정 필요";
  if (extension.autoBlocked) return "자동 실행 차단됨";
  return extension.recentHeartbeat ? (extension.personal ? "실행 중" : "최근 작동 확인") : "실행 대기";
}

function ExtensionCard({ extension, busy, onInstall, onToggle, onGuide }) {
  const installing = extension.installing || busy === "install";
  const changing = Boolean(busy);
  const progress = extension.progress;
  return (
    <article className="extension-card" aria-label={extension.name}>
      <div className="extension-title">
        <span className="extension-icon"><Puzzle size={18} /></span>
        <h3>{extension.name}</h3>
        <span className="extension-badge" data-installed={extension.installed}>
          {extension.installed ? <><CheckCircle2 size={14} /> 설치됨</> : "미설치"}
        </span>
      </div>
      {extension.description && <p className="extension-description">{extension.description}</p>}
      {extension.personal && <div className="personalization-permissions">
        <strong>활성화 시 요청 권한</strong>
        {extension.permissions?.length
          ? <ul>{extension.permissions.map(scope => <li key={scope}>{permissions[scope] || scope}</li>)}</ul>
          : <p>전사 데이터 접근 권한 없음</p>}
        {extension.reapproval && <p>요청 권한이 변경되었습니다. 다시 활성화해 주세요.</p>}
      </div>}
      <div className="extension-status">
        <span className="extension-status-dot" data-active={extension.enabled} />
        <span>{installing ? progress?.label || "설치 준비 중" : runtimeStatus(extension)}</span>
        {installing && progress?.total > 0 && <span className="extension-stage">{progress.step}/{progress.total}</span>}
      </div>
      {installing && <div className="extension-progress" role="progressbar" aria-label="설치 진행 상태"
        aria-valuemin={0} aria-valuemax={progress?.total || 1} aria-valuenow={Math.max(0, (progress?.step || 0) - 1)}>
        <span style={{ width: `${progress?.total ? Math.max(6, (Math.max(0, progress.step - 1) / progress.total) * 100) : 6}%` }} />
      </div>}
      {extension.installed && !extension.configured && (
        <p className="extension-note">모듈에 필요한 설정 파일을 준비하세요. 모듈 안내에서 설정 방법을 확인할 수 있습니다.</p>
      )}
      {extension.installed && extension.autoBlocked && (
        <p className="extension-note">{extension.personal && extension.manualInIsolated
          ? "격리 개발 모드에서 자동 시작이 꺼져 있습니다. 직접 활성화하면 현재 세션에서 실행됩니다."
          : "격리 개발 모드에서는 이 모듈의 실행이 차단됩니다."}</p>
      )}
      <div className="extension-actions">
        {extension.hasGuide && <button type="button" className="extension-guide" onClick={onGuide}>
          설치 안내 <ExternalLink size={14} />
        </button>}
        {!extension.installed ? (
          <button type="button" className="extension-primary" disabled={!extension.installable || changing || installing}
            onClick={onInstall}>
            {installing ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
            {installing ? "설치 중" : "설치"}
          </button>
        ) : (
          <button type="button" className="extension-toggle" role="switch" aria-checked={extension.enabled}
            aria-label={extension.name + " 활성화"} disabled={changing || installing} onClick={onToggle}>
            <span>{extension.enabled ? "활성화됨" : "비활성화됨"}</span>
            <span className="extension-switch" />
          </button>
        )}
      </div>
      {extension.error && <p className="extension-error" role="alert">{extension.error}</p>}
    </article>
  );
}

export function ExtensionSettings({ api }) {
  const [extensions, setExtensions] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState({});
  const request = useRef(0);
  const mounted = useRef(false);

  async function refresh() {
    const revision = ++request.current;
    try {
      const rows = await api.listExtensions();
      if (mounted.current && revision === request.current) setExtensions(rows);
    } catch (cause) {
      if (mounted.current && revision === request.current) setError(cause?.message || "개인화 기능 상태를 불러오지 못했습니다.");
    }
  }

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      request.current++;
    };
  }, [api]);

  async function act(extension, action, callback) {
    setError("");
    setBusy(previous => ({ ...previous, [extension.id]: action }));
    try {
      await callback();
    } catch (cause) {
      if (mounted.current) setError(cause?.message || "개인화 기능을 변경하지 못했습니다.");
    } finally {
      if (mounted.current) {
        setBusy(previous => ({ ...previous, [extension.id]: null }));
        void refresh();
      }
    }
  }

  if (extensions === null) return error
    ? <><p className="extension-error" role="alert">{error}</p><button type="button" className="extension-guide" onClick={() => { setError(""); void refresh(); }}>다시 확인</button></>
    : <p role="status" className="extension-loading"><Loader2 size={16} className="animate-spin" /> 개인화 기능 확인 중</p>;
  return (
    <section className="extensions-settings" aria-label="개인화 기능 관리">
      <div className="personalization-intro">
        <h3>나의 개인화 모듈</h3>
        <p>Codex나 Claude로 전사 데이터를 활용하는 나만의 워크플로를 만들고 연결하세요.</p>
        <div className="personalization-links">
          <button type="button" className="extension-guide" disabled={!api.openPersonalizationDeveloperGuide}
            onClick={() => api.openPersonalizationDeveloperGuide().catch(error => setError(error.message))}><BookOpen size={15} /> 개발 가이드</button>
          <button type="button" className="extension-guide" disabled={!api.openPersonalizationFolder}
            onClick={() => api.openPersonalizationFolder().catch(error => setError(error.message))}><FolderOpen size={15} /> 모듈 폴더 열기</button>
        </div>
      </div>
      {extensions.length === 0 && <p>이 설치에서 찾은 개인화 모듈이 없습니다.</p>}
      {extensions.map(extension => (
        <ExtensionCard key={extension.id} extension={extension} busy={busy[extension.id]}
          onInstall={() => act(extension, "install", () => api.installExtension(extension.id))}
          onToggle={() => act(extension, "toggle", () => api.setExtensionEnabled(extension.id, !extension.enabled))}
          onGuide={() => act(extension, "guide", () => api.openExtensionGuide(extension.id))} />
      ))}
      {error && !extensions.some(extension => extension.error && error.includes(extension.error))
        && <p className="extension-error" role="alert">{error}</p>}
    </section>
  );
}
