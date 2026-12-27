// MCP lifecycle and persistent configuration; paths belong to StorageContext.
import { shell } from "electron";
import { isLegacyPlaywrightBuiltin } from "./mcp-builtin-paths";
import { isIP } from "node:net";
import { AtomicJsonStore } from "../../base/storage/atomic-json-store";
import { getStorageContext } from "../../base/storage/storage-context";
import { connectMcpServer, disconnectMcpServer, getMcpServerStates, McpServerConfig } from "./mcp-adapter";
import { logger, LogTag } from "../../base/logging/logger";
import { classifyMcpFailure, isMcpOAuthChallenge, type McpFailureReason } from "./mcp-failure";
import { authorizeMcpCredential, forgetMcpCredential, isLegacyMiniMaxBuiltin, mcpHasUnprotectedValues, mcpStdioNeedsGrant, protectedMcpConfig, type McpCredentialAccess } from "./mcp-credentials";
import { authorizeMcpOAuth, forgetMcpOAuthCredential, McpOAuthClientProvider } from "./mcp-oauth-provider";
import { createMcpOAuthEgressFetch } from "../../platform/security/mcp-oauth-egress";
import type { HostCredentialVault } from "../../platform/security/host-credential-vault";
import type { HostFetch, PinnedEgressDependencies } from "../../platform/security/public-egress-fetch";
import { isBlockedPublicHostname, isPublicNetworkAddress, normalizeHost } from "../../platform/security/public-egress-policy";

const LOG_PREFIX = "[MCP Manager]";

// The adapter serializes per server; this queue owns the shared config document.
// Hold it through connection/disconnection and commit so removals cannot be undone
// by an older add snapshot. A rejected operation must not poison later callers.
let managerOperation: Promise<void> = Promise.resolve();
let managerOperationDepth = 0;
function queueManagerOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = managerOperation.then(async () => {
    managerOperationDepth += 1;
    try {
      return await operation();
    } finally {
      managerOperationDepth -= 1;
    }
  });
  managerOperation = result.then(() => {}, () => {});
  return result;
}

