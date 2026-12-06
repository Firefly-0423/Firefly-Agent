// @vitest-environment jsdom
import { afterEach, test, expect, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  delete (window as { modelConfig?: unknown }).modelConfig;
  delete (window as { settings?: unknown }).settings;
});

test("a rejected embedding model restores the selected card and explains the failure in shared feedback", async () => {
  vi.resetModules();
  localStorage.clear();
  document.body.innerHTML = '<button class="rag-model-card" data-value="bgem3"></button><button class="rag-model-card" data-value="text-embedding-3"></button>';
  const nativeAlert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
  const setModel = vi.fn().mockResolvedValue({ ok: false, error: "维度不兼容" });
  Object.assign(window, { settings: { embeddingSetModel: setModel } });
  await import("./panel");
  const cards = [...document.querySelectorAll<HTMLButtonElement>(".rag-model-card")];
  cards[0].classList.add("is-active");
  cards[1].click();
  await vi.waitFor(() => {
    expect(document.querySelector("#ff-modal-overlay")?.textContent).toContain("维度不兼容");
  });
  expect(setModel).toHaveBeenCalledWith("text-embedding-3");
  expect(nativeAlert.mock.calls).toHaveLength(0);
  expect(cards.map(card => card.classList.contains("is-active"))).toEqual([true, false]);
  const feedback = document.querySelector("#ff-modal-overlay")!;
  expect(feedback).not.toBeNull();
  expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).toHaveLength(1);
  expect(feedback.textContent).toContain("模型切换失败");
  document.querySelector<HTMLButtonElement>("#ff-modal-confirm")?.click();
});

test("clicking a reranker card sends that mode to the settings bridge and keeps the card selected", async () => {
  vi.resetModules();
  localStorage.clear();
  document.body.innerHTML = '<button class="rag-model-card" data-reranker data-value="standard"></button><button class="rag-model-card" data-reranker data-value="light"></button>';
  const setMode = vi.fn().mockResolvedValue(true);
  Object.assign(window, { settings: { rerankerSetMode: setMode, getRerankerStatus: vi.fn().mockResolvedValue({ light: true, standard: true }) } });
  await import("./panel");
  const cards = [...document.querySelectorAll<HTMLButtonElement>(".rag-model-card")];
  cards[1].click();
  await vi.waitFor(() => expect(setMode).toHaveBeenCalledTimes(1));
  expect(setMode).toHaveBeenCalledWith("light");
  expect(cards.map(card => card.classList.contains("is-active"))).toEqual([false, true]);
  expect(localStorage.getItem("firefly.reranker.mode")).toBe("light");
});

test("a rejected reranker mode change restores the previous card and stored mode", async () => {
  vi.resetModules();
  localStorage.clear();
  document.body.innerHTML = '<button class="rag-model-card" data-reranker data-value="standard"></button><button class="rag-model-card" data-reranker data-value="light"></button>';
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const setMode = vi.fn().mockRejectedValue(new Error("ipc down"));
  Object.assign(window, { settings: { rerankerSetMode: setMode, getRerankerStatus: vi.fn().mockResolvedValue({ light: false, standard: false }) } });
  await import("./panel");
  const cards = [...document.querySelectorAll<HTMLButtonElement>(".rag-model-card")];
  cards[0].classList.add("is-active");
  cards[1].click();
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("[Reranker] set mode failed:", expect.any(Error)));
  expect(setMode).toHaveBeenCalledWith("light");
  expect(cards.map(card => card.classList.contains("is-active"))).toEqual([true, false]);
  expect(localStorage.getItem("firefly.reranker.mode")).toBe("standard");
});

test.each([
  { name: "standard reranker installed", status: { light: false, standard: true } as { light: boolean; standard: boolean } | undefined, label: "已下载 · 约 279MB" },
  { name: "standard reranker missing", status: { light: true, standard: false }, label: "未下载 · 可选" },
  { name: "status call rejects", status: undefined, label: "状态未知" },
])("reranker status label shows the right text when $name", async ({ status, label }) => {
  vi.resetModules();
  document.body.innerHTML = '<span id="reranker-standard-status">加载中</span>';
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const getStatus = status ? vi.fn().mockResolvedValue(status) : vi.fn().mockRejectedValue(new Error("ipc down"));
  Object.assign(window, { settings: { getRerankerStatus: getStatus } });
  await import("./panel");
  await vi.waitFor(() => expect(document.getElementById("reranker-standard-status")?.textContent).toBe(label));
  expect(getStatus).toHaveBeenCalledTimes(1);
});

