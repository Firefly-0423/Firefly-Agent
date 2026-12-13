import { ChevronDown } from "lucide-react";
import { useUserAvatar } from "../../../hooks/useUserAvatar";
import { useUserNickname } from "../../../hooks/useUserNickname";
import { useTranslation } from "../../../i18n";
import "./SidebarUserRow.css";

export function SidebarUserRow({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { t } = useTranslation();
  const avatar = useUserAvatar();
  const nickname = useUserNickname();
  const name = nickname || t("ui.localUser");

  return (
    <div className="ff-sidebar-user">
      <button
        type="button"
        className="ff-sidebar-user__who"
        onClick={onOpenSettings}
        aria-label={t("ui.userMenu")}
        aria-description={name}
        title={`${name} · ${t("ui.settings")}`}
      >
        <span className={`ff-user-avatar-circle ${avatar ? "" : "is-placeholder"}`}>
          {avatar ? <img src={avatar} alt={t("ui.userAlt")} draggable={false} /> : <span>U</span>}
        </span>
        <span className="ff-sidebar-user__name">{name}</span>
        <ChevronDown size={14} strokeWidth={1.7} className="ff-sidebar-user__chevron" aria-hidden="true" />
      </button>
    </div>
  );
}
