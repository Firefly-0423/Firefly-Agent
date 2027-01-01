import { matchesModelChoice, modelBindingId } from "../../../../../shared/model-choice";
import { useEffect, useRef, useState } from "react";
import type { SideControlPatch, SideSessionControls } from "../../../../../shared/side-session-controls";
import { useTranslation } from "../../../i18n";
import { PERMISSION_OPTIONS } from "./permission-options";

type Profile = { id: string; bindingId?: string; model: string; displayName?: string };
const profileLabel = (p: Profile) => p.displayName && p.model && p.displayName !== p.model
  ? p.displayName + " · " + p.model : p.model || p.displayName || p.id;
const levelIndex = (value: string) => PERMISSION_OPTIONS.findIndex(o => o.level === value);

/** The picker changes this one target, never the default profile or global permissions. */
export function SideSessionSettings({ controls, configure }: {
  controls: SideSessionControls; configure?: (patch: SideControlPatch) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [state, setState] = useState<"ready" | "saving" | "error">("ready");
  const locked = useRef(false);
  useEffect(() => {
    let version = 0;
    async function load() {
      const request = ++version;
      try {
        const settings = (window as typeof window & { settings?: { listModelProfiles?: () => Promise<{ profiles: Profile[] }> } }).settings;
        const catalog = await settings?.listModelProfiles?.();
        if (request === version) setProfiles(catalog?.profiles ?? []);
      } catch { if (request === version) setProfiles([]); }
    }
    void load(); const off = window.modelConfig?.onChanged?.(load);
    return () => { version++; off?.(); };
  }, []);
  const labelProfile = (id: string) => {
    const profile = profiles.find(item => matchesModelChoice(item, id));
    return profile ? profileLabel(profile) : id || t("sideChat.modelUnavailable");
  };
  const current = profiles.find(p => matchesModelChoice(p, controls.modelProfileId));
  const ceiling = Math.min(levelIndex(controls.parentFileAccessLevel), levelIndex(controls.roleFileAccessCeiling ?? "full"));
  const apply = async (patch: SideControlPatch) => {
    if (locked.current || !configure) return;
    locked.current = true; setState("saving");
    try { await configure(patch); setState("ready"); } catch { setState("error"); }
    finally { locked.current = false; }
  };
  const blocked = !configure || state === "saving";
  return <fieldset className="ff-side-chat__settings"><legend>{t("sideChat.settings")}</legend>
    <span>{controls.mode && <strong data-side-mode>{ {chat:"Chat",work:"Work",code:"Code"}[controls.mode] } · </strong>}
      {t(controls.workspaceBound ? "sideChat.workspaceBound" : "sideChat.noWorkspace")}</span>
    <label>{t("sideChat.model")}<select aria-label={t("sideChat.model")} disabled={blocked || !profiles.length} value={current ? modelBindingId(current) : controls.modelProfileId}
      onChange={e => {const id=e.currentTarget.value;if(profiles.some(p=>modelBindingId(p)===id)) void apply({modelProfileId:id});}}>
      {!current && <option value={controls.modelProfileId}>{labelProfile(controls.modelProfileId)}</option>}
      {profiles.map(p=><option key={p.id} value={modelBindingId(p)}>{profileLabel(p)}</option>)}
    </select></label>
    <label>{t("sideChat.access")}<select aria-label={t("sideChat.access")} value={controls.fileAccessLevel} disabled={blocked}
      onChange={e=>{const i=levelIndex(e.currentTarget.value);if(i>=0 && i<=ceiling) void apply({fileAccessLevel:PERMISSION_OPTIONS[i].level});}}>
      {PERMISSION_OPTIONS.map(({level,labelKey},i)=><option value={level} key={level} disabled={i>ceiling}>{t(labelKey)}</option>)}
    </select></label>
    {controls.pending?.modelProfileId && <small data-pending-model role="status">{t("sideChat.nextModel")}: {labelProfile(controls.pending.modelProfileId)}</small>}
    {controls.pending?.fileAccessLevel && <small role="status">{t("sideChat.pending")}: {t(PERMISSION_OPTIONS[levelIndex(controls.pending.fileAccessLevel)].labelKey)}</small>}
    {state === "error" && <small role="status">{t("sideChat.changeFailed")}</small>}
  </fieldset>;
}
