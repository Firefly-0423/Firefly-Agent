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
import { runtimeProfile } from "./identity-preflight";
import { app } from "electron";
import { acquireCliHostSingleInstanceLock } from "../base/identity/single-instance";
import { enterSessionOnlyPermissionMode, getCurrentLevel } from "../platform/permission/permission";
import {
  CLI_HOST_PROTOCOL_VERSION,
  createCliHostEvent,
  encodeCliHostFrame,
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

const fds = parseStdioFds(process.argv);
const protocolOut: NodeJS.WritableStream = fds.outFd !== undefined
  ? fs.createWriteStream("", { fd: fds.outFd, autoClose: false })
  : process.stdout;
const protocolIn: NodeJS.ReadableStream = fds.inFd !== undefined
  ? fs.createReadStream("", { fd: fds.inFd, autoClose: false })
  : process.stdin;

function writeFrame(frame: Parameters<typeof encodeCliHostFrame>[0]): void {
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
  if (protocolOut !== process.stdout) {
    protocolOut.end(exitBusy);
  } else {
    exitBusy();
  }
} else {
  // 防止 Electron 在无窗口状态下因默认事件退出，直到收到停机信号或输入管道关闭
  app.on("window-all-closed", () => {});

  void app.whenReady().then(() => {
    writeFrame(createCliHostEvent("host.ready", {
      protocolVersion: CLI_HOST_PROTOCOL_VERSION,
      hostVersion: app.getVersion(),
      profileKind: runtimeProfile.kind,
      accessLevel: getCurrentLevel(),
      memoryMode: "f1-read-only-recall",
    }));

    const exitCleanly = (): void => {
      app.exit(0);
    };
    protocolIn.resume();
    protocolIn.once("end", exitCleanly);
    protocolIn.once("close", exitCleanly);
    process.once("SIGINT", exitCleanly);
    process.once("SIGTERM", exitCleanly);
  });
}
