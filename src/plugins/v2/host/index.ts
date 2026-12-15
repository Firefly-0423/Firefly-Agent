import { mkdirSync } from "node:fs";
import { win32 } from "node:path";
import { createRpcEndpoint, type PluginRpc, type RpcOptions } from "../../../shared/plugin-rpc";
import { HOST_TO_PLUGIN_METHODS, PluginError, type Frame } from "../../../shared/plugin-protocol";

export type PluginHostStatus = "disabled" | "starting" | "enabled" | "stopping" | "restarting" | "disabled-fault";
export type StopReason = "disabled" | "quit" | "upgrade" | "fault";
export interface HostPort {
  postMessage(frame: Frame): void;
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  removeListener(event: "message", listener: (event: { data: unknown }) => void): unknown;
  start(): void;
  close(): void;
}
export interface HostChild {
  readonly pid?: number;
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
  postMessage(message: unknown, ports: HostPort[]): void;
  kill(): boolean;
}
export interface PluginDefinition {
  /** Compiled runtime host entry (`dist/main/plugins/v2/runtime/main.js`). */
  entry: string;
  /** Absolute path to the plugin entry module read by the host from the installed manifest. */
  main: string;
  version: string;
  permissions: readonly string[];
  dataDir: string;
  memoryLimitMb?: number;
  /** Defaults to false: non-native plugins run with runtime module interception guardrails. */
  native?: boolean;
}
export interface HostDependencies {
  authorizeLaunch?(id: string): Promise<void>;
  resolvePlugin(id: string): PluginDefinition;
  fork(entry: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; serviceName: string; stdio: "ignore" }): HostChild;
  createChannel(): { port1: HostPort; port2: HostPort };
  getAppMetrics(): Array<{ pid: number; memory: { workingSetSize: number } }>;
  prepareDataDir?(path: string): void;
  environment?: NodeJS.ProcessEnv;
  memoryPollMs?: number;
  /** Last resort when the child is still alive after a termination request (POSIX kill() is only SIGTERM). */
  forceKill?(pid: number): void;
  configureRpc?(id: string, rpc: PluginRpc): void | (() => void);
}

/** No host PATH, NODE_OPTIONS, proxy, app settings or credentials cross this boundary.
 * Windows needs its OS loader directories; POSIX uses only fixed system binaries.
 * TEMP/TMP are the only inherited writable locations, required by native runtimes.
 */
export function cleanPluginEnvironment(environment: NodeJS.ProcessEnv, platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const read = (name: string) => Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  if (platform === "win32") {
    const root = read("SystemRoot");
    if (root) { env.SystemRoot = root; env.PATH = `${win32.join(root, "System32")};${root}`; }
    else env.PATH = "";
  } else env.PATH = "/usr/bin:/bin";
  for (const key of ["TEMP", "TMP"]) { const value = read(key); if (value) env[key] = value; }
  return env;
}
interface Runtime {
  child: HostChild;
  rpc: PluginRpc;
  ports: HostPort[];
  disposeServices?: () => void;
  crashed: boolean;
  finished: boolean;
  /** Set once a termination was requested; resolves true when the process exit was confirmed. */
  terminated?: Promise<boolean>;
  exit: () => void;
  spawn: () => void;
  rejectStartup: (error: PluginError) => void;
  startupTimer?: ReturnType<typeof setTimeout>;
  memoryTimer?: ReturnType<typeof setInterval>;
}
interface RecordState {
  state: PluginHostStatus;
  crashes: number[];
  restartAttempt: number;
  runtime?: Runtime;
  restartTimer?: ReturnType<typeof setTimeout>;
  starting?: Promise<void>;
  stopping?: Promise<void>;
}
const unavailable = () => new PluginError("ERR_UNAVAILABLE", "Plugin process is unavailable");
/** Shorter than the first restart delay, so a replacement never starts next to a still-living child. */
const TERMINATE_GRACE_MS = 750;
/** After the forced kill, how long to wait for the exit event before reporting the exit as unconfirmed. */
const FORCE_KILL_EXIT_WAIT_MS = 2000;

export class PluginHostManager {
  private readonly records = new Map<string, RecordState>();
  private readonly listeners = new Set<(event: { id: string; status: PluginHostStatus }) => void>();
  private readonly stopListeners = new Set<(id: string, rpc: PluginRpc) => Promise<void>>();
  constructor(private readonly dependencies: HostDependencies) {}

