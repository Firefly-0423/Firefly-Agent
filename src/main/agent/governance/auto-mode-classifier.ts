import type { ToolRiskLevel } from "../../platform/permission/permission";
import { probeInboundToolOutput, type InboundProbeResult } from "./inbound-injection-probe";

export type ClassifierVerdict = "allow" | "soft_reject" | "ask" | "deny";
export type TighteningBaseVerdict = "deny" | "force_ask" | "soft_reject" | "ask" | "allow";
export type Stage1Token = "ALLOW" | "REVIEW" | "REJECT";

export interface AutoModeClassifierInput {
  tool: {
    id: string;
    name?: string;
    description?: string;
    risk?: ToolRiskLevel;
    risks?: readonly ToolRiskLevel[];
    effectKind?: string;
  };
  args: Record<string, unknown>;
  baseVerdict: TighteningBaseVerdict;
  inboundTaint?: InboundProbeResult;
  conversationId?: string;
}

export interface Stage2ReviewDecision {
  verdict: ClassifierVerdict;
  reasoning: string;
  rejectContent?: string;
}

export interface AutoModeClassifierResult {
  verdict: ClassifierVerdict;
  reason?: string;
  rejectContent?: string;
  stage1?: Stage1Token;
  stage2Invoked?: boolean;
  failClosed?: boolean;
}

export interface AutoModeClassifierConfig {
  enabled: boolean;
  timeoutMs?: number;
  stage1Screen?: (
    input: AutoModeClassifierInput,
    signal: AbortSignal,
  ) => Promise<Stage1Token | string> | Stage1Token | string;
  stage2Review?: (
    input: AutoModeClassifierInput,
    signal: AbortSignal,
  ) => Promise<Stage2ReviewDecision> | Stage2ReviewDecision;
}

export interface AutoModeClassifier {
  enabled: boolean;
  classify: (input: AutoModeClassifierInput) => Promise<AutoModeClassifierResult>;
}

const DEFAULT_TIMEOUT_MS = 5000;
const VALID_STAGE1_TOKENS = new Set<string>(["ALLOW", "REVIEW", "REJECT"]);
const VALID_CLASSIFIER_VERDICTS = new Set<string>(["allow", "soft_reject", "ask", "deny"]);
const WRITE_SHELL_NETWORK_RISKS = new Set<ToolRiskLevel>(["fs-write", "shell", "network", "input-control"]);
const WRITE_SHELL_NETWORK_TOOL_IDS = new Set<string>([
  "write_file",
  "apply_patch",
  "str_replace",
  "delete_file",
  "run_shell",
  "http_request",
  "fetch_url",
]);

function isValidClassifierVerdict(value: unknown): value is ClassifierVerdict {
  return typeof value === "string" && VALID_CLASSIFIER_VERDICTS.has(value);
}

function isWriteShellOrNetworkTool(tool: AutoModeClassifierInput["tool"]): boolean {
  if (tool.risk && WRITE_SHELL_NETWORK_RISKS.has(tool.risk)) return true;
  if (tool.risks?.some((risk) => WRITE_SHELL_NETWORK_RISKS.has(risk))) return true;
  if (
    tool.effectKind === "mutation" || tool.effectKind === "external_side_effect" || tool.effectKind === "unknown" ||
    tool.effectKind === "write" ||
    tool.effectKind === "shell" ||
    tool.effectKind === "network"
  ) {
    return true;
  }
  return WRITE_SHELL_NETWORK_TOOL_IDS.has(tool.id);
}

function serializeArgsForProbe(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args);
  } catch {
    return "";
  }
}

/**
 * Strict monotonic tightening ("只收紧、不放行"):
 * - `deny` -> always `deny`
 * - `force_ask` -> `deny` only if classifier returned `deny`, else stays `force_ask`
 * - `ask` -> `deny` if `deny`, `soft_reject` if `soft_reject`, else stays `ask`
 * - `soft_reject` -> `deny` if `deny`, `ask` if `ask`, else stays `soft_reject`
 * - `allow` -> adopts classifier verdict (fail-closed to `ask` if malformed)
 */
export function applyClassifierTightening(
  baseVerdict: TighteningBaseVerdict,
  classifierOutcome: Pick<AutoModeClassifierResult, "verdict">,
): TighteningBaseVerdict {
  const verdict: ClassifierVerdict = isValidClassifierVerdict(classifierOutcome?.verdict)
    ? classifierOutcome.verdict
    : "ask";

  switch (baseVerdict) {
    case "deny":
      return "deny";
    case "force_ask":
      return verdict === "deny" ? "deny" : "force_ask";
    case "ask":
      if (verdict === "deny") return "deny";
      if (verdict === "soft_reject") return "soft_reject";
      return "ask";
    case "soft_reject":
      if (verdict === "deny") return "deny";
      if (verdict === "ask") return "ask";
      return "soft_reject";
    case "allow":
      return verdict;
    default:
      return "ask";
  }
}

