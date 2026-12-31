// 输入框里打 "/" 弹出的指令菜单：内置指令（/compact 压缩上下文、/new 新建任务、/clear 清空输入）
// 只在输入框里只有一个以 "/" 开头、还没有空格的词时出现；↑↓ 选择，Enter / Tab 确认，Esc 关闭。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "../../../i18n";
import "./SlashCommandMenu.css";

export interface SlashItem {
  name: string;
  description: string;
}

/** The word being typed after "/", or null when the menu should stay closed. */
export function slashQuery(value: string): string | null {
  const match = /^\/([^\s/]*)$/.exec(value);
  return match ? match[1]!.toLowerCase() : null;
}

/** Prefer prefix matches, then sort alphabetically. */
export function filterSlashItems(items: readonly SlashItem[], query: string): SlashItem[] {
  const hits = items.filter(item => item.name.toLowerCase().includes(query) || item.description.toLowerCase().includes(query));
  const rank = (item: SlashItem) => item.name.toLowerCase().startsWith(query) ? 0 : 1;
  return hits.sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name)).slice(0, 30);
}

export function useSlashCommands({ value, conversationId, busy = false, onChange, onNewTask, onNotice, onPlan, onOpenModel, onOpenChanges, scope }: {
  scope?: string;
  onPlan?(topic?: string): Promise<boolean>;
  onOpenModel?(): void;
  onOpenChanges?(): boolean;
  value: string;
  /** A run is in flight: /compact is withheld, since compaction rewrites the transcript the run is still writing to. */
  busy?: boolean;
  conversationId?: string;
  onChange(value: string): void;
  onNewTask?(): void;
  onNotice?(message: string, tone: "success" | "error"): void;
}) {
  const { t } = useTranslation();
  const [active, setActive] = useState(0);
  const keyboardSelection = useRef(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const query = slashQuery(value);
  const commands = useMemo<SlashItem[]>(() => [
    ...(conversationId && !busy ? [{ name: "compact", description: t("slash.compact") }] : []),
    ...(onNewTask ? [{ name: "new", description: t("slash.new") }] : []),
    ...(onPlan && !busy ? [{ name: "plan", description: t("slash.plan") }] : []),
    ...(onOpenModel ? [{ name: "model", description: t("slash.model") }] : []),
    ...(onOpenChanges ? [{ name: "diff", description: t("slash.diff") }] : []),
    { name: "clear", description: t("slash.clear") },
  ], [conversationId, busy, onNewTask, onPlan, onOpenModel, onOpenChanges, t]);
  const items = useMemo(() => (query === null ? [] : filterSlashItems(commands, query)), [query, commands]);
  const open = query !== null && items.length > 0 && dismissed !== value;
  useEffect(() => { setActive(0); keyboardSelection.current=false; }, [query]);

  const editor = useRef({ value, scope, conversationId });
  if (editor.current.value !== value || editor.current.scope !== scope || editor.current.conversationId !== conversationId)
    editor.current = { value, scope, conversationId };
  const entering = useRef(false);
  const run = (item: Pick<SlashItem,"name">, topic?: string) => {
    if (item.name === "plan") {
      if(entering.current) return;
      if(!onPlan || busy){onNotice?.(t("slash.planUnavailable"),"error");return;}
      entering.current=true;
      const original = editor.current;
      // Await Main and persistence; never overwrite a later draft or a different session.
      void (async()=>{
        try {
          if(await onPlan(topic)){
            if(editor.current===original)onChange("");
            if(!topic)onNotice?.(t("slash.planReady"),"success");
          }else onNotice?.(t("slash.planUnavailable"),"error");
        }catch{onNotice?.(t("slash.planUnavailable"),"error");}
        finally{entering.current=false;}
      })();
      return;
    }
    if(item.name==="model"){
      if(topic||!onOpenModel){onNotice?.(t("slash.modelUsage"),"error");return;}
      onOpenModel();onChange("");return;
    }
    if(item.name==="diff"){
      if(topic||!onOpenChanges?.()){onNotice?.(t("slash.noChanges"),"error");return;}
      onChange("");return;
    }
    onChange("");
    if (item.name === "clear") return;
    if (item.name === "new") { onNewTask?.(); return; }
    if (item.name === "compact" && conversationId && !busy) {
      const store = (window as typeof window & { chatStore?: { compactConversation?: (id:string,action:{type:"compact"}) => Promise<{ ok?: boolean; error?: string } | undefined> } }).chatStore;
      void store?.compactConversation?.(conversationId,{type:"compact"})
        .then(result => onNotice?.(t(result?.ok === false ? "slash.compactFailed" : "slash.compactDone"), result?.ok === false ? "error" : "success"))
        .catch(() => onNotice?.(t("slash.compactFailed"), "error"));
    }
  };

  /** Known commands never enter the ordinary send/queue path, including when unavailable. */
  const submit = (input: string): boolean => {
    const match = /^\/(plan|model|diff)(?:\s+([\s\S]*))?$/i.exec(input);
    if (match) { run({name:match[1]!.toLowerCase()},match[2]?.trim()||undefined); return true; }
    const existing=commands.find(command=>input.toLowerCase()===`/${command.name}`);
    if(existing){run(existing);return true;}
    return false;
  };
  /** Handles the menu's keys; returns true when the key was used. */
  const onKeyDown = (event: KeyboardEvent<Element>): boolean => {
    if (!open) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      keyboardSelection.current=true;
      setActive(current => (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      if (event.key === "Enter" && (event.shiftKey || event.nativeEvent.isComposing)) return false;
      const item=items[Math.min(active, items.length - 1)]!;
      if(event.key==="Enter"&&!keyboardSelection.current&&query&&!item.name.toLowerCase().startsWith(query))return false;
      event.preventDefault();
      run(item);
      return true;
    }
    if (event.key === "Escape") { event.preventDefault(); setDismissed(value); return true; }
    return false;
  };

  const menu = open ? (
    <div className="ff-slash-anchor">
      <ul className="ff-slash-menu" role="listbox" aria-label={t("slash.label")}>
        {items.map((item, index) => (
          <li key={item.name} role="option" aria-selected={index === active}
            className={`ff-slash-menu__item${index === active ? " is-active" : ""}`}
            onMouseEnter={() => setActive(index)}
            onMouseDown={event => { event.preventDefault(); run(item); }}>
            <span className="ff-slash-menu__name">/{item.name}</span>
            <span className="ff-slash-menu__desc">{item.description}</span>
          </li>
        ))}
      </ul>
    </div>
  ) : null;

  return { open, menu, onKeyDown, submit };
}
