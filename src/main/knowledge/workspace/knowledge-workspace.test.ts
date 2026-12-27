import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {fixtureWorkspace} from "../../features/sessions/retrieval-fixture-grants.test-support";
import { createRunLocalRetrieval } from "../../agent/runtime/run-local-retrieval";
import { registerObsidianTools, unregisterObsidianTools } from "./obsidian/obsidian-tools";
import { ObsidianWorkspaceService } from "./obsidian/obsidian-workspace-service";
import { toolRegistry } from "../../tooling/registry/tool-registry";

it("reads user-provided templates through the real bound Obsidian tool", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-templates-"));
  const readNote = vi.spyOn(ObsidianWorkspaceService.prototype, "readFile");
  try {
    fs.mkdirSync(path.join(root, ".obsidian"));
    fs.mkdirSync(path.join(root, "templates"), { recursive: true });
    for (const filename of ["topic-template.md", "review-template.md", "outline-template.md"]) {
      fs.writeFileSync(path.join(root, "templates", filename), `# ${filename}

- section
`);
    }
    registerObsidianTools();
    const read = toolRegistry.getById("obsidian_read_file")!;
    const workspace = { workspaceRoot: root, boundAt: 1 };
    const localRetrieval = createRunLocalRetrieval({
      session: "knowledge-template-work", mode: "work", currentMode: () => "work",
      workspaceAuthority:fixtureWorkspace("knowledge-template-work","work",workspace.workspaceRoot),available: id => id === "obsidian_read_file",
    });
    const context = { userQuery: "read template", mode: "work" as const, resolvedWorkspaceRoot: root };
    await expect(read.execute({ path: "templates/topic-template.md" }, context)).rejects.toThrow("RETRIEVAL_SCOPE_UNAVAILABLE");
    expect(readNote).not.toHaveBeenCalled();
    for (const filename of ["topic-template.md", "review-template.md", "outline-template.md"]) {
      const relativePath = `templates/${filename}`;
      const content = fs.readFileSync(path.join(root, relativePath), "utf8");
      expect(content.trim().length).toBeGreaterThan(0);
      expect(await read.execute({ path: relativePath }, { ...context, localRetrieval })).toContain(content);
    }
  } finally {
    readNote.mockRestore();
    unregisterObsidianTools();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("can describe the diagram in the teaching workflow without a preinstalled skill", () => {
  const prompt = fs.readFileSync(path.resolve(__dirname, "../../../../prompts/knowledge_workflow.md"), "utf8");
  expect(prompt).toContain("SVG 学习卡片");
  expect(prompt).toContain("720");
  expect(prompt).not.toContain("diagram 技能");
  expect(prompt).not.toContain("firefly-diagram");
  expect(prompt).toContain("仅有 `.obsidian` 不代表用户启用了学习进度");
});
