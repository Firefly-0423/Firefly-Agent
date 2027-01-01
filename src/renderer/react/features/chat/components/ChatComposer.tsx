import { useSlashCommands } from "./SlashCommandMenu";
import { DesktopAsrButton } from "./DesktopAsrButton";
import { Sender } from "@ant-design/x";
import { Popover } from "antd";
import { useContext, useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { useTranslation } from "../../../i18n";
import { resolveAsset } from "../../../../../shared/renderer-base";
import { FIREFLY_AUTO_STICKERS } from "../../../../../shared/firefly-stickers";
import { cancelPendingCompaction } from "./ContextUsageRing";
import type { HarnessTier } from "../../../../../shared/harness-tier";
import type { ContextUsageSnapshot } from "../../../../../shared/context-usage";
import './ModelEffortControl.css';
import { PermissionControl } from "./PermissionControl";
import { ModelEffortControl, type ModelPickerHandle } from "./ModelEffortControl";
import { FloatingComposerControls } from "./FloatingComposer";
import { PendingQueueDock, type PendingQueueDockItem } from "./PendingQueueDock";
import { StepProgressPill } from "./StepProgressPill";
import { smartPunctuate } from "./smart-punctuation";
import { ComposerStopIcon } from "./ComposerStopIcon";
import type { StepProgressSummary } from "./step-progress";

type ChatComposerProps = {
  stepProgress?: StepProgressSummary;
  contextUsage?: ContextUsageSnapshot;
  harnessTier?: HarnessTier;
  onTierChange?: (tier:HarnessTier | null) => Promise<boolean>;
  onSelectModelProfile?: (id: string) => void;
  activeModelProfileId?: string;
  onChooseSticker: (id: string) => void;
  /** 粘贴图片（Ctrl+V 时剪贴板含图片且没有文本）会触发它；由父级落临时文件并追加附件。 */
  onPasteImage?: (file: File) => void;
  onScreenshot: () => void;
  onRemoveAttachment: (index: number) => void;
  onChooseFiles: (files: File[]) => void;
  onChooseWorkspace: () => void;
  onAdjustQueuedMessage?: (id: string) => Promise<boolean>;
  onUnmarkQueuedMessage?: (id: string) => Promise<boolean>;
  onEditQueuedMessage?: (id: string, content: string) => Promise<boolean>;
  onRemoveQueuedMessage?: (id: string) => void;
  onQueueMessage?: (value: string) => void;
  onCancel?: () => void;
  onPlan?: (topic?: string) => Promise<boolean>;
  onOpenChanges?: () => boolean;
  onSubmit: (value: string) => void;
  onChange: (value: string) => void;
  pendingQueue?: PendingQueueDockItem[];
  modelBusy?: boolean;
  attachmentBusy?: boolean;
  onRequireDocumentReadChange?: (value: boolean) => void;
  requireDocumentRead?: boolean;
  attachments: ComposerAttachment[];
  /** 当前会话绑定的项目根路径：计划文件优先落到工作区的 .firefly/ 目录。 */
  workspaceRoot?: string;
  workspaceBindingKey?: string;
  permissionWorkspaceLabel?: string;
  projectTargetPending?: boolean;
  workspaceName?: string;
  /** 当前会话 ID：用于上下文用量与计划模式状态。 */
  conversationId?: string;
  /** 由斜杠命令产生的简短结果提示，例如 "/compact"。 */
  onNotice?: (message: string, tone: "success" | "error") => void;
  /** 输入 "/new" 时在斜杠菜单里开始新任务。 */
  onNewTask?: () => void;
  docked: boolean;
  mode: string;
  value: string;
};

export type ComposerAttachment = {
  imageSendMode?: "direct" | "caption";
  reason?: string;
  status?: string;
  caption?: string;
  hasAnnotations?: boolean;
  previewUrl?: string;
  mime?: string;
  filePath?: string;
  kind: string;
  name: string;
};

/** 粘贴图片的 MIME 白名单，与主进程对截图临时文件的校验保持一致。 */
const PASTE_IMAGE_MIME_WHITELIST = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function PlusIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>;
}

type EnabledSticker = {
  description?: string;
  src: string;
  id: string;
};

/** 把输入框内容拆成正文和贴纸标记：可见正文去掉贴纸标记；非 code 模式下会保留第一个贴纸 ID。 */
type ParsedComposerMessage = { rawContent: string; visibleContent: string; userSticker?: string };

