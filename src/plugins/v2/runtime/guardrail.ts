/**
 * Non-native (Tier 0) plugin runtime module interception guardrail.
 *
 * SECURITY BOUNDARY NOTICE:
 * This runtime module interception (`module.registerHooks` + `Module._load` + `process.getBuiltinModule`)
 * is a defense-in-depth guardrail ONLY, NOT an OS security sandbox.
 * In-process JavaScript hooks can be bypassed by native addons (which is why native binaries are
 * blocked for `native !== true`) or V8/runtime quirks. Untrusted plugins remain gated on P0-2
 * OS sandbox verification.
 */
import Module from "node:module";
import { PluginError } from "../../../shared/plugin-protocol";
import { isForbiddenBuiltinSpecifier } from "../package/static-guardrail";

export interface RuntimeGuardrailHandle {
  dispose(): void;
}

type ModuleLoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
type GetBuiltinModuleFn = (id: string) => unknown;

interface ModuleInternals {
  _load: ModuleLoadFn;
}

interface RegisterHooksResult {
  deregister(): void;
}

type RegisterHooksFn = (hooks: {
  resolve?: (
    specifier: string,
    context: unknown,
    nextResolve: (specifier: string, context: unknown) => unknown,
  ) => unknown;
}) => RegisterHooksResult;

let activeCount = 0;
let esmHook: RegisterHooksResult | undefined;
let originalModuleLoad: ModuleLoadFn | undefined;
let originalGetBuiltinModule: GetBuiltinModuleFn | undefined;

function blockedError(specifier: string, via: string): PluginError {
  return new PluginError(
    "ERR_PERMISSION",
    `Non-native plugin is not allowed to ${via} built-in module "${specifier}" (defense-in-depth guardrail; declare native: true if required)`,
  );
}

function uninstallHooks(): void {
  if (esmHook) {
    try {
      esmHook.deregister();
    } catch {
      /* Already deregistered. */
    }
    esmHook = undefined;
  }
  if (originalModuleLoad) {
    (Module as unknown as ModuleInternals)._load = originalModuleLoad;
    originalModuleLoad = undefined;
  }
  if (originalGetBuiltinModule) {
    (process as unknown as { getBuiltinModule?: GetBuiltinModuleFn }).getBuiltinModule = originalGetBuiltinModule;
    originalGetBuiltinModule = undefined;
  }
}

function installHooks(): void {
  const registerHooks = (Module as unknown as { registerHooks?: RegisterHooksFn }).registerHooks;
  if (typeof registerHooks === "function" && !esmHook) {
    esmHook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (isForbiddenBuiltinSpecifier(specifier)) {
          throw blockedError(specifier, "import");
        }
        return nextResolve(specifier, context);
      },
    });
  }

  const moduleInternals = Module as unknown as ModuleInternals;
  if (typeof moduleInternals._load === "function" && !originalModuleLoad) {
    const baseLoad = moduleInternals._load;
    originalModuleLoad = baseLoad;
    moduleInternals._load = function guardedModuleLoad(request: string, parent: unknown, isMain: boolean): unknown {
      if (isForbiddenBuiltinSpecifier(request)) {
        throw blockedError(request, "require");
      }
      return baseLoad.call(this, request, parent, isMain);
    };
  }

  const procWithBuiltin = process as unknown as { getBuiltinModule?: GetBuiltinModuleFn };
  if (typeof procWithBuiltin.getBuiltinModule === "function" && !originalGetBuiltinModule) {
    const baseGetBuiltin = procWithBuiltin.getBuiltinModule;
    originalGetBuiltinModule = baseGetBuiltin;
    procWithBuiltin.getBuiltinModule = function guardedGetBuiltinModule(id: string): unknown {
      if (isForbiddenBuiltinSpecifier(id)) {
        throw blockedError(id, "load via process.getBuiltinModule");
      }
      return baseGetBuiltin.call(this, id);
    };
  }
}

/**
 * Installs synchronous Node 24 ESM (`module.registerHooks`) + CJS (`Module._load`)
 * interception for non-native plugins. Reference-counted so nested/repeated installs
 * share a single hook layer and cleanly uninstall on `dispose()`.
 */
export function installRuntimeGuardrail(): RuntimeGuardrailHandle {
  if (activeCount === 0) {
    installHooks();
  }
  activeCount++;
  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      activeCount = Math.max(0, activeCount - 1);
      if (activeCount === 0) {
        uninstallHooks();
      }
    },
  };
}
