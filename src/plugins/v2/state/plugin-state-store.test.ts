import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AtomicJsonStore } from "../../../main/base/storage/atomic-json-store";
import { createStorageContext } from "../../../main/base/storage/storage-context";
import type { PluginManifestV1 } from "../../../shared/plugin-manifest";
import {
  computeApprovedStart,
  computeToolsDigest,
  createPluginStateStore,
  DEFAULT_MODEL_RATE_LIMIT,
} from "./plugin-state-store";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff-plugin-state-"));
  tempDirs.push(dir);
  return dir;
}

function makeManifest(overrides: Partial<PluginManifestV1> = {}): PluginManifestV1 {
  return {
    schemaVersion: 1,
    id: "dev.firefly.sample",
    name: "Sample Plugin",
    version: "1.0.0",
    sdk: "^1.2.0",
    main: "dist/index.mjs",
    tools: [{ name: "echo", title: "Echo", risk: ["network"], modes: ["work"] }],
    permissions: ["sessions.read", "workspace.read", "model.generate", "model.run"],
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PluginStateStore", () => {
  it("resolves path via StorageContext and handles missing state file cleanly", () => {
    const root = createTempDir();
    const userData = path.join(root, "Firefly-test");
    const storage = createStorageContext({
      kind: "test",
      applicationName: "Firefly-test",
      appData: root,
      userData,
      sessionData: path.join(userData, "session"),
      logs: path.join(userData, "logs"),
      isolationRoot: root,
    });

    const store = createPluginStateStore({ stateFile: storage.files.pluginState });
    expect(store.filePath).toBe(path.join(userData, "plugin-state.json"));
    expect(store.getReadStatus()).toBe("missing");
    expect(store.list()).toEqual([]);
    expect(store.isEnabled("dev.firefly.sample")).toBe(false);
    expect(store.getModelRateLimit("dev.firefly.sample")).toBe(DEFAULT_MODEL_RATE_LIMIT);
    expect(fs.existsSync(storage.files.pluginState)).toBe(false);
  });

  it("persists install, enable, grant/revoke, disable, upgrade revisions and confirmations across restarts", () => {
    const root = createTempDir();
    const stateFile = path.join(root, "plugin-state.json");
    const store = createPluginStateStore({ stateFile });
    const changes: string[] = [];
    store.onChange((id) => changes.push(id));

    const manifest = makeManifest();
    const installed = store.install({ manifest, installDir: path.join(root, "plugins", manifest.id, "1.0.0") });
    expect(installed.enabled).toBe(false);
    expect(installed.revision).toBe(1);
    expect(installed.modelRateLimit).toBe(10);
    expect(store.getReadStatus()).toBe("ok");

    const enabled = store.enable(manifest.id);
    expect(enabled.enabled).toBe(true);
    expect(store.isToolGranted(manifest.id, "echo")).toBe(true);
    expect(store.hasPermission(manifest.id, "sessions.read")).toBe(true);

    // Record first-use confirmation at current revision; verify it survives reload.
    store.confirmations.set(manifest.id, "sessions.read", enabled.revision);
    expect(store.confirmations.get(manifest.id, "sessions.read")).toBe(enabled.revision);

    const reloaded = createPluginStateStore({ stateFile });
    expect(reloaded.isEnabled(manifest.id)).toBe(true);
    expect(reloaded.confirmations.get(manifest.id, "sessions.read")).toBe(enabled.revision);

    // Revoke increments revision and clears/invalidates confirmation.
    const revoked = reloaded.revokePermission(manifest.id, "sessions.read");
    expect(revoked.revision).toBeGreaterThan(enabled.revision);
    expect(reloaded.hasPermission(manifest.id, "sessions.read")).toBe(false);
    expect(reloaded.confirmations.get(manifest.id, "sessions.read")).toBeUndefined();

    // Regrant also increments revision (never reuses prior revision).
    const regranted = reloaded.grantPermission(manifest.id, "sessions.read");
    expect(regranted.revision).toBeGreaterThan(revoked.revision);
    expect(reloaded.hasPermission(manifest.id, "sessions.read")).toBe(true);

    // Disable increments revision and clears confirmations.
    reloaded.confirmations.set(manifest.id, "workspace.read", regranted.revision);
    const disabled = reloaded.disable(manifest.id);
    expect(disabled.enabled).toBe(false);
    expect(disabled.revision).toBeGreaterThan(regranted.revision);
    expect(reloaded.confirmations.get(manifest.id, "workspace.read")).toBeUndefined();

    // Upgrade increments revision.
    const upgraded = reloaded.install({ manifest: makeManifest({ version: "1.1.0" }) });
    expect(upgraded.version).toBe("1.1.0");
    expect(upgraded.revision).toBeGreaterThan(disabled.revision);
    expect(changes.length).toBeGreaterThanOrEqual(2);
  });

  it("handles corrupted JSON gracefully without overwriting the disk file", () => {
    const root = createTempDir();
    const stateFile = path.join(root, "plugin-state.json");
    fs.writeFileSync(stateFile, "{corrupted-json", "utf8");

    const store = createPluginStateStore({ stateFile });
    expect(store.getReadStatus()).toBe("corrupted");
    expect(store.list()).toEqual([]);
    expect(store.isEnabled("dev.firefly.sample")).toBe(false);
    expect(() => store.install({ manifest: makeManifest() })).toThrowError(expect.objectContaining({ code: "ERR_INTERNAL" }));
    expect(fs.readFileSync(stateFile, "utf8")).toBe("{corrupted-json");
  });

  it("preserves prior disk state and rolls back memory on write failure", () => {
    const root = createTempDir();
    const stateFile = path.join(root, "plugin-state.json");
    const store = createPluginStateStore({ stateFile });
    const manifest = makeManifest();
    store.install({ manifest });
    const initialRevision = store.get(manifest.id)!.revision;
    const diskBefore = fs.readFileSync(stateFile, "utf8");

    vi.spyOn(AtomicJsonStore.prototype, "write").mockImplementation(() => {
      throw new Error("disk full");
    });

    expect(() => store.enable(manifest.id)).toThrowError(expect.objectContaining({ code: "ERR_INTERNAL" }));
    expect(store.isEnabled(manifest.id)).toBe(false);
    expect(store.get(manifest.id)!.revision).toBe(initialRevision);
    expect(fs.readFileSync(stateFile, "utf8")).toBe(diskBefore);
    expect(fs.readdirSync(root).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("validates and persists model rate limit in 1..60 with default 10", () => {
    const root = createTempDir();
    const stateFile = path.join(root, "plugin-state.json");
    const store = createPluginStateStore({ stateFile });
    const manifest = makeManifest();
    store.install({ manifest });

    expect(store.getModelRateLimit(manifest.id)).toBe(10);
    expect(() => store.setModelRateLimit(manifest.id, 0)).toThrowError(expect.objectContaining({ code: "ERR_INVALID_ARGUMENT" }));
    expect(() => store.setModelRateLimit(manifest.id, 61)).toThrowError(expect.objectContaining({ code: "ERR_INVALID_ARGUMENT" }));
    expect(() => store.setModelRateLimit(manifest.id, 10.5)).toThrowError(expect.objectContaining({ code: "ERR_INVALID_ARGUMENT" }));

    store.setModelRateLimit(manifest.id, 42);
    expect(store.getModelRateLimit(manifest.id)).toBe(42);
    const reloaded = createPluginStateStore({ stateFile });
    expect(reloaded.getModelRateLimit(manifest.id)).toBe(42);
  });

  it("rebinds still-granted prior confirmations on restoreSnapshot while leaving ungranted or new permissions unconfirmed (D3)", () => {
    const root = createTempDir();
    const stateFile = path.join(root, "plugin-state.json");
    const store = createPluginStateStore({ stateFile });
    const v1 = makeManifest({
      version: "1.0.0",
      permissions: ["sessions.read", "workspace.read", "model.run"],
    });
    store.install({ manifest: v1 });
    const enabledV1 = store.enable(v1.id, { grantedPermissions: ["sessions.read", "model.run"] });
    store.confirmations.set(v1.id, "sessions.read", enabledV1.revision);
    // Simulate a stale confirmation entry in snapshot for an ungranted permission.
    const snapshot = store.get(v1.id)!;
    snapshot.confirmations.workspace = undefined as never;
    snapshot.confirmations["workspace.read"] = enabledV1.revision;

    // Upgrade to v2 adding new confirmation-gated permission and bumping revision
    const v2 = makeManifest({
      version: "2.0.0",
      permissions: ["sessions.read", "workspace.read", "model.run"],
    });
    const upgraded = store.install({ manifest: v2, grantedPermissions: ["sessions.read", "workspace.read", "model.run"] });
    expect(upgraded.revision).toBeGreaterThan(enabledV1.revision);
    expect(store.confirmations.get(v1.id, "sessions.read")).toBeUndefined();

    // Roll back to v1 snapshot
    const restored = store.restoreSnapshot(snapshot);
    expect(restored.version).toBe("1.0.0");
    expect(restored.revision).toBeGreaterThan(upgraded.revision);
    expect(store.confirmations.get(v1.id, "sessions.read")).toBe(restored.revision);
    expect(store.confirmations.get(v1.id, "model.run")).toBeUndefined();
    expect(store.confirmations.get(v1.id, "workspace.read")).toBeUndefined();

    const reloaded = createPluginStateStore({ stateFile });
    expect(reloaded.confirmations.get(v1.id, "sessions.read")).toBe(restored.revision);
    expect(reloaded.confirmations.get(v1.id, "model.run")).toBeUndefined();
  });

  it("rotates installationId on same-version overwrite, upgrade, rollback, and uninstall+reinstall while keeping legacy records valid (G59)", () => {
    const root = createTempDir();
    const stateFile = path.join(root, "plugin-state.json");
    const store = createPluginStateStore({ stateFile });
    const manifest = makeManifest({ version: "1.0.0" });

    const first = store.install({ manifest, installDir: path.join(root, "plugins", manifest.id, "1.0.0") });
    expect(typeof first.installationId).toBe("string");
    expect(first.installationId!.length).toBeGreaterThan(0);
    const id1 = first.installationId!;

    // Same-version overwrite rotates installationId even though revision stays 1.
    const overwritten = store.install({ manifest, installDir: path.join(root, "plugins", manifest.id, "1.0.0") });
    expect(overwritten.revision).toBe(first.revision);
    expect(overwritten.installationId).toBeDefined();
    expect(overwritten.installationId).not.toBe(id1);
    const id2 = overwritten.installationId!;

    // Enable, revoke, grant, disable preserve installationId while incrementing revision.
    const enabled = store.enable(manifest.id);
    expect(enabled.installationId).toBe(id2);
    const revoked = store.revokePermission(manifest.id, "sessions.read");
    expect(revoked.installationId).toBe(id2);
    expect(revoked.revision).toBeGreaterThan(enabled.revision);
    const snapshotV1 = store.get(manifest.id)!;

    // Upgrade rotates installationId.
    const upgraded = store.install({ manifest: makeManifest({ version: "2.0.0" }) });
    expect(upgraded.installationId).toBeDefined();
    expect(upgraded.installationId).not.toBe(id2);
    const id3 = upgraded.installationId!;

    // Rollback (restoreSnapshot) rotates installationId instead of reusing snapshot's installationId.
    const rolledBack = store.restoreSnapshot(snapshotV1);
    expect(rolledBack.installationId).toBeDefined();
    expect(rolledBack.installationId).not.toBe(id2);
    expect(rolledBack.installationId).not.toBe(id3);
    const id4 = rolledBack.installationId!;

    // Uninstall + fresh install of same version rotates installationId.
    expect(store.uninstall(manifest.id)).toBe(true);
    const reinstalled = store.install({ manifest });
    expect(reinstalled.installationId).toBeDefined();
    expect(reinstalled.installationId).not.toBe(id1);
    expect(reinstalled.installationId).not.toBe(id2);
    expect(reinstalled.installationId).not.toBe(id4);

    // Persists across restart.
    const reloaded = createPluginStateStore({ stateFile });
    expect(reloaded.get(manifest.id)?.installationId).toBe(reinstalled.installationId);

    // Legacy 1.2.0 plugin-state.json without installationId remains valid.
    const raw = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      schemaVersion: 1;
      plugins: Record<string, Record<string, unknown>>;
    };
    delete raw.plugins[manifest.id].installationId;
    fs.writeFileSync(stateFile, JSON.stringify(raw), "utf8");
    const legacyReloaded = createPluginStateStore({ stateFile });
    expect(legacyReloaded.getReadStatus()).toBe("ok");
    expect(legacyReloaded.get(manifest.id)?.installationId).toBeUndefined();
  });

  it("persists contentSha256, approvedStart, and reapprovalRequired, and supports requireReapproval", () => {
    const root = createTempDir();
    const stateFile = path.join(root, "plugin-state.json");
    const store = createPluginStateStore({ stateFile });
    const manifest = makeManifest({ native: false });
    const sha1 = "a".repeat(64);
    const approved = computeApprovedStart(manifest, sha1);

    expect(approved.contentSha256).toBe(sha1);
    expect(approved.native).toBe(false);
    expect(approved.permissions).toEqual(["model.generate", "model.run", "sessions.read", "workspace.read"]);
    expect(approved.toolsDigest).toBe(computeToolsDigest(manifest));

    store.install({
      manifest,
      installDir: path.join(root, "plugins", manifest.id, "1.0.0"),
      contentSha256: sha1,
    });
    const enabled = store.enable(manifest.id, { contentSha256: sha1, approvedStart: approved });
    expect(enabled.contentSha256).toBe(sha1);
    expect(enabled.approvedStart).toEqual(approved);
    expect(enabled.reapprovalRequired).toBeUndefined();

    const reloaded = createPluginStateStore({ stateFile });
    expect(reloaded.get(manifest.id)?.approvedStart).toEqual(approved);

    const rejected = reloaded.requireReapproval(manifest.id);
    expect(rejected.enabled).toBe(false);
    expect(rejected.approvedStart).toBeUndefined();
    expect(rejected.reapprovalRequired).toBe(true);
    expect(rejected.revision).toBeGreaterThan(enabled.revision);

    // Invalid approvedStart on disk is rejected by schema validation.
    const raw = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      schemaVersion: 1;
      plugins: Record<string, Record<string, unknown>>;
    };
    raw.plugins[manifest.id].approvedStart = { contentSha256: 123 };
    fs.writeFileSync(stateFile, JSON.stringify(raw), "utf8");
    const corrupted = createPluginStateStore({ stateFile });
    expect(corrupted.getReadStatus()).toBe("corrupted");
  });
});

it("opens a legacy plugin state without activating its hints or rewriting the original on read", () => {
  const stateFile = path.join(createTempDir(), "plugin-state.json");
  const manifest = makeManifest();
  const store = createPluginStateStore({ stateFile });
  store.install({ manifest, enabled: true, grantedPermissions: ["tool:echo"] });
  const previous = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  previous.plugins[manifest.id].manifest.recommendedSkills = ["diagram"];
  const original = JSON.stringify(previous);
  fs.writeFileSync(stateFile, original);
  const reopened = createPluginStateStore({ stateFile });
  expect(reopened.get(manifest.id)?.manifest).toEqual(manifest);
  expect(fs.readFileSync(stateFile, "utf8")).toBe(original);
  expect(reopened.isToolGranted(manifest.id, "echo")).toBe(true);
  reopened.revokePermission(manifest.id, "echo");
  expect(reopened.isToolGranted(manifest.id, "echo")).toBe(false);
  expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).plugins[manifest.id].manifest).toEqual(manifest);
});
