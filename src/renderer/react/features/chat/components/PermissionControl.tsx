import { Popover, Switch } from "antd";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "../../../i18n";
import type { ProjectLessonGrant } from "../../../../../shared/open-in-app-types";

type PermissionLevel = "read-only" | "per-action" | "full";
interface GovernanceSettingsSnapshot {
  autoModeClassifierEnabled: boolean;
}
interface PermissionSettingsApi {
  setPermissionLevel?: (level: PermissionLevel) => Promise<{ ok: boolean; level?: PermissionLevel }>;
  getPermissionLevel?: () => Promise<{ level: PermissionLevel }>;
  getGovernanceSettings?: () => Promise<GovernanceSettingsSnapshot>;
  saveGovernanceSettings?: (partial: Partial<GovernanceSettingsSnapshot>) => Promise<GovernanceSettingsSnapshot>;
}
const PERMISSION_OPTIONS: ReadonlyArray<{ level: PermissionLevel; labelKey: string; descKey: string }> = [
  ["read-only", "permission.levelReadOnly", "permission.descReadOnly"],
  ["per-action", "permission.levelPerAction", "permission.descPerAction"],
  ["full", "permission.levelFull", "permission.descFull"],
].map(([level, labelKey, descKey]) => ({ level: level as PermissionLevel, labelKey, descKey }));

function normalizePermissionLevel(choice: unknown): PermissionLevel {
  return choice === "read-only" || choice === "per-action" || choice === "full" ? choice : "read-only";
}

function permissionApi(): PermissionSettingsApi | undefined {
  return (window as typeof window & { settings?: PermissionSettingsApi }).settings;
}

function PermissionIcon({ level: choice }: { level: PermissionLevel }) {
  const shield = <path d="M6 9.25564 24.0086 4 42 9.25564V20.0337C42 31.3622 34.7502 41.4194 24.0026 45.0005 13.2521 41.4195 6 31.36 6 20.0287V9.25564Z" />;
  switch (choice) {
    case "per-action": return <svg viewBox="0 0 48 48" aria-hidden="true">{shield}<circle cx="22" cy="22" r="6" /><path d="m26.5 26.5 5 5" /></svg>;
    case "full": return <svg viewBox="0 0 48 48" aria-hidden="true">{shield}<path d="M24 15v14" /><circle cx="24" cy="35" r="1.4" fill="currentColor" stroke="none" /></svg>;
    default: return <svg viewBox="0 0 48 48" aria-hidden="true">{shield}<path d="m15 23 7 7 12-12" /></svg>;
  }
}

function labelFor(choice: PermissionLevel, translate: (key: string) => string): string {
  const match = PERMISSION_OPTIONS.find((candidate) => candidate.level === choice);
  return translate(match?.labelKey ?? "permission.levelReadOnly");
}

type ProjectLessonScope = { sessionId: string; workspaceRoot: string; bindingKey: string; profileId?: string };

function ProjectLessonPermissions({ sessionId }: { sessionId?: string }) {
  const { t: translate } = useTranslation();
  const [snapshot, setSnapshot] = useState<ProjectLessonGrant | null>(null);
  const [pending, setPending] = useState<"load" | "write" | "read" | undefined>(sessionId ? "load" : undefined);
  const sequence = useRef(0);
  const changing = useRef(false);

  const refresh = async () => {
    if (!sessionId) return;
    const request = ++sequence.current;
    changing.current = true;
    setSnapshot(null); setPending("load");
    try {
      const next = await window.workspaceFiles?.projectLessonGrant?.(sessionId);
      if (sequence.current === request) setSnapshot(next ?? null);
    } catch { /* Main denied or a navigation retired this view. */ }
    finally { if (sequence.current === request) { changing.current = false; setPending(undefined); } }
  };
  useEffect(() => {
    if (!sessionId) return;
    void refresh();
    const dispose = window.modelConfig?.onChanged?.(() => { void refresh(); });
    return () => { sequence.current++; dispose?.(); };
  }, [sessionId]);

  const toggle = async (op: "write" | "read", enabled: boolean) => {
    if (!sessionId || !snapshot || changing.current) return;
    const request = ++sequence.current;
    changing.current = true; setPending(op);
    let next: ProjectLessonGrant | null | undefined;
    try { next = await window.workspaceFiles?.projectLessonGrant?.(sessionId, {
      op, enabled, revision: snapshot.revision, scopeNonce: snapshot.scopeNonce,
    }); } catch { /* Reload the confirmed state; never retry the consent. */ }
    if (sequence.current !== request) return;
    if (!next) { await refresh(); return; }
    setSnapshot(next); changing.current = false; setPending(undefined);
  };

  return <section className="ff-permission-panel__project" aria-label={translate("permission.lessonTitle")}>
    <strong>{translate("permission.lessonTitle")}</strong>
    {!sessionId ? <p>{translate("permission.lessonBindFirst")}</p> : !snapshot
      ? <p role="status">{translate(pending === "load" ? "permission.lessonLoading" : "permission.lessonUnavailable")}</p>
      : <>
        {(["write", "read"] as const).map(op => {
          const label = translate(op === "write" ? "permission.lessonWrite" : "permission.lessonRead");
          return <div className="ff-permission-panel__project-row" key={op}>
            <span>{label}</span><Switch size="small" checked={snapshot[op]} loading={pending === op}
              disabled={pending !== undefined} aria-label={label} onChange={enabled => void toggle(op, enabled)} />
          </div>;
        })}
        {snapshot.needsReview && <p role="status">{translate("permission.lessonNeedsReview")}</p>}
      </>}
  </section>;
}

