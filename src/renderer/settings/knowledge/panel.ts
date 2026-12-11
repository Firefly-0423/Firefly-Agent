// 知识库设置页编排：展示聊天窗口导入并索引的文档列表，支持删除。
import type { MemoryPanelApi, MemoryPanelPayload } from "../shared/types";
import { applyTranslations, t } from "../i18n";
import { formatDateTime } from "../shared/format";
import { showConfirm } from "../shared/modal";

let translated = false;
let importedDocs: MemoryPanelPayload["importedDocs"] = [];

function api(): MemoryPanelApi | undefined {
  return (window as Window & { memoryPanel?: MemoryPanelApi }).memoryPanel;
}

function docsMessage(message: string): void {
  const list = document.getElementById("knowledge-imported-list");
  if (!list) return;
  const note = document.createElement("p");
  note.className = "memory-list__empty";
  note.textContent = message;
  list.replaceChildren(note);
}

function renderImportedDocs(): void {
  const list = document.getElementById("knowledge-imported-list");
  if (!list) return;
  if (!importedDocs.length) {
    docsMessage(t("settings.panel.memory.imported.empty"));
    return;
  }
  list.replaceChildren();
  for (const item of importedDocs) {
    const article = document.createElement("article");
    article.className = "memory-record memory-record--doc";
    const main = document.createElement("div");
    main.className = "memory-record__main";
    const title = document.createElement("h3");
    title.className = "memory-record__title";
    title.textContent = item.fileName;
    const body = document.createElement("p");
    body.className = "memory-record__body";
    body.textContent = t("settings.panel.memory.imported.indexed", { n: item.chunkCount });
    const meta = document.createElement("p");
    meta.className = "memory-record__meta";
    meta.textContent = t("settings.panel.memory.imported.importedAt", { time: formatDateTime(item.lastImportedAt) });
    main.append(title, body, meta);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "memory-record__delete";
    remove.dataset.importId = item.importId || "";
    remove.dataset.fileName = item.fileName;
    remove.title = t("settings.panel.memory.imported.deleteTitle");
    remove.setAttribute("aria-label", t("settings.panel.memory.imported.deleteAria", { name: item.fileName }));
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [name, value] of Object.entries({ width: "16", height: "16", viewBox: "0 0 48 48", fill: "none", "aria-hidden": "true" })) {
      icon.setAttribute(name, value);
    }
    for (const d of ["M8 15H40L37 44H11L8 15Z", "M20.002 25.0024V35.0026", "M28.0024 24.9995V34.9972", "M12 14.9999L28.3242 3L36 15"]) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      for (const [name, value] of Object.entries({ d, stroke: "currentColor", "stroke-width": "4", "stroke-linecap": "round", "stroke-linejoin": "round" })) {
        path.setAttribute(name, value);
      }
      icon.append(path);
    }
    remove.append(icon);
    article.append(main, remove);
    list.append(article);
  }
}

export async function loadKnowledgePanel(): Promise<void> {
  const page = document.getElementById("knowledge-panel");
  if (page && !translated) {
    translated = true;
    applyTranslations(page);
  }
  try {
    const payload = await api()?.getData();
    if (!payload || !Array.isArray(payload.importedDocs)) {
      docsMessage(t("settings.panel.memory.imported.unavailable"));
      return;
    }
    importedDocs = payload.importedDocs;
    renderImportedDocs();
  } catch {
    docsMessage(t("settings.panel.memory.imported.loadFailed"));
  }
}

async function removeImportedDocument(event: Event): Promise<void> {
  const origin = event.target as HTMLElement | null;
  const trigger = origin?.closest<HTMLElement>(".memory-record__delete");
  if (!trigger) return;
  const importId = trigger.dataset.importId || "";
  const fileName = trigger.dataset.fileName || t("settings.importDoc.unnamed");
  const approved = await showConfirm({
    title: t("settings.importDoc.deleteTitle"),
    message: t("settings.importDoc.deleteMessage", { fileName }),
    confirmText: t("settings.importDoc.deleteConfirm"),
    cancelText: t("settings.modal.cancel"),
    dangerous: true,
  });
  if (!approved) return;
  try {
    const response = await api()?.deleteImportedDoc(importId, fileName);
    if (response?.ok) await loadKnowledgePanel();
  } catch (failure) {
    console.error("[settings] delete imported doc failed", failure);
  }
}

/** Binds delete delegation on the imported documents list. */
export function initKnowledgePanel(): void {
  document.getElementById("knowledge-imported-list")?.addEventListener("click", event => void removeImportedDocument(event));
}
