import { isIP } from "node:net";
import { isBlockedPublicHostname, isPublicNetworkAddress, normalizeHost } from "../../../platform/security/public-egress-policy";
import { defineOwnedRead } from "../../../tooling/registry/owned-read-format";
import type { ToolDefinition } from "../../../tooling/registry/tool-registry";
import type { ToolContext } from "../../../tooling/registry/tool-context";
import {
  createPinnedNoRedirectFetch,
  type PinnedEgressDependencies,
} from "../../../platform/security/public-egress-fetch";
import { assertPublicQueryAllowed } from "./public-query-config";
import { TtlResultCache } from "./ttl-result-cache";

let egressDeps: PinnedEgressDependencies | undefined;
export function setWebSearchEgressDeps(deps?: PinnedEgressDependencies): void {
  egressDeps = deps;
}
export function resetWebSearchEgressDeps(): void { egressDeps = undefined; }
interface WebSearchResult { title: string; url: string; snippet: string; source?: string }
interface WebSearchOutput { success: true; query: string; resultCount: number; results: WebSearchResult[] }
const cachedSearches = new TtlResultCache<WebSearchOutput>(30 * 60_000);
export function clearWebSearchCache(): void { cachedSearches.clear(); }
function truncateSnippet(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length > 500) return normalized.slice(0, 500) + "...";
  return normalized;
}
function searchOutput(query: string, results: WebSearchResult[]): WebSearchOutput {
  return { success: true, query, resultCount: results.length, results };
}
type SearchRequest = { endpoint: string; headers: Record<string, string>; body: string };
async function performSearch<T>(
  makeRequest: () => SearchRequest, signal: AbortSignal | undefined,
  parse: (payload: T) => WebSearchOutput,
): Promise<WebSearchOutput> {
  const cancellation = new AbortController();
  const deadline = setTimeout(() => cancellation.abort(), 20_000);
  const combined = signal ? AbortSignal.any([signal, cancellation.signal]) : cancellation.signal;
  try {
    const request = makeRequest();
    const pinnedFetch = createPinnedNoRedirectFetch(
      { deniedErrorCode: "WEB_SEARCH_EGRESS_DENIED" },
      egressDeps,
    );
    const reply = await pinnedFetch(request.endpoint, {
      method: "POST",
      signal: combined,
      headers: request.headers,
      body: request.body,
    });
    if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
    return parse(await reply.json() as T);
  } catch (failure) {
    const detail = failure instanceof Error ? failure.message : String(failure);
    throw new Error(`搜索失败：${detail}`);
  } finally { clearTimeout(deadline); }
}
async function anySearchSearch(query: string, signal?: AbortSignal): Promise<WebSearchOutput> {
  return performSearch<{ data: { results?: Array<{ title: string; url: string; content: string; snippet: string }> } }>(() => {
    return { endpoint: "https://api.anysearch.com/v1/search", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, max_results: 8 }) };
  }, signal, payload => {
    const rows = payload?.data?.results;
    if (!Array.isArray(rows)) throw new Error("E_SEARCH_INVALID_RESPONSE");
    const results = rows.slice(0, 8).flatMap(item => {
      if (!item || typeof item.title !== "string" || !item.title.trim() || typeof item.url !== "string") return [];
      let url: URL;
      try { url = new URL(item.url); } catch { return []; }
      const host = normalizeHost(url.hostname);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
          isBlockedPublicHostname(host) || (isIP(host) && !isPublicNetworkAddress(host))) return [];
      const text = typeof item.content === "string" && item.content ? item.content : item.snippet;
      return [{ title: item.title.trim(), url: url.href, snippet: truncateSnippet(typeof text === "string" ? text : "") }];
    });
    if (rows.length && !results.length) throw new Error("E_SEARCH_INVALID_RESPONSE");
    return searchOutput(query, results);
  });
}
async function executeWebSearch(args: Record<string, unknown>, ctx?: ToolContext): Promise<string> {
  assertPublicQueryAllowed("web_search", ctx);
  const phrase = String(args.query ?? "").trim();
  if (!phrase) throw new Error("E_SEARCH_QUERY_EMPTY");
  const identity = phrase.replace(/\s+/g, " ");
  const saved = cachedSearches.get(identity);
  if (saved) return JSON.stringify({ ...saved.value, cached: true, cachedAt: new Date(saved.at).toISOString() });
  const response = await anySearchSearch(phrase, ctx?.signal);
  assertPublicQueryAllowed("web_search", ctx);
  cachedSearches.set(identity, response);
  return JSON.stringify(response);
}
const HANDLER_web_search = executeWebSearch;
export const webSearchTool: ToolDefinition = defineOwnedRead({
  "id": "web_search",
  "name": "联网搜索",
  "description": "搜索互联网获取实时信息。返回搜索结果的标题、链接和摘要。\n\n何时用：\n- 用户问'最近有什么新闻''搜一下 xxx 怎么用''xxx 是什么'\n- 用户问的事需要联网才能知道（股价、赛事、最新技术）\n- 用户只给关键词，没给具体网址\n\n不要用于：\n- 用户已经给了明确网址 -> 用 fetch_url\n- 用户问本机文件 -> read_file / list_dir\n- 能凭已有知识直接回答的简单问题\n\n参数：query（必填，搜索关键词）。",
  "enabled": true,
  "risk": "network",
  "effectKind": "read",
  "verificationPolicy": "none",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": {
        "type": "string",
        "description": "搜索关键词"
      }
    },
    "required": [
      "query"
    ]
  }
}, HANDLER_web_search);
