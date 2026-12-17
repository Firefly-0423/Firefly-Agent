// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedbackProvider } from "../../../components/feedback/FeedbackProvider";
import { PanelHeader } from "./PanelShell";
import { PluginModePanel } from "./PluginModePanel";
import { SkillModePanel } from "./SkillModePanel";
import { ToolModePanel } from "./ToolModePanel";
import { ModelModePanel } from "./ModelModePanel";
import { ScheduledTaskPanel } from "./ScheduledTaskPanel";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const originalSettings = window.settings;
const originalScheduler = (window as Window & { fireflyScheduler?: unknown }).fireflyScheduler;
const originalPlugins = (window as Window & { plugins?: unknown }).plugins;
const originalActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  host?.remove();
  host = undefined;
  window.settings = originalSettings;
  (window as Window & { fireflyScheduler?: unknown }).fireflyScheduler = originalScheduler;
  (window as Window & { plugins?: unknown }).plugins = originalPlugins;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = originalActEnv;
});

async function mountNode(node: React.ReactElement) {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(React.createElement(FeedbackProvider, null, node));
  });
  return host;
}

describe("PanelHeader", () => {
  it("renders title, one-line description, and optional right-side actions", async () => {
    const container = await mountNode(
      React.createElement(PanelHeader, {
        title: "Sample Title",
        description: "One-line description",
        actions: React.createElement("button", { type: "button" }, "Action"),
      }),
    );

    const header = container.querySelector("header.ff-panel-page__header");
    expect(header).not.toBeNull();
    expect(header!.querySelector("h1.ff-panel-page__title")?.textContent).toBe("Sample Title");
    expect(header!.querySelector("p.ff-panel-page__subtitle")?.textContent).toBe("One-line description");
    expect(header!.querySelector(".ff-panel-page__actions button")?.textContent).toBe("Action");
  });

  it("renders the exact shared header across Plugin, Skill, Tool, Model, and Scheduled panels", async () => {
    window.settings = {
      getToolCatalog: vi.fn().mockResolvedValue([]),
      getToolModeOverrides: vi.fn().mockResolvedValue({}),
      getGeneral: vi.fn().mockResolvedValue({ chatToolsEnabled: false }),
      getSkillCatalog: vi.fn().mockResolvedValue([]),
      getSkillModeOverrides: vi.fn().mockResolvedValue({}),
      listModelProfiles: vi.fn().mockResolvedValue({ profiles: [] }),
    } as unknown as typeof window.settings;

    (window as Window & { fireflyScheduler?: unknown }).fireflyScheduler = {
      list: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      getTools: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      listPluginProposals: vi.fn().mockResolvedValue({ ok: true, value: [] }),
    };

    const pluginApi = {
      list: vi.fn().mockResolvedValue({ plugins: [], issues: [] }),
      importFolder: vi.fn().mockResolvedValue({ ok: true }),
    };

    const panels: Array<{ name: string; element: React.ReactElement; expectActions: boolean }> = [
      { name: "PluginModePanel", element: React.createElement(PluginModePanel, { api: pluginApi as never }), expectActions: true },
      { name: "SkillModePanel", element: React.createElement(SkillModePanel), expectActions: false },
      { name: "ToolModePanel", element: React.createElement(ToolModePanel), expectActions: false },
      { name: "ModelModePanel", element: React.createElement(ModelModePanel), expectActions: false },
      { name: "ScheduledTaskPanel", element: React.createElement(ScheduledTaskPanel), expectActions: false },
    ];

    for (const panel of panels) {
      const container = await mountNode(panel.element);
      const headers = container.querySelectorAll("header.ff-panel-page__header");
      expect(headers, panel.name).toHaveLength(1);

      const header = headers[0]!;
      const title = header.querySelector("h1.ff-panel-page__title");
      const subtitle = header.querySelector("p.ff-panel-page__subtitle");
      const actions = header.querySelector(".ff-panel-page__actions");

      expect(title?.textContent?.trim().length, panel.name).toBeGreaterThan(0);
      expect(subtitle?.textContent?.trim().length, panel.name).toBeGreaterThan(0);
      // Subtitle must be a single one-line description without nested multi-line wrappers.
      expect(subtitle?.children.length, panel.name).toBe(0);
      expect(subtitle?.getAttribute("title"), panel.name).toBe(subtitle?.textContent);
      if (panel.name === "PluginModePanel") {
        // The supported local formats and offline expectation remain in the page body.
        const note = container.querySelector(".plugin-panel__page .plugin-panel__hint")?.textContent;
        expect(note).toContain(".ffplugin");
        expect(note).toContain(".zip");
        expect(note).toContain("流萤不会自动下载");
      }
      if (panel.expectActions) {
        expect(actions, panel.name).not.toBeNull();
      } else {
        expect(actions, panel.name).toBeNull();
      }

      await act(async () => { root!.unmount(); });
      root = undefined;
      host?.remove();
      host = undefined;
    }
  });
});
