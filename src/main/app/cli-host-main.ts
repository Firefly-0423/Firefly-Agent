/**
 * 无窗口 CLI 受信宿主入口（CLI-0）。
 * 保持 identity-preflight 作为第一条导入，确保在任何存储/日志初始化前完成隔离 profile 与目录绑定。
 * 启动铁律：
 * 1. 不创建任何 BrowserWindow / 桌宠 / 托盘，不向 stdout 打印桌面 banner；
 * 2. 强制进入会话内存权限模式（默认 read-only），绝不读/写桌面保存的 agent-permission.json；
 * 3. 先抢占同一 profile 的单写者锁（附 suppressFocus 标记，不把运行中的桌面窗口弹到前台）；
 *    抢锁失败时立即输出 CLI_HOST_PROFILE_BUSY 并退出，绝不触碰数据库。
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { runtimeProfile, storageContext } from "./identity-preflight";
import { app } from "electron";
import { acquireCliHostSingleInstanceLock } from "../base/identity/single-instance";
import { initializeMainFileLogging } from "../base/logging/logger";
import { enterSessionOnlyPermissionMode, getCurrentLevel } from "../platform/permission/permission";
import { loadModelSettings } from "../model/config/model-settings";
import { getConversationTranscriptStore } from "../conversation/transcript/conversation-transcript-store";
import { createCliHostController } from "../features/cli-host/cli-host-controller";
import { startHeadlessCore, type HeadlessCoreHandle } from "./headless-core-bootstrap";
import {
  CLI_HOST_PROTOCOL_VERSION,
  createCliHostEvent,
  encodeCliHostFrame,
  type CliHostOutboundFrame,
} from "../../shared/cli-host-protocol";

function parseStdioFds(argv: readonly string[]): { inFd?: number; outFd?: number } {
  const arg = argv.find((value) => value.startsWith("--firefly-cli-host-stdio-fds="));
  if (!arg) return {};
  const parts = arg.slice("--firefly-cli-host-stdio-fds=".length).split(",");
  const inFd = Number.parseInt(parts[0] ?? "", 10);
  const outFd = Number.parseInt(parts[1] ?? "", 10);
  return {
    ...(Number.isInteger(inFd) && inFd >= 3 ? { inFd } : {}),
    ...(Number.isInteger(outFd) && outFd >= 3 ? { outFd } : {}),
  };
}

function readFireflyHostVersion(): string {
  if (app.isPackaged) return app.getVersion();
  const candidates = [
    path.join(app.getAppPath(), "package.json"),
    path.resolve(__dirname, "..", "..", "..", "package.json"),
    path.resolve(__dirname, "..", "..", "..", "..", "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: unknown; version?: unknown };
      if (parsed.name === "firefly-agent" && typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // 尝试下一个候选路径
    }
  }
  return app.getVersion();
}

function openProtocolOutput(outFd: number | undefined): NodeJS.WritableStream {
  if (outFd === undefined) return process.stdout;
  try {
    return new net.Socket({ fd: outFd, readable: false, writable: true });
  } catch {
    return fs.createWriteStream("", { fd: outFd, autoClose: false });
  }
}

function openProtocolInput(inFd: number | undefined): NodeJS.ReadableStream {
  if (inFd === undefined) return process.stdin;
  try {
    return new net.Socket({ fd: inFd, readable: true, writable: false });
  } catch {
    return fs.createReadStream("", { fd: inFd, autoClose: false });
  }
}

const fds = parseStdioFds(process.argv);
const protocolOut: NodeJS.WritableStream = openProtocolOutput(fds.outFd);
const protocolIn: NodeJS.ReadableStream = openProtocolInput(fds.inFd);

function writeFrame(frame: CliHostOutboundFrame): void {
  try {
    protocolOut.write(encodeCliHostFrame(frame));
  } catch {
    // 对端管道关闭时静默忽略，交由退出链路清理
  }
}

function handleOutputError(error: NodeJS.ErrnoException): void {
  if (error.code !== "EPIPE") throw error;
}
for (const output of [process.stdout, process.stderr, protocolOut] as NodeJS.WritableStream[]) {
  output?.on?.("error", handleOutputError);
}

// 权限默认只读，且绝不改写桌面保存的 agent-permission.json
enterSessionOnlyPermissionMode("read-only");

// 在任何数据库打开或持久化启动之前抢占单写者锁；附 suppressFocus 标记避免唤醒桌面窗口
const gotLock = acquireCliHostSingleInstanceLock(app);
if (!gotLock) {
  const message = "当前数据目录正被流萤桌面版或其他流萤进程占用，CLI 不会并发写入数据库。请先关闭占用实例或使用独立隔离资料目录。";
  writeFrame(createCliHostEvent("host.error", {
    code: "CLI_HOST_PROFILE_BUSY",
    message,
  }));
  process.stderr.write(`[Firefly CLI Host] CLI_HOST_PROFILE_BUSY: ${message}\n`);
  const exitBusy = () => app.exit(2);
  try {
    if (protocolIn !== process.stdin && "destroy" in protocolIn && typeof protocolIn.destroy === "function") {
      protocolIn.destroy();
    }
  } catch {
    // 忽略输入管道关闭异常
  }
  if (protocolOut !== process.stdout) {
    protocolOut.end(exitBusy);
  } else {
    exitBusy();
  }
} else {
  initializeMainFileLogging();
  // 防止 Electron 在无窗口状态下因默认事件退出，直到收到停机信号或输入管道关闭
  app.on("window-all-closed", () => {});

  void app.whenReady().then(async () => {
    let core: HeadlessCoreHandle | undefined;
    let exiting = false;

    const shutdownAndExit = async (code: number): Promise<void> => {
      if (exiting) return;
      exiting = true;
      try {
        if (protocolIn !== process.stdin && "destroy" in protocolIn && typeof protocolIn.destroy === "function") {
          protocolIn.destroy();
        }
      } catch {
        // 忽略输入管道关闭异常
      }
      try {
        await controller?.dispose();
      } catch {
        // 清理失败仍继续释放核心资源
      }
      try {
        await core?.dispose("cli-host-exit");
      } catch {
        // 尽力优雅刷盘
      }
      const finish = () => app.exit(code);
      if (protocolOut !== process.stdout) {
        protocolOut.end(finish);
      } else {
        finish();
      }
    };

    let controller: ReturnType<typeof createCliHostController> | undefined;
    try {
      const isPrimaryLockOwned = () => gotLock && app.hasSingleInstanceLock();
      core = await startHeadlessCore({ isPrimaryLockOwned });
      const hostVersion = readFireflyHostVersion();
      controller = createCliHostController({
        hostVersion,
        profileKind: runtimeProfile.kind,
        isPrimaryLockOwned,
        transcriptStore: getConversationTranscriptStore(storageContext.dataRoot),
        workspaceBindingOwner: core.workspaceBindingOwner,
        runtime: core.runtime,
        memory: core.memory,
        loadModelSettings,
        sendFrame: writeFrame,
        onShutdownRequested: () => shutdownAndExit(0),
      });

      writeFrame(createCliHostEvent("host.ready", {
        protocolVersion: CLI_HOST_PROTOCOL_VERSION,
        hostVersion,
        profileKind: runtimeProfile.kind,
        accessLevel: getCurrentLevel(),
        memoryMode: "f1-read-only-recall",
      }));

      let buffer = "";
      let lineQueue: Promise<void> = Promise.resolve();
      protocolIn.setEncoding("utf8");
      protocolIn.on("data", (chunk: string | Buffer) => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          lineQueue = lineQueue.then(() => controller!.handleLine(line)).catch(() => undefined);
        }
      });
      protocolIn.once("end", () => {
        if (buffer.trim()) {
          const tail = buffer;
          buffer = "";
          lineQueue = lineQueue.then(() => controller!.handleLine(tail)).catch(() => undefined);
        }
        void lineQueue.finally(() => shutdownAndExit(0));
      });
      protocolIn.once("close", () => {
        void lineQueue.finally(() => shutdownAndExit(0));
      });
      process.once("SIGINT", () => { void shutdownAndExit(0); });
      process.once("SIGTERM", () => { void shutdownAndExit(0); });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeFrame(createCliHostEvent("host.error", {
        code: "CLI_HOST_INTERNAL_ERROR",
        message: `CLI 宿主初始化失败: ${message}`,
      }));
      process.stderr.write(`[Firefly CLI Host] 启动异常: ${message}\n`);
      await shutdownAndExit(1);
    }
  });
}
