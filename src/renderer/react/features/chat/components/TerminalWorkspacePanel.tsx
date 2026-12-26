import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, PanelRight, SquareTerminal } from "lucide-react";
import { useTranslation } from "../../../i18n";
import type { WorkspaceRunOutput } from "../workspace/workspace-artifacts";
import { chatStore } from "../pages/chat-page-bridge";
import type { TerminalError, TerminalJobsResult, TerminalJobItem, WorkspaceTerminalAPI } from "../../../../../shared/user-terminal-types";
import { createTerminalPanelController,type TerminalPanelView } from "./terminal-panel-controller";
import { createXtermSurface,measureTerminalViewport } from "./terminal-xterm-surface";
import "./TerminalWorkspacePanel.css";

function terminalBridge(): WorkspaceTerminalAPI | undefined {
  const bridge=(window as typeof window & {workspaceTerminal?:WorkspaceTerminalAPI}).workspaceTerminal;
  if (!bridge || typeof bridge.open!=="function" || typeof bridge.close!=="function" || typeof bridge.onChanged!=="function"
    || typeof bridge.read!=="function" || typeof bridge.write!=="function" || typeof bridge.resize!=="function") return undefined;
  return bridge;
}
export interface TerminalWorkspacePanelProps {
  sessionId?: string;
  workspaceRoot?: string;
  mode?: "work" | "code";
  /** One-use request from the explicit terminal tool selection, not from a restored pane. */
  claimOpen?: () => boolean;
  /** Old shell layout inputs are intentionally ignored; jobs have real host receipts. */
  outputs?: readonly WorkspaceRunOutput[];
  onOpenTask?: (output:WorkspaceRunOutput,taskId:string)=>void;
}
const initialView:TerminalPanelView={phase:"idle",canStart:true,outputLost:false};
const unavailableJobs:TerminalJobsResult={available:false,jobs:[]};
const jobPhaseKey=(job:TerminalJobItem)=>({
  running:"terminalPanel.jobRunning",stopping:"terminalPanel.jobStopping",settled:"terminalPanel.jobSettled",unknown:"terminalPanel.jobUnknown",
})[job.phase];
const errorKey=(error:TerminalError)=>error==="queue_limit"?"terminalPanel.queueLimit"
  : error==="busy"?"terminalPanel.busy"
  : error==="cleanup_unknown"?"terminalPanel.failed"
  : error==="unauthorized" || error==="permission_required" || error==="not_foreground"?"terminalPanel.denied"
  : "terminalPanel.unavailable";

/** Preserve the user's original terminal canvas/sidebar layout. Everything in
 * the emulator comes from the actual host terminal, never a synthetic prompt. */
