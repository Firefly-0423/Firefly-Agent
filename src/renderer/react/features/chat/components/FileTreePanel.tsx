// 右侧面板里的会话工作区文件工作台（图三双栏：左侧文档/代码/Diff 预览，右侧筛选文件 + 已更改的文件 + 所有文件目录树）。
//
// 文件树用 antd 的 Tree.DirectoryTree：首次只拉根目录，展开某个目录时才拉该层；点击目录名即可展开。
// 语法高亮用 shiki 单例 + github-light 主题，按扩展名选语言。先显示纯文本，再渐进上色；
// 高亮失败或语言不支持时保持纯文本，不影响阅读。

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Tree } from "antd";
import type { DataNode, EventDataNode } from "antd/es/tree";
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, FileDiff, FileText, Folder, FolderOpen, PanelRight, RefreshCw, Search, X } from "lucide-react";
import { createHighlighter, type BundledLanguage, type Highlighter, type ThemedToken } from "shiki";
import type { ToolFileChange } from "../../../../../shared/chat-types";
import { useTranslation } from "../../../i18n";
import { uiColorContrast, uiColorTokens } from "../../../../../shared/ui-colors";
import type { WorkspaceFileEntry, WorkspaceFileErrorCode, WorkspacePreviewPageRequest, WorkspaceReadResult } from "../../../../../shared/workspace-files-types";
import { WorkspaceChangeDiff } from "../workspace/WorkspaceRunResults";
import { MarkdownContent } from "./ChatMessageList";
import { releaseFocusedDescendant } from "./focus-handoff";
import { vscodeIconForFile } from "./vscodeFileIcon";
import { WorkspaceTextEditor, workspaceEditorKey, useWorkspaceEditorState, getWorkspaceEditorState, consumeWorkspaceEditorSave } from "./WorkspaceTextEditor";
import "./FileTreePanel.css";

/** 预览区最多渲染的行数：超过太多一次性铺进 DOM 会卡顿。 */
const PREVIEW_MAX_LINES = 2000;

/** shiki 主题：浅色的 GitHub 主题，与应用的浅色界面配色相符。 */
const HIGHLIGHT_THEME = "github-light";

/** 按语言分组列出支持的扩展名，展开后即为扩展名到语法的映射（与 HIGHLIGHT_LANGS 保持一致）。 */
const LANGUAGE_GROUPS: ReadonlyArray<readonly [BundledLanguage, string]> = [
  ["typescript", "ts mts"], ["tsx", "tsx"], ["javascript", "js mjs cjs"], ["jsx", "jsx"],
  ["json", "json"], ["jsonc", "jsonc"], ["css", "css"], ["scss", "scss"], ["html", "html htm"],
  ["markdown", "md markdown"], ["python", "py"], ["bash", "sh bash zsh"], ["yaml", "yml yaml"],
  ["xml", "xml svg"], ["toml", "toml"], ["sql", "sql"], ["go", "go"], ["rust", "rs"], ["java", "java"],
  ["c", "c h"], ["cpp", "cpp hpp cc cxx"],
];
const EXT_LANG: Record<string, BundledLanguage> = Object.fromEntries(
  LANGUAGE_GROUPS.flatMap(([language, exts]) => exts.split(" ").map((ext) => [ext, language] as const)),
);

function langForPath(relPath: string): BundledLanguage | undefined {
  const base = relPath.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? EXT_LANG[base.slice(dot + 1).toLowerCase()] : undefined;
}

function isMarkdownPath(relPath: string): boolean {
  return /\.(md|markdown)$/i.test(relPath);
}

function baseNameOf(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const cut = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return cut < 0 ? normalized : normalized.slice(cut + 1);
}

function splitBreadcrumb(relPath: string): { prefix: string; name: string } {
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 1) return { prefix: "", name: relPath };
  const name = parts[parts.length - 1]!;
  const dirs = parts.slice(0, -1);
  const compactDirs = dirs.length > 2 ? ["…", ...dirs.slice(-2)] : dirs;
  return { prefix: `${compactDirs.join(" / ")} / `, name };
}

