import { promises as fs } from "node:fs";
import path from "node:path";
import type { ToolContext } from "../../../tooling/registry/tool-context";
import type { ToolDefinition } from "../../../tooling/registry/tool-registry";
import { McpAuthProxy } from "../../../platform/security/mcp-auth-proxy";
import { requestUserChoice } from "../../../platform/interaction/user-choice";
import { validateSearchApiKey } from "../../../platform/settings/search-backend-filter";
import { readResponseBytes, withPublicResponse } from "../network-guard";
import { resolveContainedPath } from "../path-containment";
import { assertUnprotectedFileTargets } from "../protected-file-targets";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const NETWORK_TIMEOUT_MS = 20_000;

function networkSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(NETWORK_TIMEOUT_MS);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}
type MiniMaxDeps = { readKey: () => string; fetch?: typeof fetch; fetchImage?: (url: string, signal: AbortSignal) => Promise<Buffer> };
const current = { active: () => false, readKey: () => "" };
export function configureMiniMaxCodingPlan(active: () => boolean, readKey: () => string): void {
  current.active = active;
  current.readKey = readKey;
}

function imageMime(bytes: Buffer): string {
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  throw Error("MINIMAX_IMAGE_FORMAT_UNSUPPORTED");
}

async function readApprovedLocalImage(source: string, context: ToolContext | undefined): Promise<Buffer> {
  const root = context?.resolvedWorkspaceRoot;
  if (!root || context?.strictWorkspacePolicy || !context?.runId) throw Error("MINIMAX_IMAGE_WORKSPACE_REQUIRED");
  const location = path.resolve(root, source.replace(/^@/, ""));
  assertUnprotectedFileTargets([location]);
  const selected = resolveContainedPath(root, location);
  if (!selected) throw Error("MINIMAX_IMAGE_WORKSPACE_REQUIRED");
  const stamp = await fs.stat(selected);
  if (!stamp.isFile() || !stamp.size || stamp.size > MAX_IMAGE_BYTES) throw Error("MINIMAX_IMAGE_SIZE_INVALID");
  const sameFile = (candidate: typeof stamp): boolean => stamp.dev === candidate.dev && stamp.ino === candidate.ino && stamp.size === candidate.size
    && stamp.mtimeMs === candidate.mtimeMs && stamp.ctimeMs === candidate.ctimeMs;
  const answer = await requestUserChoice(`允许把工作区图片「${path.relative(root, selected)}」发给 MiniMax 作图像分析吗？`,
    [{ value:"allow", label:"允许发送这张图" }, {value:"cancel",label:"取消"}], "cancel", {runId:context.runId, signal:context.signal});
  if (answer !== "allow") throw Error("MINIMAX_IMAGE_UPLOAD_NOT_APPROVED");
  context.signal?.throwIfAborted();
  if (resolveContainedPath(root, selected) !== selected) throw Error("MINIMAX_IMAGE_WORKSPACE_REQUIRED");
  assertUnprotectedFileTargets([selected]);
  const file = await fs.open(selected, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !sameFile(stat)) throw Error("MINIMAX_IMAGE_CHANGED");
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const live = await fs.stat(selected);
    if (offset !== stat.size || !sameFile(live) || !sameFile(await file.stat())
      || resolveContainedPath(root, selected) !== selected) throw Error("MINIMAX_IMAGE_CHANGED");
    context.signal?.throwIfAborted();
    return data.subarray(0, offset);
  } finally { await file.close(); }
}

