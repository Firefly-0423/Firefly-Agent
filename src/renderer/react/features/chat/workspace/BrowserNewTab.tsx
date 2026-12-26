import { createContext, useContext, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, FileDiff, Globe, Terminal } from "lucide-react";
import { useTranslation } from "../../../i18n";
import "./BrowserNewTab.css";

/** A workspace entry point offered on the new-tab hub. Only real inspector tools are listed; nothing is a placeholder. */
export interface BrowserNewTabTool {
  id: string;
  label: string;
  icon: ReactNode;
  active?: boolean;
  onSelect(): void;
}

export interface BrowserNewTabTaskItem {
  id: string;
  label: string;
  meta?: string;
  status: "running" | "completed" | "failed" | "cancelled";
  onSelect?: () => void;
}

export interface BrowserNewTabRunItem {
  id: string;
  label: string;
  meta?: string;
  onSelect?: () => void;
}

export interface BrowserNewTabChangeItem {
  id: string;
  name: string;
  path: string;
  insertions: number;
  deletions: number;
  onSelect?: () => void;
}

export interface BrowserNewTabActivity {
  tasks?: readonly BrowserNewTabTaskItem[];
  runs?: readonly BrowserNewTabRunItem[];
  changes?: readonly BrowserNewTabChangeItem[];
  onViewAllTasks?: () => void;
}

/** Provided by the inspector that hosts the browser, so the page needs no prop chain through the tab components. */
export const BrowserNewTabToolsContext = createContext<readonly BrowserNewTabTool[]>([]);
export const BrowserNewTabActivityContext = createContext<BrowserNewTabActivity>({});

const MAX_RECENT = 8;
const MAX_PREVIEW_ROWS = 4;
const recentHosts = new Map<string, string>();
/** Window-lifetime memory only: never written to disk, cleared when the window's renderer reloads. */
export function rememberVisitedSite(committedUrl: string): void {
  try {
    const url = new URL(committedUrl);
    if (url.protocol !== "https:") return;
    recentHosts.delete(url.hostname);
    recentHosts.set(url.hostname, `${url.origin}/`);
    while (recentHosts.size > MAX_RECENT) recentHosts.delete(recentHosts.keys().next().value as string);
  } catch { /* an unparseable address is simply not remembered */ }
}
export function recentSites(): { title: string; url: string }[] {
  return [...recentHosts.entries()].reverse().map(([title, url]) => ({ title, url }));
}
export function clearRecentSites(): void { recentHosts.clear(); }

function TaskStatusIcon({ status }: { status: BrowserNewTabTaskItem["status"] }) {
  if (status === "running") return <span className="ff-browser-newtab__pulse" aria-hidden="true" />;
  if (status === "failed") return <AlertCircle size={14} className="ff-browser-newtab__row-icon is-error" aria-hidden="true" />;
  return <CheckCircle2 size={14} className="ff-browser-newtab__row-icon is-done" aria-hidden="true" />;
}

