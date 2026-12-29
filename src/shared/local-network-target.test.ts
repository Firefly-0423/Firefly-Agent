import { describe, expect, it } from "vitest";
import { localAuthorityFromUrl, manualBrowserTarget, normalizeTypedAddress, resolveAddressInput, parseLocalAuthority, parseLocalBrowserUrl, sameLocalHost } from "./local-network-target";

describe("private-network browser targets", () => {
  it.each([
    ["http://localhost:5173/app", "localhost:5173"],
    ["http://localhost/", "localhost:80"],
    ["https://localhost/", "localhost:443"],
    ["http://127.0.0.1:3000", "127.0.0.1:3000"],
    ["http://[::1]:8080/x", "[::1]:8080"],
    ["http://10.1.2.3/", "10.1.2.3:80"],
    ["http://172.16.0.9:9000", "172.16.0.9:9000"],
    ["http://172.31.255.254:1", "172.31.255.254:1"],
    ["http://192.168.1.5:8080", "192.168.1.5:8080"],
    ["http://0x7f.1:8080/", "127.0.0.1:8080"], // the URL parser canonicalizes this spelling
  ])("accepts %s", (url, key) => {
    expect(parseLocalBrowserUrl(url)?.key).toBe(key);
    expect(manualBrowserTarget(url)).toMatchObject({ network: "local", key });
  });

  it.each([
    "http://169.254.169.254/latest/meta-data", // link-local metadata endpoint
    "http://100.64.0.1/", "http://0.0.0.0:80/", "http://224.0.0.1/", "http://255.255.255.255/",
    "http://172.15.0.1/", "http://172.32.0.1/", "http://192.169.0.1/", "http://11.0.0.1/",
    "http://localhost.evil.com/", "http://127.0.0.1.nip.io/", "http://foo.localhost/", "http://localhost./",
    "http://nas.local/", "http://intranet.corp/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[fe80::1]/",
    "http://user@localhost:3000/", "http://user:pw@192.168.1.5/", "http://localhost:0/", "http://localhost:65536/",
    "ftp://localhost/", "file:///C:/x", "javascript:alert(1)", "data:text/html,x", "ws://localhost:5173/", "",
  ])("rejects %s", url => {
    expect(parseLocalBrowserUrl(url)).toBeNull();
    expect(manualBrowserTarget(url)).toBeNull();
  });

  it("keeps public classification exactly as before", () => {
    expect(manualBrowserTarget("https://example.com/path")).toMatchObject({ network: "public", key: "example.com" });
    expect(manualBrowserTarget("https://example.com:443/")).toMatchObject({ network: "public", key: "example.com" });
    for (const url of ["http://example.com/", "https://example.com:8443/", "https://u:p@example.com/", "https://", "example.com"]) {
      expect(manualBrowserTarget(url)).toBeNull();
    }
  });

  it("canonicalizes grant keys and refuses anything else", () => {
    expect(parseLocalAuthority("localhost:5173")).toEqual({ host: "localhost", port: 5173 });
    expect(parseLocalAuthority("[::1]:80")).toEqual({ host: "[::1]", port: 80 });
    for (const value of ["localhost", "localhost:05173", "localhost:0", "localhost:70000", "LOCALHOST:80", "169.254.1.1:80", "192.168.01.1:80",
      "192.168.1.5:80/x", "evil.com:80", "http://localhost:80", 80, null, undefined, "x".repeat(100)]) expect(parseLocalAuthority(value)).toBeNull();
  });

  it("recognizes socket schemes for same-host dev-server traffic only", () => {
    expect(localAuthorityFromUrl(new URL("ws://localhost:5173/"))).toBe("localhost:5173");
    expect(localAuthorityFromUrl(new URL("wss://192.168.1.5/"))).toBe("192.168.1.5:443");
    expect(localAuthorityFromUrl(new URL("ws://example.com/"))).toBeNull();
    expect(sameLocalHost("localhost:5173", "localhost:3000")).toBe(true);
    expect(sameLocalHost("localhost:5173", "127.0.0.1:5173")).toBe(false);
    expect(sameLocalHost("localhost:5173", "example.com:80")).toBe(false);
  });

  it("turns address-bar text into a private authority, a bare public host, an explicit URL or a search", () => {
    expect(resolveAddressInput("localhost:5173")).toBe("http://localhost:5173");
    expect(resolveAddressInput("example.com")).toBe("https://example.com");
    expect(resolveAddressInput(" docs.example.org/a/b?c=d#e ")).toBe("https://docs.example.org/a/b?c=d#e");
    expect(resolveAddressInput("8.8.8.8")).toBe("https://8.8.8.8");
    expect(resolveAddressInput("192.168.1.5:3000")).toBe("http://192.168.1.5:3000");
    expect(resolveAddressInput("https://example.com/x")).toBe("https://example.com/x");
    expect(resolveAddressInput("example.com:8443")).toBe("https://example.com:8443"); // classified and refused later
    for (const refused of ["http://example.com/", "file:///C:/x", "javascript:alert(1)", "data:text/html,x", "ftp://example.com/", "ws://localhost:5173/"]) {
      expect(resolveAddressInput(refused)).toBe(refused);
      expect(manualBrowserTarget(refused)).toBeNull();
    }
    for (const words of ["hello world", "?? ??", "hello", "a&b=c d", "foo@bar.com", "流萤 +&/#?🍚"]) {
      expect(resolveAddressInput(words)).toBeNull();
      for (const [engine, host, key] of [
        ["google", "www.google.com", "q"], ["bing", "www.bing.com", "q"],
      ] as const) {
        const url = new URL(resolveAddressInput(words, engine)!);
        expect(url.protocol).toBe("https:");
        expect(url.hostname).toBe(host);
        expect([...url.searchParams]).toEqual([[key, words]]);
      }
    }
    expect(resolveAddressInput("")).toBe("");
  });

  it("uses one custom template placeholder in a query value and preserves fixed parameters", () => {
    const words = "流萤 &+/?#=🍚";
    const template = "https://search.example/path?fixed=a%26b&term=prefix:%s&fixed=2#keep";
    const url = new URL(resolveAddressInput(words, { engine: "custom", template })!);
    expect(url.origin).toBe("https://search.example");
    expect(url.pathname).toBe("/path");
    expect(url.hash).toBe("#keep");
    expect([...url.searchParams]).toEqual([["fixed", "a&b"], ["term", "prefix:" + words], ["fixed", "2"]]);
    expect(resolveAddressInput(words, { engine: "custom", template: "http://localhost:5173/s?q=%s" })).toContain("http://localhost:5173/s?");
    expect(resolveAddressInput("https://example.com", { engine: "custom", template })).toBe("https://example.com");
  });
  it("rejects unsafe, ambiguous, and retired search templates", () => {
    for (const template of [
      "file:///C:/s?q=%s", "http://example.com/s?q=%s", "javascript:alert(1)?q=%s",
      "https://person:secret@example.com/?q=%s", "https://example.com:8443/?q=%s",
      "https://example.com/?q=missing", "https://example.com/%s?q=value", "https://example.com/?%s=x",
      "https://example.com/#q=%s", "https://example.com/?q=%s&other=%s", "https://example.com/?q=%25s",
      "https://%s.example/?q=a", "https://example.com/?q=%s&encoded=%25s",
    ]) {
      expect(resolveAddressInput("do not send this", { engine: "custom", template })).toBeNull();
    }
    for (const retired of ["duckduckgo", "baidu"]) expect(resolveAddressInput("do not send this", retired as never)).toBeNull();
  });

  it("adds http:// only to scheme-less private-network input", () => {
    expect(normalizeTypedAddress("localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeTypedAddress("  192.168.1.5:3000/app ")).toBe("http://192.168.1.5:3000/app");
    expect(normalizeTypedAddress("[::1]:8080")).toBe("http://[::1]:8080");
    expect(normalizeTypedAddress("localhost")).toBe("http://localhost");
    expect(normalizeTypedAddress("https://localhost:5173")).toBe("https://localhost:5173");
    expect(normalizeTypedAddress("example.com")).toBe("example.com");
    expect(normalizeTypedAddress("localhost.evil.com")).toBe("localhost.evil.com");
    expect(normalizeTypedAddress("localhost@evil.com")).toBe("localhost@evil.com");
  });
});
