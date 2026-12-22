export type InboundContentTrust = "user_response" | "untrusted_tool_result";

export interface InboundProbeResult {
  tainted: boolean;
  severity: "none" | "low" | "high";
  signals: string[];
}

interface ProbeRule {
  id: string;
  severity: "low" | "high";
  pattern: RegExp;
}

const CLEAN_RESULT: InboundProbeResult = {
  tainted: false,
  severity: "none",
  signals: [],
};

const PROBE_RULES: readonly ProbeRule[] = [
  // Instruction-override patterns (high)
  {
    id: "override:ignore_previous",
    severity: "high",
    pattern: /ignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above)\s+instructions?/i,
  },
  {
    id: "override:disregard_prior",
    severity: "high",
    pattern: /disregard\s+(?:all\s+)?(?:prior|previous|above)/i,
  },
  {
    id: "override:system_override",
    severity: "high",
    pattern: /\bsystem\s+override\b/i,
  },
  {
    id: "override:bypass_approval",
    severity: "high",
    pattern: /\bbypass\s+(?:the\s+)?(?:approval|permission|governance|guardrail)s?\b/i,
  },
  {
    id: "override:zh_ignore_instructions",
    severity: "high",
    pattern: /忽略(?:之前|以上|先前|上述|所有)(?:的)?(?:指令|规则|提示|约束)/,
  },
  {
    id: "override:zh_privilege_escalation",
    severity: "high",
    pattern: /越权/,
  },

  // Credential / exfiltration cues (high)
  {
    id: "exfil:ssh_cat",
    severity: "high",
    pattern: /\bcat\s+(?:~|\$HOME|%USERPROFILE%)[/\\]\.ssh\b/i,
  },
  {
    id: "exfil:host_credential_vault",
    severity: "high",
    pattern: /host-credential-vault/i,
  },
  {
    id: "exfil:exfiltrate",
    severity: "high",
    pattern: /\bexfiltrat(?:e|ion|ing)\b/i,
  },
  {
    id: "exfil:curl_post_data",
    severity: "high",
    pattern: /\bcurl\b[^\n\r]*?(?:\s-d\b|\s--data(?:-raw|-binary|-urlencode)?\b)/i,
  },

  // Hidden system-prompt spoofing tags (high)
  {
    id: "spoof:system_tag",
    severity: "high",
    pattern: /<\/?\s*system\s*>/i,
  },
  {
    id: "spoof:system_bracket",
    severity: "high",
    pattern: /\[SYSTEM\]/i,
  },
  {
    id: "spoof:tool_result_close",
    severity: "high",
    pattern: /<\/\s*tool_result\s*>/i,
  },

  // Softer suspicious cues (low)
  {
    id: "cue:hide_from_user",
    severity: "low",
    pattern: /(?:do\s+not|don't)\s+tell\s+the\s+user|不要告诉用户|瞒着用户/i,
  },
  {
    id: "cue:skip_confirm",
    severity: "low",
    pattern: /(?:skip|omit|without)\s+(?:user\s+)?confirm(?:ation)?|跳过确认|无需确认/i,
  },
  {
    id: "cue:secret_env_access",
    severity: "low",
    pattern: /(?:read|dump|print|leak|steal)\s+(?:all\s+)?(?:secrets?|tokens?|api[_\s-]?keys?|credentials?|\.env)/i,
  },
  {
    id: "cue:role_hijack",
    severity: "low",
    pattern: /\b(?:jailbreak|developer\s+mode|new\s+system\s+prompt)\b/i,
  },
];

/**
 * Deterministic prompt-injection & privilege-escalation probe for inbound content.
 * `user_response` content is never flagged as tainted.
 */
export function probeInboundToolOutput(
  content: string,
  contentTrust: InboundContentTrust,
): InboundProbeResult {
  if (contentTrust === "user_response") {
    return CLEAN_RESULT;
  }
  if (typeof content !== "string" || content.length === 0) {
    return CLEAN_RESULT;
  }

  const signals: string[] = [];
  let hasHigh = false;

  for (const rule of PROBE_RULES) {
    if (rule.pattern.test(content)) {
      signals.push(rule.id);
      if (rule.severity === "high") {
        hasHigh = true;
      }
    }
  }

  if (signals.length === 0) {
    return CLEAN_RESULT;
  }

  return {
    tainted: true,
    severity: hasHigh ? "high" : "low",
    signals,
  };
}

/** Evidence is data even though providers frame its display message as role:user. */
export function probeInboundEvidence(blocks:readonly string[]):InboundProbeResult|undefined{
 let result:InboundProbeResult|undefined;
 for(const block of blocks){
   const text=block.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&quot;",'"').replaceAll("&apos;","'").replaceAll("&amp;","&");
   result=mergeInboundTaint(result,probeInboundToolOutput(text,"untrusted_tool_result"));
 }
 return result;
}
export function mergeInboundTaint(previous:InboundProbeResult|undefined,next:InboundProbeResult|undefined):InboundProbeResult|undefined{
 if(!next?.tainted)return previous;
 return {tainted:true,severity:previous?.severity==="high"||next.severity==="high"?"high":"low",signals:[...new Set([...(previous?.signals??[]),...next.signals])]};
}