  /** Runs while the port is alive, before deactivate. Services must use bounded RPC calls. */
  onBeforeStop(listener: (id: string, rpc: PluginRpc) => Promise<void>): () => void {
    this.stopListeners.add(listener);
    return () => { this.stopListeners.delete(listener); };
  }

  onStatusChange(listener: (event: { id: string; status: PluginHostStatus }) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  status(id: string): PluginHostStatus { return this.records.get(id)?.state ?? "disabled"; }

  start(id: string): Promise<void> {
    let record = this.records.get(id);
    if (record?.starting) return record.starting;
    if (record?.state === "enabled") return Promise.resolve();
    // A replacement must never run next to the old process: wait until the pending stop confirmed its exit.
    if (record?.stopping) return record.stopping.then(() => this.start(id));
    if (!record) {
      record = { state: "disabled", crashes: [], restartAttempt: 0 };
      this.records.set(id, record);
    }
    if (record.restartTimer) clearTimeout(record.restartTimer);
    record.restartTimer = undefined;
    const current = record;
    const started = this.launch(id, current);
    current.starting = started;
    void started.finally(() => { if (current.starting === started) current.starting = undefined; }).catch(() => {});
    return started;
  }

  stop(id: string, reason: StopReason = "disabled"): Promise<void> {
    const record = this.records.get(id);
    if (!record) return Promise.resolve();
    if (record.stopping) return record.stopping;
    if (record.restartTimer) clearTimeout(record.restartTimer);
    record.restartTimer = undefined;
    const runtime = record.runtime;
    if (!runtime) {
      this.setStatus(id, record, "disabled");
      // Drain a pending authorization before a replacement can start.
      return record.starting?.catch(() => {}) ?? Promise.resolve();
    }
    this.setStatus(id, record, "stopping");
    runtime.rejectStartup(unavailable());
    if (runtime.startupTimer) clearTimeout(runtime.startupTimer);
    const stopped = (async () => {
      await Promise.allSettled([...this.stopListeners].map(listener => Promise.resolve().then(() => listener(id, runtime.rpc))));
      try { await runtime.rpc.call(HOST_TO_PLUGIN_METHODS.deactivate, reason, { timeoutMs: 5000 }); } catch { /* Grace expired or plugin already exited. */ }
      this.finish(record, runtime, true);
      if (runtime.terminated && !(await runtime.terminated)) {
        this.setStatus(id, record, "disabled-fault");
        throw new PluginError("ERR_TIMEOUT", "Plugin process did not confirm exit after being killed");
      }
      this.setStatus(id, record, "disabled");
    })();
    record.stopping = stopped;
    void stopped.finally(() => { record.stopping = undefined; }).catch(() => {});
    return stopped;
  }

  async call<T = unknown>(id: string, method: string, params: unknown, opts?: RpcOptions): Promise<T | { status: "unknown"; reason: string }> {
    return this.dispatch<T>(id, method, params, opts, ["enabled"]);
  }

  /**
   * Forward a message from one of the plugin's own UI windows. A window may be opened from
   * activate() and start talking before activation finishes, so this also accepts "starting".
   * Stop, fault and crash still reject: the runtime is gone and its RPC endpoint is closed.
   */
  uiCall<T = unknown>(id: string, method: string, params: unknown, opts?: RpcOptions): Promise<T | { status: "unknown"; reason: string }> {
    return this.dispatch<T>(id, method, params, opts, ["starting", "enabled"]);
  }

  private async dispatch<T>(id: string, method: string, params: unknown, opts: RpcOptions | undefined, allowed: readonly PluginHostStatus[]): Promise<T | { status: "unknown"; reason: string }> {
    const record = this.records.get(id), runtime = record?.runtime;
    if (!record || !allowed.includes(record.state) || !runtime) throw unavailable();
    let posted = false;
    try { return await runtime.rpc.call<T>(method, params, { ...opts, onPosted: () => { posted = true; opts?.onPosted?.(); } }); }
    catch (error) {
      if (runtime.crashed && method === HOST_TO_PLUGIN_METHODS.toolExecute) return { status: "unknown", reason: "Plugin process exited during tool execution" };
      if (posted && runtime.crashed && method === HOST_TO_PLUGIN_METHODS.channelSend) return { status: "unknown", reason: "Plugin process exited during channel send" };
      if (posted && runtime.finished && method === HOST_TO_PLUGIN_METHODS.channelSend) return { status: "unknown", reason: "Plugin process stopped during channel send" };
      throw error;
    }
  }

  private setStatus(id: string, record: RecordState, status: PluginHostStatus): void {
    if (record.state === status) return;
    record.state = status;
    for (const listener of this.listeners) {
      // Observers must not prevent process cleanup or lifecycle transitions.
      try { listener({ id, status }); } catch { /* Observer failure is isolated. */ }
    }
  }
  private async launch(id: string, record: RecordState): Promise<void> {
    this.setStatus(id, record, "starting");
    let runtime: Runtime | undefined;
    let child: HostChild | undefined;
    let ports: { port1: HostPort; port2: HostPort } | undefined;
    try {
      if (this.dependencies.authorizeLaunch) {
        await this.dependencies.authorizeLaunch(id);
        if (record.state !== "starting") throw unavailable();
      }
      const definition = this.dependencies.resolvePlugin(id);
      const limit = definition.memoryLimitMb ?? 512;
      if (!Number.isFinite(limit) || limit <= 0) throw new PluginError("ERR_INVALID_ARGUMENT", "Invalid plugin memory limit");
      (this.dependencies.prepareDataDir ?? (path => { mkdirSync(path, { recursive: true }); }))(definition.dataDir);
      const startedChild = child = this.dependencies.fork(definition.entry, [], {
        cwd: definition.dataDir, env: cleanPluginEnvironment(this.dependencies.environment ?? process.env), serviceName: `Firefly plugin ${id}`, stdio: "ignore",
      });
      const { port1, port2 } = ports = this.dependencies.createChannel();
      const rpc = createRpcEndpoint({
        post: frame => port1.postMessage(frame),
        onFrame: callback => {
          const listener = (event: { data: unknown }) => callback(event.data);
          port1.on("message", listener);
          return () => { port1.removeListener("message", listener); };
        },
      });
      let resolveStartup!: () => void, rejectStartup!: (error: PluginError) => void;
      const activated = new Promise<void>((resolve, reject) => { resolveStartup = resolve; rejectStartup = reject; });
      const deadline = Date.now() + 10_000;
      const active: Runtime = { child: startedChild, rpc, ports: [port1, port2], crashed: false, finished: false, rejectStartup,
        exit: () => this.crash(id, record, active),
        spawn: () => {
          if (active.finished || record.state !== "starting") return;
          try {
            port1.start();
            startedChild.postMessage({ type: "firefly-plugin-port" }, [port2]);
            void rpc.call(
              HOST_TO_PLUGIN_METHODS.activate,
              {
                id,
                dataDir: definition.dataDir,
                main: definition.main,
                version: definition.version,
                permissions: [...definition.permissions],
                ...(definition.native === true ? { native: true } : {}),
              },
              { timeoutMs: Math.max(1, deadline - Date.now()) },
            ).then(() => resolveStartup(), rejectStartup);
          } catch (cause) { rejectStartup(new PluginError("ERR_INTERNAL", "Failed to connect plugin process", { cause })); }
        },
      };
      runtime = active; record.runtime = active;
      startedChild.on("exit", active.exit); startedChild.on("spawn", active.spawn);
      active.startupTimer = setTimeout(() => rejectStartup(new PluginError("ERR_TIMEOUT", "Plugin activation timed out")), 10_000);
      active.memoryTimer = setInterval(() => {
        const metric = this.dependencies.getAppMetrics().find(item => item.pid === startedChild.pid);
        // Electron reports workingSetSize in KiB, while configuration uses MiB.
        if (metric && metric.memory.workingSetSize > limit * 1024) this.crash(id, record, active, true);
      }, this.dependencies.memoryPollMs ?? 1000);
      const disposeServices = this.dependencies.configureRpc?.(id, rpc);
      if (disposeServices) active.disposeServices = disposeServices;
      await activated;
      if (active.finished || record.state !== "starting") throw unavailable();
      clearTimeout(active.startupTimer);
      this.setStatus(id, record, "enabled");
    } catch (error) {
      if (runtime && record.runtime === runtime && record.state === "starting") {
        this.finish(record, runtime, true); this.setStatus(id, record, "disabled-fault");
      } else if (!runtime) {
        ports?.port1.close();
        ports?.port2.close();
        child?.kill();
        if (record.state === "starting") this.setStatus(id, record, "disabled-fault");
      }
      throw error instanceof PluginError ? error : new PluginError("ERR_INTERNAL", "Failed to start plugin process", { cause: error });
    }
  }
  private finish(record: RecordState, runtime: Runtime, kill: boolean): void {
    if (runtime.finished) return;
    runtime.finished = true;
    clearTimeout(runtime.startupTimer); clearInterval(runtime.memoryTimer);
    runtime.child.removeListener("spawn", runtime.spawn); runtime.child.removeListener("exit", runtime.exit);
    try { runtime.disposeServices?.(); } catch { /* Service cleanup cannot prevent process cleanup. */ }
    runtime.rpc.close(unavailable());
    for (const port of runtime.ports) port.close();
    if (record.runtime === runtime) record.runtime = undefined;
    if (kill) runtime.terminated = this.terminate(runtime.child);
  }
  /** Ask the child to exit, then make sure it did: a plugin may ignore SIGTERM on POSIX.
   * Resolves true once the exit event arrived, false if it is still unconfirmed after the forced kill and a bounded wait. */
  private terminate(child: HostChild): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      let graceTimer: ReturnType<typeof setTimeout> | undefined, finalTimer: ReturnType<typeof setTimeout> | undefined;
      const settle = (confirmed: boolean) => {
        clearTimeout(graceTimer); clearTimeout(finalTimer);
        child.removeListener("exit", onExit);
        resolve(confirmed);
      };
      const onExit = () => settle(true);
      child.on("exit", onExit);
      try { child.kill(); } catch { /* Already gone. */ }
      // Without a pid there is no live process to wait for.
      if (child.pid === undefined) { settle(true); return; }
      graceTimer = setTimeout(() => {
        try { (this.dependencies.forceKill ?? (pid => process.kill(pid, "SIGKILL")))(child.pid!); } catch { /* Exited meanwhile. */ }
        finalTimer = setTimeout(() => settle(false), FORCE_KILL_EXIT_WAIT_MS);
        finalTimer.unref?.();
      }, TERMINATE_GRACE_MS);
      graceTimer.unref?.();
    });
  }
  private crash(id: string, record: RecordState, runtime: Runtime, kill = false): void {
    if (runtime.finished || record.runtime !== runtime) return;
    // While stopping, an exit only needs cleanup; a memory-limit hit must still kill the unresponsive child.
    if (record.state === "stopping") { this.finish(record, runtime, kill); return; }
    runtime.crashed = true;
    runtime.rejectStartup(unavailable());
    this.finish(record, runtime, kill);
    const now = Date.now();
    record.crashes = record.crashes.filter(time => now - time <= 60_000);
    record.crashes.push(now);
    if (record.crashes.length >= 3) { this.setStatus(id, record, "disabled-fault"); return; }
    const delay = [1000, 5000, 30_000][Math.min(record.restartAttempt++, 2)];
    this.setStatus(id, record, "restarting");
    record.restartTimer = setTimeout(() => { record.restartTimer = undefined; void this.start(id).catch(() => {}); }, delay);
  }
}

