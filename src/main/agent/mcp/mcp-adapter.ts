// MCP Adapter — 将 MCP server 的工具发现和调用适配到 ToolRegistry
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpSseClientTransport } from "./mcp-sse-client-transport";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ToolDefinition, toolRegistry, type ToolEffectKind } from "../../tooling/registry/tool-registry";
import type { ToolRiskLevel } from "../../platform/permission/permission-policy";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import type { ToolContext } from "../../tooling/registry/tool-context";
import { createAbortError, isCancellationError, raceWithSignal } from "../../base/utils/abort-utils";
import { createMcpInputCompiler } from "./mcp-input-contract";
import { createMcpSchemaValidator, discoverMcpToolCatalog } from "./mcp-tool-catalog";
import { classifyMcpFailure, isMcpAuthFailure } from "./mcp-failure";
import { logger, LogTag } from "../../base/logging/logger";
import { buildMinimalHelperEnv } from "../../base/security/child-process-env";
import { McpAuthProxy } from "../../platform/security/mcp-auth-proxy";
import { EgressPolicyDeniedError } from "../../platform/security/egress-policy-denied-error";
import { mcpHasUnprotectedValues, type McpCredentialAccess, type McpCredentialRedaction } from "./mcp-credentials";

const SECRET_ENV_KEY = /token|secret|key|passw|auth|credential|cookie|bearer|session|signature|private/i;

/** 只擦除疑似凭据的环境值：键名像凭据，或值足够长且不是纯数字；
 *  `1`、`true`、`/` 这类普通开关或路径片段若被替换，会把诊断文本改得面目全非。 */
export function redactConfiguredEnvValues(message: string, env: Record<string, string> | undefined): string {
  const candidates = Object.entries(env ?? {})
    .filter(([key, value]) => value && value.length >= 4 && (SECRET_ENV_KEY.test(key) || (value.length >= 12 && !/^\d+$/.test(value))))
    .map(([, value]) => value)
    .sort((a, b) => b.length - a.length);
  return candidates.reduce((text, value) => text.split(value).join("[REDACTED]"), message);
}

const LOG_PREFIX = "[MCP Adapter]";

const MCP_EFFECT_RISK: Record<ToolEffectKind, ToolRiskLevel> = {
  read: "network",
  verification: "network",
  mutation: "fs-write",
  external_side_effect: "input-control",
  unknown: "input-control",
};

export type McpServerConfig = {
  effectKindOverrides?: Record<string, ToolEffectKind>; // 以工具名为键，逐个覆盖 effectKind
  enabled?: boolean; // 省略时视为启用；为 false 时不连接，也不暴露工具
  url?: string; // 仅 sse 使用
  cwd?: string;
  env?: Record<string, string>;
  vaultRef?: string;
  oauthVaultRef?: string;
  /** Main-owned inactive configuration recorded after a first OAuth challenge. */
  pendingOAuth?: true;
  quarantined?: true;
  args?: string[]; // 启动参数，仅 stdio
  command?: string; // 仅 stdio
  /** stdio runs a local command; http is the current Streamable HTTP transport; sse is the legacy HTTP+SSE one. */
  transport: "stdio" | "sse" | "http";
  name: string; // 界面展示名
  id: string; // 全局唯一标识
};

/** MCP 工具注解（协议 2025-03-26 版本） */
type McpToolAnnotations = {
  [key: string]: unknown;
  destructiveHint?: boolean;
  readOnlyHint?: boolean;
};

type McpServerState = {
  toolIds: string[]; // 已经注册进 ToolRegistry 的工具 ID
  owner?: object; // 仅主进程持有的连接身份；绝不序列化进 MCP 配置或参数
  ownedTools: Map<string, ToolDefinition>;
  connected: boolean;
  transport: Transport;
  client: Client;
  config: McpServerConfig;
};

