import { BlockList, isIP } from "node:net";

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type AddressResolver = (hostname: string) => Promise<ResolvedAddress[]>;

// Union of IANA special-purpose ranges (public-network-target) and cloud metadata/reserved ranges (network-guard).
const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
}
// Azure platform virtual IP, also used for metadata/platform services.
blocked.addAddress("168.63.129.16", "ipv4");

for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["2620:4f:8000::", 48],
] as const) {
  blocked.addSubnet(address, prefix, "ipv6");
}

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

const fakeIp = new BlockList();
fakeIp.addSubnet("198.18.0.0", 15, "ipv4");

const loopbackV4 = new BlockList();
loopbackV4.addSubnet("127.0.0.0", 8, "ipv4");

const loopbackV6 = new BlockList();
loopbackV6.addAddress("::1", "ipv6");

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function isFakeIpAddress(address: string): boolean {
  return isIP(address) === 4 && fakeIp.check(address, "ipv4");
}

export function isPublicNetworkAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

export function isLoopbackAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const family = isIP(address);
  if (family === 4) return loopbackV4.check(address, "ipv4");
  return family === 6 && loopbackV6.check(address, "ipv6");
}

export function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

export function isExplicitLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function isBlockedPublicHostname(hostname: string): boolean {
  if (!hostname || hostname.includes("%") || CONTROL_CHAR_RE.test(hostname)) {
    return true;
  }
  const host = normalizeHost(hostname);
  if (!host) return true;
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local");
}

export function assertPublicHostname(hostname: string): void {
  if (isBlockedPublicHostname(hostname)) {
    throw new Error(`Blocked non-public hostname: ${hostname}`);
  }
}

export function assertPublicAddress(address: string): void {
  if (!isPublicNetworkAddress(address)) {
    throw new Error(`Blocked non-public network address: ${address}`);
  }
}

export function assertLoopbackAddress(address: string): void {
  if (!isLoopbackAddress(address)) {
    throw new Error(`Blocked non-loopback network address: ${address}`);
  }
}