// Last connection failure per server, as a fixed reason only. Memory-only: a restart retries and re-records it.
const lastFailures = new Map<string, McpFailureReason>();

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function validConfigs(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  return value.every((item: unknown) => {
    if (!record(item) || typeof item.id !== "string" || !item.id || typeof item.name !== "string" || !item.name || (item.transport !== "stdio" && item.transport !== "sse" && item.transport !== "http")) return false;
    if (ids.has(item.id)) return false;
    ids.add(item.id);
    if (["command", "cwd", "url"].some((key) => item[key] !== undefined && typeof item[key] !== "string")) return false;
    if (item.args !== undefined && (!Array.isArray(item.args) || !item.args.every((arg: unknown) => typeof arg === "string"))) return false;
    if (item.quarantined !== undefined && item.quarantined !== true) return false;
    if (item.vaultRef !== undefined && (typeof item.vaultRef !== "string" || !/^[0-9a-f-]{36}$/.test(item.vaultRef))) return false;
    if (item.oauthVaultRef !== undefined && (typeof item.oauthVaultRef !== "string" || !/^[0-9a-f-]{36}$/.test(item.oauthVaultRef) || item.transport === "stdio")) return false;
    if (item.pendingOAuth !== undefined && (item.pendingOAuth !== true || item.enabled !== false || typeof item.url !== "string"
      || item.transport === "stdio" || item.quarantined || item.vaultRef)) return false;
    if (item.env !== undefined && (!record(item.env) || !Object.values(item.env).every((entry) => typeof entry === "string"))) return false;
    return item.enabled === undefined || typeof item.enabled === "boolean";
  });
}
function configStore(): AtomicJsonStore<McpServerConfig[]> {
  return new AtomicJsonStore(getStorageContext().files.mcp, validConfigs);
}
function loadConfigs(): McpServerConfig[] {
  const store = configStore(); // initialization errors must not become empty configuration
  try {
    const configs = store.read([]);
    logger.info(LogTag.MCP, `loaded ${configs.length} MCP server configs`);
    return configs;
  } catch (error) {
    console.error(LOG_PREFIX, "configuration read failed:", classifyMcpFailure(error));
    return [];
  }
}
function saveConfigs(configs: McpServerConfig[], backup: "previous" | "next" = "previous"): void {
  if (configs.some(mcpHasUnprotectedValues)) throw Error("MCP_CREDENTIAL_MIGRATION_REQUIRED");
  configStore().write(configs, { backup });
}
function releaseCredential(config: McpServerConfig): void {
  try { forgetMcpCredential(config); } catch { logger.warn(LogTag.MCP, "MCP_CREDENTIAL_CLEANUP_PENDING"); }
  if (config.oauthVaultRef) {
    try { forgetMcpOAuthCredential(config, config.oauthVaultRef); } catch { logger.warn(LogTag.MCP, "MCP_CREDENTIAL_CLEANUP_PENDING"); }
  }
}
function migrateMcpConfigs(configs: McpServerConfig[]): McpServerConfig[] {
  const created: McpServerConfig[] = [];
  const remaining = configs.filter(config => !isLegacyMiniMaxBuiltin(config) && !isLegacyPlaywrightBuiltin(config));
  try {
    const protectedConfigs = remaining.map(config => {
      const next = protectedMcpConfig(config, undefined, true);
      if (next.created) created.push(next.config);
      return next.config;
    });
    if (created.length || remaining.length !== configs.length) saveConfigs(protectedConfigs, "next");
    return protectedConfigs;
  } catch {
    created.forEach(releaseCredential);
    logger.warn(LogTag.MCP, "MCP_CREDENTIAL_MIGRATION_PENDING");
    return remaining;
  }
}
function updateStoredOAuthVaultRef(serverId: string, nextRef: string | undefined, vault?: HostCredentialVault): void {
  const configs = loadConfigs();
  const index = configs.findIndex(c => c.id === serverId);
  if (index < 0) return;
  const current = configs[index];
  const previousRef = current.oauthVaultRef;
  if (previousRef === nextRef) return;
  const updated: McpServerConfig = { ...current };
  if (nextRef) updated.oauthVaultRef = nextRef;
  else delete updated.oauthVaultRef;
  configs[index] = updated;
  saveConfigs(configs, configs.some(mcpHasUnprotectedValues) ? "next" : "previous");
  if (previousRef) {
    try { forgetMcpOAuthCredential(current, previousRef, vault); }
    catch { logger.warn(LogTag.MCP, "MCP_CREDENTIAL_CLEANUP_PENDING"); }
  }
}
function persistOAuthVaultRef(serverId: string, nextRef: string | undefined, vault?: HostCredentialVault): void {
  if (managerOperationDepth > 0) {
    try { updateStoredOAuthVaultRef(serverId, nextRef, vault); }
    catch { logger.warn(LogTag.MCP, "MCP_OAUTH_VAULT_REF_SAVE_FAILED", { serverId }); }
    return;
  }
  void queueManagerOperation(async () => {
    updateStoredOAuthVaultRef(serverId, nextRef, vault);
  }).catch(() => {
    logger.warn(LogTag.MCP, "MCP_OAUTH_VAULT_REF_SAVE_FAILED", { serverId });
  });
}
function appendStoredMcpConfig(entry: McpServerConfig): void {
  const latestConfigs = loadConfigs();
  if (latestConfigs.some(mcpHasUnprotectedValues)) throw Error("MCP_CREDENTIAL_MIGRATION_REQUIRED");
  if (latestConfigs.some(c => c.id === entry.id)) throw Error(`已存在相同 ID 的 MCP server: ${entry.id}`);
  saveConfigs([...latestConfigs, entry]);
}
function canAuthorizeMcpOAuth(config: McpServerConfig): boolean {
  if (config.transport === "stdio" || config.vaultRef || config.quarantined || !config.url) return false;
  try {
    const url = new URL(config.url);
    const host = normalizeHost(url.hostname);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search
      && !isBlockedPublicHostname(host) && (isIP(host) === 0 || isPublicNetworkAddress(host));
  } catch { return false; }
}

function oauthCredentialAccess(provider: McpOAuthClientProvider, fetch: HostFetch): McpCredentialAccess {
  return { oauth: { provider, fetch }, beginRedaction: () => provider.beginCredentialRedaction() };
}