export function parseComposerMessage(mode: string, content: string): ParsedComposerMessage {
  const trimmed = content.trim();
  const visibleContent = trimmed.replace(/\[sticker:[^\]]+\]/gi, "").trim();
  if (mode === "code") return { rawContent: visibleContent, visibleContent, userSticker: undefined };
  const firstSticker = trimmed.match(/\[sticker:([^\]]+)\]/i)?.[1]?.trim();
  return { rawContent: trimmed, visibleContent, userSticker: firstSticker || undefined };
}

/** 把已识别的 `[sticker:id]` 标记从输入文本里拆出来。标记会追加回正文末尾，原文可以无损还原，包括末尾空格。 */
export function splitStickerMarkers(value: string, knownIds: ReadonlySet<string>): { visible: string; markers: string[] } {
  const markers: string[] = [];
  const visible = value.replace(/\[sticker:([^\]]+)\]/gi, (marker, rawId: string) => {
    if (!knownIds.has(rawId.trim())) return marker;
    markers.push(marker);
    return "";
  });
  return { visible, markers };
}

function stickerUrl(src: string): string {
  return src.startsWith("/stickers/") ? resolveAsset(src) : src;
}

// Firefly 自己发送的贴纸，由她自动发出，所以不放进我们的选择器里。
const FIREFLY_OWN_STICKER_IDS = new Set<string>(FIREFLY_AUTO_STICKERS.map(sticker => sticker.id));

/** 用户可以手动发送的贴纸：除了 Firefly 自己保留的之外，其余都可以选。 */
export function pickableStickers<T extends { id: string }>(items: readonly T[]): T[] {
  return items.filter(item => !FIREFLY_OWN_STICKER_IDS.has(item.id));
}

function StickerGrid({ onChoose }: { onChoose: (id: string) => void }) {
  const { t } = useTranslation();
  const [stickers, setStickers] = useState<EnabledSticker[]>([]);

  useEffect(() => {
    let active = true;
    void window.chat?.getEnabledStickers?.().then((items) => {
      if (active) setStickers(pickableStickers(items));
    }).catch(() => {
      if (!active) return;
      setStickers([]);
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="ff-sticker-picker" aria-label={t("composer.stickerList")}>
      {stickers.length === 0 && <span className="ff-sticker-picker__empty">{t("composer.stickerEmpty")}</span>}
      {stickers.map((sticker) => (
        <button type="button" key={sticker.id} title={sticker.description ?? sticker.id} onClick={() => onChoose(sticker.id)}>
          <img src={stickerUrl(sticker.src)} alt={sticker.description ?? sticker.id} draggable={false} />
        </button>
      ))}
    </div>
  );
}

/** “+”菜单里能看到的入口；不支持贴纸的模式不显示贴纸。 */
export function composerAddMenuEntries(supportsStickers: boolean): Array<"upload" | "screenshot" | "sticker"> {
  return supportsStickers ? ["upload", "screenshot", "sticker"] : ["upload", "screenshot"];
}

function PaperclipIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m21 11.5-8.6 8.6a5.2 5.2 0 0 1-7.4-7.4l8.6-8.6a3.5 3.5 0 0 1 5 5l-8.7 8.7a1.8 1.8 0 0 1-2.5-2.5l7.9-7.9" /></svg>;
}

function CameraFrameIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2" /><rect x="8" y="8" width="8" height="8" rx="1.5" /></svg>;
}

function SmileIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M8.5 14.2a4.2 4.2 0 0 0 7 0M9 9.6h.01M15 9.6h.01" /></svg>;
}

