// 设置 → 用量 → 观测调试（P3-3）：
// 遵循 Firefly 设置页设计语言与主题变量，兼容深浅色与窄/宽窗口，离开/重入时干净拆卸。

import type {
  ExecutionPrimitive,
  LatencyStageStats,
  PrimitiveUsageRow,
  TelemetryDashboardSnapshot,
  TelemetrySpanKind,
  TelemetryTracePage,
  TelemetryTraceSummary,
  TelemetryTraceTreeNode,
  ToolHealthRow,
} from "../../../shared/otel-genai";
import { showConfirm } from "../shared/modal";
import { formatTokens } from "./format";

export interface TelemetryBridge {
  getDashboard?: (days?: number) => Promise<TelemetryDashboardSnapshot>;
  listTraces?: (query?: {
    page?: number;
    pageSize?: number;
    failedOnly?: boolean;
    runId?: string;
    sessionId?: string;
  }) => Promise<TelemetryTracePage>;
  getTraceTree?: (traceId: string) => Promise<TelemetryTraceTreeNode[] | null>;
  setEnabled?: (enabled: boolean) => Promise<{ enabled: boolean }>;
  exportOtlp?: (traceId: string) => Promise<{ exported: boolean; canceled?: boolean; reason?: string }>;
  clear?: (confirmed: boolean) => Promise<{ deletedSpans: number }>;
}

type TelemetryDays = 1 | 7 | 30;

const PRIMITIVE_ORDER: readonly ExecutionPrimitive[] = [
  "orchestrator",
  "researcher",
  "coder",
  "desktop_operator",
  "independent_reviewer",
  "compaction",
];

const LATENCY_STAGE_ORDER: ReadonlyArray<TelemetrySpanKind | "ttft"> = [
  "session",
  "turn",
  "subagent",
  "llm",
  "tool",
  "compaction",
  "ttft",
];

const PAGE_SIZE = 10;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatCost(costUsd: number | null): string {
  if (costUsd === null || !Number.isFinite(costUsd)) return "—";
  return `$${costUsd.toFixed(4)}`;
}

function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${Math.round(value)}ms`;
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function injectStyles(): void {
  const id = "ff-telemetry-section-style";
  let style = document.getElementById(id) as HTMLStyleElement | null;
  if (!style) {
    style = el("style");
    style.id = id;
    document.head.append(style);
  }
  style.textContent = `
.tel-root {
  --tel-ease: cubic-bezier(0.23, 1, 0.32, 1);
  --tel-ok: #16a34a;
  --tel-ok-bg: rgba(22, 163, 74, 0.11);
  --tel-err: #dc2626;
  --tel-err-bg: rgba(220, 38, 38, 0.08);
  --tel-err-border: rgba(220, 38, 38, 0.24);
  --tel-warn: #d97706;
  --tel-warn-bg: rgba(217, 119, 6, 0.12);
  --tel-accent: #2563eb;
  --tel-accent-bg: rgba(37, 99, 235, 0.10);
  --tel-purple: #7c3aed;
  --tel-purple-bg: rgba(124, 58, 237, 0.10);
  --tel-teal: #0d9488;
  --tel-teal-bg: rgba(13, 148, 136, 0.10);
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin-top: 4px;
}

.tel-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--rb-border-faint);
}
.tel-title-group {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.tel-title {
  margin: 0;
  font-size: var(--ff-fs-body);
  font-weight: 600;
  color: var(--rb-text-strong);
}
.tel-subtitle {
  font-size: var(--ff-fs-caption);
  color: var(--rb-text-muted);
}
.tel-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

/* Custom pill toggle switch wrapping real checkbox */
.tel-switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  user-select: none;
  font-size: var(--ff-fs-caption);
  color: var(--rb-text-default);
}
.tel-switch__input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  pointer-events: none;
}
.tel-switch__track {
  position: relative;
  width: 32px;
  height: 18px;
  border-radius: 999px;
  background: var(--rb-border-soft);
  transition: background-color 180ms var(--tel-ease);
  flex-shrink: 0;
}
.tel-switch__thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 180ms var(--tel-ease);
}
.tel-switch__input:checked + .tel-switch__track {
  background: var(--tel-ok);
}
.tel-switch__input:checked + .tel-switch__track .tel-switch__thumb {
  transform: translateX(14px);
}
.tel-switch__input:focus-visible + .tel-switch__track {
  outline: 2px solid var(--rb-pink-500);
  outline-offset: 2px;
}
.tel-switch--compact .tel-switch__track {
  width: 28px;
  height: 16px;
}
.tel-switch--compact .tel-switch__thumb {
  width: 12px;
  height: 12px;
}
.tel-switch--compact .tel-switch__input:checked + .tel-switch__track .tel-switch__thumb {
  transform: translateX(12px);
}
.tel-switch--compact .tel-switch__input:checked + .tel-switch__track {
  background: var(--tel-err);
}

