import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TTS_CACHE_MAX_BYTES,
  openTtsAudioCache,
  TTS_CACHE_FORMAT_VERSION,
  TtsAudioCache,
  type TtsCacheKeyInput,
} from "./tts-cache";

function makeMp3Buffer(size = 64, fill = 0x11): Buffer {
  const buf = Buffer.alloc(size, fill);
  buf[0] = 0xff;
  buf[1] = 0xfb;
  buf[2] = 0x90;
  buf[3] = 0x64;
  return buf;
}

function makeId3Mp3Buffer(size = 64): Buffer {
  const buf = Buffer.alloc(size, 0x22);
  buf.write("ID3", 0, "ascii");
  return buf;
}

function makeWavBuffer(size = 64): Buffer {
  const buf = Buffer.alloc(size, 0x33);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(size - 8, 4);
  buf.write("WAVE", 8, "ascii");
  return buf;
}

function baseInput(overrides: Partial<TtsCacheKeyInput> = {}): TtsCacheKeyInput {
  return {
    sessionId: "session-alpha-secret",
    messageId: "msg-001",
    text: "Hello world sensitive message text",
    engineId: "mossland",
    model: "moss-tts",
    voiceId: "voice-zh-female",
    format: "mp3",
    region: "",
    textConversionVersion: 1,
    ...overrides,
  };
}

