import path from "node:path";
import { pathToFileURL } from "node:url";
import { wrapPluginActivationError } from "../../../shared/plugin-activation-error";
import {
  HOST_TO_PLUGIN_METHODS as H,
  PluginError,
} from "../../../shared/plugin-protocol";
import {
  createRpcEndpoint,
  type PluginRpc,
  type RpcTransport,
} from "../../../shared/plugin-rpc";
import {
  createPluginContextProxy,
  type PluginContextRuntime,
  type RuntimePluginContext,
} from "./context";
import { installRuntimeGuardrail, type RuntimeGuardrailHandle } from "./guardrail";

export interface RuntimePluginModule {
  activate(ctx: RuntimePluginContext): void | Promise<void>;
  deactivate?(reason: string): void | Promise<void>;
}

export interface PluginLoader {
  load(mainPath: string): Promise<RuntimePluginModule>;
}

export interface TransferredPortLike {
  postMessage(frame: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  off(event: "message", listener: (event: { data: unknown }) => void): unknown;
  start(): void;
  close?(): void;
}

export interface ParentPortLike {
  once(event: "message", listener: (event: { ports: TransferredPortLike[] }) => void): unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractPluginExport(loaded: unknown): RuntimePluginModule {
  const candidate = isPlainRecord(loaded)
    ? (typeof (loaded.default as { activate?: unknown } | undefined)?.activate === "function"
      ? loaded.default
      : typeof ((loaded.default as { default?: { activate?: unknown } } | undefined)?.default)?.activate === "function"
        ? (loaded.default as { default: unknown }).default
        : loaded)
    : loaded;

  if (
    !candidate
    || typeof candidate !== "object"
    || typeof (candidate as { activate?: unknown }).activate !== "function"
  ) {
    throw new PluginError("ERR_INTERNAL", "Plugin main module must export an object with activate(ctx)");
  }
  return candidate as RuntimePluginModule;
}

function isMissingVmImportCallback(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  return (
    record.code === "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING"
    || (error instanceof TypeError
      && typeof record.message === "string"
      && record.message.includes("dynamic import callback"))
  );
}

export const defaultPluginLoader: PluginLoader = {
  async load(mainPath: string): Promise<RuntimePluginModule> {
    const spec = mainPath.startsWith("file://")
      ? mainPath
      : pathToFileURL(path.resolve(mainPath)).href;
    let dynamicImport: ((url: string) => Promise<unknown>) | undefined;
    try {
      // Preserves native ESM import() in CommonJS tsc output (e.g. Electron utilityProcess).
      dynamicImport = new Function("url", "return import(url);") as (url: string) => Promise<unknown>;
    } catch {
      dynamicImport = undefined;
    }
    let loaded: unknown;
    if (dynamicImport) {
      try {
        loaded = await dynamicImport(spec);
      } catch (error) {
        if (!isMissingVmImportCallback(error)) {
          throw error;
        }
        loaded = await import(/* @vite-ignore */ spec);
      }
    } else {
      loaded = await import(/* @vite-ignore */ spec);
    }
    return extractPluginExport(loaded);
  },
};

export interface AttachPluginRuntimeOptions {
  loader?: PluginLoader;
  fallbackMain?: string;
  /** Process-owned preinstallation. Only a native runtime may release it before exit. */
  guardrail?: RuntimeGuardrailHandle;
}

export interface AttachedPluginRuntime {
  rpc: PluginRpc;
  dispose(): void;
}

/**
 * Attaches the child-process plugin runtime lifecycle (`activate` / `deactivate` + `ctx` proxy)
 * to a transport-neutral `RpcTransport`.
 */
export function attachPluginRuntime(
  transport: RpcTransport,
  options: AttachPluginRuntimeOptions = {},
): AttachedPluginRuntime {
  const loader = options.loader ?? defaultPluginLoader;
  const rpc = createRpcEndpoint(transport);

  let stopController: AbortController | undefined;
  let plugin: RuntimePluginModule | undefined;
  let ctxRuntime: PluginContextRuntime | undefined;
  let nativeMode: boolean | undefined;
  let localGuardrail: RuntimeGuardrailHandle | undefined;
  let activated = false;

  const reset = () => {
    ctxRuntime?.dispose();
    ctxRuntime = undefined;
    plugin = undefined;
    stopController = undefined;
    activated = false;
  };

  rpc.handle(H.activate, async (params) => {
    if (activated) {
      throw new PluginError("ERR_INTERNAL", "Plugin is already activated");
    }
    if (
      !isPlainRecord(params)
      || typeof params.id !== "string"
      || params.id.length === 0
      || typeof params.dataDir !== "string"
      || params.dataDir.length === 0
    ) {
      throw new PluginError("ERR_INVALID_ARGUMENT", "activate requires non-empty string id and dataDir");
    }
    const mainPath = typeof params.main === "string" && params.main.length > 0
      ? params.main
      : options.fallbackMain;
    if (!mainPath) {
      throw new PluginError("ERR_INVALID_ARGUMENT", "activate requires a plugin main entry path");
    }
    if (params.version !== undefined && typeof params.version !== "string") {
      throw new PluginError("ERR_INVALID_ARGUMENT", "activate version must be a string");
    }
    if (params.native !== undefined && typeof params.native !== "boolean") {
      throw new PluginError("ERR_INVALID_ARGUMENT", "activate native must be a boolean");
    }
    if (
      params.permissions !== undefined
      && (!Array.isArray(params.permissions) || params.permissions.some((item) => typeof item !== "string"))
    ) {
      throw new PluginError("ERR_INVALID_ARGUMENT", "activate permissions must be an array of strings");
    }
    const isNative = params.native === true;
    const version = typeof params.version === "string" && params.version.length > 0 ? params.version : "0.0.0";
    const permissions = Array.isArray(params.permissions) ? params.permissions : [];

    // Guardrails belong to the runtime, not an activation. A failed or stopped activation
    // must never change the process-wide policy while this child is still alive.
    if (nativeMode === undefined) {
      if (isNative) options.guardrail?.dispose();
      else if (!options.guardrail) localGuardrail = installRuntimeGuardrail();
      nativeMode = isNative;
    } else if (nativeMode !== isNative) {
      throw new PluginError("ERR_INVALID_ARGUMENT", "Changing the plugin native mode requires a new runtime");
    }

    const controller = new AbortController();
    const proxyRuntime = createPluginContextProxy({
      id: params.id,
      version,
      dataDir: params.dataDir,
      permissions,
      signal: controller.signal,
      rpc,
    });
    stopController = controller;
    ctxRuntime = proxyRuntime;
    activated = true;

    // A deactivate can arrive while the module is still loading; this activation then must not run the
    // plugin's activate() afterwards, nor touch state a later activation owns.
    const superseded = () => controller.signal.aborted || stopController !== controller;
    try {
      const loadedPlugin = await loader.load(mainPath);
      if (superseded()) throw new PluginError("ERR_CANCELLED", "Plugin was deactivated during activation");
      plugin = loadedPlugin;
      try { await loadedPlugin.activate(proxyRuntime.ctx); } catch (activateError) { throw wrapPluginActivationError(activateError); }
      await proxyRuntime.awaitPendingRegistrations();
      if (superseded()) throw new PluginError("ERR_CANCELLED", "Plugin was deactivated during activation");
      return null;
    } catch (error) {
      controller.abort("fault");
      if (stopController === controller) reset();
      else proxyRuntime.dispose();
      throw error;
    }
  });

  rpc.handle(H.deactivate, async (params) => {
    const reason = typeof params === "string"
      ? params
      : isPlainRecord(params) && typeof params.reason === "string"
        ? params.reason
        : "disabled";
    stopController?.abort(reason);
    const activePlugin = plugin;
    try {
      await activePlugin?.deactivate?.(reason);
    } finally {
      reset();
    }
    return null;
  });

  return {
    rpc,
    dispose() {
      stopController?.abort("disposed");
      reset();
      rpc.dispose();
      localGuardrail?.dispose();
      localGuardrail = undefined;
    },
  };
}

/**
 * Connects the child-process runtime to Electron utilityProcess `process.parentPort`.
 */
export function connectParentPortRuntime(
  parentPort: ParentPortLike,
  options: AttachPluginRuntimeOptions = {},
): Promise<AttachedPluginRuntime> {
  return new Promise((resolve) => {
    parentPort.once("message", ({ ports }) => {
      const port = ports[0];
      const transport: RpcTransport = {
        post: (frame) => port.postMessage(frame),
        onFrame: (callback) => {
          const listener = (event: { data: unknown }) => callback(event.data);
          port.on("message", listener);
          return () => {
            port.off("message", listener);
          };
        },
      };
      const attached = attachPluginRuntime(transport, options);
      port.start();
      resolve(attached);
    });
  });
}