/** Shown in place of a page: a calm workspace hub ("打开" cards + live session activity + recent sites). */
export function BrowserNewTab({ onOpen, available = true }: { onOpen(url: string): void; available?: boolean }) {
  const { t } = useTranslation();
  const recent = recentSites();
  const tools = useContext(BrowserNewTabToolsContext);
  const activity = useContext(BrowserNewTabActivityContext);
  const tasks = activity.tasks ?? [];
  const changes = activity.changes ?? [];
  const runs = activity.runs ?? [];

  return <div className="ff-browser-newtab" data-browser-newtab data-disabled={!available || undefined}>
    <div className="ff-browser-newtab__inner">
      {tools.length > 0 && <section className="ff-browser-newtab__section ff-browser-newtab__section--open" aria-label={t("browserWorkspace.newTabOpen")}>
        <div className="ff-browser-newtab__head">
          <h3>{t("browserWorkspace.newTabOpen")}</h3>
        </div>
        <ul className="ff-browser-newtab__tools">{tools.map(tool => <li key={tool.id}>
          <button type="button" className="ff-browser-newtab__tool" data-browser-tool={tool.id} data-active={tool.active || undefined} onClick={tool.onSelect}>
            <span className="ff-browser-newtab__tool-top">
              <span className="ff-browser-newtab__tool-icon" aria-hidden="true">{tool.icon}</span>
              {tool.active && <span className="ff-browser-newtab__tool-dot" aria-hidden="true" />}
            </span>
            <span className="ff-browser-newtab__tool-label">{tool.label}</span>
          </button>
        </li>)}</ul>
      </section>}

      {tasks.length > 0 && <section className="ff-browser-newtab__section ff-browser-newtab__section--list" aria-label={t("browserWorkspace.newTabSubagents")}>
        <div className="ff-browser-newtab__head">
          <h3>{t("browserWorkspace.newTabSubagents")}</h3>
          <span className="ff-browser-newtab__count">{tasks.length}</span>
        </div>
        <ul className="ff-browser-newtab__list">
          {tasks.slice(0, MAX_PREVIEW_ROWS).map(item => <li key={item.id}>
            <button type="button" className="ff-browser-newtab__list-row" disabled={!item.onSelect} onClick={item.onSelect} title={item.label}>
              <TaskStatusIcon status={item.status} />
              <span className="ff-browser-newtab__list-label">{item.label}</span>
              {item.meta && <span className="ff-browser-newtab__list-meta">{item.meta}</span>}
            </button>
          </li>)}
        </ul>
        {tasks.length > MAX_PREVIEW_ROWS && activity.onViewAllTasks && (
          <button type="button" className="ff-browser-newtab__more" onClick={activity.onViewAllTasks}>
            {t("browserWorkspace.newTabViewAll")}
          </button>
        )}
      </section>}

      {changes.length > 0 && <section className="ff-browser-newtab__section ff-browser-newtab__section--list" aria-label={t("browserWorkspace.newTabChanges")}>
        <div className="ff-browser-newtab__head">
          <h3>{t("browserWorkspace.newTabChanges")}</h3>
          <span className="ff-browser-newtab__count">{changes.length}</span>
        </div>
        <ul className="ff-browser-newtab__list">
          {changes.slice(0, MAX_PREVIEW_ROWS).map(item => <li key={item.id}>
            <button type="button" className="ff-browser-newtab__list-row" disabled={!item.onSelect} onClick={item.onSelect} title={item.path}>
              <FileDiff size={14} className="ff-browser-newtab__row-icon" aria-hidden="true" />
              <span className="ff-browser-newtab__list-label">{item.name}</span>
              <span className="ff-browser-newtab__diffstat">
                <span className="is-add">+{item.insertions}</span>{" "}
                <span className="is-del">−{item.deletions}</span>
              </span>
            </button>
          </li>)}
        </ul>
      </section>}

      {runs.length > 0 && <section className="ff-browser-newtab__section ff-browser-newtab__section--list" aria-label={t("browserWorkspace.newTabRuns")}>
        <div className="ff-browser-newtab__head">
          <h3>{t("browserWorkspace.newTabRuns")}</h3>
          <span className="ff-browser-newtab__count">{runs.length}</span>
        </div>
        <ul className="ff-browser-newtab__list">
          {runs.slice(0, MAX_PREVIEW_ROWS).map(item => <li key={item.id}>
            <button type="button" className="ff-browser-newtab__list-row" disabled={!item.onSelect} onClick={item.onSelect} title={item.label}>
              <Terminal size={14} className="ff-browser-newtab__row-icon" aria-hidden="true" />
              <span className="ff-browser-newtab__list-label">{item.label}</span>
              {item.meta && <span className="ff-browser-newtab__list-meta">{item.meta}</span>}
            </button>
          </li>)}
        </ul>
        {runs.length > MAX_PREVIEW_ROWS && activity.onViewAllTasks && (
          <button type="button" className="ff-browser-newtab__more" onClick={activity.onViewAllTasks}>
            {t("browserWorkspace.newTabViewAll")}
          </button>
        )}
      </section>}

      {recent.length > 0 && <section className="ff-browser-newtab__section ff-browser-newtab__section--list" aria-label={t("browserWorkspace.newTabRecent")}>
        <div className="ff-browser-newtab__head">
          <h3>{t("browserWorkspace.newTabRecent")}</h3>
          <span className="ff-browser-newtab__count">{recent.length}</span>
        </div>
        <ul className="ff-browser-newtab__list">
          {recent.map(site => <li key={site.url}>
            <button type="button" className="ff-browser-newtab__list-row" data-browser-site={site.url} title={site.url} onClick={() => onOpen(site.url)}>
              <Globe size={14} className="ff-browser-newtab__row-icon" aria-hidden="true" />
              <span className="ff-browser-newtab__list-label">{site.title}</span>
            </button>
          </li>)}
        </ul>
      </section>}
    </div>
  </div>;
}
