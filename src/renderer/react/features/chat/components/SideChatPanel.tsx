// User-designed sidebar: host-owned private F0 conversation and streaming lifecycle.

import { useContext, useEffect, useState } from "react";
import { InspectorPaneVisible } from "./RightInspector";
import { ArrowUp, MessageSquarePlus, RotateCcw, Square } from "lucide-react";
import { useTranslation } from "../../../i18n";
import { SideSessionSettings } from "./SideSessionSettings";
import { PermissionPanel } from "./InteractionPanel";
import { permissionInteraction } from "../pages/chat-page-normalizers";
import { LiveChildTaskPanel } from "./LiveChildTaskPanel";
import type { SideChatApi, SideTaskIdentity } from "../../../../../shared/side-chat";
import { useSideChat } from "./useSideChat";
import "./SideChatPanel.css";

function sideChatBridge(): SideChatApi | undefined {
  return typeof window === "undefined" ? undefined : (window as Window & { sideChat?: SideChatApi }).sideChat;
}
export interface SideChatPanelProps {
  /** Only the acknowledged Main target may enter the side-chat API. */
  sessionId?: string;
  /** Display-only: a selected main conversation can exist before host acknowledgement. */
  hasMainSession?: boolean;
  mainSessionPending?: boolean;
  workspaceBindingKey?: string;
  task?: SideTaskIdentity;
  onBackToChat?: () => void;
}
export function SideChatPanel(props: SideChatPanelProps) {
  const { workspaceBindingKey } = props;
  // The parent keeps this component keyed to its own conversation/mode. An explicit new
  // binding gets a fresh view; losing its last grant does not silently fall back to a new Chat.
  const [hadBinding, setHadBinding] = useState(Boolean(workspaceBindingKey));
  if (workspaceBindingKey && !hadBinding) setHadBinding(true);
  const withdrawn = hadBinding && !workspaceBindingKey;
  return <SideChatContents key={workspaceBindingKey ?? ""} {...props} withdrawn={withdrawn}
    sessionId={withdrawn ? undefined : props.sessionId}/>;
}
function SideChatContents({ sessionId, hasMainSession = !!sessionId, mainSessionPending = false, task, onBackToChat, workspaceBindingKey, withdrawn }: SideChatPanelProps & {withdrawn:boolean}) {
  const { t } = useTranslation();
  const visible = useContext(InspectorPaneVisible);
  const [draftState, setDraftState] = useState({ sessionId, text: "" });
  const draft = draftState.sessionId === sessionId ? draftState.text : "";
  const setDraft = (text: string) => setDraftState({ sessionId, text });
  const bridge = sideChatBridge();
  const { view, send, cancel, clear, configure, resolveApproval } = useSideChat(sessionId, bridge, workspaceBindingKey);
  useEffect(() => setDraftState({ sessionId, text: "" }), [sessionId]);
  const snapshot = view.snapshot;
  const approval = snapshot?.phase === "running" ? snapshot.pendingApprovals?.find(card=>card.runId===snapshot.runId) : undefined;
  const approvalCard = approval ? permissionInteraction(approval) : undefined;
  const messages = snapshot?.messages ?? [];
  const connected = view.connection === "ready";
  const sending = Boolean(view.pendingIntent || snapshot?.phase === "running");
  const canSend = connected && !!snapshot?.nextIntentId && !sending && !!draft.trim();
  const emptyHint = withdrawn ? "sideChat.unavailable" : !bridge ? "sideChat.backendPending"
    : !hasMainSession ? "sideChat.selectParent"
    : !sessionId ? mainSessionPending ? "sideChat.connecting" : "sideChat.openFailed"
    : view.connection === "connecting" ? "sideChat.connecting"
    : view.connection === "open-failed" ? "sideChat.openFailed"
    : view.connection === "unavailable" ? "sideChat.unavailable"
    : "sideChat.emptyHint";
  const notice = view.connection === "closing" ? t("sideChat.closing")
    : !connected ? null
    : view.notice ? t(view.notice)
    : snapshot?.truncated || snapshot?.safeCode === "SIDE_CHAT_OUTPUT_LIMIT" ? t("sideChat.limitReached")
    : snapshot?.safeCode ? t("sideChat.sendFailed")
    : !sending && snapshot?.phase === "terminal" && !snapshot.nextIntentId ? t("sideChat.limitReached") : null;
  const handleSend = () => {
    if (canSend && send(draft.trim())) setDraft("");
  };

  if (task) return <div className="ff-side-chat" data-side-chat>
    <header className="ff-side-chat__head"><span className="ff-side-chat__title">{t("sideChat.child")}</span>
      {onBackToChat && <button type="button" onClick={onBackToChat}>{t("sideChat.back")}</button>}</header>
    <div className="ff-side-chat__body">{connected && snapshot && bridge && snapshot.phase !== "unavailable"
      ? <LiveChildTaskPanel key={JSON.stringify([snapshot.sideId,snapshot.generation,task.taskId,task.childRunId])} api={bridge}
          request={{sideId:snapshot.sideId,generation:snapshot.generation,...task}} visible={visible}/>
      : <p role="status">{t(emptyHint === "sideChat.emptyHint" ? "sideChat.taskUnavailable" : emptyHint)}</p>}</div>
  </div>;
  return (
    <div className="ff-side-chat" data-side-chat>
      <header className="ff-side-chat__head">
        <span className="ff-side-chat__title">{t("sideChat.tab")}</span>
        <span className="ff-side-chat__sub">{t("sideChat.subtitle")}</span>
        {(messages.length > 0 || connected && snapshot?.phase === "unavailable") && (
          <button
            type="button"
            className="ff-side-chat__clear"
            aria-label={t("sideChat.clear")}
            title={t("sideChat.clear")}
            onClick={() => { setDraft(""); clear(); }}
          >
            <RotateCcw size={13} aria-hidden="true" />
          </button>
        )}
      </header>

      {connected && snapshot?.controls && <SideSessionSettings key={snapshot.sideId + ":" + snapshot.generation} controls={snapshot.controls} configure={configure}/>}
      <div className="ff-side-chat__body">
        {messages.length === 0 ? (
          <div className="ff-side-chat__empty">
            <span className="ff-side-chat__emblem" aria-hidden="true">
              <MessageSquarePlus size={18} strokeWidth={1.75} />
            </span>
            <p className="ff-side-chat__empty-title">{t("sideChat.emptyTitle")}</p>
            <p className="ff-side-chat__empty-hint" role={emptyHint === "sideChat.emptyHint" ? undefined : "status"}>
              {t(emptyHint)}
            </p>
          </div>
        ) : (
          <div className="ff-side-chat__list">
            {messages.map(msg => (
              <div key={msg.id} className={`ff-side-chat__msg is-${msg.role}`}>
                <div className="ff-side-chat__bubble">{msg.text}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {approvalCard?.kind==="permission" && <div data-side-approval>
        <PermissionPanel interaction={approvalCard} disabled={!!view.approvalPending || !!view.stopping}
          onDecision={allowed=>{if(typeof allowed==="boolean") void resolveApproval(approvalCard.id,allowed);}}/>
      </div>}
      {notice && <p className="ff-side-chat__notice" role="status">{notice}</p>}

      <form
        className="ff-side-chat__composer"
        onSubmit={event => { event.preventDefault(); void handleSend(); }}
      >
        <textarea
          rows={2}
          value={draft}
          placeholder={t("sideChat.placeholder")}
          aria-label={t("sideChat.placeholder")}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void handleSend();
            }
          }}
        />
        {sending ? (
          <button type="button" className="ff-side-chat__send" disabled={view.stopping}
            aria-label={t("sideChat.stop")} title={t("sideChat.stop")} onClick={cancel}>
            <Square size={13} fill="currentColor" aria-hidden="true" />
          </button>
        ) : (
          <button type="submit" className="ff-side-chat__send" disabled={!canSend}
            aria-label={t("sideChat.send")} title={t("sideChat.send")}>
            <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
          </button>
        )}
      </form>
    </div>
  );
}
