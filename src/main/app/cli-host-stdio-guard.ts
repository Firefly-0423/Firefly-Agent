/**
 * CLI-0 标准流隔离守卫：
 * 必须在 cli-host-main 加载任何核心模块、工具注册或日志初始化之前导入，
 * 保证任何 logger.info / console.log / 第三方 process.stdout.write 均被重定向到 stderr，
 * 绝不污染 stdout JSONL 协议帧。
 */
import fs from "node:fs";
import net from "node:net";
import { setLoggerStderrOnly } from "../../shared/logger";

setLoggerStderrOnly(true);
const stderrConsole = console.error.bind(console);
console.log = stderrConsole;
console.info = stderrConsole;
console.debug = stderrConsole;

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

function openProtocolOutput(outFd: number | undefined): NodeJS.WritableStream {
  if (outFd === undefined) return process.stdout;
  try {
    return new net.Socket({ fd: outFd, readable: false, writable: true });
  } catch {
    return fs.createWriteStream("", { fd: outFd, autoClose: false });
  }
}

function openProtocolInput(inFd: number | undefined): NodeJS.ReadableStream {
  if (inFd !== undefined) {
    try {
      return new net.Socket({ fd: inFd, readable: true, writable: false });
    } catch {
      return fs.createReadStream("", { fd: inFd, autoClose: false });
    }
  }
  // Windows GUI 子系统的 electron.exe 会让 process.stdin.fd 为 undefined 并在首读立刻触发 EOF；
  // 通过非阻塞 libuv pipe 直接接管 OS fd 0，使默认 stdin/stdout 管道握手与专用 fd 通道等价。
  if (process.platform === "win32" && (process.stdin as { fd?: number }).fd === undefined) {
    try {
      return new net.Socket({ fd: 0, readable: true, writable: false });
    } catch {
      // 无管道连接（如交互式控制台无重定向）时回落到 process.stdin
    }
  }
  return process.stdin;
}

const fds = parseStdioFds(process.argv);
const rawStdoutWrite = process.stdout.write.bind(process.stdout);

export const protocolOut: NodeJS.WritableStream = openProtocolOutput(fds.outFd);
export const protocolIn: NodeJS.ReadableStream = openProtocolInput(fds.inFd);
export const usesProcessStdout = protocolOut === process.stdout;

if (usesProcessStdout) {
  (process.stdout as { write: typeof process.stdout.write }).write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
}

function handleOutputError(error: NodeJS.ErrnoException): void {
  if (error.code !== "EPIPE") throw error;
}
for (const output of [process.stdout, process.stderr, protocolOut] as NodeJS.WritableStream[]) {
  output?.on?.("error", handleOutputError);
}

export function writeProtocolRaw(text: string): void {
  try {
    if (usesProcessStdout) {
      rawStdoutWrite(text);
    } else {
      protocolOut.write(text);
    }
  } catch {
    // 对端管道关闭时静默忽略，交由退出链路清理
  }
}

export function destroyProtocolInput(): void {
  try {
    if (protocolIn !== process.stdin && "destroy" in protocolIn && typeof protocolIn.destroy === "function") {
      protocolIn.destroy();
    }
  } catch {
    // 忽略输入管道关闭异常
  }
}

export function endProtocolOutput(onDone: () => void): void {
  if (!usesProcessStdout) {
    protocolOut.end(onDone);
  } else {
    onDone();
  }
}
