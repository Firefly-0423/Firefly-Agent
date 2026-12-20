import { useEffect, useState } from "react";
import { Modal } from "antd";
import { useTranslation } from "../../../i18n";
import type { CodeWritePilotRequest, CodeWritePilotStatus } from "../../../../../shared/code-write-pilot";
import type { ChatSessionMeta } from "../../../../../shared/chat-types";
import { chatStore } from "../pages/chat-page-bridge";

type Call = (request: CodeWritePilotRequest) => Promise<CodeWritePilotStatus>;

export function CodeWritePilotControl({ sessionId, call }: { sessionId: string; call: Call }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<CodeWritePilotStatus>({ state: "unavailable" });
  const [choices, setChoices] = useState<ChatSessionMeta[] | null>(null);
  const [other, setOther] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    const update = () => void call({ action: "status", sessionId }).then(result => {
      if (current) setStatus(result);
    }, () => { if (current) setStatus({ state: "unavailable" }); });
    update();
    const unsubscribe = chatStore()?.onChanged?.(update);
    return () => { current = false; unsubscribe?.(); };
  }, [sessionId, call]);
  if (status.state === "unavailable") return null;
  const run = async (request: CodeWritePilotRequest) => {
    setBusy(true);
    try { setStatus(await call(request)); }
    catch { setStatus({ state: "blocked", reason: "unavailable" }); }
    finally { setBusy(false); setChoices(null); setOther(""); }
  };
  const open = async () => {
    setBusy(true);
    try {
      // Refresh this session's status before choosing; another member may have
      // changed or stopped the in-memory pair since the panel was mounted.
      const latest = await call({ action: "status", sessionId });
      setStatus(latest);
      if (latest.state === "on" || latest.state === "blocked") return;
      const sessions = await chatStore()?.list({ mode: "code" }) ?? [];
      setChoices(sessions.filter(item => item.id !== sessionId && !!item.workspaceRoot));
    } catch { setStatus({ state: "blocked", reason: "unavailable" }); }
    finally { setBusy(false); }
  };
  return <>
    {status.state === "on" || (status.state === "blocked" && status.reason === "binding_changed")
      ? <button type="button" disabled={busy} onClick={() => void run({ action: "stop", sessionId })}>
          <span>{t("codeWritePilot.stop")}</span><code>{status.state === "on" ? status.relativeDirectory : t("codeWritePilot.stale")}</code>
        </button>
      : <button type="button" disabled={busy} onClick={() => void open()}><span>{t("codeWritePilot.start")}</span></button>}
    {status.state === "blocked" && <p className="ff-code-git__operation-error" role="status">{t("codeWritePilot." + status.reason)}</p>}
    <Modal open={choices !== null} title={t("codeWritePilot.title")} className="ff-code-git-modal"
      onCancel={() => { setChoices(null); setOther(""); }} onOk={() => {
        if (other) void run({ action: "enable", sessionId, otherSessionId: other });
      }} okButtonProps={{ disabled: !other }} confirmLoading={busy} okText={t("codeWritePilot.pick")}>
      <p>{t("codeWritePilot.description")}</p>
      {choices?.length ? <select aria-label={t("codeWritePilot.title")} value={other} onChange={event => setOther(event.currentTarget.value)}>
        <option value="">{t("codeWritePilot.pickSession")}</option>
        {choices.map(item => <option key={item.id} value={item.id}>{item.title} ({item.workspaceDisplayName ?? item.workspaceRoot})</option>)}
      </select> : <p>{t("codeWritePilot.noOther")}</p>}
    </Modal>
  </>;
}
