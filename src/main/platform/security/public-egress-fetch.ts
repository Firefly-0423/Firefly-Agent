import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent } from "undici";
import { EgressPolicyDeniedError, type EgressDiagnosticStage } from "./egress-policy-denied-error";
import {
  isTunFakeIpCompatEnabled,
  verifyFakeIpAnswersOverDoh,
  type DohResolver,
} from "./egress-tun-compat";
import {
  assertLoopbackAddress,
  assertPublicAddress,
  assertPublicHostname,
  isExplicitLoopbackHost,
  isFakeIpAddress,
  normalizeHost,
  type AddressResolver,
  type ResolvedAddress,
} from "./public-egress-policy";

export type HostFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PinnedEgressDependencies {
  resolve?: AddressResolver;
  send?: HostFetch;
  allowTunFakeIp?: boolean | (() => boolean);
  resolveVerified?: DohResolver;
}

export interface PublicGetOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  maxRedirects?: number;
}

export interface PinnedNoRedirectOptions extends PinnedEgressDependencies {
  allowExplicitLoopback?: boolean;
  deniedErrorCode?: string;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_DENIED_ERROR_CODE = "EGRESS_DESTINATION_DENIED";

function resolveAllowTunFakeIp(option?: boolean | (() => boolean)): boolean {
  if (typeof option === "function") return Boolean(option());
  if (typeof option === "boolean") return option;
  return isTunFakeIpCompatEnabled();
}

async function defaultResolveAddresses(hostname: string): Promise<ResolvedAddress[]> {
  return lookup(hostname, { all: true });
}

async function resolveWithAbort(
  hostname: string,
  resolve: AddressResolver,
  signal?: AbortSignal,
): Promise<ResolvedAddress[]> {
  const family = isIP(hostname);
  if (family) return [{ address: hostname, family }];
  if (!signal) return resolve(hostname);
  signal.throwIfAborted();
  return new Promise<ResolvedAddress[]>((res, rej) => {
    const onAbort = () => rej(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    resolve(hostname)
      .then(res, rej)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function createPinnedAgent(
  addresses: ResolvedAddress[],
  agentOptions?: { keepAliveTimeout?: number; keepAliveMaxTimeout?: number },
): Agent {
  return new Agent({
    ...agentOptions,
    connect: {
      lookup: (_hostname, options, callback) => {
        // Both normal and auto-family lookup must return only the checked snapshot.
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    },
  });
}

/**
 * GET only. Each hop validates URL/hostname, resolves once, validates every answer,
 * then pins the connector to those answers while retaining the URL hostname for Host and TLS verification.
 */
export async function withPublicGetResponse<T>(
  input: string,
  init: PublicGetOptions,
  consume: (response: Response) => Promise<T>,
  deps?: PinnedEgressDependencies,
): Promise<T> {
  let url = new URL(input);
  const maxRedirects = init.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const resolve = deps?.resolve ?? defaultResolveAddresses;
  const send = deps?.send ?? fetch;

  for (let hop = 0; ; hop++) {
    init.signal?.throwIfAborted();
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
      throw new Error("Only HTTP(S) URLs without credentials are allowed");
    }
    const hostname = normalizeHost(url.hostname);
    assertPublicHostname(hostname);

    const addresses = await resolveWithAbort(hostname, resolve, init.signal);
    init.signal?.throwIfAborted();
    if (!addresses.length) throw new Error("DNS returned no addresses");
    const tunCompatEnabled = resolveAllowTunFakeIp(deps?.allowTunFakeIp);
    const allFakeIp = addresses.every((address) => isFakeIpAddress(address.address));
    let dialAddresses = addresses;
    if (tunCompatEnabled && isIP(hostname) === 0 && allFakeIp) {
      dialAddresses = await verifyFakeIpAnswersOverDoh(hostname, addresses, {
        enabled: true,
        signal: init.signal,
        resolveVerified: deps?.resolveVerified,
        deniedErrorCode: "Blocked non-public network address (DoH verification failed)",
      });
    } else {
      for (const { address } of addresses) {
        assertPublicAddress(address);
      }
    }

    const dispatcher = createPinnedAgent(dialAddresses);
    let response: Response | undefined;
    try {
      const options: RequestInit = {
        signal: init.signal,
        headers: init.headers,
        redirect: "manual",
        dispatcher: dispatcher as unknown as RequestInit["dispatcher"],
      };
      response = await send(url.href, options);
      const location = response.headers.get("location");
      if (REDIRECT_STATUSES.has(response.status) && location) {
        if (hop >= maxRedirects) throw new Error(`Too many redirects (maximum ${maxRedirects})`);
        url = new URL(location, url);
        continue;
      }
      return await consume(response);
    } finally {
      try {
        if (response?.body && !response.body.locked) await response.body.cancel();
      } finally {
        await dispatcher.destroy();
      }
    }
  }
}

/**
 * Single-hop pinned fetch for protocols like MCP (no redirects).
 * Never echoes internal IPs, hostnames, or credentials in policy denial errors.
 */
export function createPinnedNoRedirectFetch(
  options?: PinnedNoRedirectOptions,
  deps?: PinnedEgressDependencies,
): HostFetch {
  const allowExplicitLoopback = Boolean(options?.allowExplicitLoopback);
  const deniedErrorCode = options?.deniedErrorCode ?? DEFAULT_DENIED_ERROR_CODE;
  const resolve = deps?.resolve ?? options?.resolve ?? defaultResolveAddresses;
  const send = deps?.send ?? options?.send ?? fetch;
  const allowTunFakeIpOption = deps?.allowTunFakeIp ?? options?.allowTunFakeIp;
  const resolveVerified = deps?.resolveVerified ?? options?.resolveVerified;

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();

    let url: URL;
    try {
      if (input instanceof Request) {
        url = new URL(input.url);
      } else {
        url = input instanceof URL ? input : new URL(input);
      }
    } catch {
      throw new EgressPolicyDeniedError(deniedErrorCode, "url-policy");
    }

    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) {
      throw new EgressPolicyDeniedError(deniedErrorCode, "url-policy");
    }

    const hostname = normalizeHost(url.hostname);
    const useLoopback = allowExplicitLoopback && isExplicitLoopbackHost(hostname);
    try {
      if (!useLoopback) {
        assertPublicHostname(hostname);
      }
    } catch {
      throw new EgressPolicyDeniedError(deniedErrorCode, "host-policy");
    }

    const addresses = await resolveWithAbort(hostname, resolve, signal);
    signal?.throwIfAborted();

    const tunCompatEnabled = resolveAllowTunFakeIp(allowTunFakeIpOption);
    const allFakeIp = addresses.length > 0 && addresses.every((address) => isFakeIpAddress(address.address));
    let dialAddresses = addresses;
    if (!useLoopback && tunCompatEnabled && isIP(hostname) === 0 && allFakeIp) {
      dialAddresses = await verifyFakeIpAnswersOverDoh(hostname, addresses, {
        enabled: true,
        signal,
        resolveVerified,
        deniedErrorCode,
      });
    } else {
      let checkedPublicAddress: string | undefined;
      try {
        if (!addresses.length) {
          throw new EgressPolicyDeniedError(deniedErrorCode);
        }
        if (useLoopback) {
          for (const { address } of addresses) {
            assertLoopbackAddress(address);
          }
        } else {
          for (const { address } of addresses) {
            checkedPublicAddress = address;
            assertPublicAddress(address);
          }
        }
      } catch {
        // Describe the first rejected answer, not another address in the same lookup.
        let stage: EgressDiagnosticStage = "dns-non-public";
        if (!addresses.length) stage = "dns-no-address";
        else if (useLoopback) stage = "dns-not-loopback";
        else if (typeof checkedPublicAddress === "string" && isFakeIpAddress(checkedPublicAddress)) stage = "dns-fake-ip";
        throw new EgressPolicyDeniedError(deniedErrorCode, stage);
      }
    }

    // Keep-alive timeouts avoid cutting off SSE streams prematurely while releasing idle sockets naturally.
    const dispatcher = createPinnedAgent(dialAddresses, {
      keepAliveTimeout: 1000,
      keepAliveMaxTimeout: 1000,
    });

    const onAbort = () => {
      void dispatcher.close().catch(() => {});
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw signal.reason;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const requestInit: RequestInit = {
        ...init,
        redirect: "error",
        dispatcher: dispatcher as unknown as RequestInit["dispatcher"],
      };
      return await send(input instanceof Request ? input : url.href, requestInit);
    } catch (error) {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      await dispatcher.destroy().catch(() => {});
      throw error;
    }
  };
}
