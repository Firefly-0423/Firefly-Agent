import { matchesModelChoice, modelBindingId } from "../../../../../shared/model-choice";
import { Popover } from "antd";
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { Brain, Cpu, Info, Plus } from "lucide-react";
import { EffortBar } from "./EffortBar";
import { resolveProviderIcon, type ProviderIconSpec } from "./provider-icon";
import { useTranslation } from "../../../i18n";
import { computeReasoningDropdown, type ReasoningDropdownView } from "../../../../lib/reasoning-dropdown";
import type { ReasoningLevelsConfig, ReasoningPreference } from "../../../../../shared/reasoning";

interface ModelProfile { id: string; bindingId?: string; provider: string; displayName?: string; model: string; }
interface ModelCatalogApi {
  listModelProfiles?: () => Promise<{ profiles: ModelProfile[]; defaultModelProfileId?: string }>;
}

interface ReasoningState {
  providerKey: string;
  providerId: string;
  model: string;
  preference?: ReasoningPreference;
  thinkingOverride?: -1 | 0 | 1;
  /** Levels the connected API declared in its profile; absent = fall back to the model-name table. */
  reasoningLevels?: ReasoningLevelsConfig;
  /** The profile the main process actually resolved (session binding, pending welcome pick, default); echoed back on write. */
  modelProfileId?: string | null;
}

interface ChatReasoningApi {
  getReasoningState: (payload?: { sessionId?: string; modelProfileId?: string }) => Promise<ReasoningState>;
  setReasoning: (payload: { sessionId?: string; modelProfileId?: string | null; providerKey: string; preference: ReasoningPreference }) => Promise<void>;
}

function reasoningApi(): ChatReasoningApi | undefined {
  return (window as typeof window & { chat?: ChatReasoningApi }).chat;
}

function openModelSettings() {
  (window as typeof window & { sidebar?: { openSettings?: (section?: string) => void } }).sidebar?.openSettings?.("api");
}

function preferenceKey(preference: ReasoningPreference): string {
  return `${preference.mode}:${preference.effort ?? ""}`;
}

function effortMeaningKey(preference: ReasoningPreference | undefined): string {
  if (!preference) return "modelEffort.meaningAuto";
  if (preference.mode === "auto") return "modelEffort.meaningAuto";
  if (preference.mode === "off") return "modelEffort.meaningOff";
  switch (preference.effort) {
    case "minimal": return "modelEffort.meaningMinimal";
    case "low": return "modelEffort.meaningLow";
    case "medium": return "modelEffort.meaningMedium";
    case "high": return "modelEffort.meaningHigh";
    case "xhigh": return "modelEffort.meaningXhigh";
    case "max": return "modelEffort.meaningMax";
    default: return "modelEffort.meaningOn";
  }
}

/** 滑块每一档下面的短标签：两个字以内，才能在 260px 的面板里排得下。 */
export function shortEffortLabel(label: string): string {
  switch (label) {
    case "跟随模型": return "自动";
    case "关闭": return "关";
    case "开启": return "开";
    case "始终开启": return "常开";
    default: return label;
  }
}

function ChevronIcon({ direction = "down" }: { direction?: "down" | "right" | "left" }) {
  const path = direction === "down" ? "m7 10 5 5 5-5" : direction === "right" ? "m10 7 5 5-5 5" : "m14 7-5 5 5 5";
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>;
}

function CheckIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>;
}

function ProviderBadge({ provider, model, size = 16 }: { provider?: string; model?: string; size?: number }) {
  const spec: ProviderIconSpec | null = resolveProviderIcon(provider, model);
  if (!spec) {
    return (
      <span className="ff-provider-icon ff-provider-icon--fallback" aria-hidden="true">
        <Cpu size={size - 2} strokeWidth={1.7} />
      </span>
    );
  }
  return (
    <span
      className={`ff-provider-icon${spec.monochrome ? " is-mono" : ""}`}
      data-has-dark-icon={spec.darkUrl ? "true" : undefined}
      aria-hidden="true"
    >
      <img className="ff-provider-icon__img ff-provider-icon__img--light" src={spec.url} alt="" draggable={false} width={size} height={size} />
      {spec.darkUrl && (
        <img className="ff-provider-icon__img ff-provider-icon__img--dark" src={spec.darkUrl} alt="" draggable={false} width={size} height={size} />
      )}
    </span>
  );
}

function groupProfilesByProvider(profiles: readonly ModelProfile[]): Array<{ provider: string; items: ModelProfile[] }> {
  const groups = new Map<string, ModelProfile[]>();
  for (const profile of profiles) {
    const key = profile.provider?.trim() || "Models";
    const list = groups.get(key);
    if (list) list.push(profile);
    else groups.set(key, [profile]);
  }
  return Array.from(groups, ([provider, items]) => ({ provider, items }));
}

