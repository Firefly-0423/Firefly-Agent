export type CuaRouteTier =
  | "L1_STRUCTURED"
  | "L2_BROWSER_CDP"
  | "L3_BACKGROUND_UIA"
  | "L4_FOREGROUND_VISION";

export type CuaRouteTargetKind =
  | "structured"
  | "builtin_browser"
  | "desktop_window"
  | "desktop_screen";

export type CuaRouteReasonCode =
  | "selected_l1_structured"
  | "selected_l2_browser_cdp"
  | "selected_l3_background_uia"
  | "selected_l4_foreground_vision"
  | "background_unavailable"
  | "shell_gui_simulation_forbidden"
  | "no_authorized_tier";

export type CuaRouteRejectionCode =
  | "target_mismatch"
  | "capability_unavailable"
  | "authorization_missing"
  | "explicit_foreground_required"
  | "shell_gui_simulation_forbidden";

export interface CuaRouteRejection {
  readonly tier: CuaRouteTier;
  readonly code: CuaRouteRejectionCode;
  readonly reason: string;
}

export interface CuaRouteCapabilities {
  readonly structuredApi?: boolean;
  readonly browserCdp?: boolean;
  readonly backgroundUia?: boolean;
  readonly foregroundVision?: boolean;
}

export interface CuaRouteAuthorizations {
  readonly structuredApi?: boolean;
  readonly browserCdp?: boolean;
  readonly backgroundUia?: boolean;
  readonly foregroundVision?: boolean;
}

export interface CuaRouteRequest {
  readonly target: CuaRouteTargetKind;
  readonly intent?: "read" | "write" | "shell_gui_simulation";
  readonly capabilities: CuaRouteCapabilities;
  readonly authorizations: CuaRouteAuthorizations;
  /** When true, any fallback to L4_FOREGROUND_VISION is strictly blocked. */
  readonly preferBackground?: boolean;
  /** Required to be true before L4_FOREGROUND_VISION can be selected. */
  readonly explicitForegroundApproved?: boolean;
}

export interface CuaRouteDecision {
  readonly selectedTier: CuaRouteTier | null;
  readonly state: "selected" | "background_unavailable" | "rejected";
  readonly fallbackBlocked: boolean;
  /** All tiers execute through existing governed chains; L1-L3 never grant extra authority. */
  readonly governedExecutionRequired: true;
  readonly elevatesPrivilege: false;
  readonly reasonCode: CuaRouteReasonCode;
  readonly reason: string;
  readonly rejectedTiers: readonly CuaRouteRejection[];
}

export const CUA_ROUTE_TIER_ORDER: readonly CuaRouteTier[] = Object.freeze([
  "L1_STRUCTURED",
  "L2_BROWSER_CDP",
  "L3_BACKGROUND_UIA",
  "L4_FOREGROUND_VISION",
]);

function makeDecision(
  selectedTier: CuaRouteTier | null,
  state: CuaRouteDecision["state"],
  fallbackBlocked: boolean,
  reasonCode: CuaRouteReasonCode,
  reason: string,
  rejectedTiers: CuaRouteRejection[],
): CuaRouteDecision {
  return Object.freeze({
    selectedTier,
    state,
    fallbackBlocked,
    governedExecutionRequired: true as const,
    elevatesPrivilege: false as const,
    reasonCode,
    reason,
    rejectedTiers: Object.freeze(rejectedTiers.map((entry) => Object.freeze({ ...entry }))),
  });
}

function rejectReason(
  tier: CuaRouteTier,
  targetMatches: boolean,
  capable: boolean,
  authorized: boolean,
  targetLabel: string,
  tierLabel: string,
): CuaRouteRejection {
  if (!targetMatches) {
    return { tier, code: "target_mismatch", reason: `目标类型不匹配 ${targetLabel}` };
  }
  if (!capable) {
    return { tier, code: "capability_unavailable", reason: `${tierLabel} 能力不可用` };
  }
  return { tier, code: "authorization_missing", reason: `缺少既有 ${tierLabel} 授权` };
}

/**
 * Deterministic four-tier degradation route advisor.
 * Order: L1_STRUCTURED -> L2_BROWSER_CDP -> L3_BACKGROUND_UIA -> L4_FOREGROUND_VISION.
 *
 * Pure advisory function: reads only caller-supplied capabilities, target, and existing
 * authorizations. Never grants privileges, never triggers side effects, and never
 * auto-escalates from unavailable background control to foreground vision control.
 */
