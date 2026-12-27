// User-designed sidebar: host-owned private F0 conversation and streaming lifecycle.

import { useEffect, useState } from "react";
import { ArrowUp, MessageSquarePlus, RotateCcw, Square } from "lucide-react";
import { useTranslation } from "../../../i18n";
import type { SideChatApi } from "../../../../../shared/side-chat";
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
}
export function SideChatPanel({ sessionId, hasMainSession = !!sessionId, mainSessionPending = false }: SideChatPanelProps) {
  const { t } = useTranslation();
  const [draftState, setDraftState] = useState({ sessionId, text: "" });
  const draft = draftState.sessionId === sessionId ? draftState.text : "";
  const setDraft = (text: string) => setDraftState({ sessionId, text });
  const bridge = sideChatBridge();
  const { view, send, cancel, clear } = useSideChat(sessionId, bridge);
  useEffect(() => setDraftState({ sessionId, text: "" }), [sessionId]);
  const snapshot = view.snapshot;
  const messages = snapshot?.messages ?? [];
  const connected = view.connection === "ready";
  const sending = Boolean(view.pendingIntent || snapshot?.phase === "running");
  const canSend = connected && !!snapshot?.nextIntentId && !sending && !!draft.trim();
  const emptyHint = !bridge ? "sideChat.backendPending"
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
