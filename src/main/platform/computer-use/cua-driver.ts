import { BackgroundExecutor } from "./background-executor";
import { captureForegroundWindow, createNativeBackgroundEditor, listDesktopWindows } from "./foreground-executor";
import type { DesktopControlGrant } from "./desktop-control-grant";
import type { BackgroundCommand } from "./cua-protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ComputerUseDriver, DriverProbe, DriverReason } from "./driver";
import { DriverFault, SessionDriver, type DriverBackend } from "./session-driver";
import { CUA_ARGS, integer, items, MAX_ITEMS, MAX_MESSAGE_BYTES, REQUEST_TIMEOUT_MS,
  structuredResult, text, validateCatalog } from "./cua-protocol";
import { verifyBundledCuaDriver } from "./cua-integrity";
import { resolveCuaSupervisorPath, wrapWithJobSupervisor } from "./job-supervisor";

class CuaBackend implements DriverBackend {
  onInvalidated?: (reason: DriverReason) => void;
  private client?: Client;
  private transport?: StdioClientTransport;
  private ready = false;
  private stopping?: Promise<boolean>;
  private retired?: { client?: Client; transport?: StdioClientTransport; pid: number | null; processName?: string };
  private accepted: string[] = [];
  private nativeWindows = new Map<string, { pid: number; window_id: number }>();
  private supervised = false;
  private processName?: string;
  constructor(private readonly parameters: () => Promise<{ parameters: StdioServerParameters; supervised: boolean }>) {}

