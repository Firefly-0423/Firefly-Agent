import type { LocalModelDownloadProgress, LocalModelId } from "../../../shared/model-connection-types";
import { showNotice, showAlert } from "../shared/modal";

function clearSelection(cards: NodeListOf<HTMLButtonElement>): void {
  cards.forEach(button => button.classList.remove("is-active"));
}
function restoreSelection(cards: NodeListOf<HTMLButtonElement>, previous: string | undefined, key: string, suffix: string): void {
  clearSelection(cards);
  if (!previous) return;
  const former = document.querySelector('.rag-model-card[data-value="' + previous + '"]' + suffix);
  former?.classList.add("is-active");
  localStorage.setItem(key, previous);
}

function bindEmbeddingCards(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>(".rag-model-card:not([data-reranker])");
  const storageKey = "firefly.rag.model";
  const initial = localStorage.getItem(storageKey) || "bgem3";
  buttons.forEach(button => {
    const model = button.dataset.value;
    if (!model) return;
    button.classList.toggle("is-active", model === initial);
    button.addEventListener("click", async () => {
      const former = document.querySelector(".rag-model-card.is-active:not([data-reranker])") as HTMLElement | null;
      const previous = former?.dataset.value;
      clearSelection(buttons);
      button.classList.add("is-active");
      localStorage.setItem(storageKey, model);
      try {
        const switched = await window.settings?.embeddingSetModel?.(model);
        if (switched?.ok) {
          console.log("[settings] embedding switched to", model, "cleared:", switched.clearedEntries);
          if (switched.clearedEntries && switched.clearedEntries > 0) {
            showNotice({ tone: "info", message: `已切换至 BGE-M3，并清除 ${switched.clearedEntries} 条旧向量记忆。` });
          }
        } else {
          restoreSelection(buttons, previous, storageKey, ":not([data-reranker])");
          await showAlert({ tone: "error", title: "模型切换失败", message: "已恢复此前选择。", details: switched?.error || "未知错误" });
        }
      } catch (failure) {
        restoreSelection(buttons, previous, storageKey, ":not([data-reranker])");
        console.error("[settings] embedding switch error:", failure);
      }
    });
  });
}

function bindRerankerCards(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>(".rag-model-card[data-reranker]");
  const storageKey = "firefly.reranker.mode";
  const initial = localStorage.getItem(storageKey) || "standard";
  buttons.forEach(button => {
    const mode = button.dataset.value;
    if (!mode) return;
    button.classList.toggle("is-active", mode === initial);
    button.addEventListener("click", async () => {
      const former = document.querySelector(".rag-model-card.is-active[data-reranker]") as HTMLElement | null;
      const previous = former?.dataset.value;
      clearSelection(buttons);
      button.classList.add("is-active");
      localStorage.setItem(storageKey, mode);
      try {
        await window.settings?.rerankerSetMode?.(mode);
      } catch (failure) {
        restoreSelection(buttons, previous, storageKey, "[data-reranker]");
        console.warn("[Reranker] set mode failed:", failure);
      }
    });
  });
}

const installedState: Record<LocalModelId, boolean> = {
  "bge-m3": false,
  "bge-reranker-base": false,
};

const latestDownloadProgress: Partial<Record<LocalModelId, LocalModelDownloadProgress>> = {};

function formatDownloadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return unitIndex === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[unitIndex]}`;
}

function renderDownloadControls(modelId: LocalModelId): void {
  const container = document.querySelector<HTMLElement>(`[data-model-download="${modelId}"]`);
  if (!container) return;

  const statusEl = container.querySelector<HTMLElement>("[data-download-status]");
  const startBtn = container.querySelector<HTMLButtonElement>('[data-download-action="start"]');
  const cancelBtn = container.querySelector<HTMLButtonElement>('[data-download-action="cancel"]');
  const retryBtn = container.querySelector<HTMLButtonElement>('[data-download-action="retry"]');
  const progress = latestDownloadProgress[modelId];

  if (installedState[modelId] || progress?.state === "completed") {
    container.hidden = true;
    if (statusEl) statusEl.textContent = "";
    if (startBtn) startBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = true;
    if (retryBtn) retryBtn.hidden = true;
    return;
  }

  container.hidden = false;

  if (progress?.state === "downloading" || progress?.state === "verifying") {
    const fileSuffix = progress.currentFile ? ` · ${progress.currentFile}` : "";
    if (statusEl) {
      statusEl.textContent = `${formatDownloadBytes(progress.downloadedBytes)} / ${formatDownloadBytes(progress.totalBytes)}${fileSuffix}`;
    }
    if (startBtn) startBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = false;
    if (retryBtn) retryBtn.hidden = true;
    return;
  }

  if (progress?.state === "failed") {
    if (statusEl) statusEl.textContent = progress.error || "下载失败";
    if (startBtn) startBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = true;
    if (retryBtn) retryBtn.hidden = false;
    return;
  }

  if (statusEl) statusEl.textContent = "";
  if (startBtn) startBtn.hidden = false;
  if (cancelBtn) cancelBtn.hidden = true;
  if (retryBtn) retryBtn.hidden = true;
}

function applyDownloadProgress(progress: LocalModelDownloadProgress): void {
  latestDownloadProgress[progress.modelId] = progress;
  if (progress.state === "completed") {
    installedState[progress.modelId] = true;
    renderDownloadControls(progress.modelId);
    if (progress.modelId === "bge-m3") {
      void loadEmbeddingStatus();
    } else {
      void loadRerankerStatus();
    }
    return;
  }
  renderDownloadControls(progress.modelId);
}

function bindDownloadControls(modelId: LocalModelId): void {
  const container = document.querySelector<HTMLElement>(`[data-model-download="${modelId}"]`);
  if (!container) return;

  const startBtn = container.querySelector<HTMLButtonElement>('[data-download-action="start"]');
  const cancelBtn = container.querySelector<HTMLButtonElement>('[data-download-action="cancel"]');
  const retryBtn = container.querySelector<HTMLButtonElement>('[data-download-action="retry"]');

  const handleStart = async () => {
    try {
      const result = await window.modelConfig?.startModelDownload?.(modelId);
      if (result?.progress) {
        applyDownloadProgress(result.progress);
      }
    } catch (failure) {
      applyDownloadProgress({
        modelId,
        state: "failed",
        downloadedBytes: 0,
        totalBytes: 0,
        currentFile: null,
        completedFiles: 0,
        totalFiles: 0,
        error: failure instanceof Error ? failure.message : String(failure),
        updatedAt: Date.now(),
      });
    }
  };

  const handleCancel = async () => {
    try {
      const result = await window.modelConfig?.cancelModelDownload?.(modelId);
      if (result?.progress) {
        applyDownloadProgress(result.progress);
      }
    } catch (failure) {
      console.warn("[ModelDownload] cancel failed:", failure);
    }
  };

  startBtn?.addEventListener("click", () => {
    void handleStart();
  });
  retryBtn?.addEventListener("click", () => {
    void handleStart();
  });
  cancelBtn?.addEventListener("click", () => {
    void handleCancel();
  });
}

async function initModelDownloadControls(): Promise<void> {
  bindDownloadControls("bge-m3");
  bindDownloadControls("bge-reranker-base");
  window.modelConfig?.onModelDownloadProgress?.(applyDownloadProgress);
  try {
    const allProgress = await window.modelConfig?.getModelDownloadProgress?.();
    if (allProgress) {
      for (const modelId of ["bge-m3", "bge-reranker-base"] as const) {
        const entry = allProgress[modelId];
        if (entry && entry.state !== "idle") {
          latestDownloadProgress[modelId] = entry;
          if (entry.state === "completed") {
            installedState[modelId] = true;
          }
          renderDownloadControls(modelId);
        }
      }
    }
  } catch (failure) {
    console.warn("[ModelDownload] get progress failed:", failure);
  }
}

async function loadRerankerStatus(): Promise<void> {
  const label = document.getElementById("reranker-standard-status");
  try {
    const installed = await window.settings?.getRerankerStatus?.();
    if (!installed) return;
    installedState["bge-reranker-base"] = Boolean(installed.standard);
    renderDownloadControls("bge-reranker-base");
    if (label) label.textContent = installed.standard ? "已下载 · 约 279MB" : "未下载 · 可选";
  } catch (failure) {
    console.warn("[Reranker] status check failed:", failure);
    if (label) label.textContent = "状态未知";
  }
}
async function loadEmbeddingStatus(): Promise<void> {
  const label = document.getElementById("embedding-bgem3-status");
  try {
    const installed = await window.modelConfig?.getModelInstallStatus?.();
    if (!installed) {
      if (label) label.textContent = "状态未知";
      return;
    }
    installedState["bge-m3"] = Boolean(installed.embedding?.bgem3);
    renderDownloadControls("bge-m3");
    if (label) label.textContent = installed.embedding?.bgem3 ? "已下载 · 约 570MB" : "未下载";
  } catch (failure) {
    console.warn("[Embedding] status check failed:", failure);
    if (label) label.textContent = "状态未知";
  }
}

bindEmbeddingCards();
bindRerankerCards();
void initModelDownloadControls();
void loadRerankerStatus();
void loadEmbeddingStatus();