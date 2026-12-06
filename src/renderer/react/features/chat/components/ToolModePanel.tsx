import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Brain,
  Briefcase,
  ChevronDown,
  CloudSun,
  Code2,
  Coins,
  Download,
  FileEdit,
  FilePlus,
  FileText,
  FolderOpen,
  GitBranch,
  Globe,
  History,
  Image,
  Languages,
  ListChecks,
  Mail,
  Map as MapIcon,
  MessageSquare,
  Music,
  Plug,
  Receipt,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useTranslation } from "../../../i18n";
import { PanelPage, PanelSidebar, PanelSidebarItem, PanelSidebarSection } from "./PanelShell";
import "./ToolModePanel.css";

type ToolMode = "work" | "code" | "chat";
type TabKey = ToolMode;
type Overrides = Record<string, Partial<Record<string, boolean>>>;
interface ToolCatalogItem {
  name: string;
  id: string;
  enabled: boolean;
  description: string;
  modes: Array<"chat" | "work" | "code"> | null;
  deprecated: string | null;
  chatBuiltin?: boolean;
}
const BASE_TABS: Array<{ key: TabKey; label: string }> = [
  { key: "work", label: "Work" }, { key: "code", label: "Code" },
];
const CHAT_TOOL_WHITELIST = [
  "music_get_playback_status", "music_control", "weather",
  "web_search", "fetch_url", "translate", "exchange_rate", "query_expense", "recall_history",
];
export interface ToolIconEntry {
  group: string;
  icon: LucideIcon;
}

const TOOL_GROUP_ICONS: Array<{ group: string; icon: LucideIcon; ids: string[] }> = [
  { group: "file-read", icon: FileText, ids: ["read_file", "read_tool_result", "import_document"] },
  { group: "file-dir", icon: FolderOpen, ids: ["list_dir"] },
  { group: "file-write", icon: FilePlus, ids: ["write_file", "write_word", "write_excel", "write_pdf"] },
  { group: "file-edit", icon: FileEdit, ids: ["apply_patch", "str_replace", "ast_grep_replace"] },
  { group: "shell", icon: Terminal, ids: ["run_shell", "shell_job"] },
  { group: "verification", icon: ShieldCheck, ids: ["run_verification"] },
  { group: "search", icon: Search, ids: ["search_code", "search_text", "ast_grep_search", "web_search"] },
  { group: "code-intel", icon: Code2, ids: ["lsp"] },
  { group: "browser", icon: Globe, ids: ["browser_workspace", "fetch_url"] },
  { group: "download", icon: Download, ids: ["download_file"] },
  { group: "git", icon: GitBranch, ids: ["git_status", "git_init", "git_commit", "git_diff", "git_log", "git_push", "git_revert", "git_switch_branch"] },
  { group: "memory", icon: Brain, ids: ["read_memory", "write_memory"] },
  { group: "history", icon: History, ids: ["recall_history"] },
  { group: "image", icon: Image, ids: ["read_image", "read_image_url"] },
  { group: "mcp", icon: Plug, ids: ["install_mcp_server"] },
  { group: "skill", icon: Sparkles, ids: ["invoke_skill", "read_skill_reference"] },
  { group: "plan", icon: ListChecks, ids: ["enter_plan_mode", "exit_plan_mode", "update_plan"] },
  { group: "music", icon: Music, ids: ["music_control", "music_get_playback_status"] },
  { group: "weather", icon: CloudSun, ids: ["weather"] },
  { group: "translate", icon: Languages, ids: ["translate"] },
  { group: "finance", icon: Coins, ids: ["exchange_rate"] },
  { group: "expense", icon: Receipt, ids: ["query_expense", "record_expense"] },
  { group: "email", icon: Mail, ids: ["send_email"] },
  { group: "travel", icon: MapIcon, ids: ["plan_trip"] },
];

const TOOL_ICON_BY_ID: Record<string, ToolIconEntry> = Object.fromEntries(
  TOOL_GROUP_ICONS.flatMap(({ group, icon, ids }) => ids.map((id) => [id, { group, icon }])),
);

const MCP_ENTRY: ToolIconEntry = { group: "mcp", icon: Plug };
const GENERIC_ENTRY: ToolIconEntry = { group: "generic", icon: Wrench };

/** Resolve a built-in or MCP tool ID to its icon group and lucide-react icon. */
export function getToolIconEntry(toolId: string): ToolIconEntry {
  if (TOOL_ICON_BY_ID[toolId]) return TOOL_ICON_BY_ID[toolId];
  if (toolId.startsWith("mcp_") || toolId.startsWith("mcp:")) return MCP_ENTRY;
  return GENERIC_ENTRY;
}

