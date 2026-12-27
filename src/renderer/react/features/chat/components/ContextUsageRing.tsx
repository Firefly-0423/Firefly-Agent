import { Popover } from "antd";
import { useEffect, useRef, useState } from "react";
import { t, useTranslation } from "../../../i18n";
import {isEvidenceDeliveryReceipt,type EvidenceDeliveryReceipt,type ContextUsageCategoryKey,type ContextUsageSnapshot} from "../../../../../shared/context-usage";
import { MAX_CONVERSATION_CHECKPOINT_BYTES, type ConversationCheckpoint, type ConversationCompactionAction, type ConversationCompactionResult } from "../../../../../shared/conversation-compaction";
import { isHarnessTier, type HarnessTier } from "../../../../../shared/harness-tier";
import "./ContextUsageRing.css";

const DIAMETER = 20;
const LINE_WIDTH = 3;
const ARC_RADIUS = (DIAMETER - LINE_WIDTH) / 2;
export const RING_CIRCUMFERENCE = 2 * Math.PI * ARC_RADIUS;

interface CompactChatApi {
  compactConversation?: (sessionId:string, action?:ConversationCompactionAction) => Promise<ConversationCompactionResult | {ok:true; before:number; after:number}>;
  onChanged?: (receive:() => void) => () => void;
}
export function cancelPendingCompaction(sessionId: string): void {
  void compactApi()?.compactConversation?.(sessionId,{type:"cancel"}).catch(() => undefined);
}
function compactApi(): CompactChatApi | undefined {
  return (window as typeof window & { chatStore?: CompactChatApi }).chatStore;
}

export function contextUsageCategoryMeta(): Record<ContextUsageCategoryKey, { label: string; color: string }> {
  const entries: [ContextUsageCategoryKey, string, string][] = [
    ["systemPrompt", "contextRing.categorySystemPrompt", "#8B5CF6"],
    ["tools", "contextRing.categoryTools", "#3B82F6"],
    ["skills", "contextRing.categorySkills", "#06B6D4"],
    ["runtimeAndToolLogs", "contextRing.categoryRuntimeAndToolLogs", "#F59E0B"],
    ["conversation", "contextRing.categoryConversation", "#10B981"],
    ["other", "contextRing.categoryOther", "#9CA3AF"],
    ["toolDefinitions", "contextRing.categoryToolDefinitions", "#3B82F6"],
    ["retrieved", "contextRing.categoryRetrieved", "#EC4899"],
  ];
  return Object.fromEntries(entries.map(([category, translation, color]) => [category, { label: t(translation), color }])) as Record<ContextUsageCategoryKey, { label: string; color: string }>;
}

/** Exact local evidence receipts are not a slice of the estimated provider token ring. */
export function EvidenceDeliveryDetails({receipt}:{receipt?:EvidenceDeliveryReceipt}){
 const {t}=useTranslation();
 if(!isEvidenceDeliveryReceipt(receipt))return null;
 const names={worldbook:"contextRing.deliveryWorldbook","project-lesson":"contextRing.deliveryProjectLesson",fact:"contextRing.deliveryFact",
  history:"contextRing.deliveryHistory",attachment:"contextRing.deliveryAttachment",workspace:"contextRing.deliveryWorkspace"} as const;
 return <div data-evidence-delivery="actual" className="ff-context-usage-menu__footnote">
   <strong>{t("contextRing.deliveryHeading",{count:receipt.wireRequests})}</strong>
   {receipt.sources.map(row=><div key={row.source}>
     {t(names[row.source])} · {t("contextRing.deliveryBytes",{count:row.utf8Bytes})}
     {row.entries!==undefined&&" · "+t("contextRing.deliveryEntries",{count:row.entries})}
     {row.localTokens!==undefined&&" · "+t("contextRing.deliveryLocalTokens",{count:row.localTokens})}
     {row.status==="partial"&&" · "+t("contextRing.deliveryPartial")}
     {row.status==="unknown"&&" · "+t("contextRing.deliveryUnknown")}
   </div>)}
 </div>;
}

export type ContextUsageRingTone = "normal" | "warm" | "alert";
export type ContextCompactPhase = "idle" | "running" | "done" | "error";

