import { isIP } from "node:net";
import { resolveOverHttps } from "../browser/browser-doh";
import { EgressPolicyDeniedError, type EgressDiagnosticStage } from "./egress-policy-denied-error";
import { isFakeIpAddress, isPublicNetworkAddress, type ResolvedAddress } from "./public-egress-policy";

export type DohResolver = (
  host: string,
  signal: AbortSignal,
) => Promise<readonly ResolvedAddress[]>;

export interface VerifyFakeIpOptions {
  enabled?: boolean;
  signal?: AbortSignal;
  resolveVerified?: DohResolver;
  deniedErrorCode?: string;
}

const DOH_TIMEOUT_MS = 10_000;
const DEFAULT_DENIED_CODE = "EGRESS_DESTINATION_DENIED";

let tunFakeIpCompatGetter: (() => boolean) | null = null;

export function isTunFakeIpCompatEnabled(): boolean {
  return Boolean(tunFakeIpCompatGetter?.());
}

export function setTunFakeIpCompatGetter(getter: () => boolean): void {
  tunFakeIpCompatGetter = getter;
}

export function resetTunFakeIpCompatGetter(): void {
  tunFakeIpCompatGetter = null;
}

/**
 * Verify a Fake-IP DNS result via DNS-over-HTTPS when explicit TUN Fake-IP
 * compatibility is enabled. Returns `[systemAnswers[0]]` as the dial target.
 */
export async function verifyFakeIpAnswersOverDoh(
  hostname: string,
  systemAnswers: readonly ResolvedAddress[],
  options?: VerifyFakeIpOptions,
): Promise<ResolvedAddress[]> {
  const deniedErrorCode = options?.deniedErrorCode ?? DEFAULT_DENIED_CODE;
  const enabled = options?.enabled ?? isTunFakeIpCompatEnabled();

  if (!systemAnswers.length) {
    throw new EgressPolicyDeniedError(deniedErrorCode, "dns-no-address");
  }
  if (!enabled || isIP(hostname) !== 0 || !systemAnswers.every((answer) => isFakeIpAddress(answer.address))) {
    const stage: EgressDiagnosticStage = systemAnswers.some((answer) => isFakeIpAddress(answer.address))
      ? "dns-fake-ip"
      : "dns-non-public";
    throw new EgressPolicyDeniedError(deniedErrorCode, stage);
  }

  options?.signal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(DOH_TIMEOUT_MS);
  const combinedSignal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const resolver = options?.resolveVerified ?? resolveOverHttps;
  const dohAnswers = await resolver(hostname, combinedSignal);
  options?.signal?.throwIfAborted();

  if (!dohAnswers.length) {
    throw new EgressPolicyDeniedError(deniedErrorCode, "dns-no-address");
  }
  if (dohAnswers.length > 64 || dohAnswers.some((answer) => isIP(answer.address) !== answer.family)) {
    throw new EgressPolicyDeniedError(deniedErrorCode, "dns-non-public");
  }
  for (const answer of dohAnswers) {
    if (!isPublicNetworkAddress(answer.address)) {
      const stage: EgressDiagnosticStage = isFakeIpAddress(answer.address) ? "dns-fake-ip" : "dns-non-public";
      throw new EgressPolicyDeniedError(deniedErrorCode, stage);
    }
  }

  return [systemAnswers[0]];
}
