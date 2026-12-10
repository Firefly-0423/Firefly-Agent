// 记忆设置页编排：概览、我的记忆、自动保存、影子抽取。
import type { MemoryPanelState } from "../../../shared/memory-panel-contracts";
import type { MemoryPanelApi } from "../shared/types";
import { applyTranslations, t } from "../i18n";
import { formatDateTime } from "../shared/format";
import { createMemoryEntriesPanel } from "./entries-panel";
import { createShadowPanel } from "./shadow-panel";
import { createMemoryAutomationPanel } from "./automation-panel";
import type { MemoryAutomationPanelApi } from "../../../shared/memory-automation-contracts";

let entries: ReturnType<typeof createMemoryEntriesPanel> | null = null;
let entriesRoot: HTMLElement | null = null;
let translated = false;
let shadow: ReturnType<typeof createShadowPanel> | null = null;
let automation: ReturnType<typeof createMemoryAutomationPanel> | null = null;
let automationRoot: HTMLElement | null = null;

function api(): MemoryPanelApi | undefined {
  return (window as Window & { memoryPanel?: MemoryPanelApi }).memoryPanel;
}
function setText(id: string, text: string): void {
  const node = document.getElementById(id);
  if (node) node.textContent = text;
}

/** 概览只展示真实读取到的数据；来源覆盖仅在后端真正统计时出现。 */
function renderOverview(state: MemoryPanelState | null): void {
  if (!state) {
    setText("memory-overview-service", t("settings.panel.memory.overview.serviceUnknown"));
    setText("memory-overview-count", "—");
    setText("memory-overview-pending", "—");
    setText("memory-overview-updated", "—");
    document.getElementById("memory-overview-coverage-row")?.classList.add("is-hidden");
    return;
  }
  setText("memory-overview-service", state.backendStatus.available
    ? t("settings.panel.memory.overview.serviceOk")
    : t("settings.panel.memory.overview.serviceDown"));
  setText("memory-overview-count", String(state.facts.length));
  setText("memory-overview-pending", String(state.candidates.length));
  const latest = state.facts.reduce((max, item) => Math.max(max, item.acceptedAt || 0, item.recordedAt || 0), 0);
  setText("memory-overview-updated", latest ? formatDateTime(latest) : t("settings.panel.memory.overview.never"));
  const coverage = state.coverage;
  const measured = coverage.status === "measured";
  document.getElementById("memory-overview-coverage-row")?.classList.toggle("is-hidden", !measured);
  if (measured) {
    setText("memory-overview-coverage", t("settings.panel.memory.overview.coverageValue", {
      present: coverage.present ?? "—",
      population: coverage.population ?? "—",
      missing: coverage.missing ?? "—",
      unknownDenied: coverage.unknownDenied ?? "—",
    }));
  }
}

/** 切到记忆页时只重新读影子卡片的数字：窗口可能开了很久，期间已有抽取发生或已跨天。 */
export function refreshShadowPanel(): Promise<void> {
  return shadow?.load() ?? Promise.resolve();
}

export async function loadMemoryPanel(): Promise<void> {
  const root = document.getElementById("memory-entries-body");
  const page = document.getElementById("memory-panel");
  if (page && !translated) {
    // 静态文案跟随界面语言；订阅只需挂一次。
    translated = true;
    applyTranslations(page);
  }
  if (root && entriesRoot !== root) {
    entriesRoot = root;
    const bridge = api();
    entries = createMemoryEntriesPanel(root, typeof bridge?.getState === "function" ? bridge : undefined, renderOverview);
  }
  if (!shadow && document.getElementById("memory-shadow")) shadow = createShadowPanel(api);
  const consentRoot = document.getElementById("memory-automation");
  if (consentRoot && consentRoot !== automationRoot) {
    automationRoot = consentRoot;
    automation = createMemoryAutomationPanel(consentRoot, (window as Window & { memoryAutomation?: MemoryAutomationPanelApi }).memoryAutomation);
  }
  await Promise.all([entries?.load(), shadow?.load(), automation?.load()]);
}

export function initMemoryPanel(): void {}