export function contextUsageMoodMeta(): Record<ContextUsageRingTone, { text: string }> {
  const levels = ["normal", "warm", "alert"] as const;
  const keys = ["contextRing.moodNormal", "contextRing.moodWarm", "contextRing.moodAlert"];
  return Object.fromEntries(levels.map((category, index) => [category, { text: t(keys[index]) }])) as Record<ContextUsageRingTone, { text: string }>;
}

export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) { return "0"; }
  if (value >= 1000) {
    const thousands = value / 1000;
    const display = thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10;
    return display >= 1000 ? `${Math.round(thousands / 100) / 10}M` : `${display}k`;
  }
  return `${Math.round(value)}`;
}

export function computeUsageRatio(totalTokens: number, contextWindowTokens: number): number {
  const invalidTotal = !Number.isFinite(totalTokens);
  const invalidWindow = !Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0;
  return invalidTotal || invalidWindow ? Number.NaN : totalTokens / contextWindowTokens;
}

export function clampVisualRatio(ratio: number): number {
  return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
}

export function resolveRingTone(ratio: number): ContextUsageRingTone {
  if (Number.isFinite(ratio)) {
    if (ratio >= 0.9) { return "alert"; }
    if (ratio >= 0.7) { return "warm"; }
  }
  return "normal";
}

type ContextUsageRingProps = {
  busy?: boolean;
  sessionId?: string;
  usage?: ContextUsageSnapshot;
  harnessTier?: HarnessTier;
  onTierChange?: (tier: HarnessTier | null) => Promise<boolean>;
};

function categoryRows(snapshot: ContextUsageSnapshot, metadata: ReturnType<typeof contextUsageCategoryMeta>) {
  const ranked = snapshot.categories.filter((entry) => entry.tokens > 0).sort((left, right) => right.tokens - left.tokens);
  return ranked.map((entry, rank) => {
    const name = metadata[entry.key];
    const percent = snapshot.totalTokens > 0 ? Math.round((entry.tokens / snapshot.totalTokens) * 100) : undefined;
    const opacity = Math.max(0.25, 1 - rank * 0.15);
    return <li key={entry.key}>
      <span className="ff-context-usage-menu__dot" style={{ opacity }} aria-hidden="true" />
      <span className="ff-context-usage-menu__name">{name.label}</span>
      <span className="ff-context-usage-menu__tokens">{formatTokenCount(entry.tokens)}</span>
      {percent !== undefined && <span className="ff-context-usage-menu__share">{percent}%</span>}
    </li>;
  });
}

export function ContextUsageRing(props: ContextUsageRingProps) {
  return <SessionContextUsageRing key={props.sessionId ?? ""} {...props} />;
}

