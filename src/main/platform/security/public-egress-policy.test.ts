import { describe, expect, it } from "vitest";
import {
  assertLoopbackAddress,
  assertPublicAddress,
  assertPublicHostname,
  isBlockedPublicHostname,
  isExplicitLoopbackHost,
  isFakeIpAddress,
  isLoopbackAddress,
  isPublicNetworkAddress,
  normalizeHost,
} from "./public-egress-policy";

describe("public-egress-policy", () => {
  describe("isPublicNetworkAddress", () => {
    it.each([
      "93.184.216.34",
      "8.8.8.8",
      "1.1.1.1",
      "2001:4860:4860::8888",
      "2606:4700:4700::1111",
    ])("accepts global unicast %s", (ip) => {
      expect(isPublicNetworkAddress(ip)).toBe(true);
      expect(() => assertPublicAddress(ip)).not.toThrow();
    });

    it.each([
      "",
      "example.com",
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "100.100.100.200",
      "127.0.0.1",
      "168.63.129.16",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fe80::1",
      "fe80::1%eth0",
      "fe80::1%1",
      "fc00::1",
      "fd00:ec2::254",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:93.184.216.34",
      "64:ff9b::808:808",
      "2001::1",
      "2001:db8::1",
      "2002:7f00:1::",
      "3fff::1",
      "2620:4f:8000::1",
    ])("rejects non-public or ambiguous address %s", (ip) => {
      expect(isPublicNetworkAddress(ip)).toBe(false);
      expect(() => assertPublicAddress(ip)).toThrow("non-public");
    });
  });

  describe("isFakeIpAddress", () => {
    it.each(["198.18.0.1", "198.18.128.1", "198.19.255.254"])("detects Fake-IP %s", (ip) => {
      expect(isFakeIpAddress(ip)).toBe(true);
    });

    it.each(["198.17.255.255", "198.20.0.0", "8.8.8.8", "2001:4860:4860::8888", ""])(
      "returns false for non-Fake-IP %s",
      (ip) => {
        expect(isFakeIpAddress(ip)).toBe(false);
      },
    );
  });

  describe("isLoopbackAddress", () => {
    it.each(["127.0.0.1", "127.0.0.2", "127.255.255.254", "::1"])("accepts loopback %s", (ip) => {
      expect(isLoopbackAddress(ip)).toBe(true);
      expect(() => assertLoopbackAddress(ip)).not.toThrow();
    });

    it.each(["::ffff:127.0.0.1", "::1%lo0", "127.0.0.1%lo0", "10.0.0.1", "93.184.216.34", "::", ""])(
      "rejects non-loopback or zone-id address %s",
      (ip) => {
        expect(isLoopbackAddress(ip)).toBe(false);
        expect(() => assertLoopbackAddress(ip)).toThrow("non-loopback");
      },
    );
  });

  describe("hostname helpers", () => {
    it("normalizes brackets, case, and a single trailing dot", () => {
      expect(normalizeHost("[2606:4700:4700::1111]")).toBe("2606:4700:4700::1111");
      expect(normalizeHost("API.Example.COM.")).toBe("api.example.com");
      expect(normalizeHost("example.com..")).toBe("example.com.");
    });

    it("matches only explicit loopback hosts", () => {
      expect(isExplicitLoopbackHost("127.0.0.1")).toBe(true);
      expect(isExplicitLoopbackHost("::1")).toBe(true);
      expect(isExplicitLoopbackHost("[::1]")).toBe(true);
      expect(isExplicitLoopbackHost("localhost")).toBe(true);
      expect(isExplicitLoopbackHost("LOCALHOST.")).toBe(true);

      expect(isExplicitLoopbackHost("foo.localhost")).toBe(false);
      expect(isExplicitLoopbackHost("127.0.0.2")).toBe(false);
      expect(isExplicitLoopbackHost("example.com")).toBe(false);
    });

    it.each(["", ".", "[]", "localhost", "LOCALHOST.", "sub.localhost", "printer.local", "nas.local.", "bad\nhost", "bad\x00host", "fe80::1%1"])(
      "blocks non-public hostname %j",
      (hostname) => {
        expect(isBlockedPublicHostname(hostname)).toBe(true);
        expect(() => assertPublicHostname(hostname)).toThrow("non-public hostname");
      },
    );

    it.each(["example.com", "8.8.8.8", "[2606:4700:4700::1111]"])("allows public hostname %s", (hostname) => {
      expect(isBlockedPublicHostname(hostname)).toBe(false);
      expect(() => assertPublicHostname(hostname)).not.toThrow();
    });
  });
});