const ICON_STROKE = { stroke: "currentColor", strokeWidth: "4", strokeLinejoin: "round" } as const;
const ARROW_STROKE = { stroke: "currentColor", strokeWidth: "4", strokeLinecap: "round", strokeLinejoin: "round" } as const;

function EyeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <path d="M24 36C35.0457 36 44 24 44 24C44 24 35.0457 12 24 12C12.9543 12 4 24 4 24C4 24 12.9543 36 24 36Z" {...ICON_STROKE} />
      <path d="M24 29C26.7614 29 29 26.7614 29 24C29 21.2386 26.7614 19 24 19C21.2386 19 19 21.2386 19 24C19 26.7614 21.2386 29 24 29Z" {...ICON_STROKE} />
    </svg>
  );
}

function CodeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <path d="M18 16L10 24L18 32" {...ARROW_STROKE} />
      <path d="M30 16L38 24L30 32" {...ARROW_STROKE} />
    </svg>
  );
}

let highlighterPromise: Promise<Highlighter> | null = null;
function getHighlighter(): Promise<Highlighter> {
  highlighterPromise ??= createHighlighter({
    themes: [HIGHLIGHT_THEME],
    langs: [...new Set(Object.values(EXT_LANG))],
  });
  return highlighterPromise;
}

const ERROR_KEY_SUFFIX: Record<WorkspaceFileErrorCode, string> = {
  NO_WORKSPACE: "NoWorkspace", OUT_OF_ROOT: "OutOfRoot", NOT_FOUND: "NotFound", IS_DIRECTORY: "IsDirectory",
  TOO_LARGE: "TooLarge", BINARY: "Binary", LIST_FAILED: "ListFailed", READ_FAILED: "ReadFailed",
  INVALID_REQUEST: "InvalidRequest", FORBIDDEN: "Forbidden", CANCELLED: "Cancelled", CONFLICT: "Conflict",
  WORKSPACE_CHANGED: "WorkspaceChanged", LINK_READ_ONLY: "LinkReadOnly", UNSUPPORTED_TEXT: "UnsupportedText",
  READ_ONLY: "ReadOnly", WRITE_FAILED: "WriteFailed", WRITE_BUSY: "WriteBusy",
};
const ERROR_KEYS = Object.fromEntries(
  (Object.entries(ERROR_KEY_SUFFIX) as Array<[WorkspaceFileErrorCode, string]>).map(([code, suffix]) => [code, `fileTree.err${suffix}`]),
) as Record<WorkspaceFileErrorCode, string>;

type TreeItem = DataNode & {
  key: string;
  title: string;
  isDir: boolean;
  loaded?: boolean;
  children?: TreeItem[];
};

export interface FileTreeChangedItem {
  relPath: string;
  runId: string;
  change: ToolFileChange;
}

const folderGlyph = (props: { expanded?: boolean }) => (
  <span className="ff-file-tree__folder-icon" aria-hidden="true">
    {props.expanded
      ? <FolderOpen size={14} strokeWidth={1.75} />
      : <Folder size={14} strokeWidth={1.75} />}
  </span>
);

function fileGlyph(name: string) {
  const iconUrl = vscodeIconForFile(name);
  return iconUrl
    ? <img className="ff-file-tree__type-icon" src={iconUrl} alt="" width={14} height={14} />
    : <FileText size={14} strokeWidth={1.75} aria-hidden="true" />;
}

function toTreeItem(entry: WorkspaceFileEntry): TreeItem {
  const icon = entry.isDir ? folderGlyph : () => fileGlyph(entry.name);
  return { key: entry.relPath, title: entry.name, isDir: entry.isDir, isLeaf: !entry.isDir, icon };
}

