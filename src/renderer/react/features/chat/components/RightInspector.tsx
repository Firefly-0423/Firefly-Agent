// RightInspector — 单列标签页为主、按需分屏的右侧工作区检查器：
// - 默认所有打开的面板（浏览器、文件、任务与项目、文件预览、Diff、计划……）共用一列，通过顶部与主标题栏齐平的标签条切换，不挤压对话区；
// - 点击顶栏「分屏」按钮、Shift+点击标签、或把标签拖入面板边缘，即可切出左右/上下双栏对照，中间分隔条可拖动或方向键调比例；
// - 所有面板始终以扁平列表挂载在同一网格中，仅通过 hidden 与网格轨道切换显隐与位置，切换标签或分屏绝不卸载编辑器草稿或原生浏览器视图；
// - 拖动标签或分屏分隔条期间通过 data-shielded 收起已加载网页的原生视口，防止原生视图吃掉指针事件。

import { createContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ArrowLeftRight, Columns2, File, FileDiff, FileOutput, Files, FileText, FolderTree, GitCompareArrows, Globe, ListChecks, Maximize2, MessageSquarePlus, Rows2, SquareTerminal, X } from "lucide-react";
import { useTranslation } from "../../../i18n";
import { DRAG_DEAD_ZONE, moveId, reconcileOrder } from "./reorder-list";
import { dropZoneAt, MIN_COLUMN_WIDTH, MIN_PANE_HEIGHT, type DropZone } from "./panel-layout";
import "./RightInspector.css";

export const InspectorPaneVisible = createContext(true);

export interface InspectorTab {
  id: string;
  label: string;
  /** Full path/context for tabs that share the same visible basename. */
  title?: string;
  kind?: "files" | "file" | "diff" | "browser" | "tasks" | "plan" | "result" | "changes" | "outputs" | "page" | "terminal" | "sidechat";
  status?: ReactNode;
  /** 阶段色点 class（如 is-review / is-executing / is-completed），不传则不显示 */
  dotClass?: string;
  /** 是否允许关闭；不传默认可关 */
  closable?: boolean;
  content: ReactNode;
}

const tabIcons = {
  files: FolderTree,
  file: File,
  diff: GitCompareArrows,
  browser: Globe,
  tasks: SquareTerminal,
  plan: ListChecks,
  result: Files,
  changes: FileDiff,
  outputs: FileOutput,
  page: FileText,
  terminal: SquareTerminal,
  sidechat: MessageSquarePlus,
};

type SplitDirection = "horizontal" | "vertical";
type SplitSlot = "primary" | "secondary";
interface SplitState {
  primaryId: string;
  secondaryId: string;
  direction: SplitDirection;
  ratio: number;
  focusedSlot: SplitSlot;
}

interface TabDragState {
  id: string;
  startX: number;
  startY: number;
  active: boolean;
  /** Outer pane edge when dragging a tab downward into the body to split. */
  splitZone: DropZone | null;
}

const MIN_SPLIT_RATIO = 0.22;
const MAX_SPLIT_RATIO = 0.78;
const clampRatio = (value: number) => Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, value));

function guideBoxForZone(zone: DropZone, rect: DOMRect, origin: DOMRect) {
  const left = rect.left - origin.left;
  const top = rect.top - origin.top;
  if (zone === "left") return { left: left + 3, top: top + 3, width: 3, height: Math.max(0, rect.height - 6) };
  if (zone === "right") return { left: left + rect.width - 6, top: top + 3, width: 3, height: Math.max(0, rect.height - 6) };
  if (zone === "top") return { left: left + 3, top: top + 3, width: Math.max(0, rect.width - 6), height: 3 };
  return { left: left + 3, top: top + rect.height - 6, width: Math.max(0, rect.width - 6), height: 3 };
}