async function getImage(source: string, deps: MiniMaxDeps, context?: ToolContext): Promise<string> {
  let bytes: Buffer;
  if (/^https?:\/\//i.test(source)) {
    bytes = await (deps.fetchImage ?? ((url, abort) => withPublicResponse(url, { signal: abort, headers: { Accept: "image/png,image/jpeg,image/webp" } }, async response => {
      if (!response.ok) throw Error("MINIMAX_IMAGE_FETCH_FAILED");
      return (await readResponseBytes(response, MAX_IMAGE_BYTES)).bytes;
    })))(source, networkSignal(context?.signal));
  } else if (source.startsWith("data:")) {
    const match = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(source);
    if (!match || match[1].length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw Error("MINIMAX_IMAGE_FORMAT_UNSUPPORTED");
    bytes = Buffer.from(match[1], "base64");
  } else bytes = await readApprovedLocalImage(source, context);
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw Error("MINIMAX_IMAGE_SIZE_INVALID");
  return `data:${imageMime(bytes)};base64,${bytes.toString("base64")}`;
}

export function createMiniMaxCodingPlanTools(deps: MiniMaxDeps): readonly [ToolDefinition,ToolDefinition] {
  const request = async (kind: "search" | "vlm", body: unknown, signal?: AbortSignal) => {
    const credential = validateSearchApiKey(deps.readKey(), "MiniMax API Key");
    if (!credential.valid) throw Error("MINIMAX_CREDENTIAL_REQUIRED");
    // The official Coding Plan MCP uses these two endpoints and response keys.
    // https://github.com/MiniMax-AI/MiniMax-Coding-Plan-MCP/blob/main/minimax_mcp/server.py
    const endpoint = new URL("https://api.minimaxi.com/v1/coding_plan/" + kind);
    const send = new McpAuthProxy(deps.fetch).forEndpoint(endpoint, () => credential.normalized);
    const reply = await send(endpoint, { method:"POST", body:JSON.stringify(body), signal:networkSignal(signal),
      headers:{"Content-Type":"application/json","MM-API-Source":"Minimax-MCP"} });
    if (!reply.ok) throw Error("MINIMAX_API_REQUEST_FAILED");
    const payload = JSON.parse((await readResponseBytes(reply, 1024 * 1024)).bytes.toString("utf8")) as {base_resp?: {status_code?: unknown};content?: unknown;organic?: unknown;related_searches?: unknown};
    if (payload.base_resp?.status_code !== 0) throw Error("MINIMAX_API_REQUEST_FAILED");
    return { payload, redact: (text: string) => text.split(credential.normalized).join("[REDACTED]") };
  };
  return [
    { id:"minimax-web-search-web_search", name:"MiniMax 联网搜索", description:"通过已配置的 MiniMax Coding Plan 查询公开网页；可能消耗提供商额度。",
      enabled:true, risk:"network", effectKind:"read", verificationPolicy:"none",
      inputSchema:{type:"object",properties:{query:{type:"string",description:"搜索关键词"}},required:["query"]},
      execute:async (args,context) => {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query || query.length > 1000) throw Error("MINIMAX_QUERY_INVALID");
        const {payload,redact}=await request("search",{q:query},context?.signal);
        return redact(JSON.stringify({organic:Array.isArray(payload.organic)?payload.organic:[],related_searches:Array.isArray(payload.related_searches)?payload.related_searches:[]}));
      }},
    { id:"minimax-web-search-understand_image", name:"MiniMax 图片理解",
      description:"用已配置的 MiniMax Coding Plan 分析公网图片或用户批准的工作区 JPEG/PNG/WebP 图片（最多 5 MB）。",
      enabled:true, risk:"input-control", effectKind:"unknown", verificationPolicy:"none", needsContext:true,
      fileTargets: (args, ctx) => {
        const source = typeof args.image_source === "string" ? args.image_source.trim() : "";
        return !source || /^(?:https?:\/\/|data:)/i.test(source) || !ctx?.resolvedWorkspaceRoot ? []
          : [path.resolve(ctx.resolvedWorkspaceRoot, source.replace(/^@/, ""))];
      },
      inputSchema:{type:"object",properties:{prompt:{type:"string",description:"希望分析的问题"},image_source:{type:"string",description:"公开图片 URL 或工作区图片路径"}},required:["prompt","image_source"]},
      execute:async (args,context) => {
        const prompt=typeof args.prompt === "string"?args.prompt.trim():"", source=typeof args.image_source === "string"?args.image_source.trim():"";
        if (!prompt || prompt.length > 4000 || !source) throw Error("MINIMAX_IMAGE_INPUT_INVALID");
        if (!validateSearchApiKey(deps.readKey(),"MiniMax API Key").valid) throw Error("MINIMAX_CREDENTIAL_REQUIRED");
        context?.signal?.throwIfAborted();
        const image = await getImage(source,deps,context);
        context?.signal?.throwIfAborted();
        const {payload,redact}=await request("vlm",{prompt,image_url:image},context?.signal);
        if (typeof payload.content !== "string" || !payload.content) throw Error("MINIMAX_IMAGE_RESPONSE_INVALID");
        return redact(payload.content);
      }}
  ];
}
export const miniMaxCodingPlanTools = createMiniMaxCodingPlanTools({readKey:()=>current.active()?current.readKey():""});
