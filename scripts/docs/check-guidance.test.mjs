import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkGuidance } from "./check-guidance.mjs";
import test from "node:test";

const project = fileURLToPath(new URL("../../", import.meta.url));
const pointer = "[维护规范](FIREFLY.md)\n";

function fixture(t, body = "", entry = pointer) {
  const dir = mkdtempSync(join(tmpdir(), "firefly-index-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  if (entry !== null) writeFileSync(join(dir, "AGENTS.md"), entry);
  if (body !== null) writeFileSync(join(dir, "FIREFLY.md"), body);
  return dir;
}

test("repository thin entry leads to its canonical engineering text", () => {
  assert.ok(readFileSync(join(project, "AGENTS.md"), "utf8").includes("](FIREFLY.md)"), "missing link to the canonical engineering text");
  assert.deepEqual((checkGuidance(project)).errors, []);
});

for (const total of [32767, 32768, 32769]) {
  test("raw UTF-8 bytes at " + total, (t) => {
    const n = total - Buffer.byteLength(pointer) - 2;
    const body = "萤".repeat(Math.floor(n / 3)) + "a".repeat(n % 3) + "\r\n";
    const result = checkGuidance(fixture(t, body));
    assert.equal(result.totalBytes, total);
    assert.deepEqual(result.errors, total > 32768 ? ["SIZE_LIMIT"] : []);
  });
}

test("soft targets are reported separately, not a second hard gate", (t) => {
  const result = checkGuidance(fixture(t, "a".repeat(22529), pointer + "b".repeat(4097)));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.softOver, ["AGENTS.md", "FIREFLY.md"]);
});

test("missing or non-regular canonical body fails", (t) => {
  const root = fixture(t, null);
  assert.ok((checkGuidance(root)).errors.includes("FILE_MISSING:FIREFLY.md"));
  mkdirSync(join(root, "FIREFLY.md"));
  assert.ok((checkGuidance(root)).errors.includes("FILE_NOT_REGULAR:FIREFLY.md"));
});

test("thin entry may not silently stop linking its canonical body", (t) => {
  assert.ok((checkGuidance(fixture(t, "", "no link"))).errors.includes("CANONICAL_LINK_MISSING"));
});

test("relative links and explicit anchors must resolve with exact casing", (t) => {
  const root = fixture(t, "[good](docs/Guide.md#rules) [bad](Docs/Guide.md) [broken](absent.md) [anchor](docs/Guide.md#other)");
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/Guide.md"), '<a id="rules"></a>\n');
  assert.deepEqual((checkGuidance(root)).errors, [
    "LINK_PATH:FIREFLY.md:Docs/Guide.md", "LINK_PATH:FIREFLY.md:absent.md",
    "LINK_ANCHOR:FIREFLY.md:docs/Guide.md#other",
  ]);
});

test("links cannot leave the checkout or introduce a web dependency", (t) => {
  const body = "[outside](../other) [offsite](https://example.invalid/manual)";
  assert.deepEqual((checkGuidance(fixture(t, body))).errors, [
    "LINK_NOT_LOCAL:FIREFLY.md", "LINK_NOT_LOCAL:FIREFLY.md",
  ]);
});

test("repository map links every layer directory in the source registry", () => {
  const layers = JSON.parse(readFileSync(join(project, "src/main/layers.json"), "utf8")).layers;
  const map = readFileSync(join(project, "FIREFLY.md"), "utf8");
  for (const layer of Object.keys(layers)) assert.ok(map.includes("](src/main/" + layer + "/AGENTS.md)"), layer);
});

test("a junction in a target path is not followed", (t) => {
  const root = fixture(t, "[alias](linked/Other.md)");
  const external = fixture(t);
  writeFileSync(join(external, "Other.md"), "outside");
  symlinkSync(external, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual((checkGuidance(root)).errors, ["LINK_PATH:FIREFLY.md:linked/Other.md"]);
});

test("invalid UTF-8 is not silently counted as replacement text", (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "FIREFLY.md"), Buffer.from([0xc0, 0x80]));
  assert.deepEqual((checkGuidance(root)).errors, ["INVALID_UTF8:FIREFLY.md"]);
});

test("raw external links in the index are rejected without logging their values", (t) => {
  const root = fixture(t, "Internal source <https://example.invalid/private-reference>");
  assert.deepEqual((checkGuidance(root)).errors, ["EXTERNAL_REFERENCE:FIREFLY.md"]);
});
