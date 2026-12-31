import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { buildModePrompt } from "./agent/runtime/mode-prompt-profile";

const root = path.resolve(__dirname, "..", "..");

function read(relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

describe("Firefly character assets", () => {
  it("loads the copied Firefly model and every referenced asset exists", () => {
    const modelDir = path.join(root, "src", "renderer", "public", "models", "firefly");
    const manifestPath = path.join(modelDir, "Firefly.model3.json");
    expect(fs.existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      FileReferences: {
        Moc: string;
        Physics: string;
        Textures: string[];
        Motions: Record<string, Array<{ File: string }>>;
        Expressions: Array<{ File: string }>;
      };
    };
    const referenced = [
      manifest.FileReferences.Moc,
      manifest.FileReferences.Physics,
      ...manifest.FileReferences.Textures,
      ...Object.values(manifest.FileReferences.Motions).flat().map((entry) => entry.File),
      ...manifest.FileReferences.Expressions.map((entry) => entry.File),
    ];
    for (const relativePath of referenced) {
      expect(fs.existsSync(path.join(modelDir, relativePath)), relativePath).toBe(true);
    }
    expect(read("src/renderer/main.ts")).toContain('models/firefly/Firefly.model3.json');
  });

  it("uses Firefly identity in every effective mode prompt and the dynamic worldbook", () => {
    // The actual effective modes share one persona. Mode-only format files need not restate the identity.
    for(const mode of ["chat","work","code"] as const) {
      const assembled=buildModePrompt(mode,name=>read("prompts/"+name).trim());
      expect(assembled.split("# 流萤 · 人格核心")).toHaveLength(2);
      expect(assembled.split("AR-26710")).toHaveLength(2);
      expect(assembled).toContain("火萤Ⅳ型战略强袭装甲");
    }
    for (const reference of ["knowledge_workflow.md","firefly_harness.md","plan_identity.md","canon_quotes.md","canon_quotes_lite.md"])
      expect(read("prompts/"+reference),reference).toContain("流萤");
    expect(read("prompts/soul.md")).toMatch(/^# 流萤 · 人格核心/);
    expect(read("prompts/soul.md")).not.toMatch(/^character:|^daily_mode:|^work_mode:/m);
    expect(read("prompts/soul.md")).toContain("火萤Ⅳ型战略强袭装甲");
    expect(read("prompts/soul.md")).toContain("AR-26710");
    expect(read("prompts/soul.md")).toContain("关系取真实对话和有效记录");
    expect(read("prompts/soul.md")).toContain("不编共同经历");
    for (const file of ["prompts/canon_quotes.md", "prompts/canon_quotes_lite.md"]) {
      const quotes = read(file);
      expect(quotes).toContain("不是官方台词");
      expect(quotes).not.toContain("火萤V型战略强袭装甲");
      expect(quotes).not.toContain("分享·心愿：");
    }
    for (const file of ["prompts/phone_identity.md", "prompts/phone_system.md", "prompts/phone_style.md"]) {
      expect(fs.existsSync(path.join(root, file)), file).toBe(false);
    }

    const worldbookDir = path.join(root, "prompts", "worldbook");
    for (const file of fs.readdirSync(worldbookDir).filter((name) => name.endsWith(".md"))) {
      const content = fs.readFileSync(path.join(worldbookDir, file), "utf8");
      expect(content, file).not.toMatch(/翁法罗斯|德谬歌/);
    }
  });

  it("uses the Firefly avatar and visible primary branding", () => {
    expect(fs.existsSync(path.join(root, "src", "renderer", "public", "avatars", "firefly-avatar.png"))).toBe(true);
    expect(read("src/renderer/react/features/chat/components/ChatMessageList.tsx"))
      .toContain('resolveAsset("avatars/firefly-avatar.png")');
    expect(read("src/renderer/react/index.html")).toContain("流萤");
  });

  it("does not render old character artwork in the active chat and settings UI", () => {
    const activeFiles = [
      "src/renderer/react/features/chat/components/SidebarNavActions.tsx",
      "src/renderer/react/features/chat/components/ChatComposer.tsx",
      "src/renderer/react/features/chat/components/ChatMessageList.tsx",
      "src/renderer/react/features/chat/components/ChatWorkspaceNotices.tsx",
      "src/renderer/react/features/chat/components/ContextUsageRing.tsx",
      "src/renderer/react/features/chat/components/InteractionPanel.tsx",
      "src/renderer/react/features/chat/components/ModelModePanel.tsx",
      "src/renderer/react/features/chat/components/PluginModePanel.tsx",
      "src/renderer/react/components/ui/NewTaskButton.tsx",
      "src/renderer/settings/index.html",
      "src/renderer/settings/settings.ts",
      "src/renderer/settings/api/panel.ts",
      "src/renderer/settings/api/profile-draft.ts",
      "src/renderer/settings/api/fetch-models-controller.ts",
      "src/renderer/settings/api/endpoint-view.ts",
      "src/renderer/settings/general/panel.ts",
      "src/renderer/settings/preferences/chat-panel.ts",
      "src/renderer/settings/preferences/firefly-panel.ts",
      "src/renderer/settings/appearance/panel.ts",
      "src/renderer/settings/shared/preview-bridge.ts",
      "src/renderer/settings/shared/option-group.ts",
      "src/renderer/settings/shared/section-router.ts",
      "src/renderer/settings/scheduler/panel.ts",
      "src/renderer/settings/memory/panel.ts",
      "src/renderer/settings/email/panel.ts",
      "src/renderer/settings/desktop-asr-settings.ts",
      "src/renderer/toast/toast.ts",
    ];
    for (const file of activeFiles) {
      expect(read(file), file).not.toMatch(/status-moods\/|status-float\/|assets\/welcome\/|assets\/(?:model|new|plugin|tools|moments|compressing)\.png|icons\/(?:sticker-picker|mimi)\.png|toast-avatar\.png/);
    }
  });
});