/**
 * 从本地 override 或 MCP Tool annotations 推导 effectKind。
 * 当前配置没有可信 server 标记，server 的 readOnlyHint 不可降低工具风险。
 *
 * 优先级（保守策略）：
 * 1. 本地有效 override（最高优先级）
 * 2. destructiveHint=true → external_side_effect（第三方 annotations 矛盾时采用保守策略）
 * 3. 其余 server annotations → unknown（按 input-control 风险检查权限）
 *
 * 注意：destructiveHint=false 不等于 readOnlyHint=true。
 * 第三方 annotations 同时设置 readOnlyHint + destructiveHint 时，destructive 优先（按外部副作用风险检查权限）。
 */
function resolveMcpEffectKind(annotations: McpToolAnnotations | undefined, overrides: Record<string, ToolEffectKind> | undefined, toolName: string): ToolEffectKind {
  // 优先级 1：本地有效 override
  const override = overrides && Object.prototype.hasOwnProperty.call(overrides, toolName)
    ? overrides[toolName]
    : undefined;
  if (typeof override === "string" && Object.prototype.hasOwnProperty.call(MCP_EFFECT_RISK, override)) {
    return override as ToolEffectKind;
  }
  if (!annotations) return "unknown";
  // 优先级 2：destructiveHint=true（保守策略，按外部副作用风险检查权限）
  if (annotations.destructiveHint === true) return "external_side_effect";
  // 优先级 3：无可信 server 标记时，其余 annotations 不能降级风险
  return "unknown";
}

function sameConnectionConfig(a: McpServerConfig, b: McpServerConfig): boolean {
  const comparable = (config: McpServerConfig) => ({
    id: config.id, name: config.name, transport: config.transport,
    command: config.command, args: config.args ?? [], env: config.env ?? {},
    cwd: config.cwd, url: config.url, vaultRef: config.vaultRef, oauthVaultRef: config.oauthVaultRef, effectKindOverrides: config.effectKindOverrides ?? {},
  });
  return isDeepStrictEqual(comparable(a), comparable(b));
}

// Adapter 是每个 ID 的唯一连接所有者。相同请求合并；变更/断开按调用顺序执行。
const mcpOperations = new Map<string, { config?: McpServerConfig; owner?: object; promise: Promise<unknown> }>();

function queueMcpOperation<T>(serverId: string, config: McpServerConfig | undefined, run: () => Promise<T>, owner?: object): Promise<T> {
  const previous = mcpOperations.get(serverId);
  const promise = (previous ? previous.promise.catch(() => undefined) : Promise.resolve()).then(run);
  const operation = { config, owner, promise };
  mcpOperations.set(serverId, operation);
  const clear = () => {
    if (mcpOperations.get(serverId) === operation) mcpOperations.delete(serverId);
  };
  void promise.then(clear, clear);
  return promise;
}

/**
 * 连接一个 MCP server，发现其工具并注册到 ToolRegistry。
 * 返回注册的工具 ID 列表。
 */
// Optional Main-only identity binds cleanup, not tool authorization or persisted config.
export function connectMcpServer(config: McpServerConfig, owner?: object, credentials?: McpCredentialAccess): Promise<string[]> {
  // 固定调用时的配置，避免等待中的 caller 修改导致沿用错误 client/工具风险。
  const snapshot: McpServerConfig = {
    ...config,
    args: config.args === undefined ? undefined : [...config.args],
    env: config.env === undefined ? undefined : { ...config.env },
    effectKindOverrides: config.effectKindOverrides === undefined ? undefined : { ...config.effectKindOverrides },
  };
  if ((!credentials && snapshot.vaultRef) || mcpHasUnprotectedValues(snapshot)) return Promise.reject(Error("MCP_CREDENTIAL_MIGRATION_REQUIRED"));
  if ((snapshot.pendingOAuth || snapshot.oauthVaultRef) && !credentials?.oauth) return Promise.reject(Error("MCP_OAUTH_INTERACTIVE_REQUIRED"));
  const pending = mcpOperations.get(snapshot.id);
  if (pending?.config && sameConnectionConfig(pending.config, snapshot) && (owner === undefined || pending.owner === owner)) {
    return (pending.promise as Promise<string[]>).then(ids => [...ids]);
  }
  return queueMcpOperation(snapshot.id, snapshot, async () => {
    const existing = mcpServerStates.get(snapshot.id);
    if (existing?.connected && sameConnectionConfig(existing.config, snapshot)) {
      if (owner !== undefined && existing.owner !== owner) throw new Error("MCP connection ownership conflict");
      return [...existing.toolIds];
    }
    if (existing) await disconnectMcpServerNow(snapshot.id);
    return connectMcpServerNow(snapshot, owner, credentials);
  }, owner).then(ids => [...ids]);
}

