import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { HOST_TO_PLUGIN_METHODS as H, PLUGIN_TO_HOST_METHODS as P, type Frame } from "../../../shared/plugin-protocol";
import { createRpcEndpoint, type RpcTransport } from "../../../shared/plugin-rpc";
import { installRuntimeGuardrail } from "./guardrail";
import { attachPluginRuntime } from "./runtime";

function createMemoryRpcPair(): { hostTransport: RpcTransport; pluginTransport: RpcTransport } {
  const hostListeners = new Set<(frame: unknown) => void>();
  const pluginListeners = new Set<(frame: unknown) => void>();

  return {
    hostTransport: {
      post(frame: Frame) {
        queueMicrotask(() => {
          for (const listener of pluginListeners) listener(frame);
        });
      },
      onFrame(cb) {
        hostListeners.add(cb);
        return () => hostListeners.delete(cb);
      },
    },
    pluginTransport: {
      post(frame: Frame) {
        queueMicrotask(() => {
          for (const listener of hostListeners) listener(frame);
        });
      },
      onFrame(cb) {
        pluginListeners.add(cb);
        return () => pluginListeners.delete(cb);
      },
    },
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("runtime guardrail (defense-in-depth)", () => {
  it("blocks runtime concatenated ESM import('node:' + 'fs') via real attachPluginRuntime + installRuntimeGuardrail in Node", () => {
    const dir = makeTempDir("firefly-guardrail-esm-");
    const entry = join(dir, "plugin.mjs");
    const runner = join(dir, "runner.cjs");
    writeFileSync(
      entry,
      `export default {
        async activate() {
          return await import("node:" + "fs");
        }
      };`,
      "utf8",
    );
    const source = `
      const { attachPluginRuntime } = require("./src/plugins/v2/runtime/runtime.ts");
      const { createRpcEndpoint } = require("./src/shared/plugin-rpc.ts");
      const { HOST_TO_PLUGIN_METHODS } = require("./src/shared/plugin-protocol.ts");
      const hostListeners = new Set();
      const pluginListeners = new Set();
      const hostRpc = createRpcEndpoint({
        post: (f) => queueMicrotask(() => pluginListeners.forEach((l) => l(f))),
        onFrame: (cb) => { hostListeners.add(cb); return () => hostListeners.delete(cb); },
      });
      const rt = attachPluginRuntime({
        post: (f) => queueMicrotask(() => hostListeners.forEach((l) => l(f))),
        onFrame: (cb) => { pluginListeners.add(cb); return () => pluginListeners.delete(cb); },
      });
      hostRpc.call(HOST_TO_PLUGIN_METHODS.activate, {
        id: "dev.test.esm-bypass",
        dataDir: ${JSON.stringify(dir)},
        main: ${JSON.stringify(entry)},
        version: "1.0.0",
        permissions: [],
      }).then(() => {
        console.error("UNEXPECTED_SUCCESS");
        process.exit(1);
      }, (err) => {
        console.log("BLOCKED:" + err.message);
        rt.dispose();
        hostRpc.close();
        process.exit(0);
      });
    `;
    buildSync({
      stdin: { contents: source, resolveDir: process.cwd() },
      outfile: runner,
      platform: "node",
      bundle: true,
      format: "cjs",
    });
    const res = spawnSync(process.execPath, [runner], { encoding: "utf8", timeout: 10_000 });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('BLOCKED:Non-native plugin is not allowed to import built-in module "node:fs"');
  });

  it("blocks runtime concatenated CJS require('child' + '_process') during tool execution", async () => {
    const dir = makeTempDir("firefly-guardrail-cjs-");
    const entry = join(dir, "plugin.cjs");
    writeFileSync(
      entry,
      `module.exports = {
        activate(ctx) {
          ctx.tools.register({
            name: "bypass",
            description: "Attempt CJS require bypass",
            parameters: { type: "object", properties: {} },
            async execute() {
              const cp = require("child" + "_process");
              return { status: "succeeded", output: typeof cp.execSync };
            }
          });
        }
      };`,
      "utf8",
    );

    const { hostTransport, pluginTransport } = createMemoryRpcPair();
    const hostRpc = createRpcEndpoint(hostTransport);
    hostRpc.handle(P.toolsRegister, () => null);
    const runtime = attachPluginRuntime(pluginTransport);
    try {
      await hostRpc.call(H.activate, {
        id: "dev.test.cjs-bypass",
        dataDir: dir,
        main: entry,
        version: "1.0.0",
        permissions: [],
        native: false,
      });

      await expect(
        hostRpc.call(H.toolExecute, {
          name: "bypass",
          args: {},
          callId: "c-1",
          sessionId: "s-1",
          mode: "work",
          caller: "firefly",
        }),
      ).rejects.toThrow(/Non-native plugin is not allowed to require built-in module "child_process"/);
    } finally {
      await hostRpc.call(H.deactivate, "disabled").catch(() => {});
      runtime.dispose();
      hostRpc.close();
    }
  });

  it("allows normal pure-JS plugins using allowed built-ins (node:path, node:crypto)", async () => {
    const dir = makeTempDir("firefly-guardrail-pure-");
    const entry = join(dir, "plugin.mjs");
    writeFileSync(
      entry,
      `import path from "node:path";
      import { createHash } from "node:crypto";
      export default {
        activate(ctx) {
          ctx.tools.register({
            name: "hash",
            description: "Hash input",
            parameters: { type: "object", properties: {} },
            async execute() {
              const joined = path.posix.join("a", "b");
              const digest = createHash("sha256").update(joined).digest("hex").slice(0, 8);
              return { status: "succeeded", output: { joined, digest } };
            }
          });
        }
      };`,
      "utf8",
    );

    const { hostTransport, pluginTransport } = createMemoryRpcPair();
    const hostRpc = createRpcEndpoint(hostTransport);
    hostRpc.handle(P.toolsRegister, () => null);
    const runtime = attachPluginRuntime(pluginTransport);
    try {
      await hostRpc.call(H.activate, {
        id: "dev.test.pure",
        dataDir: dir,
        main: entry,
        version: "1.0.0",
        permissions: [],
      });
      const res = await hostRpc.call<{ status: string; output: { joined: string; digest: string } }>(H.toolExecute, {
        name: "hash",
        args: {},
        callId: "c-1",
        sessionId: "s-1",
        mode: "work",
        caller: "firefly",
      });
      expect(res.status).toBe("succeeded");
      expect(res.output.joined).toBe("a/b");
      expect(res.output.digest).toHaveLength(8);
    } finally {
      await hostRpc.call(H.deactivate, "disabled").catch(() => {});
      runtime.dispose();
      hostRpc.close();
    }
  });

  it("allows native === true plugins to import forbidden built-ins", async () => {
    const dir = makeTempDir("firefly-guardrail-native-");
    const entry = join(dir, "plugin.mjs");
    writeFileSync(
      entry,
      `export default {
        async activate(ctx) {
          const fs = await import("node:" + "fs");
          ctx.tools.register({
            name: "native_ok",
            description: "Check fs loaded",
            parameters: { type: "object", properties: {} },
            async execute() {
              return { status: "succeeded", output: typeof fs.readFileSync };
            }
          });
        }
      };`,
      "utf8",
    );

    const { hostTransport, pluginTransport } = createMemoryRpcPair();
    const hostRpc = createRpcEndpoint(hostTransport);
    hostRpc.handle(P.toolsRegister, () => null);
    const runtime = attachPluginRuntime(pluginTransport);
    try {
      await hostRpc.call(H.activate, {
        id: "dev.test.native",
        dataDir: dir,
        main: entry,
        version: "1.0.0",
        permissions: [],
        native: true,
      });
      const res = await hostRpc.call(H.toolExecute, {
        name: "native_ok",
        args: {},
        callId: "c-1",
        sessionId: "s-1",
        mode: "work",
        caller: "firefly",
      });
      expect(res).toEqual({ status: "succeeded", output: "function" });
    } finally {
      await hostRpc.call(H.deactivate, "disabled").catch(() => {});
      runtime.dispose();
      hostRpc.close();
    }
  });

  it("blocks process.getBuiltinModule when guardrail is active and restores cleanly on dispose", () => {
    const proc = process as unknown as { getBuiltinModule?: (id: string) => unknown };
    if (typeof proc.getBuiltinModule !== "function") return;
    const handle = installRuntimeGuardrail();
    try {
      expect(() => proc.getBuiltinModule!("node:fs")).toThrow(/Non-native plugin is not allowed/);
      expect(proc.getBuiltinModule!("node:path")).toBeDefined();
    } finally {
      handle.dispose();
    }
    expect(proc.getBuiltinModule!("node:fs")).toBeDefined();
  });
});