/* Buttons */
.tel-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 10px;
  border: 1px solid var(--rb-border-soft);
  border-radius: 8px;
  background: var(--rb-bg-elevated);
  color: var(--rb-text-default);
  font: inherit;
  font-size: var(--ff-fs-caption);
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  white-space: nowrap;
  transition: transform 160ms var(--tel-ease), background-color 150ms ease, border-color 150ms ease, color 150ms ease;
}
.tel-btn:active:not(:disabled) { transform: scale(0.97); }
.tel-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.tel-btn:focus-visible { outline: 2px solid var(--rb-pink-500); outline-offset: 1px; }
.tel-btn--ghost {
  border-color: transparent;
  background: transparent;
  color: var(--rb-text-muted);
}
.tel-btn--danger {
  border-color: transparent;
  background: transparent;
  color: var(--rb-text-muted);
}
.tel-btn--active {
  background: var(--rb-bg-1);
  border-color: var(--rb-border-soft);
  color: var(--rb-text-strong);
}

@media (hover: hover) and (pointer: fine) {
  .tel-btn:hover:not(:disabled) {
    background: var(--rb-bg-1);
    color: var(--rb-text-strong);
  }
  .tel-btn--danger:hover:not(:disabled) {
    background: var(--tel-err-bg);
    color: var(--tel-err);
  }
  .tel-trace-item:hover {
    border-color: var(--rb-text-muted);
  }
}

.tel-seg {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--rb-border-soft);
  border-radius: 9px;
  background: var(--rb-bg-1);
}
.tel-seg__item {
  padding: 3px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--rb-text-muted);
  font: inherit;
  font-size: var(--ff-fs-caption);
  font-weight: 500;
  cursor: pointer;
  transition: transform 150ms var(--tel-ease), background-color 150ms ease, color 150ms ease;
}
.tel-seg__item:active { transform: scale(0.96); }
.tel-seg__item[aria-pressed="true"] {
  background: var(--rb-bg-elevated);
  color: var(--rb-text-strong);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

/* Status banner */
.tel-status {
  margin: 0;
  padding: 7px 11px;
  border-radius: 8px;
  background: var(--rb-bg-1);
  color: var(--rb-text-default);
  font-size: var(--ff-fs-caption);
}
.tel-status--error {
  background: var(--tel-err-bg);
  border: 1px solid var(--tel-err-border);
  color: var(--tel-err);
}

/* KPI summary strip */
.tel-kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 680px) {
  .tel-kpi-grid { grid-template-columns: 1fr; }
}
.tel-kpi {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--rb-bg-1);
  border: 1px solid var(--rb-border-faint);
}
.tel-kpi__label {
  font-size: var(--ff-fs-caption);
  color: var(--rb-text-muted);
  font-weight: 500;
}
.tel-kpi__value {
  font-size: 15px;
  font-weight: 600;
  color: var(--rb-text-strong);
  font-variant-numeric: tabular-nums;
  line-height: 1.3;
}
.tel-kpi__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: var(--ff-fs-caption);
  color: var(--rb-text-muted);
  font-variant-numeric: tabular-nums;
}
.tel-bar {
  height: 4px;
  width: 100%;
  border-radius: 999px;
  background: var(--rb-border-soft);
  overflow: hidden;
  margin-top: 2px;
}
.tel-bar__fill {
  height: 100%;
  border-radius: 999px;
  background: var(--tel-teal);
  transition: width 260ms var(--tel-ease);
}

/* Sub-panels */
.tel-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tel-block__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.tel-block__title {
  margin: 0;
  font-size: var(--ff-fs-ui);
  font-weight: 600;
  color: var(--rb-text-strong);
}
.tel-panel-box {
  border: 1px solid var(--rb-border-faint);
  border-radius: 10px;
  background: var(--rb-bg-1);
  padding: 10px 12px;
}
.tel-split {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 12px;
}

/* Badges */
.tel-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
}
.tel-badge--warn { background: var(--tel-err-bg); color: var(--tel-err); }
.tel-badge--ok { background: var(--tel-ok-bg); color: var(--tel-ok); }
.tel-badge--muted { background: var(--rb-bg-elevated); color: var(--rb-text-muted); border: 1px solid var(--rb-border-faint); }
.tel-badge--amber { background: var(--tel-warn-bg); color: var(--tel-warn); }