function connectStoredMcp(config: McpServerConfig, allowStdioOnce = false) {
  const credentials = authorizeMcpCredential(config, allowStdioOnce);
  if (credentials) return connectMcpServer(config, undefined, credentials);
  if (config.oauthVaultRef && config.transport !== "stdio" && !config.quarantined && config.url) {
    const resourceEndpoint = new URL(config.url);
    const provider = new McpOAuthClientProvider({
      config,
      vaultRef: config.oauthVaultRef,
      restoreOnly: true,
      onVaultRefChange: (ref) => { persistOAuthVaultRef(config.id, ref); return true; },
    });
    const fetch = createMcpOAuthEgressFetch({
      resourceEndpoint,
      sameOriginForSse: config.transport === "sse",
      getBindings: () => provider.getEndpointBindings(),
    });
    return connectMcpServer(config, undefined, oauthCredentialAccess(provider, fetch));
  }
  return connectMcpServer(config);
}
/**
 * 按固定 id 白名单清理已下线的内置 MCP server 配置。
 * 幂等：找不到对应条目时既不报错也不写盘。
 * 只删除调用方传入的 id，用户自己添加的 MCP 不会被误删。
 * 返回实际被移除的 id 列表，供日志使用。
 */
export function pruneMcpServersByIds(serverIds: string[]): Promise<string[]> {
  const ids = [...serverIds];
  return queueManagerOperation(() => pruneMcpServersByIdsNow(ids));
}
async function pruneMcpServersByIdsNow(serverIds: string[]): Promise<string[]> {
  const configs = migrateMcpConfigs(loadConfigs());
  const removed = configs.filter((c) => serverIds.includes(c.id)).map((c) => c.id);
  const kept = configs.filter((c) => !serverIds.includes(c.id));
  if (removed.length > 0) {
    saveConfigs(kept);
    configs.filter(c => removed.includes(c.id)).forEach(releaseCredential);
  }
  // 若同 id 的实例仍处于连接状态则一并断开（启动阶段通常还没连，早先注册过的才会残留）
  for (const id of removed) {
    try { await disconnectMcpServer(id); } catch { /* 断开失败不影响清理结果 */ }
  }
  return removed;
}

/**
 * 启动时自动连接所有已保存的 MCP server。
 * 支持 AbortSignal 协作取消：退出（或恢复屏障超时后放弃等待）时，
 * 未开始的连接不再启动；单个连接完成后若信号已中止，立即断开该连接，
 * 保证迟到的连接不残留为无所有者资源。
 */
export function initMcpManager(options: { signal?: AbortSignal } = {}): Promise<void> {
  const signal = options.signal;
  return queueManagerOperation(() => initMcpManagerNow(signal));
}
function configsForRestore(): ReturnType<typeof loadConfigs> | null {
  logger.info(LogTag.MCP, "initializing MCP Manager...");
  const configs = loadConfigs();
  if (configs.length === 0) {
    logger.info(LogTag.MCP, "no MCP servers configured, skipping");
    return null;
  }
  return configs;
}

async function initMcpManagerNow(signal?: AbortSignal): Promise<void> {
  const pending = configsForRestore();
  if (!pending) return;
  const configs = migrateMcpConfigs(pending);
  let connected = 0;
  let failed = 0;

  for (const config of configs) {
    if (config.enabled === false) continue;
    if (signal?.aborted) { logger.info(LogTag.MCP, "restore aborted, remaining servers skipped"); break; }
    try {
      await connectStoredMcp(config);
      lastFailures.delete(config.id); connected += 1;
      // 建立连接之后再看一次中止信号：若已进入退出流程，就立即断开这条迟到的连接
      if (signal?.aborted) {
        try { await disconnectMcpServer(config.id); } catch { /* 忽略断开失败 */ }
        logger.info(LogTag.MCP, "late connection disconnected after abort:", config.name);
      }
    } catch (err) {
      failed++;
      const reason = classifyMcpFailure(err, config.transport);
      lastFailures.set(config.id, reason);
      console.error(LOG_PREFIX, "自动连接失败 [" + config.name + "]:", reason);
    }
  }

  logger.info(LogTag.MCP, "初始化完成: " + connected + " 个成功, " + failed + " 个失败");
}

/**
 * 添加一个新的 MCP server 配置，连接并持久化。
 */
