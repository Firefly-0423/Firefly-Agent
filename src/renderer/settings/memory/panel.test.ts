// @vitest-environment jsdom
import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryPanelState } from "../../../shared/memory-panel-contracts";

function installApi(api: Record<string, unknown>): void {
  Object.defineProperty(window, "memoryPanel", { configurable: true, value: api });
}
function memoryState(overrides: Partial<MemoryPanelState> = {}): MemoryPanelState {
  return {
    facts: [],
    candidates: [],
    backendStatus: { available: true },
    coverage: { status: "not-measured", reason: "MEMORY_HISTORY_COVERAGE_NOT_MEASURED", population: null, present: null, missing: null, unknownDenied: null, exactRatio: null, lowerRatio: null, upperRatio: null, reasons: {}, evidence: { status: "not-evaluated", eligible: null, ineligible: null, unknown: null, ratio: null } },
    ...overrides,
  };
}
const fact = { factId: "fact-1", revision: 1, subjectKey: "preference", assertion: "我喜欢茶", assertionKind: "user-statement", time: { validFrom: null, validTo: null, referenceTime: null },
  sourceRef: { sourceId: "source-1", revision: 1 }, recordedAt: 2000, acceptedAt: 2500, supersededAt: null, activationReason: "policyAccepted", policyVersion: "test",
  provenance: { candidateId: null, evidenceId: null, activationSourceRef: { sourceId: "source-1", revision: 1 } } };
const text = (id: string) => document.getElementById(id)?.textContent ?? "";

async function mountPage(): Promise<() => Promise<void>> {
  vi.resetModules();
  document.body.innerHTML = fs.readFileSync("src/renderer/settings/index.html", "utf8");
  return (await import("./panel")).loadMemoryPanel;
}

beforeEach(() => { document.body.replaceChildren(); });

describe("memory settings page", () => {
  it("loads memory settings without a shadow section or invoking a stale shadow bridge", async () => {
    const load = await mountPage(), shadowState = vi.fn();
    installApi({ getState: async () => memoryState(), getData: async () => ({ importedDocs: [] }), shadowState });
    await load();
    expect(document.querySelector('[id^="memory-shadow"]')).toBeNull();
    expect(document.querySelector('[data-i18n*="memory.shadow"]')).toBeNull();
    expect(shadowState).not.toHaveBeenCalled();
  });

  it("shows overview counts from the real state and hides source coverage unless the backend measured it", async () => {
    const load = await mountPage();
    installApi({
      getState: async () => memoryState({ facts: [fact], candidates: [{ candidateId: "c-1", revision: 1, attribute: "a", value: null, assertion: "候选", reason: "needs-review", sourceRef: { sourceId: "s", revision: 1 } }] }),
      getData: async () => ({ importedDocs: [] }),
    });
    await load();
    expect(text("memory-overview-service")).toBe("正常");
    expect(text("memory-overview-count")).toBe("1");
    expect(text("memory-overview-pending")).toBe("1");
    expect(text("memory-overview-updated")).not.toBe("暂无");
    expect(document.getElementById("memory-overview-coverage-row")?.classList.contains("is-hidden")).toBe(true);
  });
  it("shows measured coverage numbers when the backend actually measured them", async () => {
    const load = await mountPage();
    installApi({
      getState: async () => memoryState({ coverage: { ...memoryState().coverage, status: "measured", reason: undefined, population: 3, present: 2, missing: 1, unknownDenied: 0 } }),
      getData: async () => ({ importedDocs: [] }),
    });
    await load();
    expect(document.getElementById("memory-overview-coverage-row")?.classList.contains("is-hidden")).toBe(false);
    expect(text("memory-overview-coverage")).toContain("存在 2 / 3");
  });
  it("shows a read failure in the overview without exception details", async () => {
    const load = await mountPage();
    installApi({
      getState: async () => { throw new Error("/private/account secret"); },
      getData: async () => ({ importedDocs: [] }),
    });
    await load();
    expect(text("memory-overview-service")).toContain("读取失败");
    expect(text("memory-overview-service")).not.toMatch(/private|secret/);
    expect(text("memory-entries-body")).toContain("记忆读取失败");
  });
});
