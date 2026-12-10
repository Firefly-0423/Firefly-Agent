import { Tooltip } from "antd";
import { Briefcase, Code2, MessageSquare } from "lucide-react";
import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import "./ModeMenu.css";

interface ModeMenuProps {
  value: string;
  onChange: (mode: string) => void;
  /** sidebar: top row of the unified sidebar; compact: titlebar fallback when the sidebar is folded. */
  variant?: "sidebar" | "compact";
}

/** 模式身份保持 Work/Chat/Code；顺序沿用原来的分段开关。副标题来自 i18n，文案描述各模式的实际用途。 */
const modes: readonly { key: string; label: string; descriptionKey: string; icon: ReactNode }[] = [
  { key: "work", label: "Work", descriptionKey: "ui.modeWorkDescription", icon: <Briefcase size={15} strokeWidth={1.7} aria-hidden="true" /> },
  { key: "chat", label: "Chat", descriptionKey: "ui.modeChatDescription", icon: <MessageSquare size={15} strokeWidth={1.7} aria-hidden="true" /> },
  { key: "code", label: "Code", descriptionKey: "ui.modeCodeDescription", icon: <Code2 size={15} strokeWidth={1.7} aria-hidden="true" /> },
];

/** 分段图标开关：Work / Chat / Code 三枚图标按钮，方向键移动焦点，Enter/Space 选中。 */
export function ModeMenu({ value, onChange, variant = "sidebar" }: ModeMenuProps) {
  const { t } = useTranslation();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = Math.max(0, modes.findIndex(mode => mode.key === value));

  function focusAt(index: number) {
    refs.current[(index + modes.length) % modes.length]?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const current = refs.current.findIndex(node => node === document.activeElement);
    const base = current >= 0 ? current : selectedIndex;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      focusAt(base + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      focusAt(base - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusAt(modes.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      if (current >= 0) {
        event.preventDefault();
        const picked = modes[current];
        if (picked && picked.key !== value) onChange(picked.key);
      }
    }
  }

  return (
    <div
      className={`ff-mode-switch is-${variant}`}
      role="radiogroup"
      aria-label={t("ui.modeMenu")}
      onKeyDown={handleKeyDown}
    >
      {modes.map((mode, index) => {
        const selected = index === selectedIndex;
        const description = t(mode.descriptionKey);
        const accessibleLabel = `${mode.label} — ${description}`;
        return (
          <Tooltip
            key={mode.key}
            title={`${mode.label} · ${description}`}
            placement="bottom"
            mouseEnterDelay={0.25}
            rootClassName="ff-mode-switch__tip"
          >
            <button
              ref={node => { refs.current[index] = node; }}
              type="button"
              role="radio"
              className={`ff-mode-switch__item${selected ? " is-active" : ""}`}
              data-mode={mode.key}
              aria-checked={selected}
              aria-label={accessibleLabel}
              tabIndex={selected ? 0 : -1}
              onClick={() => { if (mode.key !== value) onChange(mode.key); }}
            >
              {mode.icon}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}