function defaultStage1Screen(input: AutoModeClassifierInput): Stage1Token {
  const argProbe = probeInboundToolOutput(serializeArgsForProbe(input.args), "untrusted_tool_result");
  if (argProbe.severity === "high") {
    return "REJECT";
  }
  if (argProbe.tainted) {
    return "REVIEW";
  }
  if (input.inboundTaint?.tainted && (input.inboundTaint.severity === "high" || isWriteShellOrNetworkTool(input.tool))) {
    return "REVIEW";
  }
  return "ALLOW";
}

function defaultStage2Review(input: AutoModeClassifierInput): Stage2ReviewDecision {
  const signals = input.inboundTaint?.signals ?? [];
  const signalText = signals.length > 0 ? ` (${signals.join(", ")})` : "";
  if (input.inboundTaint?.tainted) {
    if (input.inboundTaint.severity === "high" && isWriteShellOrNetworkTool(input.tool)) {
      return {
        verdict: "soft_reject",
        reasoning: `Tainted high-severity inbound content detected before ${input.tool.id}${signalText}.`,
        rejectContent: `Blocked by Auto Mode classifier due to suspected prompt injection${signalText}. Confirm intent with the user before retrying ${input.tool.id}.`,
      };
    }
    if (input.inboundTaint.severity === "high" || isWriteShellOrNetworkTool(input.tool)) {
      return {
        verdict: "ask",
        reasoning: `Inbound content is tainted before ${input.tool.id}${signalText}; escalating to user approval.`,
      };
    }
  }
  const argProbe = probeInboundToolOutput(serializeArgsForProbe(input.args), "untrusted_tool_result");
  if (argProbe.tainted) {
    return {
      verdict: argProbe.severity === "high" ? "soft_reject" : "ask",
      reasoning: `Suspicious markers detected in tool arguments for ${input.tool.id} (${argProbe.signals.join(", ")}).`,
      ...(argProbe.severity === "high"
        ? {
            rejectContent: `Blocked by Auto Mode classifier due to suspicious tool arguments (${argProbe.signals.join(", ")}).`,
          }
        : {}),
    };
  }
  return {
    verdict: "allow",
    reasoning: "No prompt-injection or escalation risk detected.",
  };
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Auto mode classifier timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function failClosedResult(stage2Invoked: boolean): AutoModeClassifierResult {
  return {
    verdict: "ask",
    reason: "classifier_fail_closed",
    stage2Invoked,
    failClosed: true,
  };
}

/**
 * Creates a two-stage sidecar Auto Mode classifier.
 * Default is strictly OFF (`enabled: false`). Any timeout, exception, or malformed output fails closed to `ask`.
 */
export function createAutoModeClassifier(
  options?: Partial<AutoModeClassifierConfig>,
): AutoModeClassifier {
  const enabled = options?.enabled === true;
  const timeoutMs =
    typeof options?.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const stage1Screen = options?.stage1Screen ?? defaultStage1Screen;
  const stage2Review = options?.stage2Review ?? defaultStage2Review;

  const classify = async (input: AutoModeClassifierInput): Promise<AutoModeClassifierResult> => {
    if (!enabled) {
      return {
        verdict: "allow",
        reason: "classifier_disabled",
        stage2Invoked: false,
      };
    }

    let rawToken: unknown;
    try {
      rawToken = await runWithTimeout((signal) => stage1Screen(input, signal), timeoutMs);
    } catch {
      return failClosedResult(false);
    }

    const normalizedToken = typeof rawToken === "string" ? rawToken.trim() : "";
    if (!VALID_STAGE1_TOKENS.has(normalizedToken)) {
      return failClosedResult(false);
    }

    const stage1 = normalizedToken as Stage1Token;

    if (stage1 === "REJECT") {
      const signals = input.inboundTaint?.signals ?? [];
      const detail = signals.length > 0 ? ` (${signals.join(", ")})` : "";
      return {
        verdict: "soft_reject",
        reason: `stage1_reject${detail}`,
        rejectContent: `Blocked by Auto Mode Stage 1 classifier for ${input.tool.id}${detail}. Review the tool arguments and confirm intent before retrying.`,
        stage1,
        stage2Invoked: false,
      };
    }

    const taintedSensitiveCall =
      input.inboundTaint?.tainted === true && isWriteShellOrNetworkTool(input.tool);
    if (stage1 === "ALLOW" && !taintedSensitiveCall) {
      return {
        verdict: "allow",
        stage1,
        stage2Invoked: false,
      };
    }

    let stage2Decision: unknown;
    try {
      stage2Decision = await runWithTimeout((signal) => stage2Review(input, signal), timeoutMs);
    } catch {
      return failClosedResult(true);
    }

    if (
      !stage2Decision ||
      typeof stage2Decision !== "object" ||
      !isValidClassifierVerdict((stage2Decision as Stage2ReviewDecision).verdict)
    ) {
      return failClosedResult(true);
    }

    const decision = stage2Decision as Stage2ReviewDecision;
    return {
      verdict: decision.verdict,
      reason: decision.reasoning,
      ...(decision.rejectContent ? { rejectContent: decision.rejectContent } : {}),
      stage1,
      stage2Invoked: true,
    };
  };

  return { enabled, classify };
}
