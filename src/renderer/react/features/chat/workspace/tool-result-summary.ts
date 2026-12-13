import type { ToolExecutionRecord } from "../../../../../shared/chat-types";

type SummaryKind = "listed" | "read" | "changed" | "command" | "completed" | "running" | "error";
type Summary = { key: `workspace.resultSummary.${SummaryKind}`; count?: number };
const SUMMARIZED_TOOLS = new Set(["list_dir", "read_file", "write_file", "str_replace", "apply_patch", "run_shell", "run_command"]);

/** Only metadata reaches the collapsed row; result bytes remain in the expandable body. */
export function toolResultSummary(tool: Pick<ToolExecutionRecord, "name" | "result" | "status">): Summary {
  const summary = (kind: SummaryKind, count?: number): Summary => ({ key: `workspace.resultSummary.${kind}`, ...(count === undefined ? {} : { count }) });
  if (tool.status !== "success") return summary(tool.status);
  if (!SUMMARIZED_TOOLS.has(tool.name)) return summary("completed");
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(tool.result ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch { /* Plain text is also a valid tool result. */ }
  // A tool that states success wins over a non-zero exit code: run_shell reports a search with no match as success with exitCode 1.
  const statedSuccess = data.success === true || data.ok === true;
  if (data.success === false || data.ok === false || (!statedSuccess && (data.error || data.errorCode
    || (typeof data.exitCode === "number" && data.exitCode !== 0)))) return summary("error");
  switch (tool.name) {
    case "list_dir": {
      if (Array.isArray(data.entries)) return summary("listed", data.entries.length);
      // Desktop list_dir returns a text header; the web demo returns JSON.
      const count = /^dir: [^\r\n]*\r?\ncount: (\d+)(?: \([^\r\n]*\))?(?:\r?\n|$)/.exec(tool.result ?? "")?.[1];
      return count !== undefined && Number.isSafeInteger(Number(count)) ? summary("listed", Number(count)) : summary("completed");
    }
    case "read_file": return summary("read", 1);
    case "write_file":
    case "str_replace": return summary("changed", 1);
    case "apply_patch": {
      if (Array.isArray(data.changes) && data.changes.every(change => change && typeof change.file === "string")) {
        return summary("changed", new Set(data.changes.map(change => change.file)).size);
      }
      return Array.isArray(data.files) ? summary("changed", data.files.length) : summary("completed");
    }
    case "run_shell":
    case "run_command": return summary("command");
    default: return summary("completed");
  }
}

/** Extracts a short, human-readable detail (e.g. path or entry names) without dumping raw JSON. */
export function toolResultDetail(tool: Pick<ToolExecutionRecord, "name" | "result" | "status">): string | undefined {
  if (!tool.result) return undefined;
  let data: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(tool.result);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!data) return undefined;
  if (tool.name === "list_dir" && Array.isArray(data.entries) && data.entries.length > 0) {
    const names = data.entries
      .slice(0, 3)
      .map(entry => (typeof entry === "string" ? entry : entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string" ? (entry as { name: string }).name : null))
      .filter((entry): entry is string => Boolean(entry));
    if (names.length > 0) return data.entries.length > 3 ? `${names.join(", ")} …` : names.join(", ");
  }
  const path = typeof data.path === "string" ? data.path : typeof data.filePath === "string" ? data.filePath : undefined;
  if (path) return path;
  if (tool.name === "apply_patch") {
    const files = Array.isArray(data.changes)
      ? data.changes.map(c => (c && typeof c === "object" && typeof (c as { file?: unknown }).file === "string" ? (c as { file: string }).file : null)).filter((f): f is string => Boolean(f))
      : Array.isArray(data.files)
        ? data.files.filter((f): f is string => typeof f === "string")
        : [];
    const unique = [...new Set(files)];
    if (unique.length > 0) return unique.length > 3 ? `${unique.slice(0, 3).join(", ")} …` : unique.join(", ");
  }
  if ((tool.name === "run_shell" || tool.name === "run_command") && typeof data.exitCode === "number") {
    return `exit ${data.exitCode}`;
  }
  return undefined;
}
