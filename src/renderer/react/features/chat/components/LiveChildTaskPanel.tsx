import { useCallback, useEffect, useRef, useState } from "react";
import type { SideChatApi, SideChatKey, SideTaskIdentity } from "../../../../../shared/side-chat";
import type { LiveTaskView, SideControlPatch } from "../../../../../shared/side-session-controls";
import { useTranslation } from "../../../i18n";
import { SideSessionSettings } from "./SideSessionSettings";

const names: Record<LiveTaskView["status"], string> = {
  running:"taskDelegation.statusRunning", completed:"taskDelegation.statusCompleted",
  failed:"taskDelegation.statusFailed", cancelled:"taskDelegation.statusCancelled", interrupted:"sideChat.interrupted",
};
/** Mount keyed on the exact lease & child invocation. Only the host decides if that task is still live. */
export function LiveChildTaskPanel({ api, request, visible }: {
  api: SideChatApi; request: SideChatKey & SideTaskIdentity; visible: boolean;
}) {
  const { t } = useTranslation();
  const { sideId, generation, taskId, childRunId } = request;
  const [task, setTask] = useState<LiveTaskView>();
  const [unavailable, setUnavailable] = useState(false);
  const sequence = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(false);
  const read = useCallback(async function load(patch?: SideControlPatch): Promise<void> {
    if (!alive.current) return;
    clearTimeout(timer.current);
    const ticket = ++sequence.current;
    const key = {sideId,generation,taskId,childRunId};
    try {
      const reply = patch ? await api.configureTask({...key,...patch}) : await api.taskStatus(key);
      if (!alive.current || ticket !== sequence.current) return;
      if (reply.taskId !== taskId || reply.childRunId !== childRunId) throw Error("TASK_UNAVAILABLE");
      setTask(reply); setUnavailable(false);
      if (reply.status === "running") timer.current = setTimeout(() => { void load(); }, 1200);
    } catch {
      if (!alive.current || ticket !== sequence.current) return;
      setTask(undefined); setUnavailable(true); // no replay of a denied edit; no stale or historical fallback
      if (patch) throw Error("TASK_UPDATE_FAILED");
    }
  }, [api,sideId,generation,taskId,childRunId]);
  useEffect(() => {
    alive.current = visible; setTask(undefined); setUnavailable(false);
    if (visible) void read();
    return () => { alive.current=false; ++sequence.current; clearTimeout(timer.current); };
  }, [read,visible]);
  if (!visible) return null;
  if (!task) return <div role="status">{t(unavailable ? "sideChat.taskUnavailable" : "sideChat.connecting")}
    {unavailable && <button type="button" onClick={()=>void read()}>{t("sideChat.refresh")}</button>}</div>;
  const {progress} = task;
  return <section data-live-task aria-label={t("sideChat.child")}>
    <h3>{task.description}</h3><p>{task.agentId} · {t(names[task.status])}</p>
    {progress.stage && <p data-task-stage>{t({model:"sideChat.waitingModel",tools:"sideChat.executing",done:"sideChat.finished"}[progress.stage])}
      {progress.stage === "tools" && !!progress.activeTools?.length && ": " + progress.activeTools.join(", ")}</p>}
    <dl className="ff-side-chat__progress">
      <dt>{t("sideChat.rounds")}</dt><dd data-task-rounds>{progress.rounds}</dd>
      <dt>{t("sideChat.tools")}</dt><dd>{progress.tools}</dd>
      <dt>{t("sideChat.todos")}</dt><dd>{progress.completedTodos} / {progress.totalTodos}</dd>
    </dl>
    <SideSessionSettings controls={task.controls} configure={task.status === "running" ? patch=>read(patch) : undefined}/>
  </section>;
}