function ToolIcon({ toolId }: { toolId: string }) {
  const { group, icon: Icon } = getToolIconEntry(toolId);
  return (
    <span className="tool-card__icon" data-tool-group={group}>
      <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
    </span>
  );
}
function isChatToolOn(tool: ToolCatalogItem, overrides: Overrides): boolean {
  const chosen = overrides[tool.id]?.chat;
  return chosen !== undefined ? chosen : tool.chatBuiltin === true;
}
function isVisibleForMode(tool: ToolCatalogItem, mode: ToolMode, overrides: Overrides): boolean {
  const chosen = overrides[tool.id]?.[mode];
  if (chosen !== undefined) { return chosen; }
  return !tool.modes ? true : tool.modes.includes(mode);
}
function toolIsOn(tool: ToolCatalogItem, mode: TabKey, overrides: Overrides) {
  return mode === "chat" ? isChatToolOn(tool, overrides) : isVisibleForMode(tool, mode, overrides);
}

function initialChatOverrides(tools: ToolCatalogItem[], overrides: Overrides): Overrides {
  const available = new Set(tools.filter(item => !item.deprecated && item.enabled).map(item => item.id));
  const result: Overrides = { ...overrides };
  CHAT_TOOL_WHITELIST.forEach(id => {
    if (available.has(id)) result[id] = { ...(result[id] ?? {}), chat: true };
  });
  return result;
}
function useToolControls() {
  const [catalogueTools, replaceTools] = useState<ToolCatalogItem[]>([]);
  const [modeOverrides, replaceOverrides] = useState<Overrides>({});
  const [catalogueLoading, setCatalogueLoading] = useState(true);
  const [selectedMode, selectMode] = useState<TabKey>("code");
  const [chatEnhancement, setChatEnhancement] = useState(false);
  const currentMode = useRef<TabKey>("code");
  currentMode.current = selectedMode;
  useEffect(() => {
    let active = true;
    const bridge = window.settings;
    Promise.all([bridge?.getToolCatalog?.() ?? Promise.resolve([]), bridge?.getToolModeOverrides?.() ?? Promise.resolve({}), bridge?.getGeneral?.() ?? Promise.resolve({})])
      .then(([catalog, saved, general]) => {
        if (!active) return;
        replaceTools(catalog as ToolCatalogItem[]);
        replaceOverrides(saved as Overrides);
        setChatEnhancement((general as { chatToolsEnabled?: boolean }).chatToolsEnabled === true);
      }).catch(cause => console.warn("[ToolModePanel] load failed:", cause))
      .finally(() => active && setCatalogueLoading(false));
    return () => { active = false; };
  }, []);
  const saveModeChoice = useCallback((toolId: string, mode: ToolMode, next: boolean) => {
    replaceOverrides(previous => ({ ...previous, [toolId]: { ...previous[toolId], [mode]: next } }));
    void window.settings?.setToolModeOverride?.(toolId, mode, next)?.catch(cause => console.warn("[ToolModePanel] set override failed:", cause));
  }, []);
  const saveChatEnhancement = useCallback((next: boolean) => {
    const hasChatOverride = Object.values(modeOverrides).some(modes => modes?.chat !== undefined);
    let payload: Record<string, unknown> = { chatToolsEnabled: next };
    let saved = modeOverrides;
    if (next && !hasChatOverride) {
      saved = initialChatOverrides(catalogueTools, modeOverrides);
      payload = { chatToolsEnabled: true, toolModeOverrides: saved };
    }
    setChatEnhancement(next);
    replaceOverrides(saved);
    void window.settings?.saveGeneral?.(payload)?.catch(cause => console.warn("[ToolModePanel] save general failed:", cause));
    if (next) { selectMode("chat"); }
    else if (currentMode.current === "chat") { selectMode("code"); }
  }, [modeOverrides, catalogueTools]);
  return { tools: catalogueTools, overrides: modeOverrides, loading: catalogueLoading, tab: selectedMode, setTab: selectMode, chatToolsEnabled: chatEnhancement, toggleMode: saveModeChoice, toggleChatTools: saveChatEnhancement };
}