  private invalidate(reason: DriverReason = "disconnected") {
    this.ready = false;
    this.nativeWindows.clear();
    this.onInvalidated?.(reason);
  }
  private async connect(signal: AbortSignal) {
    if (signal.aborted) throw new DriverFault("cancelled");
    if (this.ready) return;
    if (this.stopping) await this.stopping;
    if (this.retired && !await this.close("unavailable")) throw new DriverFault("unavailable");
    const resolved = await this.parameters();
    this.supervised = resolved.supervised;
    const parameters = resolved.parameters;
    this.processName = path.basename(parameters.command) || "cua-driver";
    if (signal.aborted) throw new DriverFault("cancelled");
    const transport = new StdioClientTransport({ ...parameters, stderr: "ignore", maxBufferSize: MAX_MESSAGE_BYTES });
    const client = new Client({ name: "firefly-private-computer-use", version: "1" });
    this.transport = transport;
    this.client = client;
    // Revoke first; never let a stale process mutate a later connection.
    client.onclose = () => {
      if (this.client === client) { this.invalidate(); void this.close(); }
    };
    client.onerror = () => {
      if (this.client === client) { this.invalidate("protocol-error"); void this.close(); }
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      if (this.client === client) { this.invalidate("protocol-error"); void this.close(); }
    });
    try {
      await client.connect(transport, { signal, timeout: REQUEST_TIMEOUT_MS });
      if (client.getServerVersion()?.version !== "0.73.1") throw new DriverFault("protocol-error");
      const tools: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= 32) throw new DriverFault("protocol-error");
        const result = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: REQUEST_TIMEOUT_MS });
        for (const tool of result.tools) {
          if (tools.some(existing => existing.name === tool.name) || tools.length >= MAX_ITEMS) throw new DriverFault("protocol-error");
          tools.push(tool);
        }
        cursor = result.nextCursor;
        if (!cursor) break;
        if (cursors.has(cursor)) throw new DriverFault("protocol-error");
        cursors.add(cursor);
      }
      this.accepted = validateCatalog(tools);
      if (signal.aborted || this.client !== client || !transport.pid) throw new DriverFault("disconnected");
      this.ready = true;
    } catch (error) {
      if (this.client === client) await this.close(error instanceof DriverFault ? error.reason : "disconnected");
      throw error instanceof DriverFault ? error : new DriverFault("disconnected");
    }
  }
  async probe(signal: AbortSignal): Promise<DriverProbe> {
    await this.connect(signal);
    return { capabilities: ["listApplications", "listWindows", "observe"], limitations: ["safety-not-validated", "text-only"] };
  }
  private async call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    await this.connect(signal);
    if (!this.accepted.includes(name)) throw new DriverFault("unsupported");
    const client = this.client!;
    try {
      const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: REQUEST_TIMEOUT_MS });
      if (signal.aborted || !this.ready || this.client !== client) throw new DriverFault("cancelled");
      return structuredResult(result);
    } catch (error) {
      if (this.client === client) {
        this.invalidate(error instanceof DriverFault ? error.reason : "disconnected");
        await this.close();
      }
      throw error instanceof DriverFault ? error : new DriverFault(signal.aborted ? "cancelled" : "disconnected");
    }
  }
  async backgroundSnapshot(pid: number, hwnd: number, signal: AbortSignal) {
    return this.call("get_window_state", { pid, window_id:hwnd, include_screenshot:false,
      include_accessibility_tree:true, tree_format:"elements", max_elements:MAX_ITEMS, max_depth:12 },signal);
  }
  async backgroundWrite(command: BackgroundCommand, signal: AbortSignal) {
    // Never reconnect for a write: element tokens are scoped to the admitting process.
    if (signal.aborted || !this.ready || !this.supervised || !this.client || !this.accepted.includes(command.name)) {
      return { structuredContent: { code:"background_unavailable" } };
    }
    const client = this.client;
    const result = await client.callTool(command,undefined,{signal,timeout:REQUEST_TIMEOUT_MS});
    if (signal.aborted || !this.ready || this.client !== client) throw new DriverFault("disconnected");
    return result;
  }
  async applications(signal: AbortSignal) {
    const result = await this.call("list_apps", {}, signal);
    return items(result.apps).map(app => {
      if (typeof app.running !== "boolean") throw new DriverFault("protocol-error");
      return { key: randomUUID(), name: text(app.name), running: app.running };
    });
  }
  async windows(signal: AbortSignal) {
    const result = await this.call("list_windows", {}, signal);
    this.nativeWindows.clear();
    return items(result.windows).map(window => {
      const native = { pid: integer(window.pid), window_id: integer(window.window_id) };
      const key = `${native.pid}:${native.window_id}`;
      if (this.nativeWindows.has(key)) throw new DriverFault("protocol-error");
      this.nativeWindows.set(key, native);
      return { key, title: text(window.title) };
    });
  }
  async observe(key: string, signal: AbortSignal) {
    const window = this.nativeWindows.get(key);
    if (!window) throw new DriverFault("stale-reference");
    const result = await this.call("get_window_state", { ...window, include_screenshot: false,
      include_accessibility_tree: true, tree_format: "elements", max_elements: MAX_ITEMS, max_depth: 12 }, signal);
    if (integer(result.pid) !== window.pid || integer(result.window_id) !== window.window_id
      || typeof result.snapshot_id !== "string") throw new DriverFault("protocol-error");
    const nodes = items(result.elements);
    if (!nodes.length || result.degraded === true) throw new DriverFault("unavailable");
    // No values or native element tokens escape. This is a local platform projection;
    // C/D must apply trusted application and sensitive-flow policy before model use.
    return nodes.filter(node => node.is_password !== true && (node.role !== "Edit" || node.is_password === false))
      .map(node => ({ role: text(node.role, 64), name: node.label === undefined ? "" : text(node.label) }));
  }
  /** Background stop recovery may only probe its own retired supervisor, never signal a reused PID. */
  backgroundExitProbe(): () => boolean {
    const owner = this.retired;
    const pid = owner?.pid;
    if (!this.supervised || !owner || !pid || !owner.transport) return () => false;
    return () => {
      if (this.retired !== owner || this.transport || this.stopping) return false;
      try { process.kill(pid, 0); }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
      return false;
    };
  }
  async close(
    reasonOrOptions: DriverReason | { immediate?: boolean } = "disconnected",
    maybeOptions?: { immediate?: boolean },
  ): Promise<{ processExited: boolean; processTreeReaped: boolean; remainingProcessName?: string }> {
    const reason: DriverReason = typeof reasonOrOptions === "string" ? reasonOrOptions : "disconnected";
    const immediate = typeof reasonOrOptions === "object" ? Boolean(reasonOrOptions.immediate) : Boolean(maybeOptions?.immediate);
    if (this.stopping) {
      const existing = this.retired;
      if (immediate && existing?.pid) {
        try { process.kill(existing.pid, "SIGKILL"); } catch { /* already dead */ }
      }
      const exited = await this.stopping;
      return {
        processExited: exited,
        processTreeReaped: this.supervised && exited,
        ...(!exited && (existing?.processName ?? this.processName) ? { remainingProcessName: existing?.processName ?? this.processName } : {}),
      };
    }
    const owner = this.retired ?? {
      transport: this.transport,
      client: this.client,
      pid: this.transport?.pid ?? null,
      processName: this.processName,
    };
    const { transport, client, pid, processName } = owner;
    this.retired = owner;
    this.client = undefined;
    this.transport = undefined;
    this.invalidate(reason);
    this.stopping = (async () => {
      let cleanupFailed = false;
      if (immediate && pid) {
        // Terminate the supervisor/driver job right after revoke instead of waiting ~2s for MCP stdio EOF.
        try { process.kill(pid, "SIGKILL"); } catch { /* may have already exited */ }
        const deadline = Date.now() + 200;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
            await new Promise(resolve => setTimeout(resolve, 5));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
            break;
          }
        }
        await Promise.race([
          Promise.allSettled([client?.close(), transport?.close()]),
          new Promise(resolve => setTimeout(resolve, 50)),
        ]);
      } else {
        try { await client?.close(); } catch { cleanupFailed = true; }
        try { await transport?.close(); } catch { cleanupFailed = true; }
      }
      let exited = !cleanupFailed && !pid;
      if (pid) {
        try { process.kill(pid, 0); } catch (error) {
          exited = (error as NodeJS.ErrnoException).code === "ESRCH";
        }
      }
      if (exited && this.retired === owner) this.retired = undefined;
      return exited;
    })().finally(() => { this.stopping = undefined; });
    const exited = await this.stopping;
    return {
      processExited: exited,
      processTreeReaped: this.supervised && exited,
      ...(!exited && processName ? { remainingProcessName: processName } : {}),
    };
  }
}