describe("TtsAudioCache", () => {
  let tempRoot: string;
  let cacheRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-cache-"));
    cacheRoot = path.join(tempRoot, "cache");
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("exports default 200 MB max size and format version 2", () => {
    expect(DEFAULT_TTS_CACHE_MAX_BYTES).toBe(200 * 1024 * 1024);
    expect(TTS_CACHE_FORMAT_VERSION).toBe(2);
  });

  it("stores entries under <cacheRoot>/tts/ with opaque digest filenames and no text/apiKey in sidecar (Rules 1 & 2)", async () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const input = baseInput();
    const audio = makeMp3Buffer(128);

    const putResult = await cache.put(input, audio, "audio/mpeg");
    expect(putResult.published).toBe(true);
    expect(putResult.digest).toMatch(/^[0-9a-f]{64}$/);

    const ttsDir = path.join(cacheRoot, "tts");
    const files = fs.readdirSync(ttsDir);
    expect(files.sort()).toEqual([`${putResult.digest}.audio`, `${putResult.digest}.meta.json`].sort());

    for (const name of files) {
      expect(name).not.toContain(input.sessionId);
      expect(name).not.toContain(input.voiceId);
      expect(name).not.toContain("Hello");
    }

    const rawMeta = fs.readFileSync(path.join(ttsDir, `${putResult.digest}.meta.json`), "utf8");
    expect(rawMeta).not.toContain(input.text);
    expect(rawMeta).not.toContain("apiKey");

    const hit = await cache.get(input);
    expect(hit).not.toBeNull();
    expect(hit!.digest).toBe(putResult.digest);
    expect(hit!.audio.equals(audio)).toBe(true);
    expect(hit!.mimeType).toBe("audio/mpeg");
    expect(hit!.format).toBe("mp3");
  });

  it("rejects apiKey in key input or extraParams (Rule 2)", () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const withTopLevelKey = { ...baseInput(), apiKey: "sk-secret" } as unknown as TtsCacheKeyInput;
    expect(() => cache.computeKey(withTopLevelKey)).toThrow("TTS_CACHE_API_KEY_FORBIDDEN");

    const withExtraKey = baseInput({ extraParams: { apiKey: "sk-secret" } });
    expect(() => cache.computeKey(withExtraKey)).toThrow("TTS_CACHE_API_KEY_FORBIDDEN");
  });

  it("accepts ID3 MP3 and RIFF WAVE audio formats (Rule 4)", async () => {
    const cache = new TtsAudioCache({ cacheRoot });

    const id3Input = baseInput({ messageId: "msg-id3", format: "mp3" });
    const id3Audio = makeId3Mp3Buffer(48);
    await cache.put(id3Input, id3Audio, "audio/mpeg");
    expect((await cache.get(id3Input))?.audio.equals(id3Audio)).toBe(true);

    const wavInput = baseInput({ messageId: "msg-wav", format: "wav" });
    const wavAudio = makeWavBuffer(64);
    await cache.put(wavInput, wavAudio, "audio/wav");
    expect((await cache.get(wavInput))?.audio.equals(wavAudio)).toBe(true);
  });

  it("uses content-addressed keys excluding sessionId, messageId, runId, and segmentIndex, and shares across conversations", async () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const inputA = baseInput({
      sessionId: "session-a",
      messageId: "run-1",
      extraParams: { runId: "run-1", segmentIndex: 0 },
    });
    const audio = makeMp3Buffer(64);

    const { digest } = await cache.put(inputA, audio, "audio/mpeg");

    // Different sessionId, messageId, runId, segmentIndex with same content/voice -> same key and hit
    const inputB = baseInput({
      sessionId: "session-b",
      messageId: "msg-persisted-2",
      extraParams: { runId: "run-99", segmentIndex: 3 },
    });
    expect(cache.computeKey(inputB)).toBe(digest);
    const hitB = await cache.get(inputB);
    expect(hitB).not.toBeNull();
    expect(hitB!.audio.equals(audio)).toBe(true);

    // Sidecar with differing sessionId/messageId still hits; tampering with content fields (e.g. voiceId) misses
    const metaPath = path.join(cacheRoot, "tts", `${digest}.meta.json`);
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    meta.sessionId = "session-other";
    meta.messageId = "msg-other";
    fs.writeFileSync(metaPath, JSON.stringify(meta), "utf8");
    expect(await cache.get(inputB)).not.toBeNull();

    meta.voiceId = "tampered-voice";
    fs.writeFileSync(metaPath, JSON.stringify(meta), "utf8");
    expect(await cache.get(inputB)).toBeNull();
  });

  it("shares identical text across two conversations with LRU/global-only clearing semantics", async () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const convA = baseInput({ sessionId: "conv-a", messageId: "m-a", text: "Shared greeting" });
    const convB = baseInput({ sessionId: "conv-b", messageId: "m-b", text: "Shared greeting" });
    const audio = makeMp3Buffer(64);

    await cache.put(convA, audio, "audio/mpeg");
    expect(cache.getStats().entryCount).toBe(1);
    expect((await cache.get(convB))?.audio.equals(audio)).toBe(true);

    // Global clear removes the shared entry
    expect(cache.clear()).toEqual({ freedBytes: 64, removedEntries: 1 });
    expect(await cache.get(convA)).toBeNull();
    expect(await cache.get(convB)).toBeNull();
  });

  it("deletes corrupt, truncated, or wrong-magic-bytes entries on get and rejects invalid magic bytes before writing on put (Rule 4)", async () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const badAudio = Buffer.from("NOT_AUDIO_DATA_AT_ALL");
    await expect(cache.put(baseInput({ messageId: "bad" }), badAudio, "audio/mpeg")).rejects.toThrow(
      "TTS_CACHE_INVALID_AUDIO_FORMAT",
    );
    expect(fs.readdirSync(path.join(cacheRoot, "tts"))).toEqual([]);

    // 1. Corrupt byte (hash mismatch)
    const inputCorrupt = baseInput({ text: "corrupt" });
    const { digest: corruptDigest } = await cache.put(inputCorrupt, makeMp3Buffer(64), "audio/mpeg");
    const corruptPath = path.join(cacheRoot, "tts", `${corruptDigest}.audio`);
    const buf = fs.readFileSync(corruptPath);
    buf[10] ^= 0xff;
    fs.writeFileSync(corruptPath, buf);
    expect(await cache.get(inputCorrupt)).toBeNull();
    expect(fs.existsSync(corruptPath)).toBe(false);
    expect(fs.existsSync(path.join(cacheRoot, "tts", `${corruptDigest}.meta.json`))).toBe(false);

    // 2. Truncated file (length mismatch)
    const inputTrunc = baseInput({ text: "truncated" });
    const { digest: truncDigest } = await cache.put(inputTrunc, makeMp3Buffer(64), "audio/mpeg");
    const truncPath = path.join(cacheRoot, "tts", `${truncDigest}.audio`);
    fs.writeFileSync(truncPath, makeMp3Buffer(32));
    expect(await cache.get(inputTrunc)).toBeNull();
    expect(fs.existsSync(truncPath)).toBe(false);
    expect(fs.existsSync(path.join(cacheRoot, "tts", `${truncDigest}.meta.json`))).toBe(false);

    // 3. Wrong magic bytes even if sidecar matches
    const inputMagic = baseInput({ text: "wrong-magic" });
    const { digest: magicDigest } = await cache.put(inputMagic, makeMp3Buffer(64), "audio/mpeg");
    const magicAudioPath = path.join(cacheRoot, "tts", `${magicDigest}.audio`);
    const magicMetaPath = path.join(cacheRoot, "tts", `${magicDigest}.meta.json`);
    const fakeWav = makeWavBuffer(64);
    fs.writeFileSync(magicAudioPath, fakeWav);
    expect(await cache.get(inputMagic)).toBeNull();
    expect(fs.existsSync(magicAudioPath)).toBe(false);
    expect(fs.existsSync(magicMetaPath)).toBe(false);
  });

  it("cleans up leftover .tmp files on startup and leaves no readable entry on incomplete write (Rule 5)", async () => {
    const ttsDir = path.join(cacheRoot, "tts");
    fs.mkdirSync(ttsDir, { recursive: true });
    fs.writeFileSync(path.join(ttsDir, ".stale.1234.audio.tmp"), "leftover");
    fs.writeFileSync(path.join(ttsDir, ".stale.1234.meta.tmp"), "{}");

    const cache = new TtsAudioCache({ cacheRoot });
    expect(fs.readdirSync(ttsDir)).toEqual([]);

    const input = baseInput({ messageId: "aborted" });
    await expect(
      cache.put(input, makeMp3Buffer(64), "audio/mpeg", {
        beforeRenameHook: async () => {
          throw new Error("simulated crash before rename");
        },
      }),
    ).rejects.toThrow("simulated crash before rename");

    expect(fs.readdirSync(ttsDir)).toEqual([]);
    expect(await cache.get(input)).toBeNull();
  });

  it("sweeps an audio file left without its sidecar and a sidecar left without its audio on restart (Rule 5)", async () => {
    const ttsDir = path.join(cacheRoot, "tts");
    const first = new TtsAudioCache({ cacheRoot });
    const kept = baseInput({ text: "kept" });
    const keptAudio = makeMp3Buffer(64, 0x11);
    const { digest: keptDigest } = await first.put(kept, keptAudio, "audio/mpeg");
    const { digest: audioOnly } = await first.put(baseInput({ text: "audio-only" }), makeMp3Buffer(64), "audio/mpeg");
    const { digest: metaOnly } = await first.put(baseInput({ text: "meta-only" }), makeMp3Buffer(64), "audio/mpeg");
    // A crash between the two renames leaves the audio without its sidecar, and vice versa.
    fs.unlinkSync(path.join(ttsDir, `${audioOnly}.meta.json`));
    fs.unlinkSync(path.join(ttsDir, `${metaOnly}.audio`));

    const restarted = new TtsAudioCache({ cacheRoot });

    expect(fs.readdirSync(ttsDir).sort()).toEqual([`${keptDigest}.audio`, `${keptDigest}.meta.json`]);
    expect(restarted.getStats()).toEqual({ totalBytes: 64, entryCount: 1 });
    expect((await restarted.get(kept))?.audio.equals(keptAudio)).toBe(true);
  });

  it("keeps the access order across a restart without rewriting the sidecar on a hit (Rules 7 & 9)", async () => {
    const ttsDir = path.join(cacheRoot, "tts");
    const first = new TtsAudioCache({ cacheRoot, maxBytes: 250 });
    const older = baseInput({ text: "older" });
    const newer = baseInput({ text: "newer" });
    const { digest: olderDigest } = await first.put(older, makeMp3Buffer(100, 0x01), "audio/mpeg");
    await new Promise((r) => setTimeout(r, 15));
    await first.put(newer, makeMp3Buffer(100, 0x02), "audio/mpeg");
    await new Promise((r) => setTimeout(r, 15));
    const sidecarBefore = fs.readFileSync(path.join(ttsDir, `${olderDigest}.meta.json`), "utf8");
    expect(await first.get(older)).not.toBeNull();
    expect(fs.readFileSync(path.join(ttsDir, `${olderDigest}.meta.json`), "utf8")).toBe(sidecarBefore);

    const restarted = new TtsAudioCache({ cacheRoot, maxBytes: 250 });
    await restarted.put(baseInput({ text: "third" }), makeMp3Buffer(100, 0x03), "audio/mpeg");

    expect(await restarted.get(older)).not.toBeNull();
    expect(await restarted.get(newer)).toBeNull();
  });

  it("rejects symlink or junction as the tts cache directory (Rule 1)", async (ctx) => {
    const outsideDir = path.join(tempRoot, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });

    const symlinkCacheRoot = path.join(tempRoot, "symlink-cache-root");
    fs.mkdirSync(symlinkCacheRoot, { recursive: true });
    const linkedTtsDir = path.join(symlinkCacheRoot, "tts");

    try {
      fs.symlinkSync(outsideDir, linkedTtsDir, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") {
        ctx.skip(`Skipping directory symlink/junction test due to EPERM: ${(err as Error).message}`);
        return;
      }
      throw err;
    }

    expect(() => new TtsAudioCache({ cacheRoot: symlinkCacheRoot })).toThrow("TTS_CACHE_SYMLINK_REJECTED");
  });

  it("rejects symlink on target entry file inside cache directory (Rule 1)", async (ctx) => {
    const outsideDir = path.join(tempRoot, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideAudio = path.join(outsideDir, "secret.audio");
    fs.writeFileSync(outsideAudio, makeMp3Buffer(64));

    const cache = new TtsAudioCache({ cacheRoot });
    const input = baseInput({ messageId: "symlink-target" });
    const digest = cache.computeKey(input);
    const linkedAudioPath = path.join(cacheRoot, "tts", `${digest}.audio`);
    try {
      fs.symlinkSync(outsideAudio, linkedAudioPath, "file");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") {
        ctx.skip(`Skipping file symlink test due to EPERM: ${(err as Error).message}`);
        return;
      }
      throw err;
    }

    await expect(cache.put(input, makeMp3Buffer(64), "audio/mpeg")).rejects.toThrow("TTS_CACHE_SYMLINK_REJECTED");
  });

  it("invalidates entries when voice, model, format, region, engine, textConversionVersion, or formatVersion changes (Rule 6)", async () => {
    const cacheV1 = new TtsAudioCache({ cacheRoot, formatVersion: 1 });
    const base = baseInput({ engineId: "minimax", model: "speech-2.8-turbo", format: "mp3", region: "global" });
    await cacheV1.put(base, makeMp3Buffer(64), "audio/mpeg");

    expect(await cacheV1.get(base)).not.toBeNull();
    expect(await cacheV1.get({ ...base, voiceId: "other-voice" })).toBeNull();
    expect(await cacheV1.get({ ...base, model: "speech-2.8-hd" })).toBeNull();
    expect(await cacheV1.get({ ...base, format: "wav" })).toBeNull();
    expect(await cacheV1.get({ ...base, region: "cn" })).toBeNull();
    expect(await cacheV1.get({ ...base, engineId: "mossland" })).toBeNull();
    expect(await cacheV1.get({ ...base, textConversionVersion: 2 })).toBeNull();

    const cacheV2 = new TtsAudioCache({ cacheRoot, formatVersion: 2 });
    expect(await cacheV2.get(base)).toBeNull();
  });

  it("evicts oldest-accessed entries to stay within maxBytes while respecting protect() and newly stored entry (Rule 7)", async () => {
    const cache = new TtsAudioCache({ cacheRoot, maxBytes: 250 });

    const input1 = baseInput({ text: "m1" });
    const input2 = baseInput({ text: "m2" });
    const input3 = baseInput({ text: "m3" });

    const r1 = await cache.put(input1, makeMp3Buffer(100, 0x01), "audio/mpeg");
    await new Promise((r) => setTimeout(r, 15));
    const r2 = await cache.put(input2, makeMp3Buffer(100, 0x02), "audio/mpeg");
    await new Promise((r) => setTimeout(r, 15));

    // Protect oldest entry (r1), so r2 should be evicted instead when r3 is added
    cache.protect(r1.digest);
    const r3 = await cache.put(input3, makeMp3Buffer(100, 0x03), "audio/mpeg");
    expect(r3.published).toBe(true);

    expect(cache.getStats()).toEqual({ totalBytes: 200, entryCount: 2 });
    expect(await cache.get(input1)).not.toBeNull();
    expect(await cache.get(input2)).toBeNull();
    expect(await cache.get(input3)).not.toBeNull();

    // Unprotect r1, add m4 -> r1 is now oldest and should be evicted
    cache.unprotect(r1.digest);
    await new Promise((r) => setTimeout(r, 15));
    const input4 = baseInput({ text: "m4" });
    await cache.put(input4, makeMp3Buffer(100, 0x04), "audio/mpeg");

    expect(await cache.get(input1)).toBeNull();
    expect(await cache.get(input3)).not.toBeNull();
    expect(await cache.get(input4)).not.toBeNull();
  });

  it("clears all entries, reports freedBytes, and prevents concurrent clear/put race (Rule 8)", async () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const input1 = baseInput({ text: "m1" });
    await cache.put(input1, makeMp3Buffer(120), "audio/mpeg");

    let clearDuringPutResult: { freedBytes: number; removedEntries: number } | undefined;
    const racingInput = baseInput({ text: "m-racing" });
    const putResult = await cache.put(racingInput, makeMp3Buffer(80), "audio/mpeg", {
      beforeRenameHook: async () => {
        clearDuringPutResult = cache.clear();
      },
    });

    expect(clearDuringPutResult).toEqual({ freedBytes: 120, removedEntries: 1 });
    expect(putResult.published).toBe(false);
    expect(cache.getStats()).toEqual({ totalBytes: 0, entryCount: 0 });
    expect(await cache.get(input1)).toBeNull();
    expect(await cache.get(racingInput)).toBeNull();
    expect(fs.readdirSync(path.join(cacheRoot, "tts"))).toEqual([]);
  });

  it("two writes of the same key never leave one write's audio with the other's metadata", async () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const input = baseInput({ messageId: "same-key-race" });
    const audioA = makeMp3Buffer(96);
    const audioB = makeId3Mp3Buffer(80);
    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseFirstMeta!: () => void;
    const firstMetaHeld = new Promise<void>((resolve) => { releaseFirstMeta = resolve; });
    let heldOnce = false;
    // Hold write A between its audio rename and its metadata rename, the window where B could slip in.
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (!heldOnce && String(to).endsWith(".meta.json")) {
        heldOnce = true;
        await firstMetaHeld;
      }
      return realRename(from, to);
    });
    try {
      const writeA = cache.put(input, audioA, "audio/mpeg");
      await vi.waitFor(() => expect(heldOnce).toBe(true));
      const writeB = cache.put(input, audioB, "audio/mpeg");
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseFirstMeta();
      expect(await writeA).toMatchObject({ published: true });
      expect(await writeB).toMatchObject({ published: true });
    } finally {
      rename.mockRestore();
    }
    const hit = await cache.get(input);
    expect(hit?.audio.equals(audioB)).toBe(true);
    expect(cache.getStats()).toEqual({ totalBytes: audioB.byteLength, entryCount: 1 });
  });

  it("does not evict an existing key while that key is being published", async () => {
    const cache = new TtsAudioCache({ cacheRoot, maxBytes: 100 });
    const inputA = baseInput({ text: "overwrite-during-eviction" });
    const inputB = baseInput({ text: "concurrent-eviction" });
    const oldAudioA = makeMp3Buffer(100, 0x41);
    const newAudioA = makeMp3Buffer(100, 0x42);
    const audioB = makeMp3Buffer(100, 0x43);
    await cache.put(inputA, oldAudioA, "audio/mpeg");

    const digestA = cache.computeKey(inputA);
    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseMeta!: () => void;
    const metaHeld = new Promise<void>((resolve) => { releaseMeta = resolve; });
    let held = false;
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (!held && String(to).endsWith(".meta.json")) {
        held = true;
        await metaHeld;
      }
      return realRename(from, to);
    });

    try {
      const overwriteA = cache.put(inputA, newAudioA, "audio/mpeg");
      await vi.waitFor(() => expect(held).toBe(true));

      const writeB = await cache.put(inputB, audioB, "audio/mpeg");
      expect(writeB.published).toBe(true);
      const readA = cache.get(inputA);
      expect((await cache.get(inputB))?.audio.equals(audioB)).toBe(true);
      expect(cache.getStats()).toEqual({ totalBytes: 200, entryCount: 2 });

      releaseMeta();
      expect(await overwriteA).toMatchObject({ published: true, digest: digestA });
      expect((await readA)?.audio.equals(newAudioA)).toBe(true);
    } finally {
      releaseMeta();
      rename.mockRestore();
    }

    expect((await cache.get(inputA))?.audio.equals(newAudioA)).toBe(true);
    expect(await cache.get(inputB)).toBeNull();
    expect(cache.getStats()).toEqual({ totalBytes: newAudioA.byteLength, entryCount: 1 });
    expect(fs.readdirSync(path.join(cacheRoot, "tts")).sort()).toEqual([
      `${digestA}.audio`,
      `${digestA}.meta.json`,
    ]);
  });

  it("a read while an existing entry is being overwritten waits and the new entry still hits afterwards", async () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const input = baseInput({ messageId: "overwrite-vs-read" });
    const oldAudio = makeMp3Buffer(96);
    const newAudio = makeId3Mp3Buffer(80);
    await cache.put(input, oldAudio, "audio/mpeg");
    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseMeta!: () => void;
    const metaHeld = new Promise<void>((resolve) => { releaseMeta = resolve; });
    let held = false;
    // Hold the overwrite after its audio rename: the new audio now sits next to the old sidecar.
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (!held && String(to).endsWith(".meta.json")) {
        held = true;
        await metaHeld;
      }
      return realRename(from, to);
    });
    let readDuringOverwrite: Awaited<ReturnType<TtsAudioCache["get"]>> | undefined;
    try {
      const overwrite = cache.put(input, newAudio, "audio/mpeg");
      await vi.waitFor(() => expect(held).toBe(true));
      const read = cache.get(input);
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseMeta();
      expect(await overwrite).toMatchObject({ published: true });
      readDuringOverwrite = await read;
    } finally {
      rename.mockRestore();
    }
    expect(readDuringOverwrite?.audio.equals(newAudio)).toBe(true);
    const hit = await cache.get(input);
    expect(hit?.audio.equals(newAudio)).toBe(true);
    expect(cache.getStats()).toEqual({ totalBytes: newAudio.byteLength, entryCount: 1 });
  });

  it("a clear that runs while a hit is being read keeps the entry out of the index (Rule 8)", async () => {
    const cache = new TtsAudioCache({ cacheRoot });
    const input = baseInput({ messageId: "read-vs-clear" });
    const audio = makeMp3Buffer(80, 0x21);
    await cache.put(input, audio, "audio/mpeg");
    const realReadFile = fs.promises.readFile;
    const readSpy = vi.spyOn(fs.promises, "readFile").mockImplementation(async (...args: Parameters<typeof realReadFile>) => {
      const content = await realReadFile(...args);
      if (String(args[0]).endsWith(".audio")) cache.clear();
      return content;
    });
    try {
      const hit = await cache.get(input);
      expect(hit?.audio.equals(audio)).toBe(true);
    } finally {
      readSpy.mockRestore();
    }

    expect(cache.getStats()).toEqual({ totalBytes: 0, entryCount: 0 });
    expect(fs.readdirSync(path.join(cacheRoot, "tts"))).toEqual([]);
  });

  it("an entry evicted by a store while it is being read stays out of the index (Rule 7)", async () => {
    const cache = new TtsAudioCache({ cacheRoot, maxBytes: 100 });
    const first = baseInput({ text: "evicted-while-read" });
    const second = baseInput({ text: "stored-meanwhile" });
    const firstAudio = makeMp3Buffer(100, 0x31);
    const { digest: firstDigest } = await cache.put(first, firstAudio, "audio/mpeg");
    const secondDigest = cache.computeKey(second);
    const realReadFile = fs.promises.readFile;
    let stored = false;
    const readSpy = vi.spyOn(fs.promises, "readFile").mockImplementation(async (...args: Parameters<typeof realReadFile>) => {
      const content = await realReadFile(...args);
      if (!stored && String(args[0]).endsWith(`${firstDigest}.audio`)) {
        stored = true;
        await cache.put(second, makeMp3Buffer(100, 0x32), "audio/mpeg");
      }
      return content;
    });
    try {
      expect((await cache.get(first))?.audio.equals(firstAudio)).toBe(true);
    } finally {
      readSpy.mockRestore();
    }

    expect(cache.getStats()).toEqual({ totalBytes: 100, entryCount: 1 });
    expect(fs.readdirSync(path.join(cacheRoot, "tts")).sort()).toEqual([`${secondDigest}.audio`, `${secondDigest}.meta.json`]);
  });

  it("replays previously cached entries when a new TtsAudioCache instance is created (Rule 9)", async () => {
    const input = baseInput({ messageId: "replay-msg" });
    const audio = makeMp3Buffer(96, 0x42);

    const first = new TtsAudioCache({ cacheRoot });
    await first.put(input, audio, "audio/mpeg");
    expect(first.getStats()).toEqual({ totalBytes: 96, entryCount: 1 });

    const restarted = new TtsAudioCache({ cacheRoot });
    expect(restarted.getStats()).toEqual({ totalBytes: 96, entryCount: 1 });
    const replayed = await restarted.get(input);
    expect(replayed).not.toBeNull();
    expect(replayed!.audio.equals(audio)).toBe(true);
    expect(replayed!.mimeType).toBe("audio/mpeg");
  });
});

