import "../ui/theme";
import type { ComputerUseBannerSnapshot } from "../../shared/computer-use-banner-types";

const bannerEl = document.getElementById("cu-banner");
const statusEl = document.getElementById("cu-banner-status");
const stopBtn = document.getElementById("cu-banner-stop") as HTMLButtonElement | null;
const bridge = window.computerUseBanner;

function render(snapshot: ComputerUseBannerSnapshot): void {
  if (!bannerEl || !statusEl || !stopBtn) return;
  bannerEl.dataset.status = snapshot.status;
  bannerEl.dataset.stopPending = snapshot.stopPending ? "true" : "false";
  statusEl.textContent = snapshot.stopPending
    ? `${snapshot.label}（停止中）`
    : snapshot.manualStopHint
      ? `${snapshot.label}：${snapshot.manualStopHint}`
      : snapshot.label;
  bannerEl.title = snapshot.manualStopHint ?? "";
  stopBtn.disabled = snapshot.stopPending || snapshot.status === "stopped";
  // "stop-unconfirmed" keeps 停止 enabled so the user can ask for the cleanup again.
  stopBtn.textContent = snapshot.stopPending ? "停止中" : "停止";
}

stopBtn?.addEventListener("click", () => {
  bridge?.requestStop();
});

if (bridge) {
  void bridge.getState().then(render).catch(() => undefined);
  bridge.onStateChanged(render);
}
