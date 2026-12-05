import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MosslandTtsEngine } from "./mossland-tts-engine";
import { TtsEngineError } from "./tts-engine";

function makeMp3Buffer(): Buffer {
  return Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
}

function makeMpegSyncBuffer(): Buffer {
  return Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
}

function makeWavBuffer(): Buffer {
  const buf = Buffer.alloc(48);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(40, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.write("data", 36, "ascii");
  return buf;
}

describe("MosslandTtsEngine", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  });

  async function startStubServer(
    handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
  ): Promise<string> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }
    return `http://127.0.0.1:${address.port}`;
  }

  it("synthesizes MP3 audio against a local stub HTTP server with expected request payload", async () => {
    let seenAuth = "";
    let seenPath = "";
    let seenBody: Record<string, unknown> = {};
    const mp3 = makeMp3Buffer();

    const baseUrl = await startStubServer((req, body, res) => {
      seenAuth = req.headers.authorization ?? "";
      seenPath = req.url ?? "";
      seenBody = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(200, { "Content-Type": "audio/mpeg" });
      res.end(mp3);
    });

    const engine = new MosslandTtsEngine({
      getApiKey: () => "sk-moss-secret-123",
      baseUrl,
    });

    const result = await engine.synthesize({
      text: "你好，流萤。",
      voiceId: "voice-001",
      model: "moss-tts-1.5-flash",
      format: "mp3",
    });

    expect(seenPath).toBe("/v1/audio/speech");
    expect(seenAuth).toBe("Bearer sk-moss-secret-123");
    expect(seenBody).toEqual({
      model: "moss-tts-1.5-flash",
      input: "你好，流萤。",
      voice_id: "voice-001",
      response_format: "mp3",
    });
    expect(result).toEqual({
      audio: mp3,
      format: "mp3",
      mimeType: "audio/mpeg",
    });
  });

  it("accepts MPEG sync MP3 and RIFF WAVE audio", async () => {
    const mpeg = makeMpegSyncBuffer();
    const wav = makeWavBuffer();

    const engine = new MosslandTtsEngine({
      getApiKey: () => "sk-test",
      fetchFn: (async (_input, init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { response_format?: string };
        if (parsed.response_format === "wav") {
          return new Response(wav, { status: 200, headers: { "Content-Type": "audio/wav" } });
        }
        return new Response(mpeg, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
      }) as typeof fetch,
    });

    const mp3Result = await engine.synthesize({
      text: "hello",
      voiceId: "v1",
      model: "moss-tts-1.5-flash",
      format: "mp3",
    });
    expect(mp3Result.format).toBe("mp3");
    expect(mp3Result.audio).toEqual(mpeg);

    const wavResult = await engine.synthesize({
      text: "hello",
      voiceId: "v1",
      model: "moss-tts-1.5-flash",
      format: "wav",
    });
    expect(wavResult).toEqual({
      audio: wav,
      format: "wav",
      mimeType: "audio/wav",
    });
  });

  it("rejects missing API key or voiceId without issuing network calls", async () => {
    const fetchFn = vi.fn();
    const noKeyEngine = new MosslandTtsEngine({
      getApiKey: () => "   ",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await expect(
      noKeyEngine.synthesize({ text: "hello", voiceId: "v1", model: "m1", format: "mp3" }),
    ).rejects.toMatchObject({ name: "TtsEngineError", code: "tts_missing_config" });

    const noVoiceEngine = new MosslandTtsEngine({
      getApiKey: () => "sk-valid",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await expect(
      noVoiceEngine.synthesize({ text: "hello", voiceId: "", model: "m1", format: "mp3" }),
    ).rejects.toMatchObject({ name: "TtsEngineError", code: "tts_missing_config" });

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects empty text and unsupported format without issuing network calls", async () => {
    const fetchFn = vi.fn();
    const engine = new MosslandTtsEngine({
      getApiKey: () => "sk-valid",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(
      engine.synthesize({ text: "   ", voiceId: "v1", model: "m1", format: "mp3" }),
    ).rejects.toMatchObject({ code: "tts_invalid_input" });

    await expect(
      engine.synthesize({ text: "hi", voiceId: "v1", model: "m1", format: "pcm" as never }),
    ).rejects.toMatchObject({ code: "tts_format_mismatch" });

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails with tts_format_mismatch when Content-Type or audio bytes do not match requested format", async () => {
    const wav = makeWavBuffer();
    const mismatchHeaderEngine = new MosslandTtsEngine({
      getApiKey: () => "sk-valid",
      fetchFn: (async () =>
        new Response(wav, { status: 200, headers: { "Content-Type": "audio/wav" } })) as typeof fetch,
    });
    await expect(
      mismatchHeaderEngine.synthesize({ text: "hi", voiceId: "v1", model: "m1", format: "mp3" }),
    ).rejects.toMatchObject({ code: "tts_format_mismatch" });

    const mismatchBytesEngine = new MosslandTtsEngine({
      getApiKey: () => "sk-valid",
      fetchFn: (async () =>
        new Response(Buffer.from("not-an-audio-file"), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        })) as typeof fetch,
    });
    await expect(
      mismatchBytesEngine.synthesize({ text: "hi", voiceId: "v1", model: "m1", format: "mp3" }),
    ).rejects.toMatchObject({ code: "tts_format_mismatch" });
  });

  it("never leaks API key or speech text in error messages when upstream echoes them", async () => {
    const secretKey = "sk-super-secret-mossland-key";
    const secretText = "这是绝密的正文内容，绝不能出现在任何错误或日志中";

    const baseUrl = await startStubServer((_req, _body, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "authentication_error",
            message: `Invalid key ${secretKey} for text ${secretText}`,
          },
        }),
      );
    });

    const engine = new MosslandTtsEngine({
      getApiKey: () => secretKey,
      baseUrl,
    });

    let caught: unknown;
    try {
      await engine.synthesize({
        text: secretText,
        voiceId: "voice-secret",
        model: "moss-tts-1.5-flash",
        format: "mp3",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TtsEngineError);
    const err = caught as TtsEngineError;
    expect(err.code).toBe("tts_auth_failed");
    expect(err.httpStatus).toBe(401);
    expect(err.message).not.toContain(secretKey);
    expect(err.message).not.toContain(secretText);
  });

  it("times out with tts_timeout when response body stalls", async () => {
    vi.useFakeTimers();
    const stallingResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ "Content-Type": "audio/mpeg" }),
      arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
    } as unknown as Response;

    const engine = new MosslandTtsEngine({
      getApiKey: () => "sk-valid",
      fetchFn: (async () => stallingResponse) as typeof fetch,
    });

    const promise = engine.synthesize({
      text: "hello",
      voiceId: "v1",
      model: "m1",
      format: "mp3",
      timeoutMs: 200,
    });
    const assertion = expect(promise).rejects.toMatchObject({ code: "tts_timeout" });
    await vi.advanceTimersByTimeAsync(250);
    await assertion;
  });

  it("cancels with tts_cancelled when AbortSignal fires", async () => {
    const controller = new AbortController();
    const engine = new MosslandTtsEngine({
      getApiKey: () => "sk-valid",
      fetchFn: ((_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        })) as typeof fetch,
    });

    const promise = engine.synthesize({
      text: "hello",
      voiceId: "v1",
      model: "m1",
      format: "mp3",
      signal: controller.signal,
    });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: "tts_cancelled" });
  });
});
