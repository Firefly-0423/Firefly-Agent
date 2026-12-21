import { describe, expect, it } from "vitest";
import { adviseCuaRoute, CUA_ROUTE_TIER_ORDER } from "./cua-route-advisor";

const allCapabilities = {
  structuredApi: true,
  browserCdp: true,
  backgroundUia: true,
  foregroundVision: true,
};

const allAuthorizations = {
  structuredApi: true,
  browserCdp: true,
  backgroundUia: true,
  foregroundVision: true,
};

describe("cua-route-advisor", () => {
  it("defines the exact four-tier priority order", () => {
    expect(CUA_ROUTE_TIER_ORDER).toEqual([
      "L1_STRUCTURED",
      "L2_BROWSER_CDP",
      "L3_BACKGROUND_UIA",
      "L4_FOREGROUND_VISION",
    ]);
  });

  it("selects L1_STRUCTURED for structured targets without elevating privilege", () => {
    const decision = adviseCuaRoute({
      target: "structured",
      intent: "write",
      capabilities: allCapabilities,
      authorizations: allAuthorizations,
    });
    expect(decision.selectedTier).toBe("L1_STRUCTURED");
    expect(decision.state).toBe("selected");
    expect(decision.reasonCode).toBe("selected_l1_structured");
    expect(decision.fallbackBlocked).toBe(false);
    expect(decision.governedExecutionRequired).toBe(true);
    expect(decision.elevatesPrivilege).toBe(false);
    expect(decision.rejectedTiers).toEqual([]);
  });

  it("selects L2_BROWSER_CDP for builtin browser targets and records L1 rejection", () => {
    const decision = adviseCuaRoute({
      target: "builtin_browser",
      capabilities: allCapabilities,
      authorizations: allAuthorizations,
    });
    expect(decision.selectedTier).toBe("L2_BROWSER_CDP");
    expect(decision.reasonCode).toBe("selected_l2_browser_cdp");
    expect(decision.governedExecutionRequired).toBe(true);
    expect(decision.elevatesPrivilege).toBe(false);
    expect(decision.rejectedTiers.map((r) => r.tier)).toEqual(["L1_STRUCTURED"]);
  });

  it("selects L3_BACKGROUND_UIA for authorized desktop windows", () => {
    const decision = adviseCuaRoute({
      target: "desktop_window",
      capabilities: allCapabilities,
      authorizations: allAuthorizations,
    });
    expect(decision.selectedTier).toBe("L3_BACKGROUND_UIA");
    expect(decision.reasonCode).toBe("selected_l3_background_uia");
    expect(decision.governedExecutionRequired).toBe(true);
    expect(decision.elevatesPrivilege).toBe(false);
    expect(decision.rejectedTiers.map((r) => r.tier)).toEqual(["L1_STRUCTURED", "L2_BROWSER_CDP"]);
  });

  it("returns background_unavailable and blocks fallback to L4 when background capability is missing", () => {
    const decision = adviseCuaRoute({
      target: "desktop_window",
      capabilities: { ...allCapabilities, backgroundUia: false },
      authorizations: allAuthorizations,
      explicitForegroundApproved: true,
    });
    expect(decision.selectedTier).toBeNull();
    expect(decision.state).toBe("background_unavailable");
    expect(decision.reasonCode).toBe("background_unavailable");
    expect(decision.fallbackBlocked).toBe(true);
    expect(decision.rejectedTiers.some((r) => r.tier === "L3_BACKGROUND_UIA" && r.code === "capability_unavailable")).toBe(true);
    expect(decision.rejectedTiers.some((r) => r.tier === "L4_FOREGROUND_VISION" && r.code === "explicit_foreground_required")).toBe(true);
  });

  it("returns background_unavailable and blocks fallback to L4 when background authorization is missing", () => {
    const decision = adviseCuaRoute({
      target: "desktop_window",
      capabilities: allCapabilities,
      authorizations: { ...allAuthorizations, backgroundUia: false },
      explicitForegroundApproved: true,
    });
    expect(decision.selectedTier).toBeNull();
    expect(decision.state).toBe("background_unavailable");
    expect(decision.reasonCode).toBe("background_unavailable");
    expect(decision.fallbackBlocked).toBe(true);
    expect(decision.rejectedTiers.some((r) => r.tier === "L3_BACKGROUND_UIA" && r.code === "authorization_missing")).toBe(true);
  });

  it("blocks fallback to L4 when preferBackground is true even for desktop_screen target", () => {
    const decision = adviseCuaRoute({
      target: "desktop_screen",
      preferBackground: true,
      capabilities: allCapabilities,
      authorizations: allAuthorizations,
      explicitForegroundApproved: true,
    });
    expect(decision.selectedTier).toBeNull();
    expect(decision.state).toBe("background_unavailable");
    expect(decision.reasonCode).toBe("background_unavailable");
    expect(decision.fallbackBlocked).toBe(true);
  });

  it("selects L4_FOREGROUND_VISION only when explicitly approved on desktop_screen target", () => {
    const denied = adviseCuaRoute({
      target: "desktop_screen",
      capabilities: allCapabilities,
      authorizations: allAuthorizations,
    });
    expect(denied.selectedTier).toBeNull();
    expect(denied.state).toBe("rejected");
    expect(denied.reasonCode).toBe("no_authorized_tier");
    expect(denied.fallbackBlocked).toBe(true);
    expect(denied.rejectedTiers.some((r) => r.tier === "L4_FOREGROUND_VISION" && r.code === "explicit_foreground_required")).toBe(true);

    const allowed = adviseCuaRoute({
      target: "desktop_screen",
      capabilities: allCapabilities,
      authorizations: allAuthorizations,
      explicitForegroundApproved: true,
    });
    expect(allowed.selectedTier).toBe("L4_FOREGROUND_VISION");
    expect(allowed.state).toBe("selected");
    expect(allowed.reasonCode).toBe("selected_l4_foreground_vision");
    expect(allowed.fallbackBlocked).toBe(false);
    expect(allowed.rejectedTiers.map((r) => r.tier)).toEqual([
      "L1_STRUCTURED",
      "L2_BROWSER_CDP",
      "L3_BACKGROUND_UIA",
    ]);
  });

  it("always forbids shell GUI simulation regardless of capabilities or authorizations", () => {
    const decision = adviseCuaRoute({
      target: "structured",
      intent: "shell_gui_simulation",
      capabilities: allCapabilities,
      authorizations: allAuthorizations,
      explicitForegroundApproved: true,
    });
    expect(decision.selectedTier).toBeNull();
    expect(decision.state).toBe("rejected");
    expect(decision.reasonCode).toBe("shell_gui_simulation_forbidden");
    expect(decision.fallbackBlocked).toBe(true);
    expect(decision.rejectedTiers).toHaveLength(4);
    expect(decision.rejectedTiers.every((r) => r.code === "shell_gui_simulation_forbidden")).toBe(true);
  });

  it("rejects structured targets lacking authorization instead of falling through to higher-risk tiers", () => {
    const decision = adviseCuaRoute({
      target: "structured",
      capabilities: allCapabilities,
      authorizations: { ...allAuthorizations, structuredApi: false },
      explicitForegroundApproved: true,
    });
    expect(decision.selectedTier).toBeNull();
    expect(decision.state).toBe("rejected");
    expect(decision.reasonCode).toBe("no_authorized_tier");
    expect(decision.fallbackBlocked).toBe(true);
    expect(decision.rejectedTiers.some((r) => r.tier === "L1_STRUCTURED" && r.code === "authorization_missing")).toBe(true);
  });
});