export function TerminalWorkspacePanel({sessionId,workspaceRoot,mode,claimOpen}:TerminalWorkspacePanelProps) {
  const {t}=useTranslation();
  const [sidebarOpen,setSidebarOpen]=useState(true);
  const [view,setView]=useState<TerminalPanelView>(initialView);
  const [error,setError]=useState<TerminalError>();
  const [jobs,setJobs]=useState<TerminalJobsResult>(unavailableJobs);
  const [stoppingJob,setStoppingJob]=useState<string>();
  const viewport=useRef<HTMLDivElement>(null);
  const controller=useRef<ReturnType<typeof createTerminalPanelController> | undefined>(undefined);
  const jobActions=useRef<{stop(jobToken:string):void;refresh():void}|undefined>(undefined);
  const bridge=terminalBridge();
  const scoped=Boolean(sessionId && workspaceRoot && (mode==="work"||mode==="code"));
  // Presentation only. A path/session prop is not a host permission grant.
  const standbyHint=!bridge?"terminalPanel.backendPending"
    : mode!=="work"&&mode!=="code"?"terminalPanel.workCodeRequired"
    : !sessionId?"terminalPanel.sessionWorkspaceRequired"
    : !workspaceRoot?"terminalPanel.workspaceRequired"
    : undefined;

  useEffect(()=>{
    setView(initialView);setError(undefined);
    if(!bridge||!scoped||!sessionId||!viewport.current)return;
    const host=viewport.current;
    let owner:ReturnType<typeof createTerminalPanelController>;
    owner=createTerminalPanelController(bridge,{
      createToken:()=>crypto.randomUUID(),
      createSurface:size=>createXtermSurface(host,size,bytes=>owner.write(bytes),()=>setError("queue_limit")),
      changed:setView,notifyError:setError,
    });
    controller.current=owner;
    let frame=0;
    function measure() {
      const size=measureTerminalViewport(host);
      if(size)owner.resize(size);
    }
    const observer=typeof ResizeObserver==="undefined"?undefined:new ResizeObserver(()=>{
      if(frame)return;
      frame=requestAnimationFrame(()=>{frame=0;measure();});
    });
    observer?.observe(host);
    return ()=>{
      if(frame)cancelAnimationFrame(frame);
      observer?.disconnect();
      if(controller.current===owner)controller.current=undefined;
      owner.dispose();
    };
  },[bridge,scoped,sessionId,workspaceRoot,mode]);

  useEffect(()=>{
    if(!claimOpen)return;
    const owner=controller.current;
    let current=true;
    // Discard a StrictMode setup/cleanup replay before consuming the one-use click.
    queueMicrotask(()=>{
      if(!current||!claimOpen())return;
      const host=viewport.current;
      if(!owner||owner!==controller.current||!host||!sessionId||!scoped)return;
      setError(undefined);
      void owner.start(sessionId,measureTerminalViewport(host)??{cols:80,rows:24});
    });
    return()=>{current=false;};
  },[claimOpen,bridge,scoped,sessionId,workspaceRoot,mode]);

  useEffect(()=>{
    setJobs(unavailableJobs);setStoppingJob(undefined);
    if(!bridge||!sessionId||!scoped||typeof bridge.listJobs!=="function"||typeof bridge.stopJob!=="function")return;
    let ended=false,reading=false,wanted=false,stopping=false,epoch=0;
    const session=sessionId;
    async function refresh(){
      if(ended)return;
      if(reading){wanted=true;return;}
      reading=true;
      const generation=epoch;
      try{
        const reply=await bridge!.listJobs({sessionId:session});
        if(!ended&&generation===epoch)setJobs(reply.ok?reply.value:unavailableJobs);
      }catch{if(!ended&&generation===epoch)setJobs(unavailableJobs);}
      finally{reading=false;if(wanted&&!ended){wanted=false;void refresh();}}
    }
    function invalidate(){
      if(ended)return;
      epoch++;setJobs(unavailableJobs);void refresh();
    }
    const action={refresh:invalidate,stop(jobToken:string){
      if(ended||stopping)return;
      stopping=true;setStoppingJob(jobToken);
      void (async()=>{
        try{
          const reply=await bridge!.stopJob({sessionId:session,jobToken});
          if(!ended&&!reply.ok){setJobs(unavailableJobs);setError(reply.code);}
        }catch{if(!ended)setJobs(unavailableJobs);}
        finally{if(!ended){setStoppingJob(undefined);stopping=false;invalidate();}}
      })();
    }};
    jobActions.current=action;
    void refresh();
    const unsubscribe=chatStore()?.onChanged?.(invalidate);
    return()=>{ended=true;unsubscribe?.();if(jobActions.current===action)jobActions.current=undefined;};
  },[bridge,scoped,sessionId,workspaceRoot,mode]);

  const start=()=>{
    const host=viewport.current;
    if(!host||!sessionId||!controller.current||!view.canStart)return;
    setError(undefined);
    void controller.current.start(sessionId,measureTerminalViewport(host)??{cols:80,rows:24});
  };
  return (
    <div className={`ff-terminal-workspace${sidebarOpen?" has-sidebar":""}`} data-terminal-workspace>
      <div className="ff-terminal-workspace__main">
        <header className="ff-terminal-workspace__head">
          <span className="ff-terminal-workspace__shell" title={workspaceRoot??"PowerShell"}>
            {workspaceRoot?`PowerShell · ${workspaceRoot}`:"PowerShell"}
          </span>
          <button type="button" className={`ff-terminal-workspace__toggle${sidebarOpen?" is-active":""}`} aria-pressed={sidebarOpen}
            aria-label={t("terminalPanel.toggleSidebar")} title={t("terminalPanel.toggleSidebar")} onClick={()=>setSidebarOpen(v=>!v)}>
            <PanelRight size={14} aria-hidden="true"/>
          </button>
        </header>
        <div className="ff-terminal-workspace__canvas">
          {view.phase!=="running" && <div className="ff-terminal-workspace__standby" role="status">
            {standbyHint&&<p className="ff-terminal-workspace__hint">{t(standbyHint)}</p>}
            {view.canStart ? (!claimOpen||error||view.phase==="closed")&&<button type="button" className="ff-terminal-workspace__action is-start" disabled={!bridge||!scoped}
              onClick={start}>{t("terminalPanel.start")}</button> : <span className="ff-terminal-workspace__hint">{t(`terminalPanel.${view.phase}`)}</span>}
          </div>}
          {error&&<p className="ff-terminal-workspace__notice" role="status">{t(errorKey(error))}</p>}
          {view.outputLost&&<p className="ff-terminal-workspace__notice" role="status">{t("terminalPanel.outputLost")}</p>}
          <div ref={viewport} className="ff-terminal-workspace__viewport" aria-label={t("terminalPanel.tab")}/>
        </div>
      </div>
      <aside
        className="ff-terminal-workspace__side"
        data-open={sidebarOpen ? "true" : "false"}
        aria-hidden={!sidebarOpen}
        aria-label={t("terminalPanel.sidebarAria")}
      >
        <div className="ff-terminal-workspace__side-inner">
          <section className="ff-terminal-workspace__group">
            <h3>{t("terminalPanel.tab")}</h3>
            <ul className="ff-terminal-workspace__list"><li>
              <div className={`ff-terminal-workspace__item${view.phase==="running"?" is-active":""}`}>
                <SquareTerminal size={13} aria-hidden="true"/><span>PowerShell</span>
                <span className={`ff-terminal-workspace__dot${view.phase==="running"?" is-live":""}`} aria-hidden="true"/>
              </div>
            </li></ul>
          </section>
          <section className="ff-terminal-workspace__group">
            <div className="ff-terminal-workspace__jobs-head">
              <h3>{t("terminalPanel.backgroundTasks")}</h3>
              <button type="button" className="ff-terminal-workspace__action" tabIndex={sidebarOpen ? 0 : -1} disabled={!bridge||!scoped||!sidebarOpen} onClick={()=>jobActions.current?.refresh()}>{t("terminalPanel.refreshJobs")}</button>
            </div>
            {!jobs.available?<p className="ff-terminal-workspace__empty">{t("terminalPanel.jobsUnavailable")}</p>
              : !jobs.jobs.length?<p className="ff-terminal-workspace__empty">{t("sessionOverview.tasksEmpty")}</p>
                :<ul className="ff-terminal-workspace__list">{jobs.jobs.map(job=><li key={job.jobToken} className="ff-terminal-workspace__job">
                  <div className="ff-terminal-workspace__item">
                    {job.phase==="settled"&&job.status==="exited"?<CheckCircle2 size={13} aria-hidden="true"/>
                      :job.phase==="unknown"||job.status==="failed"?<AlertCircle size={13} className="is-error" aria-hidden="true"/>
                        :<SquareTerminal size={13} aria-hidden="true"/>}
                    <span>{job.shell==="powershell"?"PowerShell":job.shell} · {t(jobPhaseKey(job))}</span>
                  </div>
                  {job.phase==="running"&&<button type="button" className="ff-terminal-workspace__action" tabIndex={sidebarOpen ? 0 : -1} aria-label={t("terminalPanel.stopJob")}
                    disabled={!!stoppingJob||!sidebarOpen} onClick={()=>jobActions.current?.stop(job.jobToken)}>{t("terminalPanel.stopJob")}</button>}
                </li>)}</ul>}
            {jobs.truncated&&<p className="ff-terminal-workspace__empty">{t("terminalPanel.jobsTruncated")}</p>}
          </section>
        </div>
      </aside>
    </div>
  );
}
