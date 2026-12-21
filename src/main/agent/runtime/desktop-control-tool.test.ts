import { describe, expect, it, vi } from "vitest";
import { createDesktopControlTool, registeredDesktopControl } from "./desktop-control-tool";
import type { DesktopControlOwner } from "./desktop-control-owner";

function makeOwner(mode: "readonly" | "background" | "foreground" = "foreground"): DesktopControlOwner {
  return {
    selectedMode: () => mode,
    execute: vi.fn(async () => ({ state: "delivered" as const })),
    stop: vi.fn(),
    dispose: vi.fn(async () => {}),
  } as unknown as DesktopControlOwner;
}

describe("desktop-control-tool", () => {
  it("documents the four-tier degradation priority order without changing execution contract", () => {
    const owner = makeOwner("foreground");
    const tool = createDesktopControlTool(owner, () => true);

    expect(tool.description).toContain("L1_STRUCTURED");
    expect(tool.description).toContain("L2_BROWSER_CDP");
    expect(tool.description).toContain("L3_BACKGROUND_UIA");
    expect(tool.description).toContain("L4_FOREGROUND_VISION");
    expect(tool.description.indexOf("L1_STRUCTURED")).toBeLessThan(tool.description.indexOf("L2_BROWSER_CDP"));
    expect(tool.description.indexOf("L2_BROWSER_CDP")).toBeLessThan(tool.description.indexOf("L3_BACKGROUND_UIA"));
    expect(tool.description.indexOf("L3_BACKGROUND_UIA")).toBeLessThan(tool.description.indexOf("L4_FOREGROUND_VISION"));
    expect(tool.description).toContain("不赋予更高权限");
    expect(tool.description).toContain("后台不可用时绝不自动切前台");
    expect(tool.description).toContain("禁止用 Shell 模拟桌面 GUI 操作");

    expect(tool.risk).toBe("input-control");
    expect(tool.effectKind).toBe("external_side_effect");
    expect(tool.ledgerPolicy).toBe("bypass");
    expect(tool.isConcurrencySafe?.({})).toBe(false);
    expect(registeredDesktopControl(tool)?.owner).toBe(owner);
  });

  it("keeps validateArgs contract unchanged for foreground and background modes", () => {
    const fgTool = createDesktopControlTool(makeOwner("foreground"), () => true);
    expect(fgTool.validateArgs?.({ kind: "observe" })).toEqual({ valid: true });
    expect(fgTool.validateArgs?.({ kind: "finish" })).toEqual({ valid: true });
    expect(fgTool.validateArgs?.({ kind: "double_click", snapshotId: "s1", x: 10, y: 20 })).toEqual({ valid: true });
    expect(fgTool.validateArgs?.({ kind: "right_click", snapshotId: "s1", x: 10, y: 20 })).toEqual({ valid: true });
    expect(fgTool.validateArgs?.({ kind: "select_window" }).valid).toBe(false);
    expect(fgTool.validateArgs?.({ kind: "apply_private_click", snapshotId: "s1" }).valid).toBe(false);

    const bgTool = createDesktopControlTool(makeOwner("background"), () => true);
    expect(bgTool.validateArgs?.({ kind: "select_window" })).toEqual({ valid: true });

    const trialTool = createDesktopControlTool(makeOwner("foreground"), () => true, { privateObservationTrial: true });
    expect(trialTool.validateArgs?.({ kind: "apply_private_click", snapshotId: "s1" })).toEqual({ valid: true });
  });

  it("rejects unauthorized direct calls without invoking owner.execute", async () => {
    const owner = makeOwner("foreground");
    const tool = createDesktopControlTool(owner, () => true);
    const result = await tool.execute({ kind: "observe" }, { runId: "r1", caller: "firefly" } as never);
    expect(result).toBe(JSON.stringify({ state: "rejected" }));
    expect(owner.execute).not.toHaveBeenCalled();
  });
});