type McpSettingsApproval = { token?: string; allowStdioOnce?: boolean };
type AddMcpServerResult = { ok: boolean; toolIds?: string[]; pendingOAuth?: true; error?: string; reason?: McpFailureReason };
export function addMcpServer(config: McpServerConfig, approval: McpSettingsApproval = {}): Promise<AddMcpServerResult> {
  const snapshot: McpServerConfig = {
    ...config,
    args: config.args === undefined ? undefined : [...config.args],
    env: config.env === undefined ? undefined : { ...config.env },
    effectKindOverrides: config.effectKindOverrides === undefined ? undefined : { ...config.effectKindOverrides },
  };
  const accepted = { ...approval };
  return queueManagerOperation(() => addMcpServerNow(snapshot, accepted));
}
async function addMcpServerNow(config: McpServerConfig, approval: McpSettingsApproval): Promise<AddMcpServerResult> {
  logger.info(LogTag.MCP, "添加 MCP server:", config.name);

  // 同 id 已存在则直接拒绝
  const configs = migrateMcpConfigs(loadConfigs());
  if (configs.some(mcpHasUnprotectedValues)) return {ok:false,error:"MCP_CREDENTIAL_MIGRATION_REQUIRED",reason:"permission-denied"};
  if (configs.some((c) => c.id === config.id)) return { ok: false, error: `已存在相同 ID 的 MCP server: ${config.id}` };

  let connected = false;
  let accepted: ReturnType<typeof protectedMcpConfig> | undefined;
  try {
    if (config.pendingOAuth || config.oauthVaultRef) throw Error("MCP_OAUTH_INTERACTIVE_REQUIRED");
    if (config.vaultRef || (mcpStdioNeedsGrant(config) && !approval.allowStdioOnce)) throw Error("MCP_STDIO_CREDENTIAL_GRANT_REQUIRED");
    accepted = protectedMcpConfig(config, approval.token);
    const toolIds = await connectStoredMcp(accepted.config, approval.allowStdioOnce);
    connected = true;
    appendStoredMcpConfig(accepted.config);
    return { ok: true, toolIds };
  } catch (err) {
    // An initial, credential-free HTTPS 401 leaves a removable draft and no active tools.
    if (!connected && accepted && canAuthorizeMcpOAuth(accepted.config) && isMcpOAuthChallenge(err)) {
      try { appendStoredMcpConfig({ ...accepted.config, enabled: false, pendingOAuth: true }); }
      catch { return { ok: false, error: "ATOMIC_JSON_WRITE_FAILED" }; }
      lastFailures.delete(config.id);
      return { ok: true, pendingOAuth: true };
    }
    if (connected) {
      try { await disconnectMcpServer(config.id); }
      catch { logger.warn(LogTag.MCP, "failed to disconnect unpersisted MCP server", { serverId: config.id }); }
    }
    if (accepted?.created) releaseCredential(accepted.config);
    const error = connected ? "ATOMIC_JSON_WRITE_FAILED" : "MCP_CONNECTION_FAILED";
    return { ok: false, error, reason: classifyMcpFailure(err, connected ? undefined : config.transport) };
  }
}

/**
 * 删除一个 MCP server：断开连接，并把配置写回磁盘。
 *
 * 清理配置不以连接状态为前提。有过这样的情况：配置存在，但连接从来没成功
 * （比如环境里缺少 npx），这种 server 在 mcpServerStates 里查不到记录。
 * 若因为 disconnect 失败就跳过了配置清理，残留的配置会让之后的 addMcpServer
 * 一直报"ID 已存在"，而且无法自行恢复。
 */
export function removeMcpServer(serverId: string): Promise<{ ok: boolean; error?: string }> {
  return queueManagerOperation(() => removeMcpServerNow(serverId));
}
async function removeMcpServerNow(serverId: string): Promise<{ ok: boolean; error?: string }> {
  logger.info(LogTag.MCP, `移除 MCP server: ${serverId}`);

  await disconnectMcpServer(serverId);

  const configs = loadConfigs();
  saveConfigs(configs.filter((c) => c.id !== serverId), configs.some(mcpHasUnprotectedValues) ? "next" : "previous");
  const removed = configs.find(c => c.id === serverId);
  if (removed) releaseCredential(removed);
  lastFailures.delete(serverId);
  return { ok: true };
}

/**
 * 启用或停用一个已保存的 MCP server。
 * 启用：连接成功后才保存 enabled；连接失败则保持原状态并返回固定原因。
 * 已启用但未连接的 server 再次启用即重新连接。
 * 停用：先断开并撤下工具，再保存 enabled=false；保存失败时抛出，调用方重新读取状态。
 */
