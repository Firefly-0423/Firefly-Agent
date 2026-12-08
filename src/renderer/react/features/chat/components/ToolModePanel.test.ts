// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Plug, Wrench } from "lucide-react";
import { getToolIconEntry, ToolModePanel } from "./ToolModePanel";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const originalSettings = window.settings;
const originalActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  host?.remove();
  host = undefined;
  window.settings = originalSettings;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = originalActEnv;
});

describe("getToolIconEntry", () => {
  it("assigns distinct groups and icons to built-in tool groups", () => {
    const representatives = [
      "read_file",
      "list_dir",
      "write_file",
      "apply_patch",
      "run_shell",
      "run_verification",
      "search_code",
      "lsp",
      "browser_workspace",
      "download_file",
      "git_status",
      "read_memory",
      "recall_history",
      "read_image",
      "install_mcp_server",
    ];
    const entries = representatives.map((id) => getToolIconEntry(id));
    const groups = new Set(entries.map((entry) => entry.group));
    const icons = new Set(entries.map((entry) => entry.icon));

    expect(groups.size).toBe(representatives.length);
    expect(icons.size).toBe(representatives.length);
  });

  it("maps MCP tools to the mcp Plug icon and unknown tools to the generic Wrench fallback", () => {
    expect(getToolIconEntry("mcp_github_search")).toEqual({ group: "mcp", icon: Plug });
    expect(getToolIconEntry("mcp:notion:query")).toEqual({ group: "mcp", icon: Plug });
    expect(getToolIconEntry("custom_unknown_tool")).toEqual({ group: "generic", icon: Wrench });
  });
});

describe("ToolModePanel", () => {
  it("keeps the summary clamped, exposes full description via tooltip, and expands details on activation", async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const setToolModeOverride = vi.fn().mockResolvedValue({ ok: true });
    const fullDescription = "First summary line of the tool.\n\nSecond paragraph with full usage details and parameter constraints.";

    window.settings = {
      getToolCatalog: vi.fn().mockResolvedValue([
        {
          id: "read_file",
          name: "Read File",
          enabled: true,
          description: fullDescription,
          modes: ["code", "work"],
          deprecated: null,
        },
        {
          id: "custom_plugin_tool",
          name: "Custom Tool",
          enabled: true,
          description: "Single line description",
          modes: ["code"],
          deprecated: null,
        },
      ]),
      getToolModeOverrides: vi.fn().mockResolvedValue({}),
      getGeneral: vi.fn().mockResolvedValue({ chatToolsEnabled: false }),
      setToolModeOverride,
    } as unknown as typeof window.settings;

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(React.createElement(ToolModePanel));
    });

    const cards = [...host.querySelectorAll(".tool-card")];
    expect(cards).toHaveLength(2);

    // Distinct icon groups rendered on cards (alphabetical by id: custom_plugin_tool, read_file)
    expect(cards[0]!.querySelector(".tool-card__icon")?.getAttribute("data-tool-group")).toBe("generic");
    expect(cards[1]!.querySelector(".tool-card__icon")?.getAttribute("data-tool-group")).toBe("file-read");

    const trigger = cards[1]!.querySelector<HTMLButtonElement>(".tool-card__trigger")!;
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("title")).toBe(fullDescription);
    expect(cards[1]!.querySelector(".tool-card__desc")?.textContent).toBe("First summary line of the tool.");
    expect(cards[1]!.querySelector(".tool-card__details")).toBeNull();

    // Activate trigger to expand details
    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const details = cards[1]!.querySelector(".tool-card__details");
    expect(details).not.toBeNull();
    expect(details!.textContent).toBe(fullDescription);

    // Toggling the mode switch does not collapse/toggle the details trigger
    const toggleSwitch = cards[1]!.querySelector<HTMLButtonElement>('[role="switch"]')!;
    await act(async () => {
      toggleSwitch.click();
    });
    expect(setToolModeOverride).toHaveBeenCalledWith("read_file", "code", false);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Activate trigger again to collapse
    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(cards[1]!.querySelector(".tool-card__details")).toBeNull();
  });
});
