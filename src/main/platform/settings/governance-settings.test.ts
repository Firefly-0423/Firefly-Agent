import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getStorageContext } = vi.hoisted(() => ({
  getStorageContext: vi.fn<() => { configRoot: string }>(),
}));

vi.mock("../../base/storage/storage-context", () => ({
  getStorageContext,
}));

import { getGovernanceSettings, saveGovernanceSettings } from "./governance-settings";

describe("governance-settings", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-gov-settings-"));
    getStorageContext.mockReturnValue({ configRoot: tempDir });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("defaults autoModeClassifierEnabled to false when file is missing", () => {
    expect(getGovernanceSettings()).toEqual({ autoModeClassifierEnabled: false });
  });

  it("persists and reloads valid boolean values", () => {
    const savedOn = saveGovernanceSettings({ autoModeClassifierEnabled: true });
    expect(savedOn).toEqual({ autoModeClassifierEnabled: true });
    expect(getGovernanceSettings()).toEqual({ autoModeClassifierEnabled: true });

    const savedOff = saveGovernanceSettings({ autoModeClassifierEnabled: false });
    expect(savedOff).toEqual({ autoModeClassifierEnabled: false });
    expect(getGovernanceSettings()).toEqual({ autoModeClassifierEnabled: false });
  });

  it("falls back to default false on corrupt JSON or non-boolean stored value", () => {
    const filePath = path.join(tempDir, "governance-settings.json");

    fs.writeFileSync(filePath, "{not valid json", "utf8");
    expect(getGovernanceSettings()).toEqual({ autoModeClassifierEnabled: false });

    fs.writeFileSync(filePath, JSON.stringify({ autoModeClassifierEnabled: "true" }), "utf8");
    expect(getGovernanceSettings()).toEqual({ autoModeClassifierEnabled: false });

    fs.writeFileSync(filePath, JSON.stringify({ autoModeClassifierEnabled: 1 }), "utf8");
    expect(getGovernanceSettings()).toEqual({ autoModeClassifierEnabled: false });

    fs.writeFileSync(filePath, JSON.stringify(["array"]), "utf8");
    expect(getGovernanceSettings()).toEqual({ autoModeClassifierEnabled: false });
  });

  it("rejects non-boolean values when saving", () => {
    expect(() => saveGovernanceSettings({ autoModeClassifierEnabled: "true" as unknown as boolean })).toThrow(TypeError);
    expect(() => saveGovernanceSettings({ autoModeClassifierEnabled: 1 as unknown as boolean })).toThrow(TypeError);
    expect(() => saveGovernanceSettings({ autoModeClassifierEnabled: null as unknown as boolean })).toThrow(TypeError);
    expect(() => saveGovernanceSettings(null as unknown as { autoModeClassifierEnabled: boolean })).toThrow(TypeError);
    expect(getGovernanceSettings()).toEqual({ autoModeClassifierEnabled: false });
  });
});