export function PermissionControl({ projectScope }: { projectScope?: ProjectLessonScope }) {
  const { t: translate } = useTranslation();
  const [selected, updateSelection] = useState<PermissionLevel>("read-only");
  const [autoModeEnabled, setAutoModeEnabled] = useState(false);
  const [savingAutoMode, setSavingAutoMode] = useState(false);
  const [expanded, expand] = useState(false);
  const reload = async () => {
    try {
      const reply = await permissionApi()?.getPermissionLevel?.();
      if (reply) updateSelection(normalizePermissionLevel(reply.level));
    } catch { updateSelection("read-only"); }
    try {
      const governance = await permissionApi()?.getGovernanceSettings?.();
      if (governance && typeof governance.autoModeClassifierEnabled === "boolean") {
        setAutoModeEnabled(governance.autoModeClassifierEnabled);
      } else {
        setAutoModeEnabled(false);
      }
    } catch { setAutoModeEnabled(false); }
  };
  useEffect(() => { void reload(); }, []);

  const choose = async (target: PermissionLevel) => {
    try {
      const reply = await permissionApi()?.setPermissionLevel?.(target);
      if (reply?.ok) updateSelection(normalizePermissionLevel(reply.level ?? target));
      expand(false);
    } catch { await reload(); }
  };
  const toggleAutoMode = async (checked: boolean) => {
    setSavingAutoMode(true);
    try {
      const reply = await permissionApi()?.saveGovernanceSettings?.({ autoModeClassifierEnabled: checked });
      setAutoModeEnabled(reply?.autoModeClassifierEnabled === true);
    } catch {
      await reload();
    } finally {
      setSavingAutoMode(false);
    }
  };
  const panel = <div className="ff-permission-panel">
    <strong className="ff-permission-panel__title">{translate("permission.panelQuestion")}</strong>
    <div className="ff-permission-panel__options" role="radiogroup" aria-label={translate("permission.panelTitle")}>
      {PERMISSION_OPTIONS.map((candidate) => <button type="button" role="radio" aria-checked={selected === candidate.level} key={candidate.level}
        className={`ff-permission-panel__option is-${candidate.level} ${selected === candidate.level ? "is-active" : ""}`}
        onClick={() => void choose(candidate.level)}>
        <span className="ff-permission-panel__icon"><PermissionIcon level={candidate.level} /></span>
        <span className="ff-permission-panel__text"><span className="ff-permission-panel__label">{translate(candidate.labelKey)}</span><small>{translate(candidate.descKey)}</small></span>
        <svg className="ff-permission-panel__check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
      </button>)}
    </div>
    <div className="ff-permission-panel__footer" style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid rgba(128, 128, 128, 0.2)", fontSize: 12 }}>
      <div style={{ opacity: 0.72, marginBottom: 6 }}>{translate("permission.governanceStatus")}</div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span>{translate("permission.governanceAutoMode")}</span>
        <Switch size="small" checked={autoModeEnabled} loading={savingAutoMode} onChange={(checked) => void toggleAutoMode(checked)}
          aria-label={translate("permission.governanceAutoMode")} />
      </div>
    </div>
    {expanded && <ProjectLessonPermissions key={projectScope ? JSON.stringify([projectScope.sessionId, projectScope.workspaceRoot,
      projectScope.bindingKey, projectScope.profileId]) : "unbound"} sessionId={projectScope?.sessionId} />}
  </div>;
  return <Popover trigger="click" placement="topLeft" open={expanded}
    onOpenChange={(shown) => { expand(shown); if (shown) void reload(); }}
    overlayClassName="ff-permission-popover" content={panel}>
    <button type="button" className={`ff-composer__footer-button ff-permission-control is-${selected}`}>
      <PermissionIcon level={selected} /><span>{labelFor(selected, translate)}</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>
    </button>
  </Popover>;
}
