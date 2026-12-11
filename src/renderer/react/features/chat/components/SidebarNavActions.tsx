import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Popover } from "antd";
import { AlarmClock, Blocks, Cpu, Ellipsis, MessageCircleDashed, PencilRuler, Pin, Search, WandSparkles } from "lucide-react";
import { NewTaskButton } from "../../../components/ui/NewTaskButton";
import { useTranslation } from "../../../i18n";
import type { ConversationMode } from "../../../../../shared/chat-types";
import type { ChatPagePanel } from "./ChatPageNavigation";
import "./SidebarNavActions.css";

const ICON = { size: 16, strokeWidth: 1.6 } as const;
export const PINNED_PANELS_KEY = "ff.activityRail.pinned";
export const DEFAULT_RAIL_PINS: readonly ChatPagePanel[] = ["plugin", "skill", "tool"];
export const SIDEBAR_PANELS: readonly ChatPagePanel[] = ["plugin", "skill", "tool", "model", "scheduled"];

function readPins(): ChatPagePanel[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(PINNED_PANELS_KEY) ?? "null");
    if (Array.isArray(stored)) return SIDEBAR_PANELS.filter(panel => stored.includes(panel));
  } catch { /* storage unavailable: fall back to the defaults */ }
  return [...DEFAULT_RAIL_PINS];
}

function writePins(pins: readonly ChatPagePanel[]): void {
  try { window.localStorage.setItem(PINNED_PANELS_KEY, JSON.stringify(pins)); } catch { /* pins then last for this window only */ }
}

export interface SidebarNavActionsProps {
  mode: ConversationMode;
  activePanel: ChatPagePanel | null;
  onNewTask: () => void;
  onNewTemporaryChat?: () => void;
  onOpenSearch: () => void;
  onTogglePanel: (panel: ChatPagePanel) => void;
}

export function SidebarNavActions({
  mode,
  activePanel,
  onNewTask,
  onNewTemporaryChat,
  onOpenSearch,
  onTogglePanel,
}: SidebarNavActionsProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [pins, setPins] = useState<ChatPagePanel[]>(readPins);
  const [moreOpen, setMoreOpen] = useState(false);

  const panel: Record<ChatPagePanel, { label: string; icon: ReactNode }> = {
    plugin: { label: t("ui.plugins"), icon: <Blocks {...ICON} aria-hidden="true" /> },
    skill: { label: t("ui.skills"), icon: <WandSparkles {...ICON} aria-hidden="true" /> },
    tool: { label: t("ui.tools"), icon: <PencilRuler {...ICON} aria-hidden="true" /> },
    model: { label: t("ui.model"), icon: <Cpu {...ICON} aria-hidden="true" /> },
    scheduled: { label: t("ui.scheduledTasks"), icon: <AlarmClock {...ICON} aria-hidden="true" /> },
  };

  const togglePin = (id: ChatPagePanel) => {
    const next = pins.includes(id)
      ? pins.filter(item => item !== id)
      : SIDEBAR_PANELS.filter(item => item === id || pins.includes(item));
    setPins(next);
    writePins(next);
  };

  const roam = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button.ff-sidebar-nav__roam") ?? []);
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const next = event.key === "ArrowDown" ? at + 1
      : event.key === "ArrowUp" ? at - 1
        : event.key === "Home" ? 0
          : event.key === "End" ? buttons.length - 1
            : null;
    if (next === null) return;
    event.preventDefault();
    buttons[(next + buttons.length) % buttons.length]?.focus();
  };

  const moreActive = activePanel !== null && !pins.includes(activePanel);

  const moreList = (
    <ul
      className="ff-sidebar-nav__menu"
      aria-label={t("ui.more")}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.stopPropagation();
          setMoreOpen(false);
          moreRef.current?.focus();
        }
      }}
    >
      {SIDEBAR_PANELS.map(id => {
        const pinned = pins.includes(id);
        const pinLabel = t(pinned ? "ui.unpinFromRail" : "ui.pinToRail", { name: panel[id].label });
        return (
          <li key={id} className="ff-sidebar-nav__menu-row" data-pinned={pinned || undefined}>
            <button
              type="button"
              className="ff-sidebar-nav__menu-open"
              data-rail-menu-item={id}
              aria-current={activePanel === id ? "page" : undefined}
              onClick={() => { setMoreOpen(false); onTogglePanel(id); }}
            >
              {panel[id].icon}
              <span>{panel[id].label}</span>
            </button>
            <button
              type="button"
              className="ff-sidebar-nav__menu-pin"
              aria-pressed={pinned}
              aria-label={pinLabel}
              title={pinLabel}
              onClick={() => togglePin(id)}
            >
              <Pin size={14} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <nav className="ff-sidebar-nav" aria-label={t("ui.navigation")}>
      <div ref={listRef} className="ff-sidebar-nav__list" onKeyDown={roam}>
        <div className="ff-page-newtask">
          <NewTaskButton label={mode === "chat" ? undefined : t("ui.newTaskButton")} onClick={onNewTask} />
          {mode === "chat" && onNewTemporaryChat && (
            <button
              type="button"
              className="ff-page-newtask__temporary"
              onClick={onNewTemporaryChat}
              aria-label={t("ui.temporaryChat")}
              title={`${t("ui.temporaryChat")}：${t("ui.temporaryChatHint")}`}
            >
              <MessageCircleDashed size={16} strokeWidth={1.6} aria-hidden="true" />
            </button>
          )}
        </div>

        <button
          type="button"
          className="ff-sidebar-nav__row ff-sidebar-nav__roam"
          onClick={onOpenSearch}
          aria-label={t("sidebar.searchAction")}
          aria-keyshortcuts="Control+K"
        >
          <span className="ff-sidebar-nav__icon" aria-hidden="true">
            <Search {...ICON} />
          </span>
          <span className="ff-sidebar-nav__label">{t("sidebar.searchAction")}</span>
        </button>

        {pins.map(id => (
          <button
            key={id}
            type="button"
            className="ff-sidebar-nav__row ff-sidebar-nav__roam"
            data-rail-item={id}
            aria-label={panel[id].label}
            aria-current={activePanel === id ? "page" : undefined}
            onClick={() => onTogglePanel(id)}
          >
            <span className="ff-sidebar-nav__icon" aria-hidden="true">{panel[id].icon}</span>
            <span className="ff-sidebar-nav__label">{panel[id].label}</span>
          </button>
        ))}

        <Popover
          trigger="click"
          placement="rightTop"
          open={moreOpen}
          onOpenChange={setMoreOpen}
          arrow={false}
          content={moreList}
          rootClassName="ff-sidebar-nav__popover"
          // Inside the sidebar, so moving onto the menu still counts as hovering the folded sidebar and keeps it open.
          getPopupContainer={(trigger) => trigger.closest<HTMLElement>("#firefly-context-sidebar") ?? trigger.parentElement!}
        >
          <button
            ref={moreRef}
            type="button"
            className="ff-sidebar-nav__row ff-sidebar-nav__roam"
            data-rail-item="more"
            aria-label={t("ui.more")}
            aria-haspopup="true"
            aria-expanded={moreOpen}
            aria-current={moreActive ? "page" : undefined}
          >
            <span className="ff-sidebar-nav__icon" aria-hidden="true">
              <Ellipsis {...ICON} />
            </span>
            <span className="ff-sidebar-nav__label">{t("ui.more")}</span>
          </button>
        </Popover>
      </div>
    </nav>
  );
}
