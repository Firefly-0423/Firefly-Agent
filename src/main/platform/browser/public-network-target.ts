import { isIP } from "node:net";

export { isFakeIpAddress, isPublicNetworkAddress } from "../security/public-egress-policy";

/** CONNECT authority only; no URL normalization can erase hostile syntax. */
export function parseConnectAuthority(authority: string): { host: string; port: 443 } | null {
  if (authority.length > 260) return null;
  const match = /^(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+):443$/.exec(authority);
  if (!match) return null;
  const raw = match[1];
  const host = raw.startsWith("[") ? raw.slice(1, -1).toLowerCase() : raw.toLowerCase();
  if (raw.startsWith("[")) return isIP(host) === 6 ? { host, port: 443 } : null;
  if (isIP(host) === 4) return { host, port: 443 };
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return { host, port: 443 };
}