export function setMcpServerEnabled(serverId: string, enabled: boolean, allowStdioOnce = false, approvedSnapshot?: string): Promise<{ ok: boolean; toolIds?: string[]; error?: string; reason?: McpFailureReason }> {
  return queueManagerOperation(() => setMcpServerEnabledNow(serverId, enabled, allowStdioOnce, approvedSnapshot));
}
async function setMcpServerEnabledNow(serverId: string, enabled: boolean, allowStdioOnce: boolean, approvedSnapshot?: string): Promise<{ ok: boolean; toolIds?: string[]; error?: string; reason?: McpFailureReason }> {
  const loaded = loadConfigs();
  const original = loaded.find(config => config.id === serverId);
  if (approvedSnapshot !== undefined && JSON.stringify(original) !== approvedSnapshot) return {ok:false,error:"MCP_SETTINGS_CHANGED",reason:"permission-denied"};
  const configs = migrateMcpConfigs(loaded);
  const index = configs.findIndex(c => c.id === serverId);
  if (index < 0) return { ok: false, error: "MCP_SERVER_NOT_FOUND" };
  const config = configs[index];
  if (!enabled) {
    await disconnectMcpServer(serverId);
    lastFailures.delete(serverId);
    const latestConfigs = loadConfigs();
    const latestIndex = latestConfigs.findIndex(c => c.id === serverId);
    if (latestIndex >= 0 && latestConfigs[latestIndex].enabled !== false) {
      latestConfigs[latestIndex] = { ...latestConfigs[latestIndex], enabled: false };
      saveConfigs(latestConfigs);
    }
    return { ok: true };
  }
  if (config.pendingOAuth) return { ok: false, error: "MCP_OAUTH_INTERACTIVE_REQUIRED", reason: "permission-denied" };
  const alreadyConnected = getMcpServerStates().some(s => s.id === serverId && s.connected);
  let toolIds: string[] | undefined;
  if (!alreadyConnected) {
    try {
      toolIds = await connectStoredMcp(config, allowStdioOnce);
    } catch (err) {
      const reason = classifyMcpFailure(err, config.transport);
      lastFailures.set(serverId, reason);
      return { ok: false, error: "MCP_CONNECTION_FAILED", reason };
    }
  }
  lastFailures.delete(serverId);
  if (config.enabled === false) {
    try {
      const latestConfigs = loadConfigs();
      const latestIndex = latestConfigs.findIndex(c => c.id === serverId);
      if (latestIndex >= 0) {
        latestConfigs[latestIndex] = { ...latestConfigs[latestIndex], enabled: true };
        saveConfigs(latestConfigs);
      }
    } catch (err) {
      // Never leave a connection running that the saved configuration does not allow.
      try { await disconnectMcpServer(serverId); }
      catch { logger.warn(LogTag.MCP, "failed to disconnect after a failed save", { serverId }); }
      throw err;
    }
  }
  return { ok: true, ...(toolIds ? { toolIds } : {}) };
}

export interface AuthorizeMcpServerOAuthOptions extends PinnedEgressDependencies {
  openAuthorizationUrl?: (url: URL) => void | Promise<void>;
  vault?: HostCredentialVault;
  allowExplicitLoopback?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  scope?: string;
}

export function authorizeMcpServerOAuth(
  serverId: string,
  options: AuthorizeMcpServerOAuthOptions = {},
): Promise<{ ok: boolean; toolIds?: string[]; error?: string; reason?: McpFailureReason }> {
  return queueManagerOperation(() => authorizeMcpServerOAuthNow(serverId, options));
}