/** 唯一的“+”入口：上传文件、截图，或选择贴纸。 */
function ComposerAddMenu({ supportsStickers, attachmentBusy, onUpload, onScreenshot, onChooseSticker }: {
  supportsStickers: boolean;
  attachmentBusy: boolean;
  onUpload: () => void;
  onScreenshot: () => void;
  onChooseSticker: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"menu" | "stickers">("menu");
  const close = () => { setOpen(false); setView("menu"); };
  const entries = composerAddMenuEntries(supportsStickers);

  const menu = (
    <div className="ff-add-menu">
      <span className="ff-add-menu__title">{t("composer.addMenuTitle")}</span>
      {entries.includes("upload") && (
        <button type="button" className="ff-add-menu__item" aria-label={t("composer.uploadFile")} disabled={attachmentBusy} onClick={() => { close(); onUpload(); }}>
          <PaperclipIcon /><span>{t("composer.uploadFile")}</span>
        </button>
      )}
      {entries.includes("screenshot") && (
        <button type="button" className="ff-add-menu__item" aria-label={t("composer.screenshot")} onClick={() => { close(); onScreenshot(); }}>
          <CameraFrameIcon /><span>{t("composer.screenshot")}</span><small>Alt+Shift+S</small>
        </button>
      )}
      {entries.includes("sticker") && (
        <button type="button" className="ff-add-menu__item" aria-label={t("composer.stickerPicker")} onClick={() => setView("stickers")}>
          <SmileIcon /><span>{t("composer.stickerPicker")}</span>
        </button>
      )}
    </div>
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => { setOpen(next); if (!next) setView("menu"); }}
      trigger="click"
      placement="topLeft"
      rootClassName="ff-add-popover"
      content={view === "stickers" ? (
        <div className="ff-add-menu ff-add-menu--stickers">
          <button type="button" className="ff-add-menu__back" onClick={() => setView("menu")}><span aria-hidden="true">‹</span><span>{t("composer.stickerPicker")}</span></button>
          <StickerGrid onChoose={(id) => { onChooseSticker(id); close(); }} />
        </div>
      ) : menu}
    >
      <button type="button" className="ff-composer__icon-button ff-composer__add-button" aria-label={t("composer.addMenuTitle")} title={t("composer.addMenuTitle")}>
        <PlusIcon />
      </button>
    </Popover>
  );
}

/** 文件夹图标的路径数据，两种图标都基于 48×48 视口。 */
const FOLDER_PATHS = [
  "M5 8C5 6.89543 5.89543 6 7 6H19L24 12H41C42.1046 12 43 12.8954 43 14V40C43 41.1046 42.1046 42 41 42H7C5.89543 42 5 41.1046 5 40V8Z",
  "M14 22L19 27L14 32",
  "M26 32H34",
];
const CODE_FOLDER_PATHS = [
  "M43 23V14C43 12.8954 42.1046 12 41 12H24L19 6H7C5.89543 6 5 6.89543 5 8V40C5 41.1046 5.89543 42 7 42H22",
  "M38 29L43 34L38 39",
  "M30 29L25 34L30 39",
];

function FolderIcon() {
  return (
    <svg className="ff-composer__terminal-folder-icon" width="24" height="24" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      {FOLDER_PATHS.map((d) => <path key={d} d={d} />)}
    </svg>
  );
}

function CodeFolderIcon() {
  return (
    <svg className="ff-composer__code-folder-icon" width="24" height="24" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      {CODE_FOLDER_PATHS.map((d) => <path key={d} d={d} />)}
    </svg>
  );
}

function ChevronIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>;
}

type AttachmentVisualKind = "pdf" | "doc" | "sheet" | "code" | "text" | "file";

function classifyAttachment(attachment: ComposerAttachment): { kind: AttachmentVisualKind; badge: string } {
  const ext = (attachment.name.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
  if (ext === "pdf") return { kind: "pdf", badge: "PDF" };
  if (["doc", "docx", "rtf", "odt"].includes(ext)) return { kind: "doc", badge: ext.toUpperCase() };
  if (["xls", "xlsx", "csv", "tsv"].includes(ext)) return { kind: "sheet", badge: ext.toUpperCase() };
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "c", "cpp", "h", "css", "html", "json", "yaml", "yml", "sql", "sh"].includes(ext)) {
    return { kind: "code", badge: ext.toUpperCase() };
  }
  if (["md", "txt", "log", "ppt", "pptx"].includes(ext)) return { kind: "text", badge: ext.toUpperCase() };
  return { kind: "file", badge: ext ? ext.toUpperCase() : "FILE" };
}

function CloseGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

function AttachmentKindIcon({ kind }: { kind: AttachmentVisualKind }) {
  if (kind === "code") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m8 9-3 3 3 3M16 9l3 3-3 3M13.5 7l-3 10" />
      </svg>
    );
  }
  if (kind === "sheet") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="4" y="4" width="16" height="16" rx="2.5" />
        <path d="M4 10h16M10 4v16" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </svg>
  );
}

