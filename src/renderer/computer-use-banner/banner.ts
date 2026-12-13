import "../ui/theme";
import { COMPUTER_USE_OPERATING_COLORS } from "../../shared/computer-use-operating-palette";
import type { ComputerUseBannerSnapshot } from "../../shared/computer-use-banner-types";

const bannerEl = document.getElementById("cu-banner");
const titleEl = document.getElementById("cu-banner-title");
const statusEl = document.getElementById("cu-banner-status");
const detailEl = document.getElementById("cu-banner-detail");
const stopBtn = document.getElementById("cu-banner-stop") as HTMLButtonElement | null;
const bridge = window.computerUseBanner;

function render(snapshot: ComputerUseBannerSnapshot): void {
  if (!bannerEl || !titleEl || !statusEl || !detailEl || !stopBtn) return;
  const operating = snapshot.visible && !snapshot.stopPending
    && (snapshot.status === "acting" || snapshot.status === "observing");
  bannerEl.dataset.operating = String(operating);
  bannerEl.dataset.status = snapshot.status;
  bannerEl.dataset.stopPending = String(snapshot.stopPending);
  bannerEl.style.setProperty("--cu-operating-gradient", `linear-gradient(90deg, ${COMPUTER_USE_OPERATING_COLORS})`);
  titleEl.textContent = operating
    ? snapshot.status === "observing" ? "流萤正在观察" : "流萤正在操作"
    : "流萤桌面控制";
  statusEl.textContent = snapshot.stopPending ? "正在停止" : snapshot.label;
  const unconfirmed = !snapshot.stopPending && snapshot.status === "stop-unconfirmed";
  detailEl.textContent = unconfirmed
    ? snapshot.manualStopHint ?? "已禁止继续操作，尚未确认驱动退出。"
    : "";
  titleEl.hidden = unconfirmed;
  detailEl.hidden = true;
  if (unconfirmed) {
    stopBtn.setAttribute("aria-describedby", detailEl.id);
  } else {
    stopBtn.removeAttribute("aria-describedby");
  }
  stopBtn.hidden = snapshot.status === "stopped";
  stopBtn.disabled = snapshot.stopPending || stopBtn.hidden;
  stopBtn.textContent = snapshot.stopPending ? "停止中" : unconfirmed ? "重试停止" : "停止";
}

stopBtn?.addEventListener("click", () => bridge?.requestStop());

if (bridge) {
  void bridge.getState().then(render).catch(() => undefined);
  bridge.onStateChanged(render);
}
