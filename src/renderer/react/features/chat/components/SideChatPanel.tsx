// SideChatPanel — 右侧「侧边聊天」面板前端壳体。
// 为 Codex 后端留好清晰的 SideChatBridge 接口：接上 window.sideChat 后即可独立进行支线问答而不污染主任务上下文。

import { useState } from "react";
import { ArrowUp, MessageSquarePlus, RotateCcw } from "lucide-react";
import { useTranslation } from "../../../i18n";
import "./SideChatPanel.css";

export interface SideChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

/** Contract for Codex backend implementation (preload: window.sideChat). */
export interface SideChatBridge {
  send?: (input: { parentSessionId?: string; prompt: string; history: readonly SideChatMessage[] }) => Promise<{ reply: string }>;
}

function sideChatBridge(): SideChatBridge | undefined {
  return (window as typeof window & { sideChat?: SideChatBridge }).sideChat;
}

export interface SideChatPanelProps {
  sessionId?: string;
}

export function SideChatPanel({ sessionId }: SideChatPanelProps) {
  const { t } = useTranslation();
  const [messages, setMessages] = useState<SideChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const bridge = sideChatBridge();
  const connected = Boolean(bridge?.send);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    if (!bridge?.send) {
      setNotice(t("sideChat.backendPending"));
      return;
    }
    const userMsg: SideChatMessage = { id: `u-${Date.now()}`, role: "user", content: text };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    setDraft("");
    setNotice(null);
    setSending(true);
    try {
      const result = await bridge.send({ parentSessionId: sessionId, prompt: text, history: nextHistory });
      setMessages(curr => [...curr, { id: `a-${Date.now()}`, role: "assistant", content: result.reply }]);
    } catch {
      setNotice(t("sideChat.sendFailed"));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="ff-side-chat" data-side-chat>
      <header className="ff-side-chat__head">
        <span className="ff-side-chat__title">{t("sideChat.tab")}</span>
        <span className="ff-side-chat__sub">{t("sideChat.subtitle")}</span>
        {messages.length > 0 && (
          <button
            type="button"
            className="ff-side-chat__clear"
            aria-label={t("sideChat.clear")}
            title={t("sideChat.clear")}
            onClick={() => { setMessages([]); setNotice(null); }}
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
            <p className="ff-side-chat__empty-hint">
              {connected ? t("sideChat.emptyHint") : t("sideChat.backendPending")}
            </p>
          </div>
        ) : (
          <div className="ff-side-chat__list">
            {messages.map(msg => (
              <div key={msg.id} className={`ff-side-chat__msg is-${msg.role}`}>
                <div className="ff-side-chat__bubble">{msg.content}</div>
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
        <button
          type="submit"
          className="ff-side-chat__send"
          disabled={!draft.trim() || sending}
          aria-label={t("sideChat.send")}
          title={t("sideChat.send")}
        >
          <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
        </button>
      </form>
    </div>
  );
}