export function ChatComposer(props: ChatComposerProps) {
  const {
    value, mode, docked, onNewTask, onNotice, conversationId, workspaceName, workspaceRoot, workspaceBindingKey,
    permissionWorkspaceLabel, projectTargetPending,
    attachments, requireDocumentRead = false, onRequireDocumentReadChange, attachmentBusy = false,
    modelBusy = false, pendingQueue = [], onChange, onSubmit, onPlan, onOpenChanges, onCancel, onQueueMessage,
    onRemoveQueuedMessage, onEditQueuedMessage, onAdjustQueuedMessage, onUnmarkQueuedMessage, onChooseWorkspace,
    onChooseFiles, onRemoveAttachment, onScreenshot, onPasteImage, onChooseSticker,
    activeModelProfileId, onSelectModelProfile, stepProgress,
  } = props;
  const notifiedSession = useRef<string | undefined>(undefined);
  useEffect(() => { notifiedSession.current = undefined; },[conversationId]);
  const notifyDraftStarted = () => {
    if (!conversationId || notifiedSession.current === conversationId) return;
    notifiedSession.current = conversationId;
    cancelPendingCompaction(conversationId);
  };
  const fileInputRef = useRef<HTMLInputElement>(null);
  const compositionActiveRef = useRef(false);
  const [enabledStickers, setEnabledStickers] = useState<EnabledSticker[]>([]);
  const { t } = useTranslation();
  const supportsWorkFiles = ["work", "code"].includes(mode);
  const supportsPermission = supportsWorkFiles;
  const supportsStickers = mode !== "code";
  const requiresWorkspace = supportsWorkFiles;
  const missingWorkspace = requiresWorkspace && !workspaceName;
  const composerDisabled = !modelBusy && missingWorkspace;
  const placeholder = mode === "chat" ? t("composer.placeholderChat")
    : missingWorkspace ? t("composer.placeholderTaskNoWorkspace") : t("composer.placeholderTask");
  const markerIds = supportsStickers
    ? [...value.matchAll(/\[sticker:([^\]]+)\]/gi)].map((match) => match[1].trim()).filter(Boolean)
    : [];
  const seenCount = new Map<string, number>();
  const selectedStickers = markerIds
    .map((id) => {
      const occurrence = seenCount.get(id) ?? 0;
      seenCount.set(id, occurrence + 1);
      return { id, occurrence, sticker: enabledStickers.find((item) => item.id === id) };
    })
    .filter((item): item is { id: string; occurrence: number; sticker: EnabledSticker } => Boolean(item.sticker));

  // 草稿字符串始终保留 `[sticker:id]` 标记。输入框只显示用户自己输入的文字；识别出来的贴纸只出现一次，
  // 以可删除的缩略图形式放在输入框上方。没识别出的标记仍然可见，避免变成看不见的文字。
  const { visible: visibleValue, markers: hiddenMarkers } = supportsStickers
    ? splitStickerMarkers(value, new Set(enabledStickers.map((item) => item.id)))
    : { visible: value, markers: [] as string[] };
  const withStickerMarkers = (typed: string) => `${typed}${hiddenMarkers.join("")}`;

  useEffect(() => {
    let alive = true;
    void window.chat?.getEnabledStickers?.().then((items) => {
      if (alive) setEnabledStickers(items);
    }).catch(() => {
      if (alive) setEnabledStickers([]);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 删除第 targetIndex 个同 ID 的贴纸标记，然后合并多余的空格
  const removeSelectedSticker = (id: string, targetIndex: number) => {
    let seen = -1;
    const stripped = value.replace(/\[sticker:([^\]]+)\]/gi, (marker, rawId: string) => {
      if (rawId.trim() !== id) return marker;
      seen += 1;
      return seen === targetIndex ? "" : marker;
    });
    onChange(stripped.replace(/ {2,}/g, " ").trim());
  };

  const hasComposerHeader = attachments.length > 0 || selectedStickers.length > 0;

  // 空页面和对话中是同一个输入框：文字在上，权限、工作区、模型、语音和发送都在框内底部一行；只有宽度随 docked 切换。
  const permissionControl = supportsPermission ? <PermissionControl projectScope={conversationId && workspaceRoot && workspaceBindingKey ? {
    sessionId: conversationId, workspaceRoot, workspaceLabel: permissionWorkspaceLabel, bindingKey: workspaceBindingKey, profileId: activeModelProfileId,
  } : undefined} projectTargetPending={projectTargetPending} /> : null;
  const floatingControls = useContext(FloatingComposerControls);
  const modelPickerRef = useRef<ModelPickerHandle>(null);
  const modelControl = onSelectModelProfile
    ? <ModelEffortControl pickerRef={modelPickerRef} sessionId={conversationId} activeProfileId={activeModelProfileId} onSelectModelProfile={onSelectModelProfile} />
    : null;

  // Sender 的 onKeyDown 声明在 Element 层级；函数体只用基类属性，参数随组件声明放宽
  const slash = useSlashCommands({
    value: visibleValue, scope: mode, conversationId, busy: modelBusy,
    onPlan: mode === "code" && !pendingQueue.length && !attachmentBusy && !projectTargetPending ? onPlan : undefined,
    onOpenModel: onSelectModelProfile ? () => modelPickerRef.current?.openForSession(conversationId) : undefined,
    onOpenChanges: supportsWorkFiles ? onOpenChanges : undefined,
    onChange: (next) => onChange(withStickerMarkers(next)), onNewTask, onNotice,
  });

  const handleSenderKeyDown = (event: KeyboardEvent<Element>) => {
    // 斜杠菜单打开时，接管 ↑ ↓ Enter Tab Esc
    if (slash.onKeyDown(event)) return false;
    const plainEnter = event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    if (!modelBusy || !plainEnter) return;
    const native = event.nativeEvent as globalThis.KeyboardEvent;
    if (compositionActiveRef.current || native.isComposing || native.keyCode === 229) return;
    event.preventDefault();
    if (!slash.submit(visibleValue) && value.trim()) onQueueMessage?.(value);
    // Sender 会先调用 onKeyDown；返回 false 可以阻止它继续走内置的提交逻辑。
    return false;
  };

  // Ctrl+V 粘贴图片：只有剪贴板里没有 text/plain、且含白名单内图片时才拦截默认粘贴。
  // 浏览器剪贴板经常同时带 text/plain 和 image/png（复制网页富文本），如果一律拦截，用户想粘的文字就没了。
  // 大小限制与临时文件由父级的 handlePastedImage 负责。
  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    const data = event.clipboardData;
    if (data?.items?.length || data?.types?.length) notifyDraftStarted();
    if (!onPasteImage || !data) return;
    if (Array.from(data.types).includes("text/plain")) return;
    const image = Array.from(data.items).find((item) => item.kind === "file" && PASTE_IMAGE_MIME_WHITELIST.has(item.type));
    const file = image?.getAsFile();
    if (file == null) return;
    event.preventDefault();
    onPasteImage(file);
  };

  return (
    <div
      className={`ff-composer-stack ${docked ? "is-docked" : "is-centered"}`}
      onCompositionStartCapture={() => { compositionActiveRef.current = true; }}
      onCompositionEndCapture={() => { compositionActiveRef.current = false; }}
    >
      {stepProgress && <StepProgressPill {...stepProgress} />}
      <PendingQueueDock
        onRemove={onRemoveQueuedMessage}
        onUnmark={onUnmarkQueuedMessage}
        onAdjust={onAdjustQueuedMessage}
        onEdit={onEditQueuedMessage}
        adjustmentAvailable={modelBusy}
        items={pendingQueue}
      />
      {slash.menu}
      <div className="ff-composer-shell">
        <input
          ref={fileInputRef}
          className="ff-composer__file-input"
          multiple
          type="file"
          accept=".txt,.md,.json,.csv,.log,.docx,.xlsx,.pptx,.pdf,.png,.jpg,.jpeg,.webp,.gif,.bmp"
          onChange={(event) => {
            const picked = Array.from(event.currentTarget.files ?? []);
            if (picked.length > 0) onChooseFiles(picked);
            event.currentTarget.value = "";
          }}
        />
        <Sender
          rootClassName="ff-composer"
          value={visibleValue}
          placeholder={placeholder}
          // 运行中使用 Sender 自带的停止按钮；Enter 入队由 onKeyDown 在内置提交前处理。
          loading={modelBusy}
          disabled={composerDisabled}
          autoSize={{ minRows: 2, maxRows: 7 }}
          onChange={(next) => {
            if (next !== visibleValue) notifyDraftStarted();
            onChange(withStickerMarkers(
              document.documentElement.hasAttribute("data-smart-punctuation") ? smartPunctuate(visibleValue,next) : next,
            ));
          }}
          onPaste={handlePaste}
          onCancel={onCancel}
          onKeyDown={handleSenderKeyDown}
          onSubmit={(submitValue) => {
            if (slash.submit(submitValue)) return;
            const full = withStickerMarkers(submitValue);
            if (!full.trim()) return;
            onSubmit(full);
          }}
          suffix={(actionNode, { components }) => {
            const send = modelBusy ? (
              <components.LoadingButton
                title={t("composer.stopRun")}
                aria-label={t("composer.stopRun")}
                icon={<ComposerStopIcon title={t("composer.stopRun")} />}
              />
            ) : hiddenMarkers.length > 0 && !visibleValue.trim() ? (
              // 只有一个贴纸也算一条完整消息，即使文字框是空的。
              <span className="ff-composer__send-sticker"><components.SendButton disabled={composerDisabled} /></span>
            ) : actionNode;
            return (
              <div className="ff-composer__suffix">
                {floatingControls}
                {modelControl}
                <DesktopAsrButton key={`${mode}:${conversationId ?? "new"}:${workspaceRoot ?? ""}`} onText={text => { notifyDraftStarted(); onChange(`${value}${value && !/\s$/.test(value) ? " " : ""}${text}`); }} />
                {send}
              </div>
            );
          }}
          header={hasComposerHeader ? (
            <div className="ff-composer__attachments" aria-label={t("composer.attachmentsLabel")}>
              {attachments.map((attachment, index) => {
                const isImage = attachment.kind === "image" && Boolean(attachment.previewUrl);
                if (isImage) {
                  return (
                    <div
                      className="ff-composer__attachment is-image"
                      data-variant="media"
                      key={`${attachment.filePath ?? attachment.name}-${index}`}
                    >
                      <img src={attachment.previewUrl} alt={attachment.name} draggable={false} />
                      <span className="ff-composer__attachment-overlay" title={attachment.name}>{attachment.name}</span>
                      <button type="button" className="ff-composer__attachment-remove" aria-label={t("composer.removeAttachment", { name: attachment.name })} onClick={() => onRemoveAttachment(index)}><CloseGlyph /></button>
                    </div>
                  );
                }
                const meta = classifyAttachment(attachment);
                const subtitle = attachment.status === "error"
                  ? (attachment.reason ?? meta.badge)
                  : attachment.status === "processing"
                    ? `${meta.badge} · …`
                    : meta.badge;
                return (
                  <div
                    className={`ff-composer__attachment is-file${attachment.status === "error" ? " is-error" : ""}`}
                    data-variant="file"
                    data-file-kind={meta.kind}
                    key={`${attachment.filePath ?? attachment.name}-${index}`}
                  >
                    <span className="ff-composer__attachment-icon" aria-hidden="true">
                      <AttachmentKindIcon kind={meta.kind} />
                    </span>
                    <span className="ff-composer__attachment-info">
                      <span className="ff-composer__attachment-name" title={attachment.name}>{attachment.name}</span>
                      <span className="ff-composer__attachment-meta">{subtitle}</span>
                    </span>
                    <button type="button" className="ff-composer__attachment-remove" aria-label={t("composer.removeAttachment", { name: attachment.name })} onClick={() => onRemoveAttachment(index)}><CloseGlyph /></button>
                  </div>
                );
              })}
              {selectedStickers.map(({ id, occurrence, sticker }) => (
                <div className="ff-composer__attachment ff-composer__attachment--sticker" data-variant="media" key={`${id}-${occurrence}`}>
                  <img src={stickerUrl(sticker.src)} draggable={false} alt={sticker.description ?? t("composer.stickerSelected")} />
                  <button className="ff-composer__attachment-remove" onClick={() => removeSelectedSticker(id, occurrence)} type="button" aria-label={t("composer.removeSticker")}><CloseGlyph /></button>
                </div>
              ))}
            </div>
          ) : undefined}
          prefix={
            <div className="ff-composer__prefix-actions">
              <ComposerAddMenu
                supportsStickers={supportsStickers}
                attachmentBusy={attachmentBusy}
                onUpload={() => fileInputRef.current?.click()}
                onScreenshot={onScreenshot}
                onChooseSticker={onChooseSticker}
              />
              {supportsWorkFiles && (
                <button type="button" className="ff-composer__footer-button ff-composer__workspace" aria-label={t("composer.workspaceChoose")} title={workspaceName ?? t("composer.workspaceChoose")} onClick={onChooseWorkspace}>
                  {mode === "code" ? <CodeFolderIcon /> : <FolderIcon />}
                  <span>{workspaceName ?? (docked ? t("composer.workspaceFolder") : t("composer.workspaceEnter"))}</span>
                  <ChevronIcon />
                </button>
              )}
              {permissionControl}
            </div>
          }
        />
        {(mode === "work" || mode === "code") && attachments.some((attachment) => attachment.kind === "document") && (
          <div className="ff-composer__footer">
            <label className="ff-composer__read-requirement">
              <input type="checkbox" checked={requireDocumentRead} onChange={(event) => onRequireDocumentReadChange?.(event.target.checked)} />
              {t("composer.requireDocumentRead")}
            </label>
          </div>
        )}
      </div>
    </div>
  );
}
