import { describe, expect, it } from "vitest";
import { TASK_CHARACTERS } from "../../../shared/task-characters";
import { GOVERNANCE_GUARDIAN } from "../../../shared/specialist-agents";
import { createSpecialistProfiles } from "./specialist-profiles";
import { resolveAgentCapabilities } from "./agent-capabilities";

const expected = {
  "strategy-planning": "艾利欧", architecture: "姬子", implementation: "刃",
  research: "大黑塔", knowledge: "丹恒", review: "瓦尔特",
  "ui-visual": "三月七", "documents-data": "知更鸟",
  "tooling-skills": "银狼", "ops-release": "帕姆", "coordination-debug": "卡芙卡",
};

describe("production specialist profiles", () => {
  it("routes the approved eleven delegable identities and keeps governance guardian non-delegable", () => {
    const profiles = createSpecialistProfiles("work", []);
    expect(Object.fromEntries(profiles.map(profile => [profile.id, profile.nickname]))).toEqual(expected);
    expect(profiles.map(profile => profile.id)).not.toContain("security-governance");
    expect(new Set(profiles.map(profile => profile.nickname)).size).toBe(11);
    expect(GOVERNANCE_GUARDIAN).toEqual({
      id: "security-governance",
      nickname: "星期日",
      role: "L7 安全治理引擎",
      delegable: false,
    });
    for (const profile of profiles) {
      expect(TASK_CHARACTERS.find(character => character.nickname === profile.nickname)).toBeDefined();
      expect(profile.role.length).toBeGreaterThan(0);
      expect(profile.description.length).toBeGreaterThan(0);
      expect(profile.persistent).toBe(true);
      expect(profile.maxConcurrency).toBe(1);
    }
  });

  it("never delegates in Chat and restricts Code to development-related profiles", () => {
    expect(createSpecialistProfiles("chat", [])).toEqual([]);
    expect(createSpecialistProfiles("work", [])).toHaveLength(11);
    expect(createSpecialistProfiles("code", []).map(profile => profile.id)).toEqual([
      "strategy-planning", "architecture", "implementation", "research", "knowledge", "review",
      "ui-visual", "tooling-skills", "ops-release", "coordination-debug",
    ]);
  });

  it("only intersects parent tools and blocks nested delegation and interactive authority", () => {
    const tools = ["read_file", "task", "delegate_agent", "ask_user", "ask_user_choice", "confirm_uncertain_effect"]
      .map(id => ({ id, name: id, description: id, enabled: true,
        inputSchema: { type: "object", properties: {} }, effectKind: "read" as const,
        execute: async () => "public fixture" }));
    for (const profile of createSpecialistProfiles("work", tools)) {
      expect(profile.allowedToolIds).toEqual(["read_file"]);
      expect(resolveAgentCapabilities(profile, "work", tools).tools.map(tool => tool.id)).toEqual(["read_file"]);
    }
  });
});