describe("openTtsAudioCache", () => {
  it("returns no cache and reports why when the cache root is a file, so startup continues without a cache", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-tts-cache-open-"));
    try {
      const fileAsRoot = path.join(base, "cache");
      fs.writeFileSync(fileAsRoot, "not a directory");
      const onUnavailable = vi.fn();
      expect(openTtsAudioCache({ cacheRoot: fileAsRoot }, onUnavailable)).toBeUndefined();
      expect(onUnavailable).toHaveBeenCalledTimes(1);
      expect(onUnavailable).toHaveBeenCalledWith("TTS_CACHE_SYMLINK_REJECTED");
      expect(fs.readFileSync(fileAsRoot, "utf8")).toBe("not a directory");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("reports a file-system failure by its code only, never the message that carries the profile path", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-tts-cache-open-"));
    try {
      const blocker = path.join(base, "blocker");
      fs.writeFileSync(blocker, "not a directory");
      const onUnavailable = vi.fn();
      expect(openTtsAudioCache({ cacheRoot: path.join(blocker, "cache") }, onUnavailable)).toBeUndefined();
      expect(onUnavailable).toHaveBeenCalledTimes(1);
      const reason = onUnavailable.mock.calls[0]![0] as string;
      expect(reason).toMatch(/^[A-Z0-9_]+$/);
      expect(reason).not.toContain(base);
      expect(reason).not.toContain(path.basename(base));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("opens a usable cache in a fresh directory without reporting anything", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-tts-cache-open-"));
    try {
      const onUnavailable = vi.fn();
      const cache = openTtsAudioCache({ cacheRoot: path.join(base, "cache") }, onUnavailable);
      expect(cache?.getStats().entryCount).toBe(0);
      expect(onUnavailable).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
