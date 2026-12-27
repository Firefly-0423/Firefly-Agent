import * as fs from "node:fs";
import { findPromptPath, findFirstPartyPromptPath } from "../storage/external-content-paths";

/**
 * 读取 prompts 目录下的 Markdown/文本文件。
 * 找不到或读取失败都返回空字符串，调用方不会因缺 prompt 而崩溃。
 */
export function loadPromptFile(filename: string): string {
  try {
    const located = findPromptPath(filename);
    return located ? fs.readFileSync(located, "utf8").trim() : "";
  } catch {
    return "";
  }
}

/** Read installed instructions; editable profile prompts cannot override them. */
export function loadFirstPartyPromptFile(filename: string): string {
  try {
    const located = findFirstPartyPromptPath(filename);
    return located ? fs.readFileSync(located, "utf8").trim() : "";
  } catch {
    return "";
  }
}

export function requirePromptContent(filename: string, content: string): string {
  if (!content.trim()) throw Object.assign(new Error("Missing required installed prompt: " + filename), { code: "E_CONTEXT_FAILURE" });
  return content;
}