export function RightInspector({
  tabs,
  activeTabId,
  onTabChange,
  onCloseTab,
  visible = true,
}: {
  tabs: InspectorTab[];
  visible?: boolean;
  /** 当前聚焦的面板 ID，不在列表中时回退到第一块 */
  activeTabId: string | null;
  onTabChange: (id: string) => void;
  /** 关闭指定面板 */
  onCloseTab: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [savedOrder, setSavedOrder] = useState<string[]>([]);
  const [split, setSplit] = useState<SplitState | null>(null);
  const [resizing, setResizing] = useState(false);
  const [tabDrag, setTabDrag] = useState<TabDragState | null>(null);
  const [navDir, setNavDir] = useState<"forward" | "back">("forward");

  const asideRef = useRef<HTMLElement>(null);
  const tabbarRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const guideRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const stopRef = useRef<(() => void) | null>(null);
  const lastNonActiveRef = useRef<string | null>(null);
  const prevActiveRef = useRef<string | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => () => stopRef.current?.(), []);

  const rawIds = tabs.map(tab => tab.id);
  const orderedIds = reconcileOrder(savedOrder, rawIds);
  const byId = new Map(tabs.map(tab => [tab.id, tab]));
  const orderedTabs = orderedIds.map(id => byId.get(id)!).filter(Boolean);
  const active = orderedTabs.find(tab => tab.id === activeTabId) ?? orderedTabs[0];

  useEffect(() => {
    if (!active) return;
    if (prevActiveRef.current && prevActiveRef.current !== active.id) {
      const prevIdx = orderedIds.indexOf(prevActiveRef.current);
      const nextIdx = orderedIds.indexOf(active.id);
      if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
        setNavDir(nextIdx > prevIdx ? "forward" : "back");
      }
      lastNonActiveRef.current = prevActiveRef.current;
    }
    prevActiveRef.current = active.id;
  }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Resolve valid split state against current tabs and external activeTabId updates.
  const effectiveSplit: SplitState | null = (() => {
    if (!split || orderedTabs.length < 2) return null;
    const hasPrimary = byId.has(split.primaryId);
    const hasSecondary = byId.has(split.secondaryId);
    if (!hasPrimary || !hasSecondary || split.primaryId === split.secondaryId) return null;
    if (!active) return split;
    if (active.id === split.primaryId) return { ...split, focusedSlot: "primary" };
    if (active.id === split.secondaryId) return { ...split, focusedSlot: "secondary" };
    // A third tab was activated externally (e.g. clicking a file link in chat): open it in the focused slot.
    return split.focusedSlot === "secondary"
      ? { ...split, secondaryId: active.id }
      : { ...split, primaryId: active.id };
  })();

  // Keep saved split state synchronized when a split tab closes or a third tab replaces a slot.
  useEffect(() => {
    if (!split) return;
    if (!effectiveSplit) {
      setSplit(null);
      return;
    }
    if (
      effectiveSplit.primaryId !== split.primaryId
      || effectiveSplit.secondaryId !== split.secondaryId
      || effectiveSplit.focusedSlot !== split.focusedSlot
    ) {
      setSplit(effectiveSplit);
    }
  }, [split, effectiveSplit]);

  // Keep active tab scrolled into view inside the horizontal tab strip.
  useEffect(() => {
    if (!active) return;
    tabRefs.current.get(active.id)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active?.id]);

  // Position outer split-drop guide while dragging a tab into the panel body.
  useLayoutEffect(() => {
    const guide = guideRef.current;
    if (!guide) return;
    const zone = tabDrag?.active ? tabDrag.splitZone : null;
    const gridRect = gridRef.current?.getBoundingClientRect();
    const origin = asideRef.current?.getBoundingClientRect();
    if (zone && gridRect && origin) {
      const box = guideBoxForZone(zone, gridRect, origin);
      guide.hidden = false;
      guide.dataset.edge = zone;
      guide.style.left = `${box.left}px`;
      guide.style.top = `${box.top}px`;
      guide.style.width = `${box.width}px`;
      guide.style.height = `${box.height}px`;
    } else {
      guide.hidden = true;
      delete guide.dataset.edge;
    }
  }, [tabDrag]);

  if (orderedTabs.length === 0 || !active) return null;

  const pickCompanionId = (excludeId: string): string | null => {
    const remembered = lastNonActiveRef.current;
    if (remembered && remembered !== excludeId && byId.has(remembered)) return remembered;
    return orderedTabs.find(tab => tab.id !== excludeId)?.id ?? null;
  };

  const defaultSplitDirection = (): SplitDirection => {
    const width = asideRef.current?.getBoundingClientRect().width ?? 0;
    return width > 0 && width < 520 ? "vertical" : "horizontal";
  };

  const openSplitWith = (primaryId: string, secondaryId: string, direction: SplitDirection = defaultSplitDirection(), focusedSlot: SplitSlot = "primary") => {
    if (primaryId === secondaryId) return;
    setSplit({ primaryId, secondaryId, direction, ratio: 0.5, focusedSlot });
  };

  const toggleSplit = () => {
    if (effectiveSplit) {
      setSplit(null);
      return;
    }
    const companion = pickCompanionId(active.id);
    if (!companion) return;
    openSplitWith(active.id, companion, defaultSplitDirection(), "primary");
  };

  const toggleSplitDirection = () => {
    if (!effectiveSplit) return;
    setSplit({
      ...effectiveSplit,
      direction: effectiveSplit.direction === "horizontal" ? "vertical" : "horizontal",
    });
  };

  const swapSplitPanes = () => {
    if (!effectiveSplit) return;
    setSplit({
      ...effectiveSplit,
      primaryId: effectiveSplit.secondaryId,
      secondaryId: effectiveSplit.primaryId,
      focusedSlot: effectiveSplit.focusedSlot === "primary" ? "secondary" : "primary",
    });
  };

  const focusTab = (id: string, event?: ReactMouseEvent<HTMLButtonElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (event?.shiftKey && orderedTabs.length >= 2 && id !== active.id) {
      openSplitWith(active.id, id, effectiveSplit?.direction ?? defaultSplitDirection(), "secondary");
      onTabChange(id);
      return;
    }
    if (effectiveSplit) {
      if (id === effectiveSplit.primaryId) {
        setSplit({ ...effectiveSplit, focusedSlot: "primary" });
      } else if (id === effectiveSplit.secondaryId) {
        setSplit({ ...effectiveSplit, focusedSlot: "secondary" });
      } else if (effectiveSplit.focusedSlot === "secondary") {
        setSplit({ ...effectiveSplit, secondaryId: id });
      } else {
        setSplit({ ...effectiveSplit, primaryId: id });
      }
    }
    if (id !== active.id) onTabChange(id);
  };

  const listenWindow = (handlers: { move(event: PointerEvent): void; up(): void; cancel(): void; key?(event: globalThis.KeyboardEvent): void }) => {
    const stop = () => {
      window.removeEventListener("pointermove", handlers.move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", abort);
      if (handlers.key) window.removeEventListener("keydown", handlers.key);
      stopRef.current = null;
    };
    const end = () => { stop(); handlers.up(); };
    const abort = () => { stop(); handlers.cancel(); };
    window.addEventListener("pointermove", handlers.move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", abort);
    if (handlers.key) window.addEventListener("keydown", handlers.key);
    stopRef.current = stop;
    return abort;
  };

  const beginTabDrag = (tab: InspectorTab, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || orderedTabs.length < 2) return;
    stopRef.current?.();
    let state: TabDragState = { id: tab.id, startX: event.clientX, startY: event.clientY, active: false, splitZone: null };
    const abort = listenWindow({
      move: next => {
        if (!state.active && Math.hypot(next.clientX - state.startX, next.clientY - state.startY) <= DRAG_DEAD_ZONE) return;
        const barRect = tabbarRef.current?.getBoundingClientRect();
        const gridRect = gridRef.current?.getBoundingClientRect();
        let splitZone: DropZone | null = null;
        if (barRect && gridRect && next.clientY > barRect.bottom + 12) {
          splitZone = dropZoneAt(gridRect, next.clientX, next.clientY);
        } else if (barRect) {
          // Reorder inside the horizontal tab strip based on pointer X against sibling midpoints.
          const current = reconcileOrder(savedOrder, rawIds);
          const currentIndex = current.indexOf(tab.id);
          let targetIndex = currentIndex;
          for (let i = 0; i < current.length; i++) {
            const siblingId = current[i]!;
            if (siblingId === tab.id) continue;
            const rect = tabRefs.current.get(siblingId)?.getBoundingClientRect();
            if (!rect) continue;
            const mid = rect.left + rect.width / 2;
            if (i < currentIndex && next.clientX < mid) { targetIndex = i; break; }
            if (i > currentIndex && next.clientX > mid) { targetIndex = i; }
          }
          if (targetIndex !== currentIndex) {
            setSavedOrder(prev => moveId(reconcileOrder(prev, rawIds), tab.id, targetIndex - currentIndex));
          }
        }
        state = { ...state, active: true, splitZone };
        setTabDrag(state);
      },
      up: () => {
        if (state.active) {
          suppressClickRef.current = true;
          window.setTimeout(() => { suppressClickRef.current = false; }, 0);
        }
        if (state.active && state.splitZone) {
          const companion = active.id !== state.id ? active.id : pickCompanionId(state.id);
          if (companion) {
            const direction: SplitDirection = state.splitZone === "left" || state.splitZone === "right" ? "horizontal" : "vertical";
            const isFirst = state.splitZone === "left" || state.splitZone === "top";
            openSplitWith(
              isFirst ? state.id : companion,
              isFirst ? companion : state.id,
              direction,
              isFirst ? "primary" : "secondary",
            );
            onTabChange(state.id);
          }
        }
        setTabDrag(null);
      },
      cancel: () => setTabDrag(null),
      key: next => { if (next.key === "Escape") abort(); },
    });
  };

  const startSplitResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !effectiveSplit) return;
    stopRef.current?.();
    const gridRect = gridRef.current?.getBoundingClientRect();
    if (!gridRect) return;
    const isHorizontal = effectiveSplit.direction === "horizontal";
    const total = isHorizontal ? gridRect.width : gridRect.height;
    if (total <= 0) return;
    const minPx = isHorizontal ? MIN_COLUMN_WIDTH : MIN_PANE_HEIGHT;
    const startPos = isHorizontal ? event.clientX : event.clientY;
    const startRatio = effectiveSplit.ratio;
    setResizing(true);
    listenWindow({
      move: next => {
        const delta = (isHorizontal ? next.clientX : next.clientY) - startPos;
        const nextPx = Math.max(minPx, Math.min(total - minPx, startRatio * total + delta));
        const nextRatio = clampRatio(nextPx / total);
        setSplit(current => current ? { ...current, ratio: nextRatio } : current);
      },
      up: () => setResizing(false),
      cancel: () => setResizing(false),
    });
  };

  const resizeSplitByKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!effectiveSplit) return;
    const isHorizontal = effectiveSplit.direction === "horizontal";
    const step = isHorizontal
      ? (event.key === "ArrowRight" ? 0.04 : event.key === "ArrowLeft" ? -0.04 : 0)
      : (event.key === "ArrowDown" ? 0.04 : event.key === "ArrowUp" ? -0.04 : 0);
    if (!step) return;
    event.preventDefault();
    setSplit(current => current ? { ...current, ratio: clampRatio(current.ratio + step) } : current);
  };

  const handleTabKeyDown = (tab: InspectorTab, index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.target !== event.currentTarget) return;
    const closable = tab.closable !== false;
    if (event.key === "Delete" && closable) {
      event.preventDefault();
      onCloseTab(tab.id);
      return;
    }
    if (event.key === "Escape" && tabDrag?.active) {
      event.preventDefault();
      setTabDrag(null);
      return;
    }
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const delta = event.key === "ArrowRight" ? 1 : -1;
      setSavedOrder(prev => moveId(reconcileOrder(prev, rawIds), tab.id, delta));
      return;
    }
    if (!event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const nextIndex = (index + (event.key === "ArrowRight" ? 1 : -1) + orderedTabs.length) % orderedTabs.length;
      const target = orderedTabs[nextIndex];
      if (target) {
        tabRefs.current.get(target.id)?.focus();
        focusTab(target.id);
      }
    }
  };

  const isHorizontalSplit = effectiveSplit?.direction === "horizontal";
  const ratioPct = effectiveSplit ? Math.round(effectiveSplit.ratio * 1000) / 10 : 100;
  const secondPct = effectiveSplit ? Math.round((1 - effectiveSplit.ratio) * 1000) / 10 : 0;

  const gridStyle = effectiveSplit
    ? isHorizontalSplit
      ? { gridTemplateColumns: `minmax(${MIN_COLUMN_WIDTH}px, ${ratioPct}fr) 1px minmax(${MIN_COLUMN_WIDTH}px, ${secondPct}fr)`, gridTemplateRows: "minmax(0, 1fr)" }
      : { gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: `minmax(${MIN_PANE_HEIGHT}px, ${ratioPct}fr) 1px minmax(${MIN_PANE_HEIGHT}px, ${secondPct}fr)` }
    : { gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)" };

  const shielded = Boolean(tabDrag?.active || resizing);

  return (
    <aside
      ref={asideRef}
      className="ff-right-inspector"
      hidden={!visible}
      inert={!visible}
      aria-label={t("rightInspector.panelAria")}
      data-has-panels={orderedTabs.length > 0 || undefined}
      data-split={effectiveSplit ? effectiveSplit.direction : undefined}
      data-shielded={shielded || undefined}
      data-moving={tabDrag?.active || undefined}
    >
      <div ref={tabbarRef} className="ff-inspector-tabbar">
        <div className="ff-inspector-tabs" role="tablist" aria-label={t("rightInspector.tabListAria")}>
          {orderedTabs.map((tab, index) => {
            const Icon = tab.kind ? tabIcons[tab.kind] : undefined;
            const closable = tab.closable !== false;
            const isSelected = effectiveSplit
              ? (effectiveSplit.focusedSlot === "primary" ? tab.id === effectiveSplit.primaryId : tab.id === effectiveSplit.secondaryId)
              : tab.id === active.id;
            const splitSlot: SplitSlot | undefined = effectiveSplit
              ? (tab.id === effectiveSplit.primaryId ? "primary" : tab.id === effectiveSplit.secondaryId ? "secondary" : undefined)
              : undefined;
            return (
              <div
                key={tab.id}
                className="ff-inspector-tab"
                data-inspector-tab={tab.id}
                data-active={isSelected || undefined}
                data-split-slot={splitSlot}
                data-dragging={tabDrag?.active && tabDrag.id === tab.id ? true : undefined}
              >
                <button
                  ref={node => { if (node) tabRefs.current.set(tab.id, node); else tabRefs.current.delete(tab.id); }}
                  type="button"
                  role="tab"
                  className="ff-inspector-tab__trigger"
                  aria-selected={isSelected}
                  title={tab.title ?? tab.label}
                  onPointerDown={event => beginTabDrag(tab, event)}
                  onClick={event => focusTab(tab.id, event)}
                  onKeyDown={event => handleTabKeyDown(tab, index, event)}
                >
                  {Icon && <Icon size={14} className="ff-inspector-tab__icon" aria-hidden="true" />}
                  {tab.dotClass && <span className={`ff-right-inspector__dot ${tab.dotClass}`} aria-hidden="true" />}
                  <span className="ff-inspector-tab__label">{tab.label}</span>
                  {tab.status}
                  {splitSlot && (
                    <span className="ff-inspector-tab__slot" aria-hidden="true">
                      {splitSlot === "primary" ? "1" : "2"}
                    </span>
                  )}
                </button>
                {closable && (
                  <button
                    type="button"
                    className="ff-inspector-tab__close ff-right-inspector__close"
                    aria-label={`${t("common.close")} ${tab.label}`}
                    title={t("rightInspector.closeTab", { name: tab.title ?? tab.label })}
                    onClick={event => { event.stopPropagation(); onCloseTab(tab.id); }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {orderedTabs.length >= 2 && (
          <div className="ff-inspector-tabbar__actions">
            {effectiveSplit && (
              <>
                <button
                  type="button"
                  className="ff-inspector-pane__action"
                  aria-label={effectiveSplit.direction === "horizontal" ? t("rightInspector.splitVertical") : t("rightInspector.splitHorizontal")}
                  title={effectiveSplit.direction === "horizontal" ? t("rightInspector.splitVertical") : t("rightInspector.splitHorizontal")}
                  onClick={toggleSplitDirection}
                >
                  {effectiveSplit.direction === "horizontal" ? <Rows2 size={14} aria-hidden="true" /> : <Columns2 size={14} aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  className="ff-inspector-pane__action"
                  aria-label={t("rightInspector.swapPanes")}
                  title={t("rightInspector.swapPanes")}
                  onClick={swapSplitPanes}
                >
                  <ArrowLeftRight size={13} aria-hidden="true" />
                </button>
              </>
            )}
            <button
              type="button"
              className="ff-inspector-pane__action ff-inspector-tabbar__split"
              aria-pressed={Boolean(effectiveSplit)}
              aria-label={effectiveSplit ? t("rightInspector.merge") : t("rightInspector.split")}
              title={effectiveSplit ? t("rightInspector.merge") : t("rightInspector.split")}
              onClick={toggleSplit}
            >
              <Columns2 size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      <div ref={gridRef} className="ff-inspector-grid" style={gridStyle}>
        {effectiveSplit && (
          <div
            className={isHorizontalSplit ? "ff-inspector-resizer" : "ff-inspector-row-resizer"}
            role="separator"
            aria-orientation={isHorizontalSplit ? "vertical" : "horizontal"}
            tabIndex={0}
            aria-label={isHorizontalSplit ? t("rightInspector.resize") : t("rightInspector.resizeRows")}
            style={isHorizontalSplit ? { gridColumn: 2, gridRow: 1 } : { gridColumn: 1, gridRow: 2 }}
            onPointerDown={startSplitResize}
            onKeyDown={resizeSplitByKey}
          />
        )}
        {/* Render in stable prop order so reordering tabs or toggling split never remounts mounted panes/views. */}
        {tabs.map(tab => {
          const Icon = tab.kind ? tabIcons[tab.kind] : undefined;
          const closable = tab.closable !== false;
          const slot: SplitSlot | null = effectiveSplit
            ? (tab.id === effectiveSplit.primaryId ? "primary" : tab.id === effectiveSplit.secondaryId ? "secondary" : null)
            : (tab.id === active.id ? "primary" : null);
          const isVisiblePane = slot !== null;
          const isFocusedPane = effectiveSplit
            ? slot === effectiveSplit.focusedSlot
            : tab.id === active.id;
          const paneGridStyle = effectiveSplit && slot
            ? (isHorizontalSplit
                ? { gridColumn: slot === "primary" ? 1 : 3, gridRow: 1 }
                : { gridColumn: 1, gridRow: slot === "primary" ? 1 : 3 })
            : { gridColumn: 1, gridRow: 1 };

          return (
            <section
              key={tab.id}
              className="ff-inspector-pane"
              data-inspector-pane={tab.id}
              data-inspector-kind={tab.kind}
              data-split-slot={effectiveSplit && slot ? slot : undefined}
              data-active={isFocusedPane || undefined}
              data-nav-dir={!effectiveSplit && isVisiblePane ? navDir : undefined}
              hidden={!isVisiblePane}
              aria-label={tab.title ?? tab.label}
              style={paneGridStyle}
              onFocusCapture={() => {
                if (effectiveSplit && slot && effectiveSplit.focusedSlot !== slot) {
                  setSplit({ ...effectiveSplit, focusedSlot: slot });
                }
                if (tab.id !== active.id) onTabChange(tab.id);
              }}
              onPointerDownCapture={() => {
                if (effectiveSplit && slot && effectiveSplit.focusedSlot !== slot) {
                  setSplit({ ...effectiveSplit, focusedSlot: slot });
                }
                if (tab.id !== active.id) onTabChange(tab.id);
              }}
            >
              {effectiveSplit && (
                <header
                  className="ff-inspector-pane__head"
                  tabIndex={0}
                  onKeyDown={event => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Delete" && closable) { event.preventDefault(); onCloseTab(tab.id); }
                  }}
                  onDoubleClick={event => {
                    if (!(event.target as HTMLElement).closest("button")) {
                      setSplit(null);
                      onTabChange(tab.id);
                    }
                  }}
                >
                  {Icon && <Icon size={13} className="ff-inspector-pane__icon" aria-hidden="true" />}
                  {tab.dotClass && <span className={`ff-right-inspector__dot ${tab.dotClass}`} aria-hidden="true" />}
                  <span className="ff-inspector-pane__title" title={tab.title ?? tab.label}>{tab.label}</span>
                  {tab.status}
                  <span className="ff-inspector-pane__spacer" />
                  <button
                    type="button"
                    className="ff-inspector-pane__action"
                    aria-label={t("rightInspector.expand")}
                    title={t("rightInspector.expand")}
                    onClick={() => { setSplit(null); onTabChange(tab.id); }}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                  </button>
                  {closable && (
                    <button
                      type="button"
                      className="ff-inspector-pane__action"
                      aria-label={`${t("common.close")} ${tab.label}`}
                      title={t("rightInspector.closeTab", { name: tab.title ?? tab.label })}
                      onClick={() => onCloseTab(tab.id)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  )}
                </header>
              )}
              <div className="ff-inspector-pane__body" role="region" aria-label={tab.label}>
                <InspectorPaneVisible.Provider value={visible && isVisiblePane}>{tab.content}</InspectorPaneVisible.Provider>
              </div>
            </section>
          );
        })}
      </div>
      <div ref={guideRef} className="ff-inspector-drop-guide" aria-hidden="true" hidden />
    </aside>
  );
}