export interface ModelPickerHandle {
  openForSession(expectedSessionId: string | undefined): void;
}

/**
 * One control for "which model, how hard it thinks": the trigger shows both, the panel has a slider over the
 * levels the current model supports, and the model name opens the list of saved model profiles.
 */
export function ModelEffortControl({ sessionId, activeProfileId, onSelectModelProfile, pickerRef }: {
  pickerRef?: Ref<ModelPickerHandle>;
  sessionId?: string;
  activeProfileId?: string;
  onSelectModelProfile?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [defaultProfileId, setDefaultProfileId] = useState<string>();
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [providerKey, setProviderKey] = useState("");
  const [resolvedProfileId, setResolvedProfileId] = useState<string | null>(null);
  const [reasoningView, setView] = useState<ReasoningDropdownView>();
  const [open, setOpen] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const catalogRequest = useRef(0), reasoningRequest = useRef(0), selection = useRef(0);

  async function loadProfiles(quiet = false) {
    const request = ++catalogRequest.current;
    if (!quiet) setLoadState("loading");
    try {
      const result = await ((window as typeof window & { settings?: ModelCatalogApi }).settings?.listModelProfiles?.());
      if (request !== catalogRequest.current) return;
      if (!result) throw new Error("MODEL_CATALOG_UNAVAILABLE");
      setProfiles(result.profiles);
      setDefaultProfileId(result.defaultModelProfileId);
      setLoadState("ready");
    } catch {
      if (request === catalogRequest.current) setLoadState(state => quiet && state === "ready" ? state : "error");
    }
  }

  async function refreshReasoning() {
    const api = reasoningApi();
    if (!api) return;
    const request = ++reasoningRequest.current;
    try {
      const state = await api.getReasoningState({ sessionId, modelProfileId: activeProfileId });
      if (request !== reasoningRequest.current) return;
      setProviderKey(state.providerKey);
      setResolvedProfileId(state.modelProfileId ?? null);
      setView(computeReasoningDropdown(state.providerId, state.model, state.preference, state.thinkingOverride, state.reasoningLevels));
    } catch {
      if (request === reasoningRequest.current) setView(undefined);
    }
  }

  useEffect(() => {
    const refreshSavedModel = () => {
      setPreview(null);
      setSaveFailed(false);
      setView(undefined);
      void loadProfiles(true);
      void refreshReasoning();
    };
    const reloadVisible = () => {
      if (document.visibilityState !== "hidden") refreshSavedModel();
    };
    // Settings is a separate window. A successful save must refresh the composer even
    // while this window stays unfocused; the public event is invalidation only.
    const unsubscribe = window.modelConfig?.onChanged?.(refreshSavedModel);
    refreshSavedModel();
    window.addEventListener("focus", reloadVisible);
    document.addEventListener("visibilitychange", reloadVisible);
    return () => {
      ++selection.current; ++catalogRequest.current; ++reasoningRequest.current;
      unsubscribe?.();
      window.removeEventListener("focus", reloadVisible);
      document.removeEventListener("visibilitychange", reloadVisible);
    };
  }, [sessionId, activeProfileId]);

  const catalogEmpty = loadState === "ready" && profiles.length === 0;
  const emptyButton = useRef<HTMLButtonElement>(null);
  function changePickerOpen(next: boolean) {
    setOpen(next);
    if (next) { void loadProfiles(); void refreshReasoning(); }
  }

  // A retained command must observe the current, committed composer, even after navigation.
  const requestOpen = useRef<ModelPickerHandle["openForSession"] | null>(null);
  useLayoutEffect(() => {
    requestOpen.current = expected => {
      if (expected !== sessionId) return;
      if (catalogEmpty) { emptyButton.current?.focus(); return; }
      if (!open) changePickerOpen(true);
    };
    return () => { requestOpen.current = null; };
  });
  useImperativeHandle(pickerRef, () => ({
    openForSession(expected) { requestOpen.current?.(expected); },
  }), []);
  useLayoutEffect(() => { setOpen(false); }, [sessionId, catalogEmpty]);

  const requestedId = activeProfileId ?? defaultProfileId;
  const fixedChoice = requestedId?.startsWith("variant-");
  const active = profiles.find(item => matchesModelChoice(item, requestedId))
    ?? (activeProfileId || fixedChoice ? undefined : profiles[0]);
  // A removed explicit model cannot display or save another model's effort, including a late IPC response.
  const view = fixedChoice && !active ? undefined : reasoningView;
  const sharedName = active?.displayName && profiles.some(item =>
    item.id !== active.id && item.displayName === active.displayName && item.model !== active.model);
  const modelName = (sharedName ? active?.model : active?.displayName) || active?.model || t("modelSelector.chooseModel");

  const items = view?.items ?? [];
  const activeKey = view ? preferenceKey(view.activePreference) : "";
  const activeIndex = Math.max(0, items.findIndex((item) => preferenceKey(item.preference) === activeKey));
  const autoIndex = items.findIndex((item) => item.preference.mode === "auto");
  const adjustable = Boolean(view && !view.disabled && items.length > 1);
  const hasEffortLevels = items.some((item) => Boolean(item.preference.effort));
  // Keep Auto out of the linear Faster <-> Smarter slider when there are at least 2 concrete stops (e.g. off, high, max).
  const manualStops = useMemo(() => {
    if (!hasEffortLevels) return items;
    const withoutAuto = items.filter((item) => item.preference.mode !== "auto");
    return withoutAuto.length >= 2 ? withoutAuto : items;
  }, [hasEffortLevels, items]);
  const separateAuto = hasEffortLevels && autoIndex >= 0 && manualStops.length < items.length;
  const isAutoSelected = separateAuto && view?.activePreference.mode === "auto";
  const sliderActiveIndex = separateAuto
    ? manualStops.findIndex((item) => preferenceKey(item.preference) === activeKey)
    : activeIndex;
  const shownItem = adjustable
    ? (preview !== null
      ? (separateAuto ? manualStops[preview] : items[preview])
      : items[activeIndex])
    : undefined;
  const shownLabel = adjustable ? shownItem?.label : view?.statusText;
  const triggerLevel = view ? (adjustable ? items[activeIndex]?.label : view.statusText) : undefined;
  const meaningText = shownItem?.hint ?? (adjustable ? t(effortMeaningKey(shownItem?.preference)) : view?.items[0]?.hint ?? t("modelEffort.unsupported"));

  async function commitPreference(item: typeof items[number] | undefined) {
    setPreview(null);
    const api = reasoningApi();
    if (!item || item.disabled || !api || !providerKey || (fixedChoice && !active)) return;
    const currentSelection = selection.current;
    try {
      await api.setReasoning({ sessionId, modelProfileId: resolvedProfileId, providerKey, preference: item.preference });
    } catch {
      if (currentSelection === selection.current) setSaveFailed(true);
      return;
    }
    if (currentSelection === selection.current) setSaveFailed(false);
    if (currentSelection === selection.current) await refreshReasoning();
  }

  async function commit(index: number) {
    await commitPreference(items[index]);
  }

  function chooseModel(id: string) {
    onSelectModelProfile?.(id);
  }

  const groupedProfiles = useMemo(() => groupProfilesByProvider(profiles), [profiles]);

  const stepToggle = (from: number, direction: 1 | -1) => {
    for (let i = from + direction; i >= 0 && i < items.length; i += direction) {
      if (!items[i]?.disabled) return i;
    }
    return from;
  };

  const unifiedPanel = (
    <div
      className="ff-model-panel ff-effort ff-model-panel--unified"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <div className="ff-effort__models" role="region" aria-label={t("modelSelector.chooseModel")}>
        <div className="ff-effort__models-title">{t("modelSelector.chooseModel")}</div>
        {loadState === "loading" ? (
          <span className="ff-model-list__note">{t("common.loading")}</span>
        ) : loadState === "error" ? (
          <span className="ff-model-list__note" role="alert">{t("modelPanel.loadFailed")}</span>
        ) : profiles.length === 0 ? (
          <span className="ff-model-list__note">{t("modelSelector.emptyHint")}</span>
        ) : (
          <div className="ff-model-list">
            {groupedProfiles.map((group) => (
              <div key={group.provider} className="ff-model-group">
                <div className="ff-model-group__label">{group.provider}</div>
                {group.items.map((profile) => {
                  const selected = profile.id === active?.id;
                  const title = profile.displayName || profile.model || profile.provider;
                  const showSubModel = Boolean(profile.displayName && profile.model && profile.displayName !== profile.model);
                  return (
                    <button
                      type="button"
                      key={profile.id}
                      className={`ff-model-list__item${selected ? " is-active" : ""}`}
                      aria-pressed={selected}
                      onClick={() => chooseModel(modelBindingId(profile))}
                    >
                      <ProviderBadge provider={profile.provider} model={profile.model} size={16} />
                      <span className="ff-model-list__name">
                        <strong>{title}</strong>
                        {showSubModel && <small>{profile.model}</small>}
                      </span>
                      {selected && <CheckIcon />}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="ff-effort__divider" aria-hidden="true" />

      <div className="ff-effort__section">
        <div className="ff-effort__head">
          <div className="ff-effort__head-left">
            <span className="ff-effort__title">{t("modelEffort.sliderLabel")}</span>
            {/* Keyed by the label, so each change replays a short crossfade instead of the text swapping in place. */}
            {shownLabel && <span key={shownLabel} className="ff-effort__value">{shownLabel}</span>}
          </div>
          {adjustable && separateAuto && (
            <button
              type="button"
              className={`ff-effort__auto-btn${isAutoSelected && preview === null ? " is-active" : ""}`}
              aria-pressed={isAutoSelected && preview === null}
              title={t("modelEffort.meaningAuto")}
              onClick={() => void commitPreference(items[autoIndex])}
            >
              {t("modelEffort.autoButton")}
            </button>
          )}
        </div>
        {adjustable && hasEffortLevels ? (
          <EffortBar
            count={manualStops.length}
            value={sliderActiveIndex}
            autoActive={isAutoSelected}
            disabled={manualStops.map((item) => Boolean(item.disabled))}
            labels={manualStops.map((item) => shortEffortLabel(item.label))}
            gradientStops={manualStops.map((item, idx) =>
              item.preference.mode === "on" && (
                idx === manualStops.length - 1
                || (manualStops.length >= 3 && idx === manualStops.length - 2)
              )
            )}
            sparkleLevels={manualStops.map((item, idx) => {
              if (item.preference.mode === "off") return 0;
              if (idx === manualStops.length - 1) return 1;
              if (manualStops.length >= 3 && idx === manualStops.length - 2) return 0.55;
              return 0.25;
            })}
            peakStops={manualStops.map((item, idx) =>
              item.preference.mode === "on" && idx === manualStops.length - 1
            )}
            label={t("modelEffort.sliderLabel")}
            fasterLabel={t("modelEffort.fasterLabel")}
            smarterLabel={t("modelEffort.smarterLabel")}
            onPreview={setPreview}
            onCommit={(index) => void commitPreference(manualStops[index])}
          />
        ) : adjustable ? (
          <div
            className="ff-segmented ff-effort__toggle"
            role="radiogroup"
            aria-label={t("modelEffort.sliderLabel")}
            onKeyDown={(event) => {
              const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
              const focusedIndex = event.target instanceof HTMLButtonElement ? radios.indexOf(event.target) : -1;
              const from = focusedIndex >= 0 ? focusedIndex : activeIndex;
              const next = event.key === "ArrowRight" || event.key === "ArrowDown" ? stepToggle(from, 1)
                : event.key === "ArrowLeft" || event.key === "ArrowUp" ? stepToggle(from, -1)
                  : event.key === "Home" ? stepToggle(-1, 1)
                    : event.key === "End" ? stepToggle(items.length, -1) : null;
              if (next === null) return;
              event.preventDefault();
              if (next === from) return;
              radios[next]?.focus();
              if (next !== activeIndex) void commit(next);
            }}
          >
            {items.map((item, index) => (
              <button
                key={preferenceKey(item.preference)}
                type="button"
                role="radio"
                aria-checked={index === activeIndex}
                tabIndex={index === activeIndex ? 0 : -1}
                disabled={Boolean(item.disabled)}
                onClick={() => void commit(index)}
              >
                {shortEffortLabel(item.label)}
              </button>
            ))}
          </div>
        ) : null}
        {saveFailed && <p role="alert">{t("modelEffort.saveFailed")}</p>}
        <p className="ff-effort__meaning">
          <Info size={13} strokeWidth={1.7} aria-hidden="true" />
          <span>{meaningText}</span>
        </p>
      </div>
    </div>
  );

  if (catalogEmpty) {
    return (
      <button
        type="button"
        ref={emptyButton}
        className="ff-composer__agent-button ff-model-effort ff-model-effort--empty"
        title={t("modelSelector.addModelTitle")}
        onClick={openModelSettings}
      >
        <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
        <span>{t("modelSelector.addModel")}</span>
      </button>
    );
  }

  return (
    <Popover
      content={unifiedPanel}
      trigger="click"
      placement="topRight"
      open={open}
      // Unmount the panel once it has closed, so the effort bar's spark loop stops with it.
      destroyOnHidden
      overlayClassName="ff-model-popover"
      onOpenChange={changePickerOpen}
    >
      <button type="button" className={`ff-composer__agent-button ff-model-effort${open ? " is-open" : ""}`} title={t("modelSelector.switchTitle")}>
        {active && <ProviderBadge provider={active.provider} model={active.model} size={15} />}
        <span key={modelName} className="ff-model-effort__model">{modelName}</span>
        {/* The level is the thinking effort, not a second model: an icon and "思考：" keep it from reading as part of the model name. */}
        {triggerLevel && (
          <span className="ff-model-effort__effort" title={t("modelEffort.triggerTitle", { level: triggerLevel })}>
            <Brain size={13} strokeWidth={1.7} aria-hidden="true" />
            {t("modelEffort.triggerLabel", { level: shortEffortLabel(triggerLevel) })}
          </span>
        )}
        <ChevronIcon />
      </button>
    </Popover>
  );
}