/** Call in Electron's ready main process; kept lazy so unit tests need no Electron runtime.
 * https://www.electronjs.org/docs/latest/api/utility-process
 * https://www.electronjs.org/docs/latest/api/message-channel-main
 *
 * Note on Electron 43 `--permission`:
 * Empirically verified on Electron 43.7.0 (Node v24.21.0) that `utilityProcess.fork` accepts
 * `execArgv: ["--permission"]` without failing startup, but `process.permission` remains
 * `undefined` and `fs.readFileSync` still succeeds. Therefore `--permission` is NOT enabled
 * as a security boundary; non-native plugins rely on static + runtime guardrails as
 * defense-in-depth only (NOT an OS security sandbox) until P0-2 OS sandbox verification.
 */
export function createElectronPluginHost(dependencies: Omit<HostDependencies, "fork" | "createChannel" | "getAppMetrics">): PluginHostManager {
  const { utilityProcess, MessageChannelMain, app } = require("electron") as typeof import("electron");
  return new PluginHostManager({ ...dependencies,
    fork: (entry, args, options) => utilityProcess.fork(entry, args, options) as unknown as HostChild,
    createChannel: () => new MessageChannelMain() as unknown as { port1: HostPort; port2: HostPort },
    getAppMetrics: () => app.getAppMetrics(),
  });
}