function SessionContextUsageRing({ usage: snapshot, sessionId: session, busy: occupied, harnessTier, onTierChange }: ContextUsageRingProps) {
  const { t: translate } = useTranslation();
  const [shown, show] = useState(false);
  const [phase, changePhase] = useState<ContextCompactPhase>("idle");
  const [checkpoint,setCheckpoint] = useState<ConversationCheckpoint | null>(null);
  const [draft,setDraft] = useState<{checkpointId:string; text:string}>();
  const [notice,setNotice] = useState("");
  const [savingTier,setSavingTier] = useState(false);
  const sequence = useRef(0), inFlight = useRef(false);
  const eligible = Boolean(session) && !occupied;
  const running = phase === "running";
  useEffect(() => {
    if (!shown || !session) return;
    let listening = true;
    const api = compactApi();
    const refresh = () => {
      if (inFlight.current) return;
      const serial = ++sequence.current;
      void api?.compactConversation?.(session,{type:"read"}).then(result => {
        if (listening && serial === sequence.current && result.ok && "checkpoint" in result)
          setCheckpoint(result.checkpoint);
      }).catch(() => undefined);
    };
    refresh();
    const unsubscribe = api?.onChanged?.(refresh);
    return () => { listening = false; unsubscribe?.(); };
  },[session,shown]);

  if (!snapshot && (!session || !onTierChange)) return null;
  const {policy,meter,diagnostics} = snapshot ?? {};
  const physicalWindow = policy?.hardWindowTokens ?? snapshot?.contextWindowTokens ?? 0;
  const total = snapshot?.totalTokens ?? 0;
  const fraction = computeUsageRatio(total,physicalWindow);
  const arc = clampVisualRatio(fraction);
  const level = policy && total >= policy.hardUsableInputTokens ? "alert"
    : policy && total >= policy.softCompactTriggerTokens ? "warm" : resolveRingTone(fraction);
  const summary = Number.isFinite(fraction) ? `${formatTokenCount(total)} / ${formatTokenCount(physicalWindow)} tokens (${Math.round(fraction * 100)}%)`
    : snapshot ? `${formatTokenCount(total)} tokens` : "";
  const tooltip = summary ? translate("contextRing.title",{summary:summary.replace(" tokens "," ")}) : translate("contextRing.menuTitle");
  const draftTooLong = !!draft && new TextEncoder().encode(draft.text).byteLength > MAX_CONVERSATION_CHECKPOINT_BYTES;

  function mutate(action: Extract<ConversationCompactionAction,{type:"compact" | "edit"}>): void {
    if (!eligible || inFlight.current || !session) return;
    const request = compactApi()?.compactConversation;
    setNotice("");
    if (!request) { changePhase("error"); return; }
    inFlight.current = true;
    sequence.current++;
    changePhase("running");
    void request(session,action).then(response => {
      if (!response?.ok) {
        if (response?.error && !/^[A-Z_]+$/.test(response.error)) setNotice(response.error);
        changePhase("error");
        return;
      }
      if ("checkpoint" in response) setCheckpoint(response.checkpoint);
      if (action.type === "edit") setDraft(undefined);
      changePhase("done");
    }).catch(() => changePhase("error")).finally(() => { inFlight.current = false; });
  }
  const hints = contextUsageMoodMeta();
  const hint = running ? translate("contextRing.compactRunning")
    : phase === "done" ? translate("contextRing.compactDone")
    : phase === "error" ? notice || translate("contextRing.compactError")
    : policy && level === "warm" ? translate("contextRing.softReached") : hints[level].text;
  const metadata = contextUsageCategoryMeta();
  const menuClass = ["ff-context-usage-menu__mood", `is-${level}`, eligible ? "can-compact" : "", running ? "is-compacting" : ""].filter(Boolean).join(" ");
  const menu = <div className="ff-context-usage-menu" aria-label={translate("contextRing.menuAria")}>
    <div className="ff-context-usage-menu__header"><strong>{translate("contextRing.menuTitle")}</strong><span>{summary}</span></div>
    {snapshot && <div className={`ff-context-usage-menu__progress is-${level}`} aria-hidden="true">
      <span style={{ width: `${arc * 100}%` }} />
      {policy && [policy.softCompactTriggerTokens,policy.hardUsableInputTokens].map((tokens,index) =>
        <i key={index} className={`ff-context-usage-menu__limit is-${index ? "hard" : "soft"}`}
          style={{insetInlineStart:`${clampVisualRatio(tokens / physicalWindow) * 100}%`}} />)}
    </div>}
    {policy && <div className="ff-context-usage-menu__policy">
      <span>{translate("contextRing.softLimit",{trigger:formatTokenCount(policy.softCompactTriggerTokens),target:formatTokenCount(policy.effectiveSoftWindow)})}</span>
      <span>{translate("contextRing.hardLimit",{limit:formatTokenCount(policy.hardUsableInputTokens)})}</span>
    </div>}
    {meter && <div className="ff-context-usage-menu__policy">
      <span>{translate("contextRing.activeTier",{tier:meter.tier === "frontier" ? "Frontier" : "Standard"})}</span>
      <span>{translate("contextRing.cacheHit",{percent:meter.cacheHitRate === undefined ? "—" : `${Number((meter.cacheHitRate * 100).toFixed(1))}%`})}</span>
    </div>}
    {session && onTierChange && <label className="ff-context-usage-menu__tier">{translate("contextRing.tierOverride")}
      <select value={harnessTier ?? "auto"} disabled={savingTier || occupied} onChange={event => {
        const tier = event.currentTarget.value;
        setSavingTier(true); setNotice("");
        void onTierChange(isHarnessTier(tier) ? tier : null).then(saved => {
          if (!saved) setNotice(translate("contextRing.tierError"));
        }).catch(() => setNotice(translate("contextRing.tierError"))).finally(() => setSavingTier(false));
      }}>
        <option value="auto">{translate("contextRing.tierAuto")}</option>
        <option value="frontier">Frontier</option><option value="standard">Standard</option>
      </select>
    </label>}
    {diagnostics?.tripped && <div role="alert" className="ff-context-usage-menu__diagnostics">
      <strong>{translate("contextRing.fusePaused")}</strong>
      <ol>{diagnostics.attempts.map((item,index) => <li key={index}>
        {formatTokenCount(item.beforeTokens)} → {formatTokenCount(item.afterTokens)} · {translate(item.reason === "failed" ? "contextRing.attemptFailed" : "contextRing.attemptNoBenefit")}
      </li>)}</ol>
    </div>}
    <div className={menuClass}>
      <button type="button" className="ff-context-usage-menu__mood-figure" onClick={() => mutate({type:"compact"})}
        disabled={!eligible || running} title={eligible ? translate("contextRing.compactTitle") : undefined}
        aria-label={translate("contextRing.compactTitle")}>
        {translate("contextRing.compactTitle")}
      </button>
      <span>{hint}</span>
    </div>
    {notice && phase !== "error" && <span role="status">{notice}</span>}
    {(checkpoint || draft) && <details className="ff-context-usage-menu__checkpoint">
      <summary>{translate("contextRing.checkpointVersion",{version:checkpoint?.version ?? "—"})}</summary>
      {draft ? <form onSubmit={event => {
        event.preventDefault();
        if (!draftTooLong && draft.text.trim()) mutate({type:"edit",...draft});
      }}>
        <textarea aria-label={translate("contextRing.checkpointDraft")} aria-invalid={draftTooLong}
          value={draft.text} maxLength={MAX_CONVERSATION_CHECKPOINT_BYTES} onChange={event => setDraft({...draft,text:event.currentTarget.value})} />
        {draftTooLong && <span role="status">{translate("contextRing.checkpointTooLong")}</span>}
        <button type="submit" disabled={!eligible || running || draftTooLong || !draft.text.trim()}>{translate("contextRing.checkpointSave")}</button>
        <button type="button" disabled={running} onClick={() => setDraft(undefined)}>{translate("contextRing.checkpointCancel")}</button>
      </form> : checkpoint && <>
        <small>{formatTokenCount(checkpoint.beforeTokens)} → {formatTokenCount(checkpoint.afterTokens)} tokens</small>
        <pre>{checkpoint.text}</pre>
        <button type="button" disabled={!eligible || running} onClick={() => setDraft({checkpointId:checkpoint.id,text:checkpoint.text})}>{translate("contextRing.checkpointEdit")}</button>
      </>}
    </details>}
    {snapshot && <>
      <ul className="ff-context-usage-menu__rows">{categoryRows(snapshot,metadata)}</ul>
      <EvidenceDeliveryDetails receipt={snapshot.evidenceDelivery}/>
      <div className="ff-context-usage-menu__footnote">{translate("contextRing.footnote")}</div>
    </>}
  </div>;
  const geometry = { cx: DIAMETER / 2, cy: DIAMETER / 2, r: ARC_RADIUS, fill: "none", strokeWidth: LINE_WIDTH };
  return <Popover content={menu} trigger="click" placement="topRight" open={shown} onOpenChange={show} rootClassName="ff-context-usage-popover">
    <button type="button" className={`ff-context-usage-ring is-${level}`} aria-label={tooltip} title={tooltip} onClick={() => show(!shown)}>
      <svg width={DIAMETER} height={DIAMETER} viewBox={`0 0 ${DIAMETER} ${DIAMETER}`} aria-hidden="true">
        <circle className="ff-context-usage-ring__track" {...geometry} />
        {arc > 0 && <circle className="ff-context-usage-ring__progress" {...geometry} strokeLinecap="round"
          strokeDasharray={`${arc * RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`} transform={`rotate(-90 ${DIAMETER / 2} ${DIAMETER / 2})`} />}
      </svg>
    </button>
  </Popover>;
}
