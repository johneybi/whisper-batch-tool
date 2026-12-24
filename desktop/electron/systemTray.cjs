const labels = {
  checking: "확인 중", starting: "시작 중", running: "가동 중", stopping: "종료 중",
  paused: "중지됨", offline: "연결 안 됨", unresponsive: "응답 없음"
};

// Electron's native bitmap is BGRA on Windows, Linux and macOS.
function trayImages(nativeImage, iconPath) {
  const original = nativeImage.createFromPath(iconPath);
  if (original.isEmpty()) throw new Error("트레이 아이콘을 읽을 수 없습니다.");
  const size = process.platform === "darwin" ? 18 : 32;
  const base = original.resize({ width: size, height: size, quality: "best" });
  function badge(red, green, blue) {
    const pixels = base.toBitmap();
    const radius = Math.round(size / 6);
    const center = size - radius - 1;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const distance = Math.hypot(x - center, y - center);
        if (distance > radius + 1) continue;
        const offset = (y * size + x) * 4;
        pixels.set(distance > radius ? [255, 255, 255, 255] : [blue, green, red, 255], offset);
      }
    }
    return nativeImage.createFromBitmap(pixels, { width: size, height: size });
  }
  return { idle: base, running: badge(20, 186, 117), busy: badge(255, 167, 28), error: badge(222, 68, 75) };
}

function createSystemTray({
  electron, iconPath, restore, getWorker, cancelFile, liveService, scheduler,
  getExecution, stopEngine, startEngine
}) {
  const { Tray, Menu, app, dialog, nativeImage } = electron;
  const icons = trayImages(nativeImage, iconPath);
  const tray = new Tray(icons.idle);
  let disposed = false;
  let acting = false;
  let revision = 0;
  let previous;
  let previousWorker;

  async function confirm(message, detail, button) {
    const result = await dialog.showMessageBox({
      type: "question", title: "SOROK", message, detail,
      buttons: ["취소", button], defaultId: 0, cancelId: 0
    });
    return !disposed && result.response === 1;
  }

  function action(callback) {
    return async () => {
      if (acting || disposed) return;
      acting = true;
      try {
        await callback();
      } catch (error) {
        if (!disposed) await dialog.showMessageBox({
          type: "error", title: "SOROK", message: "요청을 처리하지 못했습니다.", detail: error.message
        });
      } finally {
        acting = false;
        void refresh();
      }
    };
  }

  function render(status) {
    const worker = getWorker();
    const execution = getExecution();
    const pending = scheduler.listSchedules().filter(item => item.status === "pending").length;
    const key = JSON.stringify([status, execution, pending]);
    if (key === previous && worker === previousWorker) return;
    const running = status.state === "running";
    const liveCount = status.runs.length;
    const engine = "실시간 엔진 · " + (running && !status.owned ? "외부 엔진 연결됨" : labels[status.state]);
    const activity = [];
    if (execution.fileBusy) activity.push(worker ? "파일 전사 중" : "파일 준비 중");
    if (liveCount) activity.push(`실시간 전사 ${liveCount}건`);
    if (execution.liveStarting) activity.push("실시간 전사 시작 중");
    if (pending) activity.push(`예약 대기 ${pending}건`);
    const tasks = activity.join(" · ") || "백그라운드 대기 중";
    const menu = [
      { label: "소록 열기", click: restore },
      { type: "separator" },
      { label: engine, enabled: false },
      { label: tasks, enabled: false }
    ];
    if (worker) {
      menu.push({ label: "파일 전사 취소…", click: action(async () => {
        if (await confirm("파일 전사를 취소할까요?", "완료한 파일은 보존됩니다.", "전사 취소")
            && getWorker() === worker) await cancelFile();
      }) });
    }
    for (const run of status.runs) {
      const title = String(run.title || run.id).replace(/[\r\n\t]/g, " ").slice(0, 45);
      menu.push({
        label: (run.status === "stopping" ? "중지 중 · " : "전사 중지 · ") + title.replaceAll("&", "&&"),
        enabled: run.status !== "stopping",
        click: action(async () => {
          if (await confirm("실시간 전사를 중지할까요?", title, "중지")) {
            await liveService.stopRun(run.id);
          }
        })
      });
    }
    if (running && status.owned) {
      menu.push({
        label: "실시간 엔진 중지…", enabled: !liveCount && !execution.liveStarting,
        click: action(async () => {
          if (await confirm("실시간 엔진을 중지할까요?",
            "다시 시작할 때까지 예약과 채널 자동 전사도 대기합니다. 파일 전사는 계속 사용할 수 있습니다.", "엔진 중지")) {
            await stopEngine();
          }
        })
      });
    } else if (status.state === "offline" || status.state === "paused") {
      menu.push({ label: "실시간 엔진 시작", click: action(startEngine) });
    }
    menu.push({ type: "separator" }, {
      label: "소록 종료",
      click: action(async () => {
        const latest = await liveService.getStatus();
        if (disposed) return;
        if (getExecution().busy || latest.runs.length || latest.state === "unresponsive" || pending) {
          if (!await confirm("소록을 종료할까요?", "진행 중인 작업과 예약 감시가 중단될 수 있습니다.", "종료")) return;
        }
        app.quit();
      })
    });
    let icon = icons.idle;
    if (status.state === "unresponsive" || status.state === "offline") icon = icons.error;
    if (running) icon = icons.running;
    if (execution.busy || liveCount) icon = icons.busy;
    tray.setImage(icon);
    tray.setToolTip(`SOROK\n${engine}\n${tasks}`);
    tray.setContextMenu(Menu.buildFromTemplate(menu));
    previous = key;
    previousWorker = worker;
  }

  async function refresh() {
    if (disposed) return;
    const current = ++revision;
    try {
      const status = await liveService.getStatus();
      if (!disposed && current === revision) render(status);
    } catch (error) {
      console.warn("트레이 상태 확인 실패", error.message);
    }
  }

  tray.on("click", restore);
  try {
    render({ state: "checking", runs: [] });
  } catch (error) {
    tray.destroy();
    throw error;
  }
  void refresh();
  const timer = setInterval(refresh, 4000);
  timer.unref();
  return {
    refresh,
    destroy() {
      disposed = true;
      clearInterval(timer);
      tray.destroy();
    }
  };
}

module.exports = { createSystemTray };