async function authorizeMcpServerOAuthNow(
  serverId: string,
  options: AuthorizeMcpServerOAuthOptions,
): Promise<{ ok: boolean; toolIds?: string[]; error?: string; reason?: McpFailureReason }> {
  const configs = migrateMcpConfigs(loadConfigs());
  const config = configs.find(c => c.id === serverId);
  if (!config) return { ok: false, error: "MCP_SERVER_NOT_FOUND" };
  if (config.quarantined) return { ok: false, error: "MCP_ENDPOINT_RECONFIGURE_REQUIRED", reason: "permission-denied" };
  if (!canAuthorizeMcpOAuth(config)) {
    return { ok: false, error: "MCP_OAUTH_UNSUPPORTED", reason: "permission-denied" };
  }

  let authorized = false;
  let oauthResult;
  try {
    oauthResult = await authorizeMcpOAuth({
      config,
      openAuthorizationUrl: options.openAuthorizationUrl ?? ((url: URL) => shell.openExternal(url.href)),
      vault: options.vault,
      vaultRef: config.oauthVaultRef,
      onVaultRefChange: (ref) => {
        if (!authorized) return false;
        persistOAuthVaultRef(serverId, ref, options.vault);
        return true;
      },
      allowExplicitLoopback: options.allowExplicitLoopback,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      scope: options.scope,
      resolve: options.resolve,
      send: options.send,
    });
    authorized = true;
  } catch (err) {
    const reason = classifyMcpFailure(err, config.transport);
    lastFailures.set(serverId, reason);
    return { ok: false, error: "MCP_OAUTH_FAILED", reason };
  }

  let connected = false;
  let persisted = false;
  try {
    updateStoredOAuthVaultRef(serverId, oauthResult.vaultRef, options.vault);
    persisted = true;
    const updatedConfig = loadConfigs().find(c => c.id === serverId);
    if (!updatedConfig) return { ok: false, error: "MCP_SERVER_NOT_FOUND" };
    const toolIds = await connectMcpServer(updatedConfig, undefined, oauthCredentialAccess(oauthResult.provider, oauthResult.fetch));
    connected = true;
    if (updatedConfig.enabled === false || updatedConfig.pendingOAuth) {
      // Connection can rotate the vault reference. Preserve the latest saved reference.
      const latestConfigs = loadConfigs();
      const index = latestConfigs.findIndex(c => c.id === serverId);
      if (index < 0) throw Error("MCP_SERVER_NOT_FOUND");
      const enabled = { ...latestConfigs[index], enabled: true };
      delete enabled.pendingOAuth;
      latestConfigs[index] = enabled;
      saveConfigs(latestConfigs);
    }
    lastFailures.delete(serverId);
    return { ok: true, toolIds };
  } catch (err) {
    if (!persisted && oauthResult.vaultRef && oauthResult.vaultRef !== config.oauthVaultRef) {
      try { forgetMcpOAuthCredential(config, oauthResult.vaultRef, options.vault); }
      catch { logger.warn(LogTag.MCP, "MCP_CREDENTIAL_CLEANUP_PENDING"); }
    }
    if (connected) {
      try { await disconnectMcpServer(serverId); }
      catch { logger.warn(LogTag.MCP, "failed to disconnect after OAuth activation save failed", { serverId }); }
    }
    const reason = classifyMcpFailure(err, config.transport);
    lastFailures.set(serverId, reason);
    return { ok: false, error: connected ? "ATOMIC_JSON_WRITE_FAILED" : "MCP_CONNECTION_FAILED", reason };
  }
}

type McpServerSummary = {
  failure?: McpFailureReason;
  needsStdioCredentialApproval?: true;
  quarantined?: true;
  canAuthorizeOAuth?: boolean;
  hasOAuth?: boolean;
  pendingOAuth?: true;
  enabled: boolean;
  toolIds: string[];
  toolCount: number;
  connected: boolean;
  name: string;
  id: string;
};

/** 汇总全部 MCP server 的状态：已保存的配置与运行态合并，外加仅存在于运行态的残留项。 */
export function listMcpServers(): McpServerSummary[] {
  // Read the persistent source directly: a failed read must not look like an
  // empty list, and disconnected saved servers must remain manageable.
  const configs = configStore().read([]);
  const runtime = getMcpServerStates();
  const byId = new Map(runtime.map(server => [server.id, server]));
  const storedIds = new Set(configs.map(config => config.id));
  return [
    ...configs.map(config => {
      const state = byId.get(config.id);
      const connected = state?.connected ?? false;
      const failure = connected ? undefined : lastFailures.get(config.id);
      return {
        id: config.id,
        name: config.name,
        connected,
        toolCount: state?.toolCount ?? 0,
        toolIds: [...(state?.toolIds ?? [])],
        enabled: config.enabled !== false,
        ...(config.quarantined ? {quarantined:true as const} : {}),
        ...(canAuthorizeMcpOAuth(config) ? { canAuthorizeOAuth: true as const } : {}),
        ...(config.oauthVaultRef ? { hasOAuth: true as const } : {}),
        ...(config.pendingOAuth ? { pendingOAuth: true as const } : {}),
        ...(!connected && mcpStdioNeedsGrant(config) ? { needsStdioCredentialApproval: true as const } : {}),
        ...(failure ? { failure } : {}),
      };
    }),
    // Failed cleanup can leave an owned runtime entry without persisted config.
    // Keep it visible, but never return the underlying connection configuration.
    ...runtime.filter(server => !storedIds.has(server.id)).map(server => ({
      id: server.id,
      name: server.name,
      connected: server.connected,
      toolCount: server.toolCount,
      toolIds: [...server.toolIds],
      enabled: true,
    })),
  ];
}

/**
 * 读取已持久化的 MCP server 配置（含连接失败、未连接的）。
 * 内置 MCP 同步逻辑需要完整连接配置；设置页的 listMcpServers 只返回
 * 配置与运行态合并后的安全摘要，不包含 command/env 等连接信息。
 */
export function listMcpServerConfigs(): McpServerConfig[] {
  return loadConfigs();
}
