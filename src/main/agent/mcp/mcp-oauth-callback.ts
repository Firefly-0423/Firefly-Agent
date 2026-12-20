import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";

export const OAUTH_CALLBACK_PATH = "/oauth/callback";
const DEFAULT_CALLBACK_TIMEOUT_MS = 120_000;

const SCRIPTLESS_SUCCESS_HTML = [
  "<!doctype html>",
  "<html lang=\"en\">",
  "<head><meta charset=\"utf-8\"><title>Authorization Complete</title></head>",
  "<body><p>Authorization complete. You may close this window.</p></body>",
  "</html>",
].join("");

const SCRIPTLESS_ERROR_HTML = [
  "<!doctype html>",
  "<html lang=\"en\">",
  "<head><meta charset=\"utf-8\"><title>Authorization Failed</title></head>",
  "<body><p>Authorization failed. You may close this window.</p></body>",
  "</html>",
].join("");

export interface LoopbackOAuthCallbackOptions {
  expectedState: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LoopbackOAuthCallbackServer {
  redirectUri: string;
  waitForCode: Promise<string>;
  close: () => Promise<void>;
}

function timingSafeMatch(actual: string | null, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * RFC 8252 §7.3 loopback-only OAuth callback listener.
 * Binds strictly to 127.0.0.1:0 on /oauth/callback, validates state with timingSafeEqual,
 * settles at most once, and immediately closes the server and destroys open sockets.
 */
export async function startLoopbackOAuthCallbackServer(
  options: LoopbackOAuthCallbackOptions,
): Promise<LoopbackOAuthCallbackServer> {
  if (!options.expectedState) {
    throw new Error("MCP_OAUTH_STATE_MISMATCH");
  }
  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw reason instanceof Error && reason.message === "MCP_OAUTH_CALLBACK_TIMEOUT"
      ? reason
      : new Error("MCP_OAUTH_CANCELLED");
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS;
  const sockets = new Set<Socket>();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let server: http.Server;

  let resolveWait!: (code: string) => void;
  let rejectWait!: (err: Error) => void;
  const waitForCode = new Promise<string>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });

  const cleanup = async (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (options.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  };

  const settleResolve = (code: string) => {
    if (settled) return;
    settled = true;
    void cleanup().finally(() => resolveWait(code));
  };

  const settleReject = (err: Error) => {
    if (settled) return;
    settled = true;
    void cleanup().finally(() => rejectWait(err));
  };

  const onAbort = () => {
    const reason = options.signal?.reason;
    settleReject(
      reason instanceof Error && reason.message === "MCP_OAUTH_CALLBACK_TIMEOUT"
        ? reason
        : new Error("MCP_OAUTH_CANCELLED"),
    );
  };

  server = http.createServer((req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    if (reqUrl.pathname !== OAUTH_CALLBACK_PATH) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const state = reqUrl.searchParams.get("state");
    if (!timingSafeMatch(state, options.expectedState)) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid state");
      return;
    }

    if (settled) {
      res.writeHead(409, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Callback already processed");
      return;
    }

    const errorParam = reqUrl.searchParams.get("error");
    const code = reqUrl.searchParams.get("code");

    if (errorParam || !code) {
      res.writeHead(400, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'",
        "Cache-Control": "no-store",
      });
      res.end(SCRIPTLESS_ERROR_HTML, () => {
        settleReject(new Error("MCP_OAUTH_AUTHORIZATION_DENIED"));
      });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": "no-store",
    });
    res.end(SCRIPTLESS_SUCCESS_HTML, () => {
      settleResolve(code);
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${address.port}${OAUTH_CALLBACK_PATH}`;

  if (options.signal) {
    if (options.signal.aborted) {
      settleReject(new Error("MCP_OAUTH_CANCELLED"));
      return { redirectUri, waitForCode, close: cleanup };
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  timer = setTimeout(() => {
    settleReject(new Error("MCP_OAUTH_CALLBACK_TIMEOUT"));
  }, timeoutMs);

  return {
    redirectUri,
    waitForCode,
    close: async () => {
      if (!settled) {
        settleReject(new Error("MCP_OAUTH_CANCELLED"));
        await waitForCode.catch(() => undefined);
      } else {
        await cleanup();
      }
    },
  };
}