/* Tables */
.tel-table-wrap { overflow-x: auto; }
.tel-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--ff-fs-caption);
}
.tel-table th,
.tel-table td {
  padding: 7px 10px;
  border-bottom: 1px solid var(--rb-border-faint);
  text-align: left;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tel-table tbody tr:last-child td { border-bottom: 0; }
.tel-table th {
  color: var(--rb-text-muted);
  font-weight: 600;
  font-size: 11px;
  padding-top: 2px;
  padding-bottom: 6px;
}
.tel-table th.is-num,
.tel-table td.is-num { text-align: right; }
.tel-table td.is-name {
  font-weight: 500;
  color: var(--rb-text-strong);
}
.tel-table td.is-mono {
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
}
.tel-row--idle td { opacity: 0.48; }
.telemetry-row--alert td {
  background: var(--tel-err-bg);
  color: var(--tel-err);
}
.telemetry-row--alert td:first-child {
  box-shadow: inset 3px 0 0 var(--tel-err);
  font-weight: 600;
}
.telemetry-row--error { color: var(--tel-err); }
.tel-badges-cell {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

/* Trace list & waterfall tree */
.tel-trace-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.telemetry-trace-item {
  border: 1px solid var(--rb-border-soft);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--rb-bg-1);
  transition: border-color 150ms ease, background-color 150ms ease;
}
.telemetry-trace-item.is-error {
  border-color: var(--tel-err-border);
  box-shadow: inset 3px 0 0 var(--tel-err);
}
.telemetry-trace-item.is-expanded {
  background: var(--rb-bg-elevated);
}
.tel-trace-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  font-size: var(--ff-fs-caption);
}
.tel-trace-left,
.tel-trace-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.tel-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--tel-ok);
}
.tel-dot--error { background: var(--tel-err); }
.tel-dot--cancelled { background: var(--tel-warn); }
.tel-trace-name {
  font-weight: 600;
  color: var(--rb-text-strong);
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}
.tel-metric {
  color: var(--rb-text-muted);
  font-variant-numeric: tabular-nums;
}
.tel-metric--strong {
  color: var(--rb-text-default);
  font-weight: 500;
}

/* Nested tree */
.telemetry-tree {
  margin: 10px 0 2px 9px;
  padding: 0 0 0 12px;
  border-left: 1.5px solid var(--rb-border-soft);
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: var(--ff-fs-caption);
}
.telemetry-tree-node {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tel-node-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--rb-bg-1);
  border: 1px solid transparent;
}
.tel-node-row--error {
  background: var(--tel-err-bg);
  border-color: var(--tel-err-border);
  box-shadow: inset 2px 0 0 var(--tel-err);
}
.tel-node-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.tel-kind {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--rb-bg-elevated);
  color: var(--rb-text-muted);
  border: 1px solid var(--rb-border-faint);
}
.tel-kind--session { background: var(--tel-accent-bg); color: var(--tel-accent); border-color: transparent; }
.tel-kind--turn { background: var(--tel-purple-bg); color: var(--tel-purple); border-color: transparent; }
.tel-kind--subagent { background: var(--tel-teal-bg); color: var(--tel-teal); border-color: transparent; }
.tel-kind--llm { background: var(--tel-ok-bg); color: var(--tel-ok); border-color: transparent; }
.tel-kind--tool { background: var(--tel-warn-bg); color: var(--tel-warn); border-color: transparent; }
.tel-kind--compaction { background: var(--rb-bg-elevated); color: var(--rb-text-default); }
.tel-node-name {
  font-weight: 600;
  color: var(--rb-text-strong);
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
}
.tel-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--rb-bg-elevated);
  color: var(--rb-text-muted);
  font-size: 11px;
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  word-break: break-all;
}
.tel-chip--err {
  background: var(--tel-err-bg);
  color: var(--tel-err);
  font-weight: 600;
}
.tel-node-timing {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  color: var(--rb-text-muted);
  font-size: 11px;
}
.tel-wf-track {
  width: 56px;
  height: 5px;
  border-radius: 999px;
  background: var(--rb-border-faint);
  overflow: hidden;
}
.tel-wf-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--rb-text-muted);
}
.tel-wf-fill--llm { background: var(--tel-ok); }
.tel-wf-fill--tool { background: var(--tel-warn); }
.tel-wf-fill--session { background: var(--tel-accent); }
.tel-wf-fill--turn { background: var(--tel-purple); }
.tel-wf-fill--subagent { background: var(--tel-teal); }
.tel-wf-fill--error { background: var(--tel-err); }

/* Pager */
.tel-pager {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
  font-size: var(--ff-fs-caption);
  color: var(--rb-text-muted);
  font-variant-numeric: tabular-nums;
}