export function adviseCuaRoute(request: CuaRouteRequest): CuaRouteDecision {
  const rejectedTiers: CuaRouteRejection[] = [];

  if (request.intent === "shell_gui_simulation") {
    for (const tier of CUA_ROUTE_TIER_ORDER) {
      rejectedTiers.push({
        tier,
        code: "shell_gui_simulation_forbidden",
        reason: "禁止使用 Shell 模拟桌面 GUI 操作",
      });
    }
    return makeDecision(
      null,
      "rejected",
      true,
      "shell_gui_simulation_forbidden",
      "禁止使用 Shell 模拟桌面 GUI 操作，必须走受治理的原生或结构化执行链",
      rejectedTiers,
    );
  }

  const l1Target = request.target === "structured";
  const l1Cap = request.capabilities.structuredApi === true;
  const l1Auth = request.authorizations.structuredApi === true;
  if (l1Target && l1Cap && l1Auth) {
    return makeDecision(
      "L1_STRUCTURED",
      "selected",
      false,
      "selected_l1_structured",
      "优先使用受治理的结构化接口（API/CLI/LSP/MCP），不赋予更高权限",
      rejectedTiers,
    );
  }
  rejectedTiers.push(rejectReason("L1_STRUCTURED", l1Target, l1Cap, l1Auth, "structured", "API/CLI/LSP/MCP"));

  const l2Target = request.target === "builtin_browser";
  const l2Cap = request.capabilities.browserCdp === true;
  const l2Auth = request.authorizations.browserCdp === true;
  if (l2Target && l2Cap && l2Auth) {
    return makeDecision(
      "L2_BROWSER_CDP",
      "selected",
      false,
      "selected_l2_browser_cdp",
      "使用受治理的内置浏览器 CDP 通道，不赋予更高权限",
      rejectedTiers,
    );
  }
  rejectedTiers.push(rejectReason("L2_BROWSER_CDP", l2Target, l2Cap, l2Auth, "builtin_browser", "内置浏览器 CDP"));

  const l3Target = request.target === "desktop_window";
  const l3Cap = request.capabilities.backgroundUia === true;
  const l3Auth = request.authorizations.backgroundUia === true;
  if (l3Target && l3Cap && l3Auth) {
    return makeDecision(
      "L3_BACKGROUND_UIA",
      "selected",
      false,
      "selected_l3_background_uia",
      "使用受治理的后台 UIA 通道，不抢占焦点且不赋予更高权限",
      rejectedTiers,
    );
  }
  const l3Rejection = rejectReason("L3_BACKGROUND_UIA", l3Target, l3Cap, l3Auth, "desktop_window", "后台 UIA");
  rejectedTiers.push(l3Rejection);

  // Hard boundary: when background control is targeted or preferred, never auto-fallback to L4.
  if (request.target === "desktop_window" || request.preferBackground === true) {
    rejectedTiers.push({
      tier: "L4_FOREGROUND_VISION",
      code: "explicit_foreground_required",
      reason: "后台通道不可用时禁止自动切换至前台视觉兜底",
    });
    return makeDecision(
      null,
      "background_unavailable",
      true,
      "background_unavailable",
      l3Rejection.reason + "；已阻止自动切换前台视觉兜底（L4）",
      rejectedTiers,
    );
  }

  const l4Target = request.target === "desktop_screen";
  const l4Cap = request.capabilities.foregroundVision === true;
  const l4Auth = request.authorizations.foregroundVision === true;
  if (l4Target && l4Cap && l4Auth && request.explicitForegroundApproved === true) {
    return makeDecision(
      "L4_FOREGROUND_VISION",
      "selected",
      false,
      "selected_l4_foreground_vision",
      "仅在明确批准且前三层不可用时使用前台视觉兜底",
      rejectedTiers,
    );
  }
  if (l4Target && l4Cap && l4Auth && request.explicitForegroundApproved !== true) {
    rejectedTiers.push({
      tier: "L4_FOREGROUND_VISION",
      code: "explicit_foreground_required",
      reason: "前台视觉兜底需要显式批准",
    });
  } else {
    rejectedTiers.push(rejectReason("L4_FOREGROUND_VISION", l4Target, l4Cap, l4Auth, "desktop_screen", "前台视觉"));
  }

  return makeDecision(
    null,
    "rejected",
    true,
    "no_authorized_tier",
    "当前目标无满足能力与既有授权的受治理执行层",
    rejectedTiers,
  );
}
