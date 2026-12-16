"use strict";
// Independent reader for the small FFCB1 synthetic fixtures only. Never a production recovery entry.
const fs = require("node:fs");
const path = require("node:path");
const { createDecipheriv } = require("node:crypto");

function check(ok) {
  if (!ok) throw Error("FIREFLY_RESTORE_INVALID");
}
function authenticate(file, unseal) {
  const original = fs.lstatSync(file, { bigint: true });
  check(original.isFile() && original.nlink === 1n && original.size <= 64n * 1024n * 1024n);
  const descriptor = fs.openSync(file, "r");
  let key, plaintext;
  try {
    const stat = fs.fstatSync(descriptor, { bigint: true });
    check(stat.dev === original.dev && stat.ino === original.ino && stat.size === original.size);
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      check(n > 0);
      offset += n;
    }
    check(bytes.subarray(0, 8).equals(Buffer.from("FFCB1\r\n\0")));
    const length = bytes.readUInt32BE(8);
    const headerEnd = 12 + length + 12;
    check(length >= 16 && length <= 65536 && headerEnd + 20 <= bytes.length);
    key = unseal(bytes.subarray(12, 12 + length));
    check(Buffer.isBuffer(key) && key.length === 32);
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(headerEnd - 12, headerEnd));
    decipher.setAAD(bytes.subarray(0, headerEnd));
    decipher.setAuthTag(bytes.subarray(-16));
    plaintext = decipher.update(bytes.subarray(headerEnd, -16));
    check(decipher.final().length === 0);
    return plaintext;
  } catch {
    plaintext?.fill(0);
    throw Error("FIREFLY_RESTORE_INVALID");
  } finally {
    if (Buffer.isBuffer(key)) key.fill(0);
    fs.closeSync(descriptor);
  }
}

function parse(bytes) {
  let offset = 0;
  function read(n) {
    check(Number.isSafeInteger(n) && n >= 0 && n <= bytes.length - offset);
    const chunk = bytes.subarray(offset, offset + n);
    offset += n;
    return chunk;
  }
  const entries = [], seen = new Set(), directories = new Set([""]);
  for (;;) {
    const length = read(4).readUInt32BE();
    if (length === 0) break;
    check(length <= 65536 && entries.length < 10000);
    const meta = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read(length)));
    check(typeof meta.path === "string" && meta.path.length <= 4096 && typeof meta.directory === "boolean");
    check(!meta.directory || meta.size === 0);
    const parts = meta.path.split("/");
    check(parts.length <= 64 && parts.every(name => name.length > 0 && name.length <= 255
      && !/[<>:"\\|?*\u0000-\u001f]|[. ]$/u.test(name)
      && !/^(con|aux|prn|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)
      && name.toLowerCase() !== "schema_version.json"));
    const normalized = meta.path.toLowerCase();
    check(!seen.has(normalized) && directories.has(parts.slice(0, -1).join("/")));
    seen.add(normalized);
    if (meta.directory) directories.add(meta.path);
    entries.push({ name: meta.path, data: meta.directory ? null : read(meta.size) });
  }
  check(offset === bytes.length);
  for (const required of ["app-settings.json", "model-settings.json"]) {
    check(entries.some(entry => entry.name === required && entry.data !== null));
  }
  return entries;
}

function restoreSyntheticBackup(file, unseal) {
  const parent = path.dirname(file);
  check(path.isAbsolute(file) && /^firefly-data-migration-[a-zA-Z0-9]{6}$/.test(path.basename(parent)));
  check(/^\.Firefly-1\.3-cold-[0-9a-f-]{36}\.ffbackup$/.test(path.basename(file)));
  check(fs.realpathSync.native(file) === file);
  const bytes = authenticate(file, unseal);
  let target;
  try {
    const entries = parse(bytes);
    target = fs.mkdtempSync(path.join(parent, "restored-"));
    for (const entry of entries) {
      const to = path.join(target, entry.name);
      check(to.startsWith(target + path.sep) && fs.realpathSync.native(path.dirname(to)) === path.dirname(to));
      if (entry.data === null) fs.mkdirSync(to, { mode: 0o700 });
      else fs.writeFileSync(to, entry.data, { flag: "wx", mode: 0o600 });
    }
    return target;
  } catch {
    if (target && fs.realpathSync.native(target) === target && path.dirname(target) === parent) {
      fs.rmSync(target, { recursive: true });
    }
    throw Error("FIREFLY_RESTORE_INVALID");
  } finally { bytes.fill(0); }
}

exports.restoreSyntheticBackup = restoreSyntheticBackup;
