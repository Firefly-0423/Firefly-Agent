import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { restoreSyntheticBackup } from "./restore.cjs";

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
function entry(name, bytes = null) {
  const meta = Buffer.from(JSON.stringify({ path: name, directory: bytes === null, size: bytes?.length ?? 0 }));
  return Buffer.concat([u32(meta.length), meta, bytes ?? Buffer.alloc(0)]);
}
function fixture(t, extra = []) {
  const base = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, "firefly-data-migration-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), base);
    assert.match(path.basename(root), /^firefly-data-migration-\w{6}$/);
    fs.rmSync(root, { recursive: true });
  });
  const backup = path.join(root, ".Firefly-1.3-cold-" + randomUUID() + ".ffbackup");
  const key = randomBytes(32), iv = randomBytes(12), sealed = randomBytes(48);
  const header = Buffer.concat([Buffer.from("FFCB1\r\n\0"), u32(sealed.length), sealed, iv]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const payload = Buffer.concat([
    entry("app-settings.json", Buffer.from("{}")), entry("model-settings.json", Buffer.from("{}")),
    entry("empty"), entry("memory"), entry("memory/星图.bin", Buffer.from([0, 127, 255])), ...extra, u32(0),
  ]);
  const bytes = Buffer.concat([header, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
  fs.writeFileSync(backup, bytes);
  const restore = () => restoreSyntheticBackup(backup, blob => {
    assert.deepEqual(blob, sealed);
    return Buffer.from(key);
  });
  return { root, backup, bytes, restore };
}

test("authenticated FFCB1 reopens twice in fresh directories without touching source or target", t => {
  const f = fixture(t);
  for (const name of ["Firefly-1.2.0", "Firefly"]) fs.mkdirSync(path.join(f.root, name));
  const first = f.restore(), second = f.restore();
  assert.notEqual(first, second);
  for (const restored of [first, second]) {
    assert.equal(path.dirname(restored), f.root);
    assert.deepEqual(fs.readdirSync(path.join(restored, "empty")), []);
    assert.deepEqual(fs.readFileSync(path.join(restored, "memory/星图.bin")), Buffer.from([0, 127, 255]));
  }
  for (const name of ["Firefly-1.2.0", "Firefly"]) assert.deepEqual(fs.readdirSync(path.join(f.root, name)), []);
  assert.deepEqual(fs.readFileSync(f.backup), f.bytes);
});

for (const [name, extra] of [
  ["duplicate file", [entry("app-settings.json", Buffer.alloc(0))]],
  ["invalid member", [entry("../outside")]],
  ["missing parent", [entry("absent/sub")]],
  ["incomplete length", [u32(65536)]],
  ["early end marker", [u32(0)]],
]) test("rejects " + name + " before extracting any files", t => {
  const f = fixture(t, extra);
  assert.throws(f.restore, /FIREFLY_RESTORE_INVALID/);
  assert.deepEqual(fs.readdirSync(f.root), [path.basename(f.backup)]);
});

test("auth failure leaves no plaintext or partial restore tree", t => {
  const f = fixture(t);
  f.bytes[f.bytes.length - 1] ^= 1;
  fs.writeFileSync(f.backup, f.bytes);
  assert.throws(f.restore, /FIREFLY_RESTORE_INVALID/);
  assert.deepEqual(fs.readdirSync(f.root), [path.basename(f.backup)]);
  assert.deepEqual(fs.readFileSync(f.backup), f.bytes);
});

test("an unavailable host protector cannot create a recovery directory", t => {
  const f = fixture(t);
  assert.throws(() => restoreSyntheticBackup(f.backup, () => { throw Error("unavailable"); }), /FIREFLY_RESTORE_INVALID/);
  assert.deepEqual(fs.readdirSync(f.root), [path.basename(f.backup)]);
});

test("rejects oversized synthetic archives before asking for a key", t => {
  const f = fixture(t);
  fs.truncateSync(f.backup, 64 * 1024 * 1024 + 1);
  let called = false;
  assert.throws(() => restoreSyntheticBackup(f.backup, () => { called = true; }), /FIREFLY_RESTORE_INVALID/);
  assert.equal(called, false);
  assert.deepEqual(fs.readdirSync(f.root), [path.basename(f.backup)]);
});