@media (prefers-reduced-motion: reduce) {
  .tel-switch__track,
  .tel-switch__thumb,
  .tel-btn,
  .tel-seg__item,
  .tel-bar__fill,
  .telemetry-trace-item {
    transition: color 120ms ease, background-color 120ms ease, border-color 120ms ease;
  }
  .tel-btn:active:not(:disabled),
  .tel-seg__item:active {
    transform: none;
  }
}
`;
}

interface TelemetryState {
  bridge: TelemetryBridge;
  days: TelemetryDays;
  page: number;
  failedOnly: boolean;
  dashboard: TelemetryDashboardSnapshot | null;
  traces: TelemetryTracePage | null;
  expandedTraceId: string | null;
  treeCache: Map<string, TelemetryTraceTreeNode[] | null>;
  statusMessage: string;
  statusTone: "info" | "error";
  generation: number;
  disposed: boolean;
  abortController: AbortController;
}

const states = new WeakMap<HTMLElement, TelemetryState>();

function buildSwitch(options: {
  checked: boolean;
  action: string;
  label: string;
  compact?: boolean;
}): HTMLLabelElement {
  const wrap = el("label", `tel-switch${options.compact ? " tel-switch--compact" : ""}`);
  const input = el("input", "tel-switch__input");
  input.type = "checkbox";
  input.checked = options.checked;
  input.dataset.telemetryAction = options.action;
  const track = el("span", "tel-switch__track");
  track.setAttribute("aria-hidden", "true");
  track.append(el("span", "tel-switch__thumb"));
  wrap.append(input, track, el("span", undefined, options.label));
  return wrap;
}

function renderKpiStrip(dash: TelemetryDashboardSnapshot): HTMLElement {
  const grid = el("div", "tel-kpi-grid");

  // Card 1: Cache Hit Rate
  const cacheCard = el("div", "tel-kpi");
  cacheCard.append(el("span", "tel-kpi__label", "Prompt Cache"));
  cacheCard.append(el("span", "tel-kpi__value", `Prompt Cache 命中率 ${formatPercent(dash.cacheHitRate)}`));
  const bar = el("div", "tel-bar");
  const fill = el("div", "tel-bar__fill");
  const pct = dash.cacheHitRate !== null && Number.isFinite(dash.cacheHitRate)
    ? Math.max(0, Math.min(100, dash.cacheHitRate * 100))
    : 0;
  fill.style.width = `${pct.toFixed(1)}%`;
  bar.append(fill);
  cacheCard.append(bar);
  const cacheMeta = el("div", "tel-kpi__meta");
  cacheMeta.textContent = `缓存读 ${formatTokens(dash.cacheReadTokens)} / 总输入 ${formatTokens(dash.cacheTotalInputTokens)}`;
  cacheCard.append(cacheMeta);

  // Card 2: Total Cost
  const costCard = el("div", "tel-kpi");
  costCard.append(el("span", "tel-kpi__label", "估算成本"));
  costCard.append(el("span", "tel-kpi__value", `总费用 ${formatCost(dash.totalCostUsd)}`));
  const costMeta = el("div", "tel-kpi__meta");
  costMeta.textContent = dash.costComplete ? "基于显式配置费率核算" : "仅当配置完整费率时估算";
  costCard.append(costMeta);

  // Card 3: Storage & Writer Health
  const healthCard = el("div", "tel-kpi");
  healthCard.append(el("span", "tel-kpi__label", "本地存储健康"));
  healthCard.append(el("span", "tel-kpi__value", `保留 ${dash.retainedSpans} spans · 队列 ${dash.queueDepth}`));
  const healthMeta = el("div", "tel-kpi__meta");
  if (dash.unavailable) {
    healthMeta.append(el("span", "tel-badge tel-badge--warn", "无法确认写入状态"));
  } else if (dash.droppedSpans > 0) {
    healthMeta.append(el("span", "tel-badge tel-badge--warn", `丢弃 ${dash.droppedSpans}`));
    healthMeta.append(el("span", undefined, "写入队列曾满，请检查负载"));
  } else {
    healthMeta.append(el("span", "tel-badge tel-badge--ok", "写入正常"));
    healthMeta.append(el("span", undefined, "异步 SQLite WAL"));
  }
  healthCard.append(healthMeta);

  grid.append(cacheCard, costCard, healthCard);
  return grid;
}

function renderToolHealthTable(rows: readonly ToolHealthRow[]): HTMLElement {
  if (rows.length === 0) return el("p", "usage-empty", "暂无工具调用记录");
  const wrap = el("div", "tel-table-wrap");
  const table = el("table", "tel-table");
  const thead = el("thead");
  const hrow = el("tr");
  const headers: Array<{ label: string; num?: boolean }> = [
    { label: "工具 / 实际目标" },
    { label: "执行次数", num: true },
    { label: "成功 / 失败 / 未知", num: true },
    { label: "拦截/未执行", num: true },
    { label: "成功率", num: true },
    { label: "状态" },
  ];
  for (const h of headers) hrow.append(el("th", h.num ? "is-num" : undefined, h.label));
  thead.append(hrow);
  const tbody = el("tbody");
  for (const row of rows) {
    const tr = el("tr", row.alert ? "telemetry-row--alert" : undefined);
    const targetText = row.realTarget && row.realTarget !== row.toolName
      ? `${row.toolName} (${row.realTarget})`
      : row.toolName;
    tr.append(
      el("td", "is-name is-mono", targetText),
      el("td", "is-num", String(row.executedCount)),
      el("td", "is-num", `${row.successCount} / ${row.failureCount} / ${row.unknownCount}`),
      el("td", "is-num", String(row.notExecutedCount)),
      el("td", "is-num", row.executedCount === 0 ? "—" : formatPercent(row.successRate)),
    );
    const statusTd = el("td");
    const badges = el("span", "tel-badges-cell");
    if (row.alert) {
      badges.append(el("span", "tel-badge tel-badge--warn", "告警 (<95%)"));
    }
    if (row.lowSample) {
      badges.append(el("span", "tel-badge tel-badge--muted", "样本不足"));
    }
    if (!row.alert && !row.lowSample) {
      if (row.executedCount === 0) {
        badges.append(el("span", undefined, "—"));
      } else {
        badges.append(el("span", "tel-badge tel-badge--ok", "正常"));
      }
    }
    statusTd.append(badges);
    tr.append(statusTd);
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function renderPrimitiveTable(rows: readonly PrimitiveUsageRow[]): HTMLElement {
  const byPrimitive = new Map(rows.map((r) => [r.primitive, r]));
  const wrap = el("div", "tel-table-wrap");
  const table = el("table", "tel-table");
  const thead = el("thead");
  const hrow = el("tr");
  const headers: Array<{ label: string; num?: boolean }> = [
    { label: "Primitive" },
    { label: "Spans", num: true },
    { label: "输入", num: true },
    { label: "输出", num: true },
    { label: "缓存读/写", num: true },
    { label: "费用", num: true },
  ];
  for (const h of headers) hrow.append(el("th", h.num ? "is-num" : undefined, h.label));
  thead.append(hrow);
  const tbody = el("tbody");
  for (const primitive of PRIMITIVE_ORDER) {
    const row = byPrimitive.get(primitive);
    const count = row?.spanCount ?? 0;
    const tr = el("tr", count === 0 ? "tel-row--idle" : undefined);
    tr.append(
      el("td", "is-name is-mono", primitive),
      el("td", "is-num", String(count)),
      el("td", "is-num", row?.usageComplete === false ? "未知" : formatTokens(row?.inputTokens ?? 0)),
      el("td", "is-num", row?.usageComplete === false ? "未知" : formatTokens(row?.outputTokens ?? 0)),
      el("td", "is-num", row?.usageComplete === false ? "未知" : `${formatTokens(row?.cacheReadTokens ?? 0)} / ${formatTokens(row?.cacheCreationTokens ?? 0)}`),
      el("td", "is-num", formatCost(row?.costUsd ?? null)),
    );
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function renderLatencyTable(rows: readonly LatencyStageStats[]): HTMLElement {
  const byStage = new Map(rows.map((r) => [r.stage, r]));
  const wrap = el("div", "tel-table-wrap");
  const table = el("table", "tel-table");
  const thead = el("thead");
  const hrow = el("tr");
  const headers: Array<{ label: string; num?: boolean }> = [
    { label: "阶段" },
    { label: "样本", num: true },
    { label: "p50", num: true },
    { label: "p95", num: true },
  ];
  for (const h of headers) hrow.append(el("th", h.num ? "is-num" : undefined, h.label));
  thead.append(hrow);
  const tbody = el("tbody");
  for (const stage of LATENCY_STAGE_ORDER) {
    const row = byStage.get(stage);
    const count = row?.count ?? 0;
    const tr = el("tr", count === 0 ? "tel-row--idle" : undefined);
    tr.append(
      el("td", "is-name is-mono", stage),
      el("td", "is-num", String(count)),
      el("td", "is-num", formatMs(row?.p50Ms ?? null)),
      el("td", "is-num", formatMs(row?.p95Ms ?? null)),
    );
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function renderTreeNodes(nodes: readonly TelemetryTraceTreeNode[], maxDurationMs: number): HTMLElement {
  const list = el("ul", "telemetry-tree");
  for (const node of nodes) {
    const isError = node.status === "error";
    const item = el("li", `telemetry-tree-node${isError ? " telemetry-row--error" : ""}`);
    const row = el("div", `tel-node-row${isError ? " tel-node-row--error" : ""}`);

    const main = el("div", "tel-node-main");
    main.append(el("span", `tel-kind tel-kind--${node.kind}`, node.kind));
    main.append(el("span", "tel-node-name", node.name));
    main.append(el("span", "tel-chip", `primitive=${node.primitive}`));
    if (node.round !== null) main.append(el("span", "tel-chip", `round=${node.round}`));
    const realTarget = node.attributes["firefly.tool.real_target"];
    if (typeof realTarget === "string" && realTarget) {
      main.append(el("span", "tel-chip", `target=${realTarget}`));
    }
    const argSummary = node.attributes["firefly.arg_summary"];
    if (typeof argSummary === "string" && argSummary) {
      main.append(el("span", "tel-chip", `args=${argSummary}`));
    }
    if (node.errorType) {
      main.append(el("span", "tel-chip tel-chip--err", `error=${node.errorType}`));
    }

    const timing = el("div", "tel-node-timing");
    const track = el("div", "tel-wf-track");
    const fill = el("div", `tel-wf-fill tel-wf-fill--${isError ? "error" : node.kind}`);
    const ratio = maxDurationMs > 0 ? Math.max(4, Math.min(100, (node.durationMs / maxDurationMs) * 100)) : 4;
    fill.style.width = `${ratio.toFixed(1)}%`;
    track.append(fill);
    timing.append(track, el("span", undefined, formatMs(node.durationMs)));

    row.append(main, timing);
    item.append(row);

    if (node.children && node.children.length > 0) {
      item.append(renderTreeNodes(node.children, maxDurationMs));
    }
    list.append(item);
  }
  return list;
}

function renderTraceItem(trace: TelemetryTraceSummary, state: TelemetryState): HTMLElement {
  const expanded = state.expandedTraceId === trace.traceId;
  const hasError = trace.status === "error" || trace.failedSpanCount > 0;
  const box = el(
    "div",
    `telemetry-trace-item${hasError ? " is-error" : ""}${expanded ? " is-expanded" : ""}`,
  );
  const head = el("div", "tel-trace-head");

  const left = el("div", "tel-trace-left");
  const expandBtn = el("button", `tel-btn${expanded ? " tel-btn--active" : ""}`, expanded ? "收起" : "展开树");
  expandBtn.type = "button";
  expandBtn.dataset.telemetryAction = "toggle-tree";
  expandBtn.dataset.traceId = trace.traceId;

  const dotClass = trace.status === "error" ? "tel-dot tel-dot--error"
    : trace.status === "cancelled" ? "tel-dot tel-dot--cancelled"
      : "tel-dot";
  left.append(
    expandBtn,
    el("span", dotClass),
    el("span", "tel-trace-name", trace.name),
    el("span", "tel-badge tel-badge--muted", trace.primitive),
    el("span", "tel-metric", `spans=${trace.spanCount}`),
  );
  if (trace.failedSpanCount > 0) {
    left.append(el("span", "tel-badge tel-badge--warn", `失败 ${trace.failedSpanCount}`));
  }

  const right = el("div", "tel-trace-right");
  right.append(
    el("span", "tel-metric tel-metric--strong", formatMs(trace.durationMs)),
    el("span", "tel-metric", trace.usageComplete === false ? "用量未知" : `${formatTokens(trace.totalTokens)} tok`),
    el("span", "tel-metric", formatTime(trace.startedAtMs)),
  );
  if (state.bridge.exportOtlp) {
    const exportBtn = el("button", "tel-btn", "导出 OTLP");
    exportBtn.type = "button";
    exportBtn.dataset.telemetryAction = "export-otlp";
    exportBtn.dataset.traceId = trace.traceId;
    right.append(exportBtn);
  }

  head.append(left, right);
  box.append(head);

  if (expanded) {
    const cached = state.treeCache.get(trace.traceId);
    if (cached === undefined) {
      box.append(el("p", "usage-note", "加载 Span 树中…"));
    } else if (cached === null || cached.length === 0) {
      box.append(el("p", "usage-note", "未找到 Span 明细"));
    } else {
      const rootDuration = Math.max(
        trace.durationMs,
        ...cached.map((node) => node.durationMs),
        1,
      );
      box.append(renderTreeNodes(cached, rootDuration));
    }
  }
  return box;
}

function renderTraceList(state: TelemetryState): HTMLElement {
  const wrap = el("div", "tel-block");
  const head = el("div", "tel-block__head");
  head.append(el("h3", "tel-block__title", "Trace 列表"));
  head.append(buildSwitch({
    checked: state.failedOnly,
    action: "toggle-failed",
    label: "仅看失败",
    compact: true,
  }));
  wrap.append(head);

  const page = state.traces;
  if (!page || page.items.length === 0) {
    const emptyBox = el("div", "tel-panel-box");
    emptyBox.append(el("p", "usage-empty", state.failedOnly ? "当前筛选下没有失败的 Trace" : "暂无 Trace 记录，发起一次对话后这里会自动更新"));
    wrap.append(emptyBox);
    return wrap;
  }

  const list = el("div", "tel-trace-list");
  for (const trace of page.items) list.append(renderTraceItem(trace, state));
  wrap.append(list);

  const totalPages = Math.max(1, Math.ceil(page.total / page.pageSize));
  const pager = el("div", "tel-pager");
  const prevBtn = el("button", "tel-btn", "上一页");
  prevBtn.type = "button";
  prevBtn.dataset.telemetryAction = "prev-page";
  prevBtn.disabled = state.page <= 1;
  const nextBtn = el("button", "tel-btn", "下一页");
  nextBtn.type = "button";
  nextBtn.dataset.telemetryAction = "next-page";
  nextBtn.disabled = state.page >= totalPages;
  pager.append(prevBtn, el("span", undefined, `第 ${state.page} / ${totalPages} 页（共 ${page.total} 条）`), nextBtn);
  wrap.append(pager);
  return wrap;
}

function render(root: HTMLElement, state: TelemetryState): void {
  if (state.disposed) return;
  root.replaceChildren();
  const dash = state.dashboard;

  const card = el("section", "usage-card");
  const container = el("div", "tel-root");

  // Header
  const header = el("div", "tel-header");
  const titleGroup = el("div", "tel-title-group");
  titleGroup.append(el("h2", "tel-title", "观测调试（Telemetry）"));
  titleGroup.append(el("span", "tel-subtitle", "OTel GenAI v1.37.0 本地存储"));
  header.append(titleGroup);

  const controls = el("div", "tel-controls");
  if (state.bridge.setEnabled) {
    controls.append(buildSwitch({
      checked: dash?.enabled ?? false,
      action: "toggle-enabled",
      label: dash?.enabled ? "已开启" : "已关闭",
    }));
  }

  const seg = el("div", "tel-seg");
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", "观测时间范围");
  for (const d of [1, 7, 30] as const) {
    const btn = el("button", "tel-seg__item", `${d}天`);
    btn.type = "button";
    btn.dataset.telemetryDays = String(d);
    btn.setAttribute("aria-pressed", String(state.days === d));
    seg.append(btn);
  }
  controls.append(seg);

  if (state.bridge.clear) {
    const clearBtn = el("button", "tel-btn tel-btn--danger", "清空观测数据");
    clearBtn.type = "button";
    clearBtn.dataset.telemetryAction = "clear";
    controls.append(clearBtn);
  }
  header.append(controls);
  container.append(header);

  if (dash?.unavailable) {
    const warning = el("p", "tel-status tel-status--error", "观测服务不可用，当前无法采集或读取统计。");
    warning.setAttribute("role", "alert");
    container.append(warning);
  }
  if (state.statusMessage) {
    const statusClass = state.statusTone === "error" ? "tel-status tel-status--error" : "tel-status";
    const statusEl = el("p", statusClass, state.statusMessage);
    if (state.statusTone === "error") statusEl.setAttribute("role", "alert");
    container.append(statusEl);
  }

  if (!dash) {
    container.append(el("p", "usage-empty", "读取观测数据中…"));
    card.append(container);
    root.append(card);
    return;
  }

  // KPI strip
  container.append(renderKpiStrip(dash));

  // Tool Health
  const toolBlock = el("div", "tel-block");
  toolBlock.append(el("h3", "tel-block__title", "工具健康"));
  const toolPanel = el("div", "tel-panel-box");
  toolPanel.append(renderToolHealthTable(dash.toolHealth));
  toolBlock.append(toolPanel);
  container.append(toolBlock);

  // Split: Primitive Token & Cost | Stage Latency
  const split = el("div", "tel-split");
  const primBlock = el("div", "tel-block");
  primBlock.append(el("h3", "tel-block__title", "Primitive Token 与费用"));
  const primPanel = el("div", "tel-panel-box");
  primPanel.append(renderPrimitiveTable(dash.primitiveUsage));
  primBlock.append(primPanel);

  const latBlock = el("div", "tel-block");
  latBlock.append(el("h3", "tel-block__title", "阶段延迟（p50 / p95）"));
  const latPanel = el("div", "tel-panel-box");
  latPanel.append(renderLatencyTable(dash.latency));
  latBlock.append(latPanel);

  split.append(primBlock, latBlock);
  container.append(split);

  // Trace list & waterfall tree
  container.append(renderTraceList(state));

  card.append(container);
  root.append(card);
}

async function refresh(root: HTMLElement, state: TelemetryState): Promise<void> {
  const mine = ++state.generation;
  try {
    const [dashboard, traces] = await Promise.all([
      state.bridge.getDashboard ? state.bridge.getDashboard(state.days) : Promise.resolve(null),
      state.bridge.listTraces
        ? state.bridge.listTraces({
            page: state.page,
            pageSize: PAGE_SIZE,
            ...(state.failedOnly ? { failedOnly: true } : {}),
          })
        : Promise.resolve(null),
    ]);
    if (state.disposed || states.get(root) !== state || mine !== state.generation) return;
    state.dashboard = dashboard;
    state.traces = traces;
    render(root, state);
  } catch {
    if (state.disposed || states.get(root) !== state || mine !== state.generation) return;
    state.statusMessage = "读取观测数据失败";
    state.statusTone = "error";
    render(root, state);
  }
}

function bindEvents(root: HTMLElement, state: TelemetryState): void {
  const { signal } = state.abortController;

  root.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement | null;
    if (!target || state.disposed || states.get(root) !== state) return;
    if (target.dataset.telemetryAction === "toggle-enabled") {
      const next = target.checked;
      void (async () => {
        try {
          await state.bridge.setEnabled?.(next);
          state.statusMessage = "";
          state.statusTone = "info";
          await refresh(root, state);
        } catch {
          if (state.disposed || states.get(root) !== state) return;
          state.statusMessage = next ? "开启观测失败" : "切换观测开关失败，关闭偏好未保存，请检查当前状态并重试";
          state.statusTone = "error";
          await refresh(root, state);
        }
      })();
    } else if (target.dataset.telemetryAction === "toggle-failed") {
      state.failedOnly = target.checked;
      state.page = 1;
      state.expandedTraceId = null;
      void refresh(root, state);
    }
  }, { signal });

  root.addEventListener("click", (event) => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-telemetry-action], [data-telemetry-days]");
    if (!target || state.disposed || states.get(root) !== state) return;

    if (target.dataset.telemetryDays) {
      const next = Number(target.dataset.telemetryDays) as TelemetryDays;
      if (next === 1 || next === 7 || next === 30) {
        state.days = next;
        void refresh(root, state);
      }
      return;
    }

    const action = target.dataset.telemetryAction;
    if (action === "prev-page" && state.page > 1) {
      state.page -= 1;
      void refresh(root, state);
    } else if (action === "next-page") {
      state.page += 1;
      void refresh(root, state);
    } else if (action === "toggle-tree") {
      const traceId = target.dataset.traceId;
      if (!traceId) return;
      if (state.expandedTraceId === traceId) {
        state.expandedTraceId = null;
        render(root, state);
        return;
      }
      state.expandedTraceId = traceId;
      render(root, state);
      if (!state.treeCache.has(traceId) && state.bridge.getTraceTree) {
        void state.bridge.getTraceTree(traceId).then((tree) => {
          if (state.disposed || states.get(root) !== state) return;
          state.treeCache.set(traceId, tree);
          render(root, state);
        }).catch(() => {
          if (state.disposed || states.get(root) !== state) return;
          state.treeCache.set(traceId, null);
          render(root, state);
        });
      }
    } else if (action === "export-otlp") {
      const traceId = target.dataset.traceId;
      if (!traceId || !state.bridge.exportOtlp) return;
      void state.bridge.exportOtlp(traceId).then((res) => {
        if (state.disposed || states.get(root) !== state) return;
        if (res.reason === "TELEMETRY_DATA_CLEARED") {
          state.statusTone = "error";
          state.statusMessage = "数据已清空，导出已失效";
        } else {
          state.statusTone = "info";
          state.statusMessage = res.exported ? "已导出 OTLP JSON" : res.canceled ? "已取消导出" : "导出未完成";
        }
        render(root, state);
      }).catch(() => {
        if (state.disposed || states.get(root) !== state) return;
        state.statusTone = "error";
        state.statusMessage = "导出 OTLP 失败";
        render(root, state);
      });
    } else if (action === "clear") {
      void (async () => {
        const confirmed = await showConfirm({
          title: "清空观测数据",
          message: "将删除当前档案下的所有本地 Trace 与统计记录，此操作不可撤销。",
          confirmText: "清空",
          cancelText: "取消",
          dangerous: true,
        });
        if (!confirmed || state.disposed || states.get(root) !== state) return;
        try {
          await state.bridge.clear?.(true);
          state.treeCache.clear();
          state.expandedTraceId = null;
          state.page = 1;
          state.statusTone = "info";
          state.statusMessage = "已清空观测数据";
          await refresh(root, state);
        } catch {
          if (state.disposed || states.get(root) !== state) return;
          state.statusTone = "error";
          state.statusMessage = "清空观测数据失败，数据未被清除，请重试";
          render(root, state);
        }
      })();
    }
  }, { signal });
}

export function disposeTelemetrySection(root: HTMLElement): void {
  const existing = states.get(root);
  if (!existing) return;
  existing.disposed = true;
  existing.abortController.abort();
  states.delete(root);
  root.replaceChildren();
}

export async function mountTelemetrySection(root: HTMLElement, bridge: TelemetryBridge): Promise<() => void> {
  disposeTelemetrySection(root);
  if (!bridge.getDashboard) return () => undefined;
  injectStyles();
  const state: TelemetryState = {
    bridge,
    days: 7,
    page: 1,
    failedOnly: false,
    dashboard: null,
    traces: null,
    expandedTraceId: null,
    treeCache: new Map(),
    statusMessage: "",
    statusTone: "info",
    generation: 0,
    disposed: false,
    abortController: new AbortController(),
  };
  states.set(root, state);
  bindEvents(root, state);
  render(root, state);
  await refresh(root, state);
  return () => disposeTelemetrySection(root);
}
