// TerminalWorkspacePanel — 图四风格右侧终端工作台（左：终端画布；右：终端会话 + 实时后台任务）。
// 为 Codex 后端留好清晰的 WorkspaceTerminalBridge 接口：接上 window.workspaceTerminal 后即可直通交互式 PowerShell。

import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, PanelRight, SquareTerminal } from "lucide-react";
import { useTranslation } from "../../../i18n";
import type { WorkspaceRunOutput } from "../workspace/workspace-artifacts";
import "./TerminalWorkspacePanel.css";

/** Contract for Codex backend implementation (preload: window.workspaceTerminal). */
export interface WorkspaceTerminalBridge {
  create?: (options: { sessionId?: string; cwd?: string }) => Promise<{ id: string; shell: string; cwd: string }>;
  write?: (terminalId: string, data: string) => Promise<void> | void;
  close?: (terminalId: string) => Promise<void> | void;
  onData?: (listener: (event: { terminalId: string; chunk: string }) => void) => () => void;
}

function terminalBridge(): WorkspaceTerminalBridge | undefined {
  return (window as typeof window & { workspaceTerminal?: WorkspaceTerminalBridge }).workspaceTerminal;
}

export interface TerminalWorkspacePanelProps {
  sessionId?: string;
  workspaceRoot?: string;
  outputs?: readonly WorkspaceRunOutput[];
  onOpenTask?: (output: WorkspaceRunOutput, taskId: string) => void;
}

export function TerminalWorkspacePanel({
  sessionId,
  workspaceRoot,
  outputs = [],
  onOpenTask,
}: TerminalWorkspacePanelProps) {
  const { t } = useTranslation();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const [shellLabel, setShellLabel] = useState("PowerShell");
  const [outputText, setOutputText] = useState("");
  const [inputLine, setInputLine] = useState("");
  const outputRef = useRef<HTMLPreElement>(null);

  const bridge = terminalBridge();
  const connected = Boolean(bridge?.create && bridge?.write);

  useEffect(() => {
    if (!bridge?.create) return;
    let disposed = false;
    let activeId: string | null = null;
    const unsubscribe = bridge.onData?.(({ terminalId: id, chunk }) => {
      if (!disposed && activeId && id === activeId) {
        setOutputText(prev => prev + chunk);
      }
    });
    void bridge.create({ sessionId, cwd: workspaceRoot }).then(info => {
      if (disposed) {
        void bridge.close?.(info.id);
        return;
      }
      activeId = info.id;
      setTerminalId(info.id);
      setShellLabel(info.shell || "PowerShell");
    }).catch(() => {});
    return () => {
      disposed = true;
      unsubscribe?.();
      if (activeId) void bridge.close?.(activeId);
    };
  }, [bridge, sessionId, workspaceRoot]);

  useEffect(() => {
    const node = outputRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [outputText]);

  const tasks = outputs.flatMap(output =>
    output.tasks.map(task => ({
      id: task.invocationId,
      label: task.description || task.nickname,
      status: task.status,
      output,
      taskId: task.taskId,
    })),
  ).reverse();

  const submitCommand = () => {
    const cmd = inputLine.trim();
    if (!cmd || !terminalId || !bridge?.write) return;
    void bridge.write(terminalId, `${cmd}\r\n`);
    setInputLine("");
  };

  return (
    <div className={`ff-terminal-workspace${sidebarOpen ? " has-sidebar" : ""}`} data-terminal-workspace>
      <div className="ff-terminal-workspace__main">
        <header className="ff-terminal-workspace__head">
          <span className="ff-terminal-workspace__shell" title={workspaceRoot ?? shellLabel}>
            {workspaceRoot ? `${shellLabel} · ${workspaceRoot}` : shellLabel}
          </span>
          <button
            type="button"
            className={`ff-terminal-workspace__toggle${sidebarOpen ? " is-active" : ""}`}
            aria-pressed={sidebarOpen}
            aria-label={t("terminalPanel.toggleSidebar")}
            title={t("terminalPanel.toggleSidebar")}
            onClick={() => setSidebarOpen(v => !v)}
          >
            <PanelRight size={14} aria-hidden="true" />
          </button>
        </header>

        <div className="ff-terminal-workspace__canvas">
          {connected ? (
            <>
              <pre ref={outputRef} className="ff-terminal-workspace__output">
                {outputText || `${workspaceRoot ? `PS ${workspaceRoot}> ` : "PS> "}`}
              </pre>
              <form
                className="ff-terminal-workspace__inputbar"
                onSubmit={event => { event.preventDefault(); submitCommand(); }}
              >
                <span className="ff-terminal-workspace__prompt" aria-hidden="true">PS&gt;</span>
                <input
                  type="text"
                  value={inputLine}
                  placeholder={t("terminalPanel.inputPlaceholder")}
                  aria-label={t("terminalPanel.inputPlaceholder")}
                  onChange={event => setInputLine(event.currentTarget.value)}
                />
              </form>
            </>
          ) : (
            <div className="ff-terminal-workspace__standby" role="status">
              <div className="ff-terminal-workspace__prompt-line">
                <span>{workspaceRoot ? `PS ${workspaceRoot}>` : "PS>"}</span>
                <span className="ff-terminal-workspace__cursor" aria-hidden="true" />
              </div>
              <p className="ff-terminal-workspace__hint">{t("terminalPanel.backendPending")}</p>
            </div>
          )}
        </div>
      </div>

      {sidebarOpen && (
        <aside className="ff-terminal-workspace__side" aria-label={t("terminalPanel.sidebarAria")}>
          <section className="ff-terminal-workspace__group">
            <h3>{t("terminalPanel.tab")}</h3>
            <ul className="ff-terminal-workspace__list">
              <li>
                <div className="ff-terminal-workspace__item is-active" title={workspaceRoot ?? shellLabel}>
                  <SquareTerminal size={13} aria-hidden="true" />
                  <span>{shellLabel}</span>
                  <span className={`ff-terminal-workspace__dot${connected ? " is-live" : ""}`} aria-hidden="true" />
                </div>
              </li>
            </ul>
          </section>

          <section className="ff-terminal-workspace__group">
            <h3>{t("terminalPanel.backgroundTasks")}</h3>
            {tasks.length === 0 ? (
              <p className="ff-terminal-workspace__empty">{t("sessionOverview.tasksEmpty")}</p>
            ) : (
              <ul className="ff-terminal-workspace__list">
                {tasks.map(item => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="ff-terminal-workspace__item"
                      disabled={!onOpenTask}
                      title={item.label}
                      onClick={() => onOpenTask?.(item.output, item.taskId)}
                    >
                      {item.status === "running"
                        ? <span className="ff-terminal-workspace__dot is-live" aria-hidden="true" />
                        : item.status === "failed"
                          ? <AlertCircle size={13} className="is-error" aria-hidden="true" />
                          : <CheckCircle2 size={13} className="is-done" aria-hidden="true" />}
                      <span>{item.label}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      )}
    </div>
  );
}