function ToolCard({ tool, enabled, toggle, t }: {
  tool: ToolCatalogItem; enabled: boolean; toggle: () => void; t: ReturnType<typeof useTranslation>["t"];
}) {
  const [expanded, setExpanded] = useState(false);
  const fullDescription = tool.description.trim() || t("toolPanel.noDescription");
  const summaryDescription = tool.description.split("\n")[0]?.trim() || fullDescription;
  const detailsId = `tool-details-${tool.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  return (
    <div className={`tool-card${enabled ? "" : " is-off"}${expanded ? " is-expanded" : ""}`}>
      <div className="tool-card__row">
        <button
          type="button"
          className="tool-card__trigger"
          aria-expanded={expanded}
          aria-controls={detailsId}
          title={fullDescription}
          onClick={() => setExpanded(prev => !prev)}
        >
          <ToolIcon toolId={tool.id} />
          <div className="tool-card__body">
            <div className="tool-card__name">
              {tool.name}
              {!tool.enabled && <span className="tool-card__badge">{t("toolPanel.disabledBadge")}</span>}
            </div>
            <div className="tool-card__desc">{summaryDescription}</div>
          </div>
          <span className="tool-card__chevron" aria-hidden="true">
            <ChevronDown size={14} strokeWidth={1.7} />
          </span>
        </button>
        <button
          onClick={toggle}
          className={"tool-card__pill" + (enabled ? " is-on" : "")}
          aria-checked={enabled}
          aria-label={tool.name}
          type="button"
          role="switch"
        >
          <span className="tool-card__pill-knob" />
        </button>
      </div>
      {expanded && (
        <div id={detailsId} className="tool-card__details">
          {fullDescription}
        </div>
      )}
    </div>
  );
}
export const ToolModePanel: React.FC = () => {
  const { t } = useTranslation();
  const controls = useToolControls();
  const { tools, overrides, loading, tab, setTab, chatToolsEnabled, toggleMode, toggleChatTools } = controls;
  const [filter, setFilter] = useState("");
  const tabs = useMemo(() => chatToolsEnabled ? [...BASE_TABS, { key: "chat" as TabKey, label: "Chat" }] : BASE_TABS, [chatToolsEnabled]);
  const visibleTools = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    const usable = tools.filter(item => !item.deprecated);
    const enabled = usable.filter(item => item.enabled);
    const matches = keyword ? enabled.filter(item => item.id.toLowerCase().includes(keyword)
      || item.name.toLowerCase().includes(keyword) || item.description.toLowerCase().includes(keyword)) : enabled;
    return [...matches].sort((left, right) => {
      const leftOn = toolIsOn(left, tab, overrides), rightOn = toolIsOn(right, tab, overrides);
      return leftOn !== rightOn ? (leftOn ? -1 : 1) : left.id.localeCompare(right.id);
    });
  }, [tools, overrides, filter, tab]);
  return <div className="tool-panel">
    <PanelSidebar title={t("toolPanel.title")} search={{ value: filter, onChange: setFilter, placeholder: t("toolPanel.searchPlaceholder"), className: "tool-panel__search" }}>
      <PanelSidebarSection title={t("toolPanel.modeSection")}>{tabs.map(item => {
        const Icon = item.key === "code" ? Code2 : item.key === "work" ? Briefcase : MessageSquare;
        return <PanelSidebarItem key={item.key} label={item.label} active={tab === item.key} onClick={() => setTab(item.key)} icon={<Icon size={15} strokeWidth={1.6} />} />;
      })}</PanelSidebarSection>
    </PanelSidebar>
    <PanelPage title={t("toolPanel.title")} className="tool-panel__page" subtitle={<span className="tool-panel__subtitle">{t("toolPanel.subtitle", { mode: tabs.find(item => item.key === tab)?.label })}</span>}>
      <div className="tool-panel__master">
        <div className="tool-panel__master-text"><strong>{t("toolPanel.chatEnhanceTitle")}</strong><span>{t("toolPanel.chatEnhanceDesc")}</span></div>
        <button className={"tool-card__pill tool-panel__master-pill" + (chatToolsEnabled ? " is-on" : "")} onClick={() => toggleChatTools(!chatToolsEnabled)} type="button" role="switch" aria-label={t("toolPanel.chatEnhanceTitle")} aria-checked={chatToolsEnabled}>
          <span className="tool-card__pill-knob" />
        </button>
      </div>
      {loading ? <div className="tool-panel__loading">{t("common.loading")}</div> : <div className="tool-panel__grid">
        {visibleTools.map(tool => {
          const enabled = toolIsOn(tool, tab, overrides);
          return <ToolCard key={tool.id} tool={tool} enabled={enabled} t={t} toggle={() => toggleMode(tool.id, tab, !enabled)} />;
        })}
        {visibleTools.length === 0 && <div className="tool-panel__empty">{t("toolPanel.noMatch")}</div>}
      </div>}
    </PanelPage>
  </div>;
};
export default ToolModePanel;
