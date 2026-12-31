import { useEffect, useRef, useState } from "react";
import { Modal } from "antd";
import { Button } from "../../../components/ui/Button";
import { useTranslation } from "../../../i18n";
import { CODE_REVIEW_MAX_FILES, type CodeReviewConfirmResult, type CodeReviewLocalModel,
  type CodeReviewPreview, type CodeReviewPreviewInput, type CodeReviewPreviewResult, type CodeReviewTicket } from "../../../../../shared/code-review-confirmation";
import type { CodeGitFileChange } from "../../../../../shared/code-git-types";

export type CodeLocalReviewApi = {
  listReadOnlyReviewLocalModels?(sessionId: string): Promise<readonly CodeReviewLocalModel[]>;
  previewReadOnlyReview(request: CodeReviewPreviewInput): Promise<CodeReviewPreviewResult>;
  confirmReadOnlyReview(ticket: CodeReviewTicket): Promise<CodeReviewConfirmResult>;
  cancelReadOnlyReview(ticket: CodeReviewTicket): Promise<unknown>;
};


export function CodeLocalReviewControl({ api, files, sessionId }: {
  api: CodeLocalReviewApi; files: readonly CodeGitFileChange[]; sessionId: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [localModels, setLocalModels] = useState<readonly CodeReviewLocalModel[]>([]);
  const [choice, setChoice] = useState("");
  const [preview, setPreview] = useState<CodeReviewPreview>();
  const [outcome, setOutcome] = useState<CodeReviewConfirmResult>();
  const [busy, setBusy] = useState(false);
  const active = useRef<{ ticket?: CodeReviewTicket; busy: boolean }>({ busy: false });
  function retire() {
    const { ticket } = active.current;
    active.current = { busy: false };
    if (ticket) void api.cancelReadOnlyReview(ticket).catch(() => undefined);
  }
  useEffect(() => retire, [api, sessionId]);

  const eligible = files.filter(file => file.staged);
  function openReview() {
    const current = active.current;
    setOpen(true);
    if (api.listReadOnlyReviewLocalModels) void api.listReadOnlyReviewLocalModels(sessionId).then(
      models => {
        if (active.current !== current || !Array.isArray(models) || current.busy || current.ticket) return;
        setLocalModels(models);
        setChoice(models.find(model => model.preferred)?.profileId ?? "");
      },
      () => { if (active.current === current) setLocalModels([]); },
    );
  }
  const selectedPaths = selected.filter(name => eligible.some(file => file.path === name));
  function close() {
    retire();
    setOpen(false);
    setPreview(undefined);
    setOutcome(undefined);
    setSelected([]);
    setLocalModels([]);
    setChoice("");
    setBusy(false);
  }
  async function perform(confirmed: boolean) {
    const current = active.current;
    if (current.busy || (confirmed ? !current.ticket : selectedPaths.length === 0)) return;
    current.busy = true;
    setBusy(true);
    setOutcome(undefined);
    try {
      if (confirmed && current.ticket) {
        const answer = await api.confirmReadOnlyReview(current.ticket);
        if (active.current !== current) return;
        current.ticket = undefined;
        setPreview(undefined);
        setOutcome(answer);
        return;
      }
      const answer = await api.previewReadOnlyReview({ sessionId, view: "staged", paths: selectedPaths,
        ...(choice ? { localModelProfileId: choice } : {}) });
      if (answer.status === "preview") {
        const ticket = { sessionId, previewId: answer.previewId };
        const chosen = localModels.find(model => model.profileId === choice);
        const pinned = answer.destination;
        const expected = !choice ? pinned.provider === "local-rules" : !!chosen && pinned.provider === "local-model" &&
          pinned.profileId === chosen.profileId && pinned.modelId === chosen.modelId && pinned.url === chosen.url;
        if (!expected || active.current !== current) {
          void api.cancelReadOnlyReview(ticket).catch(() => undefined);
          if (active.current === current) setOutcome({ status: "unavailable" });
          return;
        }
        current.ticket = ticket;
        setPreview(answer);
      } else if (active.current === current) setOutcome(answer);
    } catch {
      if (active.current === current) {
        if (current.ticket) void api.cancelReadOnlyReview(current.ticket).catch(() => undefined);
        current.ticket = undefined;
        setPreview(undefined);
        setOutcome({ status: "failed" });
      }
    } finally {
      if (active.current === current) {
        current.busy = false;
        setBusy(false);
      }
    }
  }

  const subject = t("codeLocalReview.title");
  return <>
    <button type="button" disabled={!eligible.length} onClick={openReview}>
      <span>{subject}</span><b>›</b>
    </button>
    <Modal open={open} title={subject} footer={null} onCancel={close} className="ff-code-git-modal">
      <p>{t(choice ? "codeLocalReview.modelScope" : "codeLocalReview.scope")}</p>
      {!preview && outcome?.status !== "reviewed" && <>
        {localModels.length > 0 && <label>{t("codeLocalReview.modelChoice")}{" "}
          <select aria-label={t("codeLocalReview.modelChoice")} disabled={busy} value={choice}
            onChange={event => setChoice(event.currentTarget.value)}>
            <option value="">{t("codeLocalReview.rulesOption")}</option>
            {localModels.map(model => <option key={model.profileId} value={model.profileId}>
              {model.label} ({model.modelId})
            </option>)}
          </select>
        </label>}
        <ul>{eligible.map(file => <li key={file.path}>
          <label><input type="checkbox" checked={selectedPaths.includes(file.path)}
            disabled={busy || selectedPaths.length >= CODE_REVIEW_MAX_FILES && !selectedPaths.includes(file.path)}
            onChange={event => setSelected(event.currentTarget.checked
              ? [...selectedPaths, file.path] : selectedPaths.filter(name => name !== file.path))} />
            <code>{file.path}</code>
          </label>
        </li>)}</ul>
        <Button variant="primary" disabled={!selectedPaths.length || busy} onClick={() => void perform(false)}>{t("codeLocalReview.preview")}</Button>
      </>}
      {preview && <>
        <p>{t("codeLocalReview.base")} <code>{preview.scope.baseRevision}</code></p>
        {preview.destination.provider === "local-model" && <>
          <p>{t("codeLocalReview.localDestination")} <strong>{preview.destination.modelId}</strong>{" "}
            <code>{preview.destination.url}</code></p><p>{t("codeLocalReview.localDisclosure")}</p>
        </>}
        <ul>
          {preview.coverage.included.map(item => <li key={item.path}><code>{item.path}</code>
            {" "}{item.hunks.map(h => h.newLines > 1 ? h.newStart + "–" + (h.newStart + h.newLines - 1) : h.newStart).join(", ")}</li>)}
          {preview.coverage.omitted.map(item => <li key={item.path}><code>{item.path}</code>{" "}{t("codeLocalReview." + item.reason)}</li>)}
        </ul>
        <Button variant="primary" disabled={busy} onClick={() => void perform(true)}>{t("codeLocalReview.confirm")}</Button>
      </>}
      {outcome?.status === "reviewed" ? <div role="status">
        {outcome.coverage.partial && <p>{t("codeLocalReview.partial")}</p>}
        {outcome.findings.length === 0 ? <p>{t(choice ? "codeLocalReview.noModelFindings" : "codeLocalReview.noFindings")}</p> :
          <ul>{outcome.findings.map(item => <li key={item.path + ":" + item.line}>
            <code>{item.path}:{item.line}</code>{" "}{item.note}
          </li>)}</ul>}
      </div> : outcome && <p role="status">{t("codeLocalReview.errors." + outcome.status)}</p>}
      <Button onClick={close}>{t("codeLocalReview.close")}</Button>
    </Modal>
  </>;
}