test("bge-m3 download flow handles uninstalled, progress, cancel, failed/retry, and completed refresh", async () => {
  vi.resetModules();
  document.body.innerHTML = `
    <em id="embedding-bgem3-status">检测中...</em>
    <div class="rag-dim-row" data-model-download="bge-m3" hidden>
      <span class="rag-field-note" data-download-status></span>
      <button class="ghost-btn" type="button" data-download-action="start">下载</button>
      <button class="ghost-btn" type="button" data-download-action="cancel" hidden>取消</button>
      <button class="ghost-btn" type="button" data-download-action="retry" hidden>重试</button>
    </div>
  `;

  let progressListener: ((p: any) => void) | undefined;
  let installed = false;
  const getModelInstallStatus = vi.fn(async () => ({
    embedding: { bgem3: installed },
    reranker: { standard: false },
  }));
  const startModelDownload = vi.fn(async () => ({
    ok: true,
    progress: {
      modelId: "bge-m3",
      state: "downloading",
      downloadedBytes: 0,
      totalBytes: 1024 * 1024,
      currentFile: "config.json",
      completedFiles: 0,
      totalFiles: 5,
      updatedAt: 1,
    },
  }));
  const cancelModelDownload = vi.fn(async () => ({
    ok: true,
    cancelled: true,
    progress: {
      modelId: "bge-m3",
      state: "cancelled",
      downloadedBytes: 512 * 1024,
      totalBytes: 1024 * 1024,
      currentFile: "onnx/model_quantized.onnx",
      completedFiles: 4,
      totalFiles: 5,
      updatedAt: 2,
    },
  }));
  const getModelDownloadProgress = vi.fn(async () => ({
    "bge-m3": {
      modelId: "bge-m3",
      state: "idle",
      downloadedBytes: 0,
      totalBytes: 0,
      currentFile: null,
      completedFiles: 0,
      totalFiles: 0,
      updatedAt: 0,
    },
    "bge-reranker-base": {
      modelId: "bge-reranker-base",
      state: "idle",
      downloadedBytes: 0,
      totalBytes: 0,
      currentFile: null,
      completedFiles: 0,
      totalFiles: 0,
      updatedAt: 0,
    },
  }));
  const onModelDownloadProgress = vi.fn((cb: (p: any) => void) => {
    progressListener = cb;
    return () => { progressListener = undefined; };
  });

  Object.assign(window, {
    modelConfig: {
      getModelInstallStatus,
      startModelDownload,
      cancelModelDownload,
      getModelDownloadProgress,
      onModelDownloadProgress,
    },
  });

  await import("./panel");

  const container = document.querySelector<HTMLElement>('[data-model-download="bge-m3"]')!;
  const statusEl = container.querySelector<HTMLElement>("[data-download-status]")!;
  const startBtn = container.querySelector<HTMLButtonElement>('[data-download-action="start"]')!;
  const cancelBtn = container.querySelector<HTMLButtonElement>('[data-download-action="cancel"]')!;
  const retryBtn = container.querySelector<HTMLButtonElement>('[data-download-action="retry"]')!;

  await vi.waitFor(() => {
    expect(document.getElementById("embedding-bgem3-status")?.textContent).toBe("未下载");
    expect(container.hidden).toBe(false);
    expect(startBtn.hidden).toBe(false);
    expect(cancelBtn.hidden).toBe(true);
    expect(retryBtn.hidden).toBe(true);
  });

  // Click download
  startBtn.click();
  await vi.waitFor(() => expect(startModelDownload).toHaveBeenCalledWith("bge-m3"));
  expect(cancelBtn.hidden).toBe(false);
  expect(startBtn.hidden).toBe(true);
  expect(statusEl.textContent).toBe("0 B / 1.0 MB · config.json");

  // Progress update (downloading -> verifying)
  progressListener?.({
    modelId: "bge-m3",
    state: "verifying",
    downloadedBytes: 512 * 1024,
    totalBytes: 1024 * 1024,
    currentFile: "onnx/model_quantized.onnx",
    completedFiles: 4,
    totalFiles: 5,
    updatedAt: 3,
  });
  expect(statusEl.textContent).toBe("512.0 KB / 1.0 MB · onnx/model_quantized.onnx");
  expect(cancelBtn.hidden).toBe(false);

  // Cancel
  cancelBtn.click();
  await vi.waitFor(() => expect(cancelModelDownload).toHaveBeenCalledWith("bge-m3"));
  expect(startBtn.hidden).toBe(false);
  expect(cancelBtn.hidden).toBe(true);

  // Failed -> Retry
  progressListener?.({
    modelId: "bge-m3",
    state: "failed",
    downloadedBytes: 0,
    totalBytes: 1024 * 1024,
    currentFile: "tokenizer.json",
    completedFiles: 1,
    totalFiles: 5,
    error: "网络超时",
    updatedAt: 4,
  });
  expect(statusEl.textContent).toBe("网络超时");
  expect(retryBtn.hidden).toBe(false);
  expect(startBtn.hidden).toBe(true);
  expect(cancelBtn.hidden).toBe(true);

  retryBtn.click();
  await vi.waitFor(() => expect(startModelDownload).toHaveBeenCalledTimes(2));

  // Completed refreshes status and hides controls
  installed = true;
  progressListener?.({
    modelId: "bge-m3",
    state: "completed",
    downloadedBytes: 1024 * 1024,
    totalBytes: 1024 * 1024,
    currentFile: null,
    completedFiles: 5,
    totalFiles: 5,
    updatedAt: 5,
  });
  await vi.waitFor(() => {
    expect(document.getElementById("embedding-bgem3-status")?.textContent).toBe("已下载 · 约 570MB");
    expect(container.hidden).toBe(true);
  });
});
