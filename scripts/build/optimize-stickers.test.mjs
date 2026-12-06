import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { checkStickers, MAX_BYTES, MAX_DIMENSION, optimizeStickers } from "./optimize-stickers.mjs";

const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "optimize-stickers.mjs");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "firefly-sticker-check-"));
}

async function createSolidPng(filePath, width, height) {
  await sharp({
    create: { width, height, channels: 4, background: { r: 255, g: 160, b: 190, alpha: 1 } },
  })
    .png()
    .toFile(filePath);
}

async function createNoisyPng(filePath, width, height) {
  const raw = Buffer.alloc(width * height * 4);
  let seed = 0x12345678;
  for (let i = 0; i < raw.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    raw[i] = seed & 0xff;
    raw[i + 1] = (seed >>> 8) & 0xff;
    raw[i + 2] = (seed >>> 16) & 0xff;
    raw[i + 3] = 255;
  }
  await sharp(raw, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 0 })
    .toFile(filePath);
}

test("--check passes for valid 512x512 PNG under 600 KB", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await createSolidPng(path.join(dir, "valid.png"), MAX_DIMENSION, MAX_DIMENSION);
  const result = await checkStickers(dir);
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.deepEqual(result.violations, []);

  const cli = spawnSync(process.execPath, [SCRIPT_PATH, "--check", "--dir", dir], {
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
});

test("--check fails when a sticker exceeds 512px", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await createSolidPng(path.join(dir, "too-wide.png"), MAX_DIMENSION + 1, MAX_DIMENSION);
  const result = await checkStickers(dir);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0].reason, /exceed 512x512/);

  const cli = spawnSync(process.execPath, [SCRIPT_PATH, "--check", "--dir", dir], {
    encoding: "utf8",
  });
  assert.notEqual(cli.status, 0);
});

test("--check fails when a sticker exceeds 600 KB", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const filePath = path.join(dir, "too-heavy.png");
  await createNoisyPng(filePath, MAX_DIMENSION, MAX_DIMENSION);
  assert.ok(fs.statSync(filePath).size > MAX_BYTES, "fixture must exceed 600 KB");

  const result = await checkStickers(dir);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0].reason, /exceeds 614400 bytes/);

  const cli = spawnSync(process.execPath, [SCRIPT_PATH, "--check", "--dir", dir], {
    encoding: "utf8",
  });
  assert.notEqual(cli.status, 0);
});

test("optimize shrinks an oversized sticker to 512 px and leaves an optimised one byte-for-byte unchanged", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const big = path.join(dir, "big.png");
  const done = path.join(dir, "done.png");
  await createSolidPng(big, 1024, 1024);
  await createSolidPng(done, MAX_DIMENSION, MAX_DIMENSION);
  const doneBefore = fs.readFileSync(done);

  const summary = await optimizeStickers(dir);
  assert.deepEqual({ count: summary.count, skipped: summary.skipped }, { count: 2, skipped: 1 });
  const meta = await sharp(big).metadata();
  assert.deepEqual({ width: meta.width, height: meta.height }, { width: MAX_DIMENSION, height: MAX_DIMENSION });
  assert.ok(fs.readFileSync(done).equals(doneBefore), "an already optimised sticker must not be re-encoded");

  const again = await optimizeStickers(dir);
  assert.equal(again.skipped, 2);
  assert.equal((await checkStickers(dir)).ok, true);
});
