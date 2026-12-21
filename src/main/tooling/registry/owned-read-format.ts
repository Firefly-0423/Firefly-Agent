import type { ToolDefinition } from "./tool-registry";

type Args = Record<string, unknown>;
type ReadProfile = {
  example: Args;
  window?: { arg: string; limit: number };
  project?: (value: string) => string;
};

function head(text: string, max: number): string {
  if (text.length <= max) return text;
  // Never end a preview between surrogate halves.
  const end = text.charCodeAt(max - 1);
  return text.slice(0, end >= 0xd800 && end <= 0xdbff ? max - 1 : max);
}

function textPreview(text: string, suffix = ""): string {
  const body = suffix ? text.slice(0, -suffix.length) : text;
  const preview = head(body, 1200);
  return preview === body ? text : preview + "\n[仅显示部分正文；用 response_format=detailed 查看完整结果。]" + suffix;
}
function notePreview(text: string): string {
  // Only the note reader's actual trailing receipt is special. No content-derived identity.
  const receipt = text.match(/\n\n---\ncontentHash: [a-f0-9]{64}$/)?.[0];
  return receipt ? textPreview(text, receipt) : text;
}
function knownTextPreview(text: string): string {
  if (text.startsWith("[错误]") || text.startsWith("MEMORY_") || text.startsWith('{"success":false')) return text;
  return textPreview(text);
}
function obj(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function projectedRows(key: string, valid: (value: Args) => boolean, shorten?: string) {
  return (raw: string): string => {
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return raw; }
    if (!obj(value) || !valid(value)) return raw; // errors, unfamiliar states and receipts stay intact
    const all = value[key]; if (!Array.isArray(all)) return raw;
    let trimmed = false;
    const rows = all.slice(0, 12).map(item => {
      if (!shorten || !obj(item)) return item;
      const original = item[shorten];
      if (typeof original !== "string") return item;
      const preview = head(original, 180);
      if (preview === original) return item;
      trimmed = true;
      return { ...item, [shorten]: preview + "…", previewTruncated: true };
    });
    return JSON.stringify({ ...value, [key]: rows, presentation: {
      available: all.length, returned: rows.length, truncated: rows.length !== all.length || trimmed,
    } });
  };
}

// An explicit owner-site opt-in, not a generic ToolRegistry/transport hook. Native page controls
// are preferable to discarding data: git_diff still produces its real incomplete-file/line evidence.
const profiles: Record<string, ReadProfile> = {
  git_diff: { example: {}, window: { arg: "maxPatchLines", limit: 16 } },
  git_log: { example: {}, window: { arg: "maxCount", limit: 8 } },
  git_status: { example: {}, project: projectedRows("files", v => v.state === "ready") },
  ast_grep_search: { example: { pattern: "function $F() {}" }, project: projectedRows("matches", v => v.success === true, "text") },
  lsp: { example: { operation: "workspaceSymbol", query: "example" }, project: projectedRows("items", v => typeof v.serverId === "string") },
  web_search: { example: { query: "example" }, project: projectedRows("results", v => v.success === true, "snippet") },
  user_memory: { example: { query: "example" }, project: knownTextPreview },
  imported_docs: { example: { query: "example" }, project: knownTextPreview },
  read_memory: { example: {}, project: knownTextPreview },
  recall_history: { example: { query: "example" }, project: raw => /^\[recall_history\] 找到 \d+ 条/.test(raw) ? textPreview(raw) : raw },
  obsidian_list_files: { example: {}, project: knownTextPreview },
  obsidian_search: { example: { query: "example" }, project: knownTextPreview },
  obsidian_read_file: { example: { path: "notes/example.md" }, project: notePreview },
  obsidian_read_section: { example: { path: "notes/example.md", headingPath: ["Example"] }, project: knownTextPreview },
};

// Only an unregistered leaf and declarative metadata can be composed here. A pre-existing
// registered ToolDefinition (including an MCP/plugin executor) is never re-dispatched.
export function defineOwnedRead(
  definition: Omit<ToolDefinition, "execute">,
  leaf: ToolDefinition["execute"],
): ToolDefinition {
  if (definition.effectKind !== "read" || !Object.hasOwn(profiles, definition.id)) return { ...definition, execute: leaf };
  const profile = profiles[definition.id];
  return { ...definition, inputSchema: { ...definition.inputSchema, properties: {
    ...definition.inputSchema.properties, response_format: { type: "string", enum: ["concise", "detailed"],
      description: "concise 使用短预览或原生短分页；detailed（默认）保留原输出。" },
  } }, execute: async (input, context) => {
    if (input.response_format === undefined) return leaf(input, context);
    const { response_format: format, ...args } = input;
    if (format === "detailed") return leaf(args, context);
    if (format !== "concise") {
      const cause = "response_format 必须为 concise 或 detailed。";
      return JSON.stringify({ success: false, errorCode: "INVALID_RESPONSE_FORMAT", error: cause, cause, retryable: false,
        example: { name: definition.id, arguments: { ...profile.example, response_format: "concise" } } });
    }
    if (profile.window) {
      const { arg, limit } = profile.window;
      if (args[arg] === undefined) args[arg] = limit;
      else if (typeof args[arg] === "number" && Number.isFinite(args[arg])) args[arg] = Math.min(limit, args[arg]);
    }
    const result = await leaf(args, context);
    return profile.project ? profile.project(result) : result;
  } };
}
