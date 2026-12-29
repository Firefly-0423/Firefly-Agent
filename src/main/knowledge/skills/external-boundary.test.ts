import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import { registerExternalSkillsIpc } from "./external-ipc";
import { createExternalSkillService } from "./external-service";
import { isolatedStorageContext } from "./testing/external-fixtures.test-support";
import { EXTERNAL_LIMITS, EXTERNAL_SOURCES } from "./external-policy";
import { EXTERNAL_SKILL_REVIEWS } from "./external-reviews";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run(); vi.restoreAllMocks(); });
const sourceRoot = path.resolve(import.meta.dirname, "../../../..");
it("no_execution_or_permission_expansion external Skill source data remains pinned", () => {
  // Reviewed source change (2026-10-29, docs/superpowers/specs/firefly-skills-market-source.md): Firefly's own
  // Skill repository joins as a Claude-catalog source under the Firefly-native policy. Its Firefly metadata (modes,
  // effectKind, tools) is visibility and labelling only; every install still needs an exact per-commit static review and
  // grants no tool permission. Third-party sources keep the instruction-only policy unchanged.
  expect(EXTERNAL_SOURCES).toEqual({
    firefly: { repository: "Firefly-0423/firefly-skills", owner: "Firefly-0423", repo: "firefly-skills", catalogPath: ".claude-plugin/marketplace.json", catalogFormat: "claude-catalog", reviewPolicy: "firefly-native-v1" },
    openai: { repository: "openai/plugins", owner: "openai", repo: "plugins", catalogPath: ".agents/plugins/marketplace.json", catalogFormat: "openai", reviewPolicy: "firefly-instruction-only-v1" },
    anthropic: { repository: "anthropics/skills", owner: "anthropics", repo: "skills", catalogPath: ".claude-plugin/marketplace.json", catalogFormat: "claude-catalog", reviewPolicy: "firefly-instruction-only-v1" },
  });
  expect(Object.isFrozen(EXTERNAL_SOURCES)).toBe(true); expect(Object.values(EXTERNAL_SOURCES).every(Object.isFrozen)).toBe(true);
});
it("no_execution_or_permission_expansion fixed budgets and production reviews cannot grant script or native package execution", () => {
  expect(EXTERNAL_LIMITS).toEqual({ catalogBytes: 1048576, treeBytes: 8388608, files: 200, fileBytes: 1048576, totalBytes: 10485760, requestMs: 15000, prepareMs: 120000, jsonDepth: 32, candidates: 2000, treeEntries: 50000, concurrency: 4, transactions: 1, approvalMs: 600000 });
  expect(EXTERNAL_SKILL_REVIEWS.every(review => review.compatibility === "instruction-only")).toBe(true);
  expect(EXTERNAL_SKILL_REVIEWS.some(review => review.sourceId === "openai")).toBe(false);
});
it("no_execution_or_permission_expansion external production modules have no executable installer, shell, connector or permission mutation dependency", () => {
  for (const name of ["external-service", "external-fetch", "external-sources", "external-review", "external-install", "external-state", "external-scan", "external-ipc"]) {
    const text = fs.readFileSync(path.join(sourceRoot, "src/main/knowledge/skills", name + ".ts"), "utf8");
    const imports = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\()(["'])(.*?)\1/g)].map(match => match[2]);
    expect(imports.filter(target => /(?:child_process|plugins\/(?:manager|installer)|mcp-manager|channels\/|connector|permission|browser\/)/.test(target)), name).toEqual([]);
    expect(text, name).not.toMatch(/\b(?:eval|Function)\s*\(/);
  }
});
function contents(id = 1) { return Object.assign(new EventEmitter(), { id, mainFrame: { processId: 10 + id, routingId: 20 + id, detached: false }, isDestroyed: () => false }); }
function boundary() {
  const f = isolatedStorageContext(); const sentinel = path.join(f.productionSentinelRoot, "keep.txt"); fs.writeFileSync(sentinel, "keep");
  const transport = vi.fn(async () => { throw Error("UNEXPECTED_TRANSPORT"); }), rescan = vi.fn();
  const service = createExternalSkillService({ storage: f.storage, host: { runId: randomUUID(), isPrimaryProcess: () => true }, fetch: transport, now: Date.now, randomToken: () => "a".repeat(64), reviews: [], rescan });
  const host = contents(), handlers = new Map<string, (...args: any[]) => any>();
  const binding = registerExternalSkillsIpc({ ipc: { handle: (channel, handler) => handlers.set(channel, handler) }, getHostWebContents: () => host as unknown as WebContents, service });
  cleanup.push(() => { f.dispose(); fs.rmSync(f.productionSentinelRoot, { recursive: true, force: true }); }, () => binding.dispose());
  return { ...f, transport, rescan, host, handlers, invoke: (channel: string, payload: unknown, event: any = { sender: host, senderFrame: host.mainFrame }) => handlers.get(channel)!(event, payload),
    unchanged: () => { expect(transport).not.toHaveBeenCalled(); expect(rescan).not.toHaveBeenCalled(); expect(fs.readdirSync(f.root)).toEqual([]); expect(fs.readdirSync(f.productionSentinelRoot)).toEqual(["keep.txt"]); expect(fs.readFileSync(sentinel, "utf8")).toBe("keep"); } };
}
const requests = [[IPC.EXTERNAL_SKILLS_LIST, { sourceId: "anthropic" }], [IPC.EXTERNAL_SKILLS_DETAIL, { sourceId: "anthropic", id: "external-anthropic-test" }], [IPC.EXTERNAL_SKILLS_PREPARE, { sourceId: "anthropic", id: "external-anthropic-test" }], [IPC.EXTERNAL_SKILLS_COMMIT, { token: "a".repeat(64) }], [IPC.EXTERNAL_SKILLS_CANCEL, {}]] as const;
it.each(["url", "path", "hash", "target", "owner", "review", "files", "isPrimaryProcess"])("trusted_boundary extra Renderer %s is rejected before transport/filesystem on every channel", async extra => {
  const f = boundary();
  for (const [channel, payload] of requests) expect(await f.invoke(channel, { ...payload, [extra]: "untrusted" })).toMatchObject({ ok: false, code: "FORBIDDEN" }); f.unchanged();
});
it.each(["wrong-window", "subframe", "detached", "missing", "old-document"])("trusted_boundary %s has no service or storage authority on every channel", async kind => {
  const f = boundary(); let event: any = { sender: f.host, senderFrame: f.host.mainFrame };
  if (kind === "wrong-window") event.sender = contents(9);
  if (kind === "subframe") event.senderFrame = { processId: 11, routingId: 22, detached: false };
  if (kind === "detached") f.host.mainFrame.detached = true;
  if (kind === "missing") event = {};
  if (kind === "old-document") { f.host.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }); f.host.mainFrame = { processId: 12, routingId: 24, detached: false }; }
  for (const [channel, payload] of requests) expect(await f.invoke(channel, payload, event)).toMatchObject({ ok: false, code: "FORBIDDEN" }); f.unchanged();
});
it.each(["https://example.invalid/source", "../openai", "openai/plugins", "__proto__"])("trusted_boundary unsupported source %s cannot reach transport", async sourceId => {
  const f = boundary(); expect(await f.invoke(IPC.EXTERNAL_SKILLS_LIST, { sourceId })).toMatchObject({ code: "FORBIDDEN" }); f.unchanged();
});