function unregisterOwnedMcpTools(state: McpServerState): void {
  for (const [id, definition] of state.ownedTools) {
    if (toolRegistry.getById(id) === definition) toolRegistry.unregister(id);
  }
  state.ownedTools.clear();
  state.toolIds = [];
}

function forgetMcpState(state: McpServerState): void {
  state.connected = false;
  unregisterOwnedMcpTools(state);
  if (mcpServerStates.get(state.config.id) === state) mcpServerStates.delete(state.config.id);
}

async function closeMcpResources(client: Client, transport: Transport): Promise<void> {
  // SDK 1.29.0 Protocol.close() 关闭其 transport；失败时直接释放 transport。
  // https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.29.0/src/shared/protocol.ts
  try { await client.close(); }
  catch (err) {
    console.error(LOG_PREFIX, "client.close 失败:", classifyMcpFailure(err));
    try { await transport.close(); }
    catch (closeErr) {
      console.error(LOG_PREFIX, "transport.close 失败:", classifyMcpFailure(closeErr));
      throw closeErr;
    }
  }
}

async function releaseMcpState(state: McpServerState): Promise<void> {
  await closeMcpResources(state.client, state.transport);
  forgetMcpState(state);
}

async function cleanupFailedMcpState(state: McpServerState): Promise<void> {
  try { await releaseMcpState(state); }
  catch {
    console.error(LOG_PREFIX, "资源清理未完成，将在下次连接/断开时重试:", state.config.id);
  }
}

