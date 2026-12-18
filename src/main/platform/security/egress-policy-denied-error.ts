const EGRESS_DIAGNOSTIC_STAGES = [
  "policy-other", "url-policy", "host-policy", "endpoint-policy", "https-required",
  "dns-no-address", "dns-fake-ip", "dns-non-public", "dns-not-loopback",
] as const;
export type EgressDiagnosticStage = typeof EGRESS_DIAGNOSTIC_STAGES[number];

const knownStages = new Set<string>(EGRESS_DIAGNOSTIC_STAGES);

/** Main-owned diagnostic; the non-enumerable getter keeps the serialized error shape unchanged. */
export class EgressPolicyDeniedError extends Error {
  readonly #diagnosticStage: EgressDiagnosticStage;

  constructor(message: string, diagnosticStage: EgressDiagnosticStage = "policy-other") {
    super(message);
    this.#diagnosticStage = knownStages.has(diagnosticStage) ? diagnosticStage : "policy-other";
  }

  get diagnosticStage(): EgressDiagnosticStage {
    return this.#diagnosticStage;
  }
}
