// ScratchPagePanel — 轻量本地「页面」文档草稿面板（图二风格）：
// 顶部悬浮小工具胶囊（标题 / 待办 / 表格 / 预览切换），主区大标题（无标题页）+ 4 个模板快捷胶囊 + Markdown 编辑/实时渲染，
// 按会话持久化到 localStorage，不新增主进程存储边界。

import { useEffect, useRef, useState } from "react";
import { BarChart2, Check, Copy, Eye, FileText, ListChecks, ListTodo, Pencil, PenLine, RotateCcw, Table2, Type } from "lucide-react";
import { useTranslation } from "../../../i18n";
import { MarkdownContent } from "./ChatMessageList";
import "./ScratchPagePanel.css";

interface ScratchPageDraft {
  title: string;
  body: string;
}

const STORAGE_PREFIX = "ff.scratchPage.v1.";

function storageKey(sessionId?: string): string {
  return `${STORAGE_PREFIX}${sessionId || "default"}`;
}

function readDraft(sessionId?: string): ScratchPageDraft {
  try {
    const raw = window.localStorage.getItem(storageKey(sessionId));
    if (!raw) return { title: "", body: "" };
    const parsed = JSON.parse(raw) as Partial<ScratchPageDraft>;
    return {
      title: typeof parsed.title === "string" ? parsed.title : "",
      body: typeof parsed.body === "string" ? parsed.body : "",
    };
  } catch {
    return { title: "", body: "" };
  }
}

function writeDraft(sessionId: string | undefined, draft: ScratchPageDraft): void {
  try {
    window.localStorage.setItem(storageKey(sessionId), JSON.stringify(draft));
  } catch {
    // 隐私模式或存储受限时只在内存保留。
  }
}

interface PageTemplate {
  id: string;
  labelKey: string;
  tone: "mint" | "blue" | "pink" | "amber";
  icon: typeof ListChecks;
  title: string;
  body: string;
}

const PAGE_TEMPLATES: readonly PageTemplate[] = [
  {
    id: "todo",
    labelKey: "scratchPage.tplTodo",
    tone: "mint",
    icon: ListChecks,
    title: "待办事项清单",
    body: "## 今日优先\n- [ ] \n- [ ] \n\n## 待跟进\n- [ ] \n",
  },
  {
    id: "project",
    labelKey: "scratchPage.tplProject",
    tone: "blue",
    icon: BarChart2,
    title: "项目跟踪表",
    body: "| 模块 | 负责人 | 状态 | 备注 |\n| :--- | :--- | :--- | :--- |\n| 核心功能 |  | 进行中 |  |\n| 验证与回归 |  | 待开始 |  |\n",
  },
  {
    id: "weekly",
    labelKey: "scratchPage.tplWeekly",
    tone: "pink",
    icon: FileText,
    title: "周报",
    body: "## 本周完成\n- \n\n## 进行中\n- \n\n## 下周计划与风险\n- \n",
  },
  {
    id: "feedback",
    labelKey: "scratchPage.tplFeedback",
    tone: "amber",
    icon: PenLine,
    title: "反馈跟踪表",
    body: "| 反馈项 | 严重度 | 状态 | 处理方案 |\n| :--- | :--- | :--- | :--- |\n|  | P1 | 待确认 |  |\n",
  },
];

export interface ScratchPagePanelProps {
  sessionId?: string;
}