function assemble(parameters: () => Promise<{ parameters: StdioServerParameters; supervised: boolean }>): ComputerUseDriver {
  const backend = new CuaBackend(parameters);
  return new SessionDriver(backend);
}

/**
 * Only a trusted app resource directory and the app's own manifest are accepted; no configurable executable or args.
 * `manifestPath` is `<app path>/vendor/cua-driver-manifest.json`, supplied by the composition root.
 */
export function createCuaComputerUseDriver(locations: {
  resourcesDirectory: string;
  manifestPath: string;
  supervisorPath?: string;
}): ComputerUseDriver {
  const { resourcesDirectory, manifestPath, supervisorPath } = locations;
  return assemble(async () => {
    const command = await verifyBundledCuaDriver(resourcesDirectory, manifestPath);
    const resolvedSupervisor = supervisorPath ?? resolveCuaSupervisorPath({ resourcesDirectory });
    return wrapWithJobSupervisor(
      { command, args: [...CUA_ARGS], env: { CUA_TELEMETRY: "off", CUA_DRIVER_RS_TELEMETRY_ENABLED: "0" } },
      resolvedSupervisor,
    );
  });
}

/** Platform test seam, never registered with general MCP settings or tool APIs. */
export function createCuaDriverForTesting(
  parameters: StdioServerParameters,
  options: { supervisorPath?: string } = {},
): ComputerUseDriver {
  return assemble(async () => wrapWithJobSupervisor(structuredClone(parameters), options.supervisorPath));
}

export function createBackgroundExecutor(locations: Parameters<typeof createCuaComputerUseDriver>[0] & { binaryPath: string }, authority: DesktopControlGrant) {
  const backend = new CuaBackend(async()=>{
    const command = await verifyBundledCuaDriver(locations.resourcesDirectory,locations.manifestPath);
    const owner = wrapWithJobSupervisor({command,args:[...CUA_ARGS],env:{CUA_TELEMETRY:"off",CUA_DRIVER_RS_TELEMETRY_ENABLED:"0"}},
      locations.supervisorPath ?? resolveCuaSupervisorPath(locations));
    if (!owner.supervised) throw new DriverFault("unavailable");
    return owner;
  });
  const nativeEditor = createNativeBackgroundEditor(locations.binaryPath);
  let exitProbe: (() => boolean) | undefined;
  return new BackgroundExecutor(authority, {
    nativeEditor,
    async live(target,signal) {
      // Read-only native re-enumeration also rejects elevated, hidden and system windows.
      // Compare process creation time, not the title (which ordinary edits may change).
      const windows = await listDesktopWindows(locations.binaryPath,signal);
      return windows.some(w => w.pid === target.pid && w.hwnd === target.hwnd && w.processStart === target.processStart
        && w.app === target.app && w.windowClass === target.windowClass);
    },
    observe: (target,signal) => backend.backgroundSnapshot(target.pid,target.hwnd,signal),
    async write(command,signal) {
      const fg = await captureForegroundWindow(locations.binaryPath, signal).catch(() => null);
      if (fg && (fg.hwnd === command.arguments.window_id || fg.pid === command.arguments.pid)) {
        return { structuredContent: { code: "background_unavailable" } };
      }
      return backend.backgroundWrite(command,signal);
    },
    close: async () => {
      try { await nativeEditor.close(); } finally { await closeDriver(); }
    },
  });
  async function closeDriver() {
    if (exitProbe) {
      if (!exitProbe()) throw Error("desktop_exit_unconfirmed");
      return;
    }
    exitProbe = () => false;
    const report = await backend.close({ immediate: true });
    if (!report.processExited) {
      exitProbe = backend.backgroundExitProbe();
      throw Error("desktop_exit_unconfirmed");
    }
  }
}
