import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProtectedFilePolicy } from "./protected-file-targets";

let fixture: string;
let deny: ReturnType<typeof createProtectedFilePolicy>;
beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-protected-target-"));
  deny = createProtectedFilePolicy([path.join(fixture, "app-data"), path.join(fixture, "home", ".ssh"), path.join(fixture, "system")]);
});
afterEach(() => fs.rmSync(fixture, { force: true, recursive: true }));

describe("structured tool protected target policy (synthetic paths)", () => {
  it.each(["app-data", "app-data/session/new.json", "home/.ssh/config", "system/current", ".env", "repo/.git/hooks/pre-commit",
    "vault/host-credential-vault.json"])("denies %s", (relative) => {
    expect(deny(path.join(fixture, relative))).toBe(true);
  });

  it.each(["project/main.ts", "repo/.git/config", ".env.example", "app-data-notes/notes.txt", "home/.ssh-notes/readme"])("allows %s", (relative) => {
    expect(deny(path.join(fixture, relative))).toBe(false);
  });

  it("only lets the common ancestor be listed, not the protected child", () => {
    expect(deny(fixture)).toBe(false);
    expect(deny(path.join(fixture, "app-data"))).toBe(true);
  });
});
