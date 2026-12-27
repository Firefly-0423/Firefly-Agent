import { useState } from "react";
import { useTranslation } from "../../i18n";

type SidebarToggleProps = { onToggle?: () => void; collapsed?: boolean };

export function SidebarToggle({ collapsed: external, onToggle: notify }: SidebarToggleProps) {
  const { t: translate } = useTranslation();
  const [local, updateLocal] = useState(false);
  const [pointerInside, updatePointer] = useState(false);
  const hidden = external ?? local;
  const flip = () => {
    updateLocal((previous) => !previous);
    notify?.();
  };
  const outline = { stroke: "currentColor", strokeWidth: "3.5", strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return <button
    className={`ff-sidebar-toggle ${hidden ? "is-collapsed" : ""} ${pointerInside ? "is-hovered" : ""}`}
    onClick={flip} onMouseEnter={() => updatePointer(true)} onMouseLeave={() => updatePointer(false)}
    aria-label={translate("ui.toggleSidebar")} title={`${translate("ui.toggleSidebar")} Ctrl+Shift+S`}
    aria-keyshortcuts="Control+Shift+S" aria-expanded={!hidden} aria-controls="firefly-context-sidebar" type="button"
  >
    <svg width="20" height="20" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <rect x="6" y="6" width="36" height="36" rx="3" stroke="currentColor" strokeWidth="3.5" strokeLinejoin="round" />
      <path className="ff-sidebar-line" d="M24 6V42" {...outline} />
      <path d="M12 6H37" {...outline} />
      <path d="M12 42H37" {...outline} />
      <path className="ff-sidebar-chevron" d="M32 20L28 24L32 28" {...outline} />
    </svg>
  </button>;
}
