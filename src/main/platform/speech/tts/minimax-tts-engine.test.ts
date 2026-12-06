import { EventEmitter } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { TtsMinimaxRegion } from "../../../../shared/tts-types";
import { MinimaxTtsEngine, type MinimaxWebSocketLike } from "./minimax-tts-engine";

function makeMp3Chunk1(): Buffer {
  return Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);
}

function makeMp3Chunk2(): Buffer {
  return Buffer.from([0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x64]);
}

describe("MinimaxTtsEngine", () => {
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(
      servers.splice(0).map(
        (wss) =>
          new Promise<void>((resolve) => {
            for (const client of wss.clients) {
              client.terminate();
            }
            wss.close(() => resolve());
          }),
      ),
    );
  });

  async function startStubWsServer(
    onConnection: (ws: WebSocket, authHeader: string) => void,
  ): Promise<string> {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    wss.on("connection", (ws, req) => {
      onConnection(ws, req.headers.authorization ?? "");
    });
    const addr = wss.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP WebSocket server address");
    }
    return `ws://127.0.0.1:${addr.port}`;
  }

  it("completes WebSocket handshake and accumulates hex MP3 chunks until task_finished", async () => {
    let seenAuth = "";
    const receivedFrames: Array<Record<string, unknown>> = [];
    const chunk1 = makeMp3Chunk1();
    const chunk2 = makeMp3Chunk2();

    const wsUrl = await startStubWsServer((ws, auth) => {
      seenAuth = auth;
      ws.send(JSON.stringify({ event: "connected_success" }));
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        receivedFrames.push(frame);
        if (frame.event === "task_start") {
          ws.send(JSON.stringify({ event: "task_started" }));
        } else if (frame.event === "task_finish") {
          ws.send(
            JSON.stringify({
              event: "task_continued",
              data: { audio: chunk1.toString("hex"), status: 1 },
            }),
          );
          ws.send(
            JSON.stringify({
              event: "task_continued",
              data: { audio: chunk2.toString("hex"), status: 2 },
              is_final: true,
            }),
          );
          ws.send(JSON.stringify({ event: "task_finished" }));
        }
      });
    });

    const engine = new MinimaxTtsEngine({
      getApiKey: () => "sk-minimax-secret-123",
      wsUrl,
    });

    const result = await engine.synthesize({
      text: "你好，流萤。",
      voiceId: "female-shaonv",
      model: "speech-2.8-turbo",
      format: "mp3",
    });

    expect(seenAuth).toBe("Bearer sk-minimax-secret-123");
    expect(receivedFrames).toEqual([
      {
        event: "task_start",
        model: "speech-2.8-turbo",
        voice_setting: { voice_id: "female-shaonv", speed: 1, vol: 1, pitch: 0 },
        audio_setting: { sample_rate: 32000, bitrate: 128000, format: "mp3", channel: 1 },
      },
      { event: "task_continue", text: "你好，流萤。" },
      { event: "task_finish" },
    ]);
    expect(result).toEqual({
      audio: Buffer.concat([chunk1, chunk2]),
      format: "mp3",
      mimeType: "audio/mpeg",
    });
  });

  it("rejects missing config, empty text, unsupported model, and non-mp3 format before connecting", async () => {
    const createWebSocket = vi.fn();
    const noKey = new MinimaxTtsEngine({ getApiKey: () => " ", createWebSocket });
    await expect(
      noKey.synthesize({ text: "hi", voiceId: "v1", model: "speech-2.8-turbo", format: "mp3" }),
    ).rejects.toMatchObject({ code: "tts_missing_config" });

    const engine = new MinimaxTtsEngine({ getApiKey: () => "sk-valid", createWebSocket });
    await expect(
      engine.synthesize({ text: "hi", voiceId: "", model: "speech-2.8-turbo", format: "mp3" }),
    ).rejects.toMatchObject({ code: "tts_missing_config" });
    await expect(
      engine.synthesize({ text: "   ", voiceId: "v1", model: "speech-2.8-turbo", format: "mp3" }),
    ).rejects.toMatchObject({ code: "tts_invalid_input" });
    await expect(
      engine.synthesize({ text: "hi", voiceId: "v1", model: "speech-2.8-turbo", format: "wav" }),
    ).rejects.toMatchObject({ code: "tts_format_mismatch" });
    await expect(
      engine.synthesize({ text: "hi", voiceId: "v1", model: "unknown-model", format: "mp3" }),
    ).rejects.toMatchObject({ code: "tts_invalid_input" });

    expect(createWebSocket).not.toHaveBeenCalled();
  });

  it("fails with tts_network_error on mid-stream disconnect before task_finished", async () => {
    const chunk1 = makeMp3Chunk1();
    const wsUrl = await startStubWsServer((ws) => {
      ws.send(JSON.stringify({ event: "connected_success" }));
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf8")) as { event?: string };
        if (frame.event === "task_start") {
          ws.send(JSON.stringify({ event: "task_started" }));
        } else if (frame.event === "task_finish") {
          ws.send(JSON.stringify({ event: "task_continued", data: { audio: chunk1.toString("hex") } }));
          ws.close(1011, "unexpected drop");
        }
      });
    });

    const engine = new MinimaxTtsEngine({ getApiKey: () => "sk-valid", wsUrl });
    await expect(
      engine.synthesize({ text: "hello", voiceId: "v1", model: "speech-2.8-hd", format: "mp3" }),
    ).rejects.toMatchObject({ name: "TtsEngineError", code: "tts_network_error" });
  });

  it.each([
    { statusCode: 1004, expectedCode: "tts_auth_failed" },
    { statusCode: 1002, expectedCode: "tts_rate_limited" },
    { statusCode: 2013, expectedCode: "tts_invalid_input" },
    { statusCode: 1008, expectedCode: "tts_engine_error" },
  ])(
    "maps server error code $statusCode to $expectedCode without leaking API key or speech text",
    async ({ statusCode, expectedCode }) => {
      const secretKey = "sk-minimax-top-secret-key";
      const secretText = "绝密语音正文内容不可泄露";

      const wsUrl = await startStubWsServer((ws) => {
        ws.send(JSON.stringify({ event: "connected_success" }));
        ws.on("message", (raw) => {
          const frame = JSON.parse(raw.toString("utf8")) as { event?: string };
          if (frame.event === "task_start") {
            ws.send(
              JSON.stringify({
                event: "task_failed",
                base_resp: {
                  status_code: statusCode,
                  status_msg: `Echoed ${secretKey} and ${secretText}`,
                },
              }),
            );
          }
        });
      });

      const engine = new MinimaxTtsEngine({ getApiKey: () => secretKey, wsUrl });
      const err = await engine
        .synthesize({
          text: secretText,
          voiceId: "v1",
          model: "speech-2.8-turbo",
          format: "mp3",
        })
        .catch((caught: unknown) => caught);

      expect(err).toMatchObject({ name: "TtsEngineError", code: expectedCode });
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(secretKey);
      expect(message).not.toContain(secretText);
    },
  );

  it("cancels synthesis on abort signal and drops late audio chunks", async () => {
    const abort = new AbortController();
    let serverSocket: WebSocket | undefined;
    let lateChunkSent = false;

    const wsUrl = await startStubWsServer((ws) => {
      serverSocket = ws;
      ws.send(JSON.stringify({ event: "connected_success" }));
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf8")) as { event?: string };
        if (frame.event === "task_start") {
          ws.send(JSON.stringify({ event: "task_started" }));
        } else if (frame.event === "task_finish") {
          abort.abort();
          if (serverSocket && serverSocket.readyState === serverSocket.OPEN) {
            lateChunkSent = true;
            serverSocket.send(
              JSON.stringify({
                event: "task_continued",
                data: { audio: makeMp3Chunk1().toString("hex") },
              }),
            );
            serverSocket.send(JSON.stringify({ event: "task_finished" }));
          }
        }
      });
    });

    const engine = new MinimaxTtsEngine({ getApiKey: () => "sk-valid", wsUrl });
    await expect(
      engine.synthesize({
        text: "cancel me",
        voiceId: "v1",
        model: "speech-2.8-turbo",
        format: "mp3",
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ name: "TtsEngineError", code: "tts_cancelled" });
    expect(lateChunkSent).toBe(true);
  });

  it("fails with tts_format_mismatch when server returns invalid hex or non-MP3 bytes", async () => {
    const badBytesUrl = await startStubWsServer((ws) => {
      ws.send(JSON.stringify({ event: "connected_success" }));
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf8")) as { event?: string };
        if (frame.event === "task_start") {
          ws.send(JSON.stringify({ event: "task_started" }));
        } else if (frame.event === "task_finish") {
          ws.send(
            JSON.stringify({
              event: "task_continued",
              data: { audio: Buffer.from("RIFF1234WAVE").toString("hex") },
            }),
          );
          ws.send(JSON.stringify({ event: "task_finished" }));
        }
      });
    });

    const engine = new MinimaxTtsEngine({ getApiKey: () => "sk-valid", wsUrl: badBytesUrl });
    await expect(
      engine.synthesize({ text: "hello", voiceId: "v1", model: "speech-2.8-turbo", format: "mp3" }),
    ).rejects.toMatchObject({ code: "tts_format_mismatch" });
  });

  it.each([
    { name: "the user stops", code: "tts_cancelled", abortAfterMs: 20, timeoutMs: 5_000 },
    { name: "the request times out", code: "tts_timeout", abortAfterMs: undefined, timeoutMs: 30 },
  ])("ends quietly when $name before the WebSocket handshake completes", async ({ code, abortAfterMs, timeoutMs }) => {
    // A TCP server that accepts but never answers the upgrade keeps the real ws client in its handshake.
    const sockets: Socket[] = [];
    const server = createServer((socket) => { sockets.push(socket); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => { uncaught.push(error); };
    process.on("uncaughtException", onUncaught);
    try {
      const controller = new AbortController();
      if (abortAfterMs !== undefined) setTimeout(() => controller.abort(), abortAfterMs);
      const engine = new MinimaxTtsEngine({ getApiKey: () => "sk-valid", wsUrl: `ws://127.0.0.1:${port}` });
      await expect(engine.synthesize({
        text: "hello", voiceId: "v1", model: "speech-2.8-turbo", format: "mp3", timeoutMs, signal: controller.signal,
      })).rejects.toMatchObject({ name: "TtsEngineError", code });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(uncaught).toStrictEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails with tts_timeout when server does not complete within timeoutMs", async () => {
    const wsUrl = await startStubWsServer((ws) => {
      ws.send(JSON.stringify({ event: "connected_success" }));
    });

    const engine = new MinimaxTtsEngine({ getApiKey: () => "sk-valid", wsUrl });
    await expect(
      engine.synthesize({
        text: "slow",
        voiceId: "v1",
        model: "speech-2.8-turbo",
        format: "mp3",
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({ name: "TtsEngineError", code: "tts_timeout" });
  });

  it("connects to region-specific endpoints for cn, global, and defaults unknown/missing region to cn", async () => {
    const connectedUrls: string[] = [];
    const createStubSocket = (url: string): MinimaxWebSocketLike => {
      connectedUrls.push(url);
      const emitter = new EventEmitter() as EventEmitter & MinimaxWebSocketLike;
      emitter.send = (raw: string) => {
        const frame = JSON.parse(raw) as { event?: string };
        queueMicrotask(() => {
          if (frame.event === "task_start") {
            emitter.emit("message", Buffer.from(JSON.stringify({ event: "task_started" })), false);
          } else if (frame.event === "task_finish") {
            emitter.emit(
              "message",
              Buffer.from(JSON.stringify({ event: "task_continued", data: { audio: makeMp3Chunk1().toString("hex") } })),
              false,
            );
            emitter.emit("message", Buffer.from(JSON.stringify({ event: "task_finished" })), false);
          }
        });
      };
      emitter.close = () => {};
      emitter.terminate = () => {};
      queueMicrotask(() => {
        emitter.emit("open");
        emitter.emit("message", Buffer.from(JSON.stringify({ event: "connected_success" })), false);
      });
      return emitter;
    };

    const engine = new MinimaxTtsEngine({
      getApiKey: () => "sk-valid",
      createWebSocket: (url) => createStubSocket(url),
    });

    await engine.synthesize({ text: "hi", voiceId: "v1", model: "speech-2.8-turbo", format: "mp3", region: "cn" });
    await engine.synthesize({ text: "hi", voiceId: "v1", model: "speech-2.8-turbo", format: "mp3", region: "global" });
    await engine.synthesize({ text: "hi", voiceId: "v1", model: "speech-2.8-turbo", format: "mp3" });
    await engine.synthesize({
      text: "hi",
      voiceId: "v1",
      model: "speech-2.8-turbo",
      format: "mp3",
      region: "eu-unknown" as TtsMinimaxRegion,
    });

    expect(connectedUrls).toEqual([
      "wss://api.minimaxi.com/ws/v1/t2a_v2",
      "wss://api.minimax.io/ws/v1/t2a_v2",
      "wss://api.minimaxi.com/ws/v1/t2a_v2",
      "wss://api.minimaxi.com/ws/v1/t2a_v2",
    ]);

    const injectedUrls: string[] = [];
    const customEngine = new MinimaxTtsEngine({
      getApiKey: () => "sk-valid",
      wsUrl: "ws://127.0.0.1:9999/custom",
      createWebSocket: (url) => {
        injectedUrls.push(url);
        return createStubSocket(url);
      },
    });
    await customEngine.synthesize({
      text: "hi",
      voiceId: "v1",
      model: "speech-2.8-turbo",
      format: "mp3",
      region: "global",
    });
    expect(injectedUrls).toEqual(["ws://127.0.0.1:9999/custom"]);
  });
});