function attachChildren(items: TreeItem[], parentKey: string, children: TreeItem[]): TreeItem[] {
  return items.map((item) => {
    if (item.key === parentKey) return { ...item, children, loaded: true };
    return item.children ? { ...item, children: attachChildren(item.children, parentKey, children) } : item;
  });
}

function filterTreeItems(items: TreeItem[], query: string): TreeItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const result: TreeItem[] = [];
  for (const item of items) {
    const matchedSelf = item.title.toLowerCase().includes(needle) || item.key.toLowerCase().includes(needle);
    const filteredChildren = item.children ? filterTreeItems(item.children, needle) : [];
    if (matchedSelf || filteredChildren.length > 0) {
      result.push(filteredChildren.length > 0 ? { ...item, children: filteredChildren } : item);
    }
  }
  return result;
}

/** Shown when no workspace folder is bound: what the panel is for, and the existing bind action. */
export function FileTreeUnboundState({ onChooseWorkspace }: { onChooseWorkspace?: () => void }) {
  const { t } = useTranslation();
  return <div className="ff-file-tree__state is-unbound" role="status">
    <FolderOpen className="ff-file-tree__empty-icon" size={24} strokeWidth={1.6} aria-hidden="true" />
    <p className="ff-file-tree__empty-title">{t("fileTree.errNoWorkspace")}</p>
    <p className="ff-file-tree__empty-hint">{t("fileTree.noWorkspaceHint")}</p>
    {onChooseWorkspace && (
      <button type="button" className="ff-file-tree__empty-btn ff-btn ff-btn--primary ff-btn--md" data-workspace-choose="true" onClick={onChooseWorkspace}>
        {t("workspace.chooseFolder")}
      </button>
    )}
  </div>;
}