export function ScratchPagePanel({ sessionId }: ScratchPagePanelProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<ScratchPageDraft>(() => readDraft(sessionId));
  const [preview, setPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setDraft(readDraft(sessionId));
    setPreview(false);
  }, [sessionId]);

  const update = (next: ScratchPageDraft) => {
    setDraft(next);
    writeDraft(sessionId, next);
  };

  const insertSnippet = (snippet: string) => {
    setPreview(false);
    const el = bodyRef.current;
    if (!el) {
      const sep = draft.body && !draft.body.endsWith("\n") ? "\n" : "";
      update({ ...draft, body: `${draft.body}${sep}${snippet}` });
      return;
    }
    const start = el.selectionStart ?? draft.body.length;
    const end = el.selectionEnd ?? draft.body.length;
    const before = draft.body.slice(0, start);
    const after = draft.body.slice(end);
    const prefix = before && !before.endsWith("\n") ? "\n" : "";
    const nextBody = `${before}${prefix}${snippet}${after}`;
    update({ ...draft, body: nextBody });
    requestAnimationFrame(() => {
      const pos = start + prefix.length + snippet.length;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const applyTemplate = (tpl: PageTemplate) => {
    setPreview(false);
    update({
      title: draft.title.trim() ? draft.title : tpl.title,
      body: tpl.body,
    });
    requestAnimationFrame(() => bodyRef.current?.focus());
  };

  const copyMarkdown = () => {
    const full = [draft.title.trim() ? `# ${draft.title.trim()}` : "", draft.body.trim()].filter(Boolean).join("\n\n");
    if (!full) return;
    void navigator.clipboard?.writeText(full).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };

  const hasContent = draft.title.trim().length > 0 || draft.body.trim().length > 0;
  const showTemplates = draft.body.trim().length === 0 && !preview;

  return (
    <div className="ff-scratch-page" data-scratch-page>
      <div className="ff-scratch-page__bar">
        <div className="ff-scratch-page__pill" role="toolbar" aria-label={t("scratchPage.toolbarAria")}>
          <button type="button" className="ff-scratch-page__tool" title={t("scratchPage.insertHeading")} aria-label={t("scratchPage.insertHeading")}
            onClick={() => insertSnippet("## ")}>
            <Type size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
          <button type="button" className="ff-scratch-page__tool" title={t("scratchPage.insertChecklist")} aria-label={t("scratchPage.insertChecklist")}
            onClick={() => insertSnippet("- [ ] ")}>
            <ListTodo size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
          <button type="button" className="ff-scratch-page__tool" title={t("scratchPage.insertTable")} aria-label={t("scratchPage.insertTable")}
            onClick={() => insertSnippet("| 列 1 | 列 2 | 列 3 |\n| :--- | :--- | :--- |\n|  |  |  |\n")}>
            <Table2 size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
          <span className="ff-scratch-page__sep" aria-hidden="true" />
          <button type="button" className="ff-scratch-page__tool" aria-pressed={preview}
            title={preview ? t("scratchPage.editMode") : t("scratchPage.previewMode")}
            aria-label={preview ? t("scratchPage.editMode") : t("scratchPage.previewMode")}
            onClick={() => setPreview(v => !v)}>
            {preview ? <Pencil size={14} strokeWidth={1.85} aria-hidden="true" /> : <Eye size={14} strokeWidth={1.85} aria-hidden="true" />}
          </button>
        </div>
        <div className="ff-scratch-page__actions">
          {hasContent && (
            <>
              <button type="button" className="ff-scratch-page__action" title={t("scratchPage.copy")} aria-label={t("scratchPage.copy")} onClick={copyMarkdown}>
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              </button>
              <button type="button" className="ff-scratch-page__action" title={t("scratchPage.clear")} aria-label={t("scratchPage.clear")}
                onClick={() => { setPreview(false); update({ title: "", body: "" }); }}>
                <RotateCcw size={13} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="ff-scratch-page__canvas">
        <div className="ff-scratch-page__doc">
          <input
            type="text"
            className="ff-scratch-page__title"
            value={draft.title}
            placeholder={t("scratchPage.untitled")}
            aria-label={t("scratchPage.titleLabel")}
            onChange={event => update({ ...draft, title: event.currentTarget.value })}
          />
          {showTemplates && (
            <div className="ff-scratch-page__templates" role="group" aria-label={t("scratchPage.templatesAria")}>
              {PAGE_TEMPLATES.map(tpl => {
                const Icon = tpl.icon;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    className="ff-scratch-page__tpl"
                    data-template={tpl.id}
                    data-tone={tpl.tone}
                    onClick={() => applyTemplate(tpl)}
                  >
                    <Icon size={14} strokeWidth={1.8} className="ff-scratch-page__tpl-icon" aria-hidden="true" />
                    <span>{t(tpl.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          )}
          {preview ? (
            <div className="ff-scratch-page__preview">
              {draft.body.trim()
                ? <MarkdownContent content={draft.body} />
                : <p className="ff-scratch-page__empty">{t("scratchPage.emptyPreview")}</p>}
            </div>
          ) : (
            <textarea
              ref={bodyRef}
              className="ff-scratch-page__body"
              value={draft.body}
              placeholder={t("scratchPage.bodyPlaceholder")}
              aria-label={t("scratchPage.bodyLabel")}
              onChange={event => update({ ...draft, body: event.currentTarget.value })}
            />
          )}
        </div>
      </div>
    </div>
  );
}