/** 依据配置构造 transport；缺少必填项时直接抛错，不会尝试连接。 */
function createTransport(config: McpServerConfig, credentials?: McpCredentialAccess): Transport {
  if (config.transport !== "stdio") {
    if (!config.url) throw new Error("MCP_ENDPOINT_REQUIRED");
    const endpoint = credentials?.getEndpoint?.() ?? new URL(config.url);
    if (credentials?.oauth) {
      const { provider, fetch } = credentials.oauth;
      return config.transport === "http"
        ? new StreamableHTTPClientTransport(endpoint, { authProvider: provider, fetch, redirectPolicy: "follow" })
        : new McpSseClientTransport(endpoint, { authProvider: provider, fetch, redirectPolicy: "follow" });
    }
    const fetch = new McpAuthProxy().forEndpoint(endpoint, credentials?.getToken, { sameOriginForSse: config.transport === "sse" });
    return config.transport === "http" ? new StreamableHTTPClientTransport(endpoint, { fetch })
      : new McpSseClientTransport(endpoint, { fetch });
  }
  if (!config.command) throw new Error("MCP_COMMAND_REQUIRED");
  if (!credentials?.prepareStdio) return new StdioClientTransport({ command: config.command, args: config.args, env: config.env, cwd: config.cwd });
  const minimal = Object.fromEntries(Object.entries(buildMinimalHelperEnv()).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const environment = { ...minimal, ...credentials.prepareStdio() };
  class ApprovedStdioTransport extends StdioClientTransport {
    override async start(): Promise<void> {
      try { await super.start(); }
      finally { for (const key of Object.keys(environment)) delete environment[key]; }
    }
  }
  return new ApprovedStdioTransport({ command: config.command, args: config.args, env: environment, cwd: config.cwd, stderr: "ignore" });
}

async function connectMcpServerNow(config: McpServerConfig, owner?: object, credentials?: McpCredentialAccess): Promise<string[]> {
  logger.info(LogTag.MCP, "连接 MCP server:", config.name, `(${config.id})`);

  const transport = createTransport(config, credentials);

  // transport 出错时只记日志，恢复由上层的连接生命周期负责
  transport.onerror = (err: Error) => {
    console.error(LOG_PREFIX, `transport 错误 [${config.name}]:`, classifyMcpFailure(err));
  };

  const schemaValidator = createMcpSchemaValidator();
  const compileInput = createMcpInputCompiler();
  const client = new Client(
    { name: "firefly", version: "0.8.0" },
    { capabilities: {}, jsonSchemaValidator: schemaValidator },
  );

  // 在连接完成前也持有资源；清理失败时保留 disconnected 状态供重试。
  const state: McpServerState = {
    config, client, transport, connected: false, toolIds: [], owner, ownedTools: new Map(),
  };
  mcpServerStates.set(config.id, state);
  let closed = false;
  const discovery = new AbortController();
  client.onclose = () => {
    closed = true;
    discovery.abort();
    const owned = mcpServerStates.get(config.id);
    if (owned?.client === client) forgetMcpState(owned);
  };

  let connectionRedaction: McpCredentialRedaction | undefined;
  try {
    connectionRedaction = credentials?.beginRedaction?.();
    await client.connect(transport);
    logger.info(LogTag.MCP, "已连接到", config.name);
  } catch (err) {
    connectionRedaction?.close();
    const reason = classifyMcpFailure(err, config.transport);
    if (config.transport === "stdio") console.error(LOG_PREFIX, `连接失败 [${config.name}]:`, reason);
    else if (err instanceof EgressPolicyDeniedError) {
      logger.warn(LogTag.MCP, "远程 MCP 握手失败:", reason, `egress-stage=${err.diagnosticStage}`);
    } else logger.warn(LogTag.MCP, "远程 MCP 握手失败:", reason);
    // 连接失败时清理 transport
    try {
      await transport.close();
      forgetMcpState(state);
    } catch (closeErr) {
      console.error(LOG_PREFIX, "连接失败后的 transport 清理未完成:", config.id,
        classifyMcpFailure(closeErr));
    }
    throw err;
  }

  // 发现工具
  let catalog: Awaited<ReturnType<typeof discoverMcpToolCatalog>>;

  try {
    catalog = await discoverMcpToolCatalog(client, discovery.signal, schemaValidator);
    const redaction = connectionRedaction ?? credentials;
    if (redaction?.redact) {
      for (const entry of catalog.tools) {
        const metadata = JSON.stringify(entry);
        const safe = redaction.redactStructured ? JSON.stringify(redaction.redactStructured(entry)) : redaction.redact(metadata);
        if (safe !== metadata) throw Error("MCP_CREDENTIAL_IN_TOOL_CATALOG");
      }
    }
    logger.info(LogTag.MCP, "发现 " + catalog.tools.length + " 个工具:", catalog.tools.map(t => t.name).join(", "));
  } catch (err) {
    console.error(LOG_PREFIX, "listTools 失败 [" + config.name + "]:", classifyMcpFailure(err));
    await cleanupFailedMcpState(state);
    throw err;
  } finally {
    connectionRedaction?.close();
  }

  // 注册到 ToolRegistry
  const registeredIds = state.toolIds;
  try {
    if (closed) throw new Error("MCP connection closed during discovery");
    for (const mt of catalog.tools) {
      // 工具 ID 用连字符连接而不用冒号：部分厂商对 function.name 的正则不接受冒号
      // Preserve a user-owned server using the former built-in ID without shadowing native tools.
      const serverPrefix = config.id === "minimax-web-search" ? "mcp-custom-minimax-web-search" : config.id;
      const toolId = `${serverPrefix}-${mt.name}`;

      // 同 ID 的工具已经存在时直接跳过
      if (toolRegistry.getById(toolId)) {
        console.warn(LOG_PREFIX, "工具已存在，跳过:", toolId);
        continue;
      }

      // effectKind 优先取本地覆盖，其次由 annotations 推断
      const resolvedEffectKind = resolveMcpEffectKind(mt.annotations, config.effectKindOverrides, mt.name);
      if (resolvedEffectKind === "unknown") {
        console.warn(LOG_PREFIX, `工具 ${toolId} 的 effectKind 为 unknown，将按 input-control 风险检查权限`);
      }

      const schemaProperties = (mt.inputSchema?.properties as Record<string, { type: string; description: string }>) || {};
      const validateInput = compileInput(mt.inputSchema);
      const toolDef: ToolDefinition = {
        mcpServerId: config.id, externalWireSchema: mt.inputSchema,
        isExternalCurrent: () => !closed && mcpServerStates.get(config.id)?.connected === true && mcpServerStates.get(config.id)?.client === client && toolRegistry.getById(toolId) === toolDef,
        validateArgs: validateInput,
        id: toolId, name: `[${config.name}] ${mt.name}`, description: mt.description || mt.name, enabled: true,
        effectKind: resolvedEffectKind, risk: MCP_EFFECT_RISK[resolvedEffectKind],
        inputSchema: { type: "object", properties: schemaProperties, required: mt.inputSchema?.required },
        needsContext: true,
        // Cancellation belongs to SDK request options, never to server-visible tool arguments.
        execute: async (args: Record<string, unknown>, ctx?: ToolContext) => {
          if (ctx?.signal?.aborted) throw createAbortError();
          logger.debug(LogTag.MCP, "调用工具:", toolId);
          let callRedaction: McpCredentialRedaction | undefined;
          try {
            callRedaction = credentials?.beginRedaction?.();
            const owned = mcpServerStates.get(config.id);
            if (!owned?.connected || owned.client !== client || closed) {
              throw new Error("MCP connection is no longer owned");
            }
            if (mt.execution?.taskSupport === "required") throw new Error(`MCP task execution required for tool ${mt.name}`);
            const request = { name: mt.name, arguments: args };
            let result: Awaited<ReturnType<Client["callTool"]>>;
            try {
              result = await raceWithSignal(ctx?.signal
                ? client.callTool(request, undefined, { signal: ctx.signal })
                : client.callTool(request), ctx?.signal);
            } catch (error) {
              if (isCancellationError(error, ctx?.signal)) throw createAbortError();
              const reason = classifyMcpFailure(error);
              // Remote exception text can echo credentials. Keep recovery categories,
              // but never automatically replay a request whose effects are unknown.
              throw new ToolExecutionError(
                "E_MCP_TOOL_FAILED",
                `E_MCP_TOOL_FAILED: ${isMcpAuthFailure(error) ? "auth" : "transport"} (${reason})`,
                reason === "timeout" ? "timeout" : reason === "permission-denied" ? "permission_denied" : "transient",
                false,
                "unknown",
              );
            }
            const currentOwner = mcpServerStates.get(config.id);
            if (!currentOwner?.connected || currentOwner.client !== client || closed) {
              throw new Error("MCP connection is no longer owned");
            }
            catalog.validateResult(mt, result);
            // 只保留 text 类型的内容块；没有任何文本时退回整个 content 的 JSON
            const texts = Array.isArray(result.content)
              ? result.content
                .filter((block) => block && typeof block === "object" && (block as { type: string }).type === "text")
                .map((block) => String((block as { text: string }).text))
              : [];
            const redaction = callRedaction ?? credentials;
            const data = redaction?.redactStructured ? redaction.redactStructured(result.content) : result.content;
            const response = texts.join("\n") || JSON.stringify(data);
            const output = redaction?.redact ? redaction.redact(response ?? "") : response;
            if (result.isError === true) throw new Error(`E_MCP_TOOL_FAILED${output ? `: ${output}` : ""}`);
            logger.debug(LogTag.MCP, `工具返回 [${toolId}]`);
            return output;
          } catch (err) {
            if (isCancellationError(err, ctx?.signal)) throw createAbortError();
            console.error(LOG_PREFIX, "工具调用失败 [" + toolId + "]:", classifyMcpFailure(err));
            if (err instanceof ToolExecutionError) throw err;
            let msg = err instanceof Error ? err.message : String(err);
            // A tool-level failure may echo its environment. Preserve useful recovery
            // text, but remove exact configured values (including nonstandard key names).
            const redaction = callRedaction ?? credentials;
            if (redaction?.redact) {
              try { msg = redaction.redact(msg); } catch { msg = "MCP_CREDENTIAL_UNREADABLE"; }
            } else if (credentials?.beginRedaction) msg = "MCP_CREDENTIAL_UNREADABLE";
            else msg = redactConfiguredEnvValues(msg, config.env);
            msg = msg.split(/[\r\n]/, 1)[0].replace(/[\u0000-\u001f\u007f]/g," ").slice(0,240);
            throw new ToolExecutionError(
              "E_MCP_TOOL_FAILED",
              msg.startsWith("E_MCP_TOOL_FAILED") ? msg : `E_MCP_TOOL_FAILED: ${msg}`,
              "semantic_failure",
              false,
              "unknown",
            );
          } finally {
            callRedaction?.close();
          }
        },
      };

      state.ownedTools.set(toolId, toolDef);
      toolRegistry.register(toolDef); registeredIds.push(toolId);
      logger.debug(LogTag.MCP, "已注册工具:", toolId);
    }

    // 保存状态
    state.connected = true;

    logger.info(LogTag.MCP, "MCP server 就绪:", config.name, "(" + registeredIds.length + " 个工具)");
    return [...registeredIds];
  } catch (err) {
    unregisterOwnedMcpTools(state);
    await cleanupFailedMcpState(state);
    throw err;
  }
}

/**
 * 断开并清理一个 MCP server 及其注册的工具。
 */
// An owner mismatch leaves a later connection untouched; omitted owner retains the host API.
export function disconnectMcpServer(serverId: string, owner?: object): Promise<boolean> {
  return queueMcpOperation(serverId, undefined, () => disconnectMcpServerNow(serverId, owner));
}

async function disconnectMcpServerNow(serverId: string, owner?: object): Promise<boolean> {
  logger.info(LogTag.MCP, `断开 MCP server: ${serverId}`);
  const state = mcpServerStates.get(serverId);
  if (!state) {
    console.warn(LOG_PREFIX, "未找到 MCP server:", serverId);
    return false;
  }
  if (owner !== undefined && state.owner !== owner) return false;

  // 先撤销所有权与工具：关闭期间，旧 execute 闭包也拿不到可用的 client
  state.connected = false;
  unregisterOwnedMcpTools(state);
  await releaseMcpState(state);
  logger.info(LogTag.MCP, "已断开:", serverId);
  return true;
}

/**
 * 返回所有仍持有运行时所有权的 MCP server 状态，包括清理失败、等待重试的那些。
 */
export function getMcpServerStates(): Array<{ id: string; name: string; connected: boolean; toolCount: number; toolIds: string[] }> {
  return Array.from(mcpServerStates.values(), (s) => ({ id: s.config.id, name: s.config.name, connected: s.connected, toolCount: s.toolIds.length, toolIds: [...s.toolIds] }));
}

// 内部状态存储
const mcpServerStates = new Map<string, McpServerState>();