export function FileTreePanel({
  sessionId,
  workspaceRoot,
  onOpenFile,
  onChooseWorkspace,
  refreshRevision,
  changedFiles = [],
  inlinePreview = false,
}: {
  sessionId: string;
  /** 工作区根路径，仅用于判断是否已绑定；真正的访问都带 sessionId，由主进程校验。 */
  workspaceRoot?: string;
  onOpenFile: (relPath: string) => void;
  /** 未绑定工作区时触发「选择工作区 / 打开文件夹」流程。 */
  onChooseWorkspace?: () => void;
  /** 外部工作区变更时通知；变化后会重新读取目录，以及已展开的子目录。 */
  refreshRevision?: number | string;
  /** 当前会话已更改的文件（用于“已更改的文件”分组与内联 Diff 切换）。 */
  changedFiles?: readonly FileTreeChangedItem[];
  /** 开启图三双栏模式：点文件在左侧直接预览/看 Diff，右侧保留筛选目录树。 */
  inlinePreview?: boolean;
}) {
  const [treeData, setTreeData] = useState<TreeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<WorkspaceFileErrorCode | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
  const [refreshSequence, setRefreshSequence] = useState(0);
  const [filterText, setFilterText] = useState("");
  const [changedOpen, setChangedOpen] = useState(true);
  const [allOpen, setAllOpen] = useState(true);
  const [selectedRelPath, setSelectedRelPath] = useState<string | null>(null);
  const [selectedInitialDiff, setSelectedInitialDiff] = useState(false);
  const [treeVisible, setTreeVisible] = useState(true);
  const { t } = useTranslation();
  const expandedRef = useRef<string[]>([]);
  const workspaceRef = useRef({ sessionId, workspaceRoot });
  const requestScope = useMemo(() => ({ active: false, generation: 0 }), [sessionId, workspaceRoot, refreshRevision, refreshSequence]);
  const treeRootRef = useRef<HTMLDivElement>(null);

  const listDirectory = useCallback(async (relPath: string) => {
    const bridge = window.workspaceFiles;
    if (!bridge) throw new Error("workspaceFiles API unavailable");
    const result = await bridge.list(sessionId, relPath);
    if (!result.ok) throw Object.assign(new Error(result.code), { code: result.code });
    return { items: result.entries.map(toTreeItem), truncated: Boolean(result.truncated) };
  }, [sessionId]);

  useEffect(() => {
    requestScope.active = true;
    const generation = ++requestScope.generation;
    const isCurrent = () => requestScope.active && requestScope.generation === generation;
    if (workspaceRef.current.sessionId !== sessionId || workspaceRef.current.workspaceRoot !== workspaceRoot) {
      expandedRef.current = [];
      setExpandedKeys([]);
      setSelectedRelPath(null);
      setFilterText("");
      workspaceRef.current = { sessionId, workspaceRoot };
    }
    setLoading(Boolean(workspaceRoot));
    setError(null);
    setTreeData([]);
    setTruncated(false);
    if (!workspaceRoot) return () => { requestScope.active = false; };

    const expanded = new Set(expandedRef.current);
    let nextTruncated = false;
    const readExpanded = async (relPath: string): Promise<TreeItem[]> => {
      const result = await listDirectory(relPath);
      if (!isCurrent()) return [];
      nextTruncated ||= result.truncated;
      return Promise.all(result.items.map(async (item) => item.isDir && expanded.has(item.key)
        ? { ...item, loaded: true, children: await readExpanded(item.key) }
        : item));
    };
    readExpanded("")
      .then((items) => {
        if (!isCurrent()) return;
        setTreeData(items);
        setTruncated(nextTruncated);
      })
      .catch((err: { code?: WorkspaceFileErrorCode }) => {
        if (isCurrent()) setError(err?.code ?? "LIST_FAILED");
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });
    return () => { requestScope.active = false; };
  }, [listDirectory, sessionId, workspaceRoot, requestScope]);

  const loadData = useCallback(async (node: EventDataNode<TreeItem>) => {
    const item = node as unknown as TreeItem;
    if (!requestScope.active || !item.isDir || item.loaded) return;
    const generation = requestScope.generation;
    const isCurrent = () => requestScope.active && requestScope.generation === generation;
    try {
      const result = await listDirectory(item.key);
      if (!isCurrent()) return;
      setTreeData((current) => attachChildren(current, item.key, result.items));
      setTruncated((current) => current || result.truncated);
    } catch (err) {
      if (isCurrent()) setError((err as { code?: WorkspaceFileErrorCode })?.code ?? "LIST_FAILED");
    }
  }, [listDirectory, requestScope]);

  const filteredTree = useMemo(() => filterTreeItems(treeData, filterText), [treeData, filterText]);
  const filteredChanges = useMemo(() => {
    const needle = filterText.trim().toLowerCase();
    if (!needle) return changedFiles;
    return changedFiles.filter(item => item.relPath.toLowerCase().includes(needle));
  }, [changedFiles, filterText]);
  const changeByPath = useMemo(() => new Map(changedFiles.map(item => [item.relPath, item])), [changedFiles]);

  const activeChangedItem = selectedRelPath ? changeByPath.get(selectedRelPath) : undefined;
  const repoLabel = workspaceRoot ? baseNameOf(workspaceRoot) : t("fileTree.title");

  const handleSelectFile = (relPath: string, openDiff = false) => {
    releaseFocusedDescendant(treeRootRef.current);
    if (inlinePreview) {
      setSelectedRelPath(relPath);
      setSelectedInitialDiff(openDiff);
      return;
    }
    onOpenFile(relPath);
  };

  const stateMessage = !workspaceRoot ? t("fileTree.errNoWorkspace")
    : loading ? t("fileTree.loading")
    : error ? t(ERROR_KEYS[error])
    : treeData.length === 0 ? t("fileTree.empty")
    : filterText.trim() && filteredTree.length === 0 ? t("fileTree.noMatches") : null;

  const explorerColumn = (
    <div className="ff-file-tree" ref={treeRootRef} aria-busy={loading}>
      <div className="ff-file-tree__header">
        <span className="ff-file-tree__repo" title={workspaceRoot ?? repoLabel}>
          <Folder size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>{repoLabel}</span>
        </span>
        <button
          type="button"
          className="ff-file-refresh"
          aria-label={t("fileTree.refresh")}
          title={!workspaceRoot ? t("fileTree.errNoWorkspace") : t("fileTree.refresh")}
          disabled={!workspaceRoot || loading}
          onClick={() => setRefreshSequence((value) => value + 1)}
        >
          <RefreshCw size={13} aria-hidden="true" />
        </button>
      </div>

      {workspaceRoot && (
        <div className="ff-file-tree__search-wrap">
          <div className="ff-file-tree__search">
            <Search size={13} className="ff-file-tree__search-icon" aria-hidden="true" />
            <input
              type="text"
              value={filterText}
              placeholder={t("fileTree.filterPlaceholder")}
              aria-label={t("fileTree.filterPlaceholder")}
              onChange={event => setFilterText(event.currentTarget.value)}
            />
            {filterText && (
              <button type="button" className="ff-file-tree__search-clear" aria-label={t("common.close")} onClick={() => setFilterText("")}>
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      {!workspaceRoot ? <FileTreeUnboundState onChooseWorkspace={onChooseWorkspace} /> : (
        <div className="ff-file-tree__scroll">
          {changedFiles.length > 0 && (
            <div className="ff-file-tree__group">
              <button type="button" className="ff-file-tree__group-head" aria-expanded={changedOpen} onClick={() => setChangedOpen(v => !v)}>
                {changedOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                <span>{t("fileTree.changedFiles")}</span>
                <span className="ff-file-tree__group-count">{filteredChanges.length}</span>
              </button>
              {changedOpen && (
                <ul className="ff-file-tree__changed-list">
                  {filteredChanges.map(item => (
                    <li key={item.relPath}>
                      <button
                        type="button"
                        className={`ff-file-tree__changed-row${selectedRelPath === item.relPath ? " is-selected" : ""}`}
                        title={item.relPath}
                        onClick={() => handleSelectFile(item.relPath, true)}
                      >
                        {fileGlyph(baseNameOf(item.relPath))}
                        <span className="ff-file-tree__changed-name">{baseNameOf(item.relPath)}</span>
                        <span className="ff-file-tree__changed-stats">
                          <span className="is-add">+{item.change.insertions}</span>
                          <span className="is-del">−{item.change.deletions}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="ff-file-tree__group ff-file-tree__group--all">
            {changedFiles.length > 0 && (
              <button type="button" className="ff-file-tree__group-head" aria-expanded={allOpen} onClick={() => setAllOpen(v => !v)}>
                {allOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                <span>{t("fileTree.allFiles")}</span>
              </button>
            )}
            {allOpen && (stateMessage ? <div className="ff-file-tree__state" role="status">{stateMessage}</div> : (
              <Tree.DirectoryTree
                treeData={filteredTree}
                loadData={loadData}
                expandedKeys={expandedKeys}
                selectedKeys={selectedRelPath ? [selectedRelPath] : undefined}
                onExpand={(keys) => {
                  if (!requestScope.active) return;
                  const next = keys.map(String);
                  expandedRef.current = next;
                  setExpandedKeys(next);
                }}
                blockNode
                showIcon
                onSelect={(_keys, info) => {
                  const item = info.node as unknown as TreeItem;
                  if (item.isDir) return;
                  handleSelectFile(item.key, false);
                }}
              />
            ))}
          </div>
        </div>
      )}
      {truncated && <div className="ff-file-tree__truncated">{t("fileTree.truncated", { count: 1000 })}</div>}
    </div>
  );

  if (!inlinePreview || !workspaceRoot || !selectedRelPath) {
    return explorerColumn;
  }

  return (
    <div className={`ff-file-workspace${treeVisible ? " has-tree" : ""}`} data-file-workspace>
      <div className="ff-file-workspace__viewer">
        <FilePreviewContent
          key={`${selectedRelPath}:${selectedInitialDiff ? "diff" : "view"}`}
          sessionId={sessionId}
          workspaceRoot={workspaceRoot}
          relPath={selectedRelPath}
          refreshRevision={refreshRevision}
          diffChange={activeChangedItem}
          initialShowDiff={selectedInitialDiff && Boolean(activeChangedItem)}
          extraActions={
            <>
              <button
                type="button"
                className="ff-file-refresh"
                aria-label={t("fileTree.popOutTab")}
                title={t("fileTree.popOutTab")}
                onClick={() => onOpenFile(selectedRelPath)}
              >
                <ExternalLink size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`ff-file-refresh${treeVisible ? " is-active" : ""}`}
                aria-pressed={treeVisible}
                aria-label={t("fileTree.toggleTree")}
                title={t("fileTree.toggleTree")}
                onClick={() => setTreeVisible(v => !v)}
              >
                <PanelRight size={14} aria-hidden="true" />
              </button>
            </>
          }
        />
      </div>
      {treeVisible && <aside className="ff-file-workspace__tree">{explorerColumn}</aside>}
    </div>
  );
}

function subscribePreviewColors(changed: () => void): () => void {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ui-colors"] });
  return () => observer.disconnect();
}
function previewColorSnapshot(): string {
  return document.documentElement.dataset.uiColors ?? "";
}

export function FilePreviewContent({
  sessionId,
  workspaceRoot,
  relPath,
  scrollToLine,
  lineSeq,
  refreshRevision,
  diffChange,
  initialShowDiff = false,
  extraActions,
}: {
  sessionId: string;
  workspaceRoot?: string;
  relPath: string;
  scrollToLine?: number;
  lineSeq?: number;
  refreshRevision?: number | string;
  /** 若该文件在当前会话有改动，提供此项即可在顶栏一键「显示更改」。 */
  diffChange?: { change: ToolFileChange; runId: string };
  initialShowDiff?: boolean;
  extraActions?: ReactNode;
}) {
  const [state, setState] = useState<
    | { phase: "loading" }
    | { phase: "error"; code: WorkspaceFileErrorCode }
    | ({ phase: "ok" } & Extract<WorkspaceReadResult, { ok: true }>)
  >({ phase: "loading" });
  const [tokens, setTokens] = useState<ThemedToken[][] | null>(null);
  const [showDiff, setShowDiff] = useState(initialShowDiff);
  const [copied, setCopied] = useState(false);
  const { t } = useTranslation();
  const customColorKey = useSyncExternalStore(subscribePreviewColors, previewColorSnapshot, () => "");
  const customPalette = useMemo(() => {
    if (!customColorKey) return null;
    const [accent, background, foreground] = customColorKey.split(":");
    return uiColorTokens({ enabled: true, accent, background, foreground });
  }, [customColorKey]);
  const tokenColor = (color: string) => customPalette && uiColorContrast({
    background: customPalette["--ff-bg-page"], foreground: color,
  }) < 4.5 ? customPalette["--ff-text"] : color;

  const isMarkdown = isMarkdownPath(relPath);
  const [mdView, setMdView] = useState<"preview" | "source">(scrollToLine === undefined ? "preview" : "source");
  const selectMdView = (view: "preview" | "source") => () => { setShowDiff(false); setMdView(view); };
  const scrollHostRef = useRef<HTMLDivElement>(null);
  const editorKey = workspaceEditorKey(sessionId, workspaceRoot, relPath);
  const editorState = useWorkspaceEditorState(editorKey);
  const editing = Boolean(editorState?.draft);
  const [refreshSequence, setRefreshSequence] = useState(0);

  useEffect(() => {
    setMdView(scrollToLine === undefined ? "preview" : "source");
    setShowDiff(initialShowDiff);
  }, [sessionId, relPath, initialShowDiff]);

  const readGeneration = useRef(0);
  const readPage = useCallback(async (request: WorkspacePreviewPageRequest) => {
    const generation = ++readGeneration.current;
    setState({ phase: "loading" });
    setTokens(null);
    setCopied(false);
    try {
      const bridge = window.workspaceFiles;
      if (!bridge) throw new Error("workspace read unavailable");
      const result = await bridge.read(sessionId, relPath, request);
      if (generation === readGeneration.current)
        setState(result.ok ? { phase:"ok", ...result } : { phase:"error", code:result.code });
    } catch {
      if (generation === readGeneration.current) setState({phase:"error",code:"READ_FAILED"});
    }
  }, [sessionId, relPath]);

  useEffect(() => {
    const draft = getWorkspaceEditorState(editorKey)?.draft;
    if (draft) {
      setState({ phase: "ok", ok: true, content: draft.original, size: draft.size, editVersion: draft.editVersion });
    } else {
      void readPage({index:0});
    }
    return () => { ++readGeneration.current; };
  }, [readPage, editorKey, refreshRevision, refreshSequence]);

  useEffect(() => {
    if (!editorState?.saved) return;
    setState({ phase: "ok", ...editorState.saved });
    consumeWorkspaceEditorSave(editorKey);
  }, [editorKey, editorState?.saved]);

  const page = state.phase === "ok" ? state.page : undefined;
  const highlightedText = state.phase === "ok" && !page ? state.content : undefined;
  useEffect(() => {
    let cancelled = false;
    setTokens(null);
    const language = langForPath(relPath);
    if (highlightedText !== undefined && language) getHighlighter()
      .then(highlighter => highlighter.codeToTokens(highlightedText, { lang: language, theme: HIGHLIGHT_THEME }))
      .then(highlight => { if (!cancelled) setTokens(highlight.tokens); })
      .catch(() => { /* 高亮失败时仍保留纯文本，保证可读 */ });
    return () => { cancelled = true; };
  }, [editorKey, relPath, highlightedText]);

  useEffect(() => {
    if (state.phase !== "ok" || scrollToLine === undefined) return;
    const host = scrollHostRef.current;
    if (!host) return;
    const row = host.querySelector<HTMLElement>(`[data-line="${scrollToLine}"]`);
    row?.scrollIntoView({ block: "center", behavior: "auto" });
  }, [state.phase, scrollToLine, lineSeq, mdView]);

  const text = highlightedText ?? "";
  const totalLines = tokens ? tokens.length : text.split("\n").length;
  const lineTokens: ThemedToken[][] = tokens ?? text.split("\n").map((line) => [{ content: line, offset: 0 }]);
  const lines = lineTokens.slice(0, PREVIEW_MAX_LINES);
  const renderedContent = isMarkdown && totalLines > PREVIEW_MAX_LINES
    ? text.split("\n").slice(0, PREVIEW_MAX_LINES).join("\n")
    : text;
  const crumb = splitBreadcrumb(relPath);

  const copyFileContent = () => {
    if (state.phase !== "ok") return;
    void navigator.clipboard?.writeText(state.content).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };

  return (
    <div className="ff-file-preview" ref={scrollHostRef} aria-busy={state.phase === "loading"}>
      <div className="ff-file-preview__header">
        <span className="ff-file-preview__path" title={relPath}>
          {crumb.prefix && <span className="ff-file-preview__prefix">{crumb.prefix}</span>}
          <strong className="ff-file-preview__name">{crumb.name}</strong>
        </span>
        <div className="ff-file-preview__controls">
          {diffChange && !editing && (
            <button
              type="button"
              className={`ff-file-preview__pill${showDiff ? " is-active" : ""}`}
              aria-pressed={showDiff}
              onClick={() => setShowDiff(v => !v)}
            >
              <FileDiff size={13} aria-hidden="true" />
              <span>{showDiff ? t("fileTree.hideChanges") : t("fileTree.showChanges")}</span>
            </button>
          )}
          {isMarkdown && !editing && !page && (
            <span className="ff-file-preview__md-toggle" role="group" aria-label={t("rightInspector.toggle")}>
              <button
                type="button"
                className={`ff-file-preview__md-btn ${!showDiff && mdView === "preview" ? "is-active" : ""}`}
                onClick={selectMdView("preview")}
                aria-label={t("fileTree.viewPreview")}
                title={t("fileTree.viewPreview")}
              >
                <EyeIcon />
              </button>
              <button
                type="button"
                className={`ff-file-preview__md-btn ${!showDiff && mdView === "source" ? "is-active" : ""}`}
                onClick={selectMdView("source")}
                aria-label={t("fileTree.viewSource")}
                title={t("fileTree.viewSource")}
              >
                <CodeIcon />
              </button>
            </span>
          )}
          {state.phase === "ok" && !editing && (!page || !showDiff || !diffChange) && (
            <button
              type="button"
              className="ff-file-refresh"
              aria-label={t(page ? "fileTree.copyPage" : "fileTree.copyContent")}
              title={t(page ? "fileTree.copyPage" : "fileTree.copyContent")}
              onClick={copyFileContent}
            >
              {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            </button>
          )}
          <button
            type="button"
            className="ff-file-refresh"
            aria-label={t("fileTree.refreshPreview")}
            title={t("fileTree.refreshPreview")}
            disabled={state.phase === "loading" || editing}
            onClick={() => setRefreshSequence((value) => value + 1)}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
          {extraActions}
        </div>
      </div>
      <WorkspaceTextEditor editorKey={editorKey} sessionId={sessionId} relPath={relPath}
        snapshot={state.phase === "ok" && !page ? state : undefined} errorText={code => t(ERROR_KEYS[code])} />
      {editing ? null : showDiff && diffChange && state.phase !== "loading" ? (
        <div className="ff-file-preview__diff">
          <WorkspaceChangeDiff change={diffChange.change} runId={diffChange.runId} workspaceRoot={workspaceRoot} />
        </div>
      ) : state.phase === "ok" && page ? (
        <>
          <div className="ff-file-editor__toolbar">
            <span role="status">{t("fileTree.pageRange", {
              page: page.index + 1, pages: page.count, start: page.start + 1, end: page.end, size: state.size,
            })}</span>
            {([
              ["fileTree.pagePrevious", page.index - 1],
              ["fileTree.pageNext", page.index + 1],
              ["fileTree.pageLast", page.count - 1],
            ] as const).map(([key, index]) => (
              <button key={key} type="button" className="ff-file-preview__pill" aria-label={t(key)}
                disabled={index < 0 || index >= page.count || index === page.index}
                onClick={() => void readPage({index,version:page.version})}>{t(key)}</button>
            ))}
          </div>
          <pre key={page.index} className="ff-file-preview__code">{state.content}</pre>
        </>
      ) : state.phase !== "ok" ? (
        <div className="ff-file-preview__state" role="status">
          {state.phase === "loading" ? t("fileTree.previewLoading") : t(state.code === "CONFLICT" ? "fileTree.previewConflict" : ERROR_KEYS[state.code])}
        </div>
      ) : isMarkdown && mdView === "preview" ? (
        <div className="ff-file-preview__markdown">
          <MarkdownContent content={renderedContent} />
        </div>
      ) : (
        <pre className="ff-file-preview__code">
          {lines.map((line, index) => (
            <div className="ff-file-preview__line" key={index} data-line={index + 1}>
              <span className="ff-file-preview__lineno">{index + 1}</span>
              <span className="ff-file-preview__text">
                {line.map((token, tokenIndex) => token.color
                  ? <span key={tokenIndex} style={{ color: tokenColor(token.color) }}>{token.content}</span>
                  : token.content)}
              </span>
            </div>
          ))}
        </pre>
      )}
      {!editing && !showDiff && state.phase === "ok" && totalLines > PREVIEW_MAX_LINES && (
        <div className="ff-file-preview__truncated">
          {t("fileTree.previewLinesHint", { count: PREVIEW_MAX_LINES })}
        </div>
      )}
    </div>
  );
}
