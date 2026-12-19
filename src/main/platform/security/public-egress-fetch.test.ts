import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinnedNoRedirectFetch, withPublicGetResponse } from "./public-egress-fetch";
import { resetTunFakeIpCompatGetter, setTunFakeIpCompatGetter } from "./egress-tun-compat";

const transport = vi.hoisted(() => ({
  options: [] as Array<{
    keepAliveTimeout?: number;
    keepAliveMaxTimeout?: number;
    connect: { lookup: Function };
  }>,
  close: vi.fn().mockResolvedValue(undefined),
  destroy: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("undici", () => ({
  Agent: class {
    constructor(options: (typeof transport.options)[number]) {
      transport.options.push(options);
    }
    close() {
      return transport.close();
    }
    destroy() {
      return transport.destroy();
    }
  },
}));

const publicAnswer = [{ address: "93.184.216.34", family: 4 }];

beforeEach(() => {
  transport.options.length = 0;
  transport.close.mockClear();
  transport.destroy.mockClear();
});

afterEach(() => {
  resetTunFakeIpCompatGetter();
});

describe("withPublicGetResponse", () => {
  it("blocks local/localhost hostnames and non-public IPs with zero send calls", async () => {
    const resolve = vi.fn().mockResolvedValue(publicAnswer);
    const send = vi.fn();

    for (const url of [
      "http://localhost/secret",
      "http://sub.localhost/secret",
      "http://printer.local/secret",
      "http://168.63.129.16/metadata",
      "http://198.18.0.1/fakeip",
      "http://192.88.99.1/",
      "https://[2620:4f:8000::1]/",
      "ftp://example.com/file",
      "https://user:pass@example.com/",
    ]) {
      await expect(
        withPublicGetResponse(url, { signal: new AbortController().signal }, (r) => r.text(), { resolve, send }),
      ).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects mixed public and private DNS answers before dialing", async () => {
    const resolve = vi.fn().mockResolvedValue([...publicAnswer, { address: "10.0.0.1", family: 4 }]);
    const send = vi.fn();
    await expect(
      withPublicGetResponse("https://docs.example/page", {}, (r) => r.text(), { resolve, send }),
    ).rejects.toThrow("non-public");
    expect(send).not.toHaveBeenCalled();
  });

  it("pins DNS snapshot and follows redirects up to maxRedirects while revalidating", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(publicAnswer)
      .mockResolvedValueOnce([{ address: "192.168.1.1", family: 4 }]);
    const cancel = vi.fn();
    const send = vi.fn().mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel }), {
        status: 302,
        headers: { location: "/internal" },
      }),
    );

    await expect(
      withPublicGetResponse("https://docs.example/start", {}, (r) => r.text(), { resolve, send }),
    ).rejects.toThrow("non-public");
    expect(send).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledOnce();
    expect(transport.destroy).toHaveBeenCalledOnce();
  });

  it("respects custom maxRedirects", async () => {
    const resolve = vi.fn().mockResolvedValue(publicAnswer);
    const send = vi.fn().mockImplementation(async () => new Response(null, { status: 307, headers: { location: "/next" } }));

    await expect(
      withPublicGetResponse("https://docs.example/start", { maxRedirects: 2 }, (r) => r.text(), { resolve, send }),
    ).rejects.toThrow("Too many redirects (maximum 2)");
    expect(send).toHaveBeenCalledTimes(3);
    expect(transport.destroy).toHaveBeenCalledTimes(3);
  });

  it("cancels pending DNS resolution on AbortSignal", async () => {
    const resolve = vi.fn().mockImplementation(() => new Promise(() => {}));
    const send = vi.fn();
    const controller = new AbortController();
    const promise = withPublicGetResponse(
      "https://docs.example/page",
      { signal: controller.signal },
      (r) => r.text(),
      { resolve, send },
    );
    controller.abort(new Error("aborted"));
    await expect(promise).rejects.toThrow("aborted");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("createPinnedNoRedirectFetch", () => {
  it("rejects non-public destinations with deniedErrorCode and never leaks IP, hostname, or credentials", async () => {
    const resolve = vi.fn().mockResolvedValue([{ address: "168.63.129.16", family: 4 }]);
    const send = vi.fn();
    const pinnedFetch = createPinnedNoRedirectFetch({ resolve, send });

    for (const badUrl of [
      "https://secret-internal.corp/mcp",
      "https://user:supersecret@docs.example/mcp",
      "https://docs.example/mcp#fragment",
      "ftp://docs.example/mcp",
      "http://localhost/mcp",
      "http://printer.local/mcp",
      "not a url",
    ]) {
      let caught: Error | undefined;
      try {
        await pinnedFetch(badUrl);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught?.message).toBe("EGRESS_DESTINATION_DENIED");
      expect(caught?.message).not.toContain("168.63.129.16");
      expect(caught?.message).not.toContain("secret-internal");
      expect(caught?.message).not.toContain("supersecret");
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("supports custom deniedErrorCode and rejects mixed public+private DNS", async () => {
    const resolve = vi.fn().mockResolvedValue([...publicAnswer, { address: "198.18.0.5", family: 4 }]);
    const send = vi.fn();
    const pinnedFetch = createPinnedNoRedirectFetch({ deniedErrorCode: "CUSTOM_DENIED", resolve, send });

    await expect(pinnedFetch("https://docs.example/mcp")).rejects.toThrow("CUSTOM_DENIED");
    expect(send).not.toHaveBeenCalled();
  });

  it("allows explicit loopback only when allowExplicitLoopback is true and DNS resolves strictly to loopback", async () => {
    const resolve = vi.fn().mockResolvedValue([{ address: "::1", family: 6 }]);
    const send = vi.fn().mockImplementation(async () => new Response("ok"));
    const pinnedFetch = createPinnedNoRedirectFetch({ allowExplicitLoopback: true, resolve, send });

    const res = await pinnedFetch("http://localhost:3000/mcp");
    expect(await res.text()).toBe("ok");
    expect(send).toHaveBeenCalledWith(
      "http://localhost:3000/mcp",
      expect.objectContaining({ redirect: "error", dispatcher: expect.anything() }),
    );
    expect(transport.options[0].keepAliveTimeout).toBe(1000);
    expect(transport.options[0].keepAliveMaxTimeout).toBe(1000);
    // Must not destroy dispatcher on success (SSE stream stays alive).
    expect(transport.destroy).not.toHaveBeenCalled();
  });

  it("rejects ::ffff:127.0.0.1 and foo.localhost even when allowExplicitLoopback is true", async () => {
    const resolve = vi.fn().mockResolvedValue([{ address: "::ffff:127.0.0.1", family: 6 }]);
    const send = vi.fn();
    const pinnedFetch = createPinnedNoRedirectFetch({ allowExplicitLoopback: true, resolve, send });

    await expect(pinnedFetch("http://localhost:3000/mcp")).rejects.toThrow("EGRESS_DESTINATION_DENIED");
    await expect(pinnedFetch("http://foo.localhost:3000/mcp")).rejects.toThrow("EGRESS_DESTINATION_DENIED");
    await expect(pinnedFetch("http://127.0.0.2:3000/mcp")).rejects.toThrow("EGRESS_DESTINATION_DENIED");
    expect(send).not.toHaveBeenCalled();
  });

  it("forces redirect: error and destroys dispatcher if send throws (e.g. on 302)", async () => {
    const resolve = vi.fn().mockResolvedValue(publicAnswer);
    const send = vi.fn().mockRejectedValue(new TypeError("unexpected redirect"));
    const pinnedFetch = createPinnedNoRedirectFetch({ resolve, send });

    await expect(pinnedFetch("https://docs.example/mcp")).rejects.toThrow("unexpected redirect");
    expect(send).toHaveBeenCalledWith(
      "https://docs.example/mcp",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(transport.destroy).toHaveBeenCalledOnce();
  });

  it("closes dispatcher when signal aborts", async () => {
    const resolve = vi.fn().mockResolvedValue(publicAnswer);
    const send = vi.fn().mockResolvedValue(new Response("stream"));
    const pinnedFetch = createPinnedNoRedirectFetch({ resolve, send });
    const controller = new AbortController();

    await pinnedFetch("https://docs.example/mcp", { signal: controller.signal });
    controller.abort();
    expect(transport.close).toHaveBeenCalledOnce();
  });
});

describe("TUN Fake-IP compatibility", () => {
  const fakeIpAnswer = [{ address: "198.18.0.10", family: 4 }];

  it("rejects Fake-IP when disabled without calling DoH", async () => {
    const resolve = vi.fn().mockResolvedValue(fakeIpAnswer);
    const resolveVerified = vi.fn().mockResolvedValue(publicAnswer);
    const send = vi.fn();

    await expect(
      withPublicGetResponse("https://docs.example/page", {}, (r) => r.text(), { resolve, resolveVerified, send }),
    ).rejects.toThrow("non-public");

    const pinnedFetch = createPinnedNoRedirectFetch({ resolve, resolveVerified, send });
    await expect(pinnedFetch("https://docs.example/mcp")).rejects.toMatchObject({ diagnosticStage: "dns-fake-ip" });

    expect(resolveVerified).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("passes and dials Fake-IP when enabled and DoH returns public address", async () => {
    setTunFakeIpCompatGetter(() => true);
    const resolve = vi.fn().mockResolvedValue(fakeIpAnswer);
    const resolveVerified = vi.fn().mockResolvedValue(publicAnswer);
    const send = vi.fn().mockImplementation(async () => new Response("ok"));

    const text = await withPublicGetResponse("https://docs.example/page", {}, (r) => r.text(), {
      resolve,
      resolveVerified,
      send,
    });
    expect(text).toBe("ok");

    const pinnedFetch = createPinnedNoRedirectFetch({ resolve, resolveVerified, send });
    const res = await pinnedFetch("https://docs.example/mcp");
    expect(await res.text()).toBe("ok");

    expect(send).toHaveBeenCalledTimes(2);
    for (const opts of transport.options) {
      const cb = vi.fn();
      opts.connect.lookup("docs.example", { all: false }, cb);
      expect(cb).toHaveBeenCalledWith(null, "198.18.0.10", 4);
    }
  });

  it("rejects literal Fake-IP and mixed DNS without calling DoH", async () => {
    const resolve = vi.fn().mockResolvedValue([...fakeIpAnswer, ...publicAnswer]);
    const resolveVerified = vi.fn().mockResolvedValue(publicAnswer);
    const send = vi.fn();
    const pinnedFetch = createPinnedNoRedirectFetch({ allowTunFakeIp: true, resolve, resolveVerified, send });

    await expect(pinnedFetch("https://198.18.0.1/mcp")).rejects.toMatchObject({ diagnosticStage: "dns-fake-ip" });
    await expect(pinnedFetch("https://docs.example/mcp")).rejects.toMatchObject({ diagnosticStage: "dns-fake-ip" });
    await expect(
      withPublicGetResponse("https://198.18.0.1/page", {}, (r) => r.text(), {
        allowTunFakeIp: true,
        resolve,
        resolveVerified,
        send,
      }),
    ).rejects.toThrow("non-public");
    expect(resolveVerified).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects DoH private, metadata, fake-ip, empty, and error with 0 sends", async () => {
    const resolve = vi.fn().mockResolvedValue(fakeIpAnswer);
    const send = vi.fn();

    for (const badDoh of [
      [{ address: "10.0.0.1", family: 4 }],
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "198.18.0.99", family: 4 }],
      [],
    ]) {
      const pinnedFetch = createPinnedNoRedirectFetch({
        allowTunFakeIp: true,
        resolve,
        resolveVerified: vi.fn().mockResolvedValue(badDoh),
        send,
      });
      await expect(pinnedFetch("https://docs.example/mcp")).rejects.toThrow("EGRESS_DESTINATION_DENIED");
    }

    const erroredFetch = createPinnedNoRedirectFetch({
      allowTunFakeIp: true,
      resolve,
      resolveVerified: vi.fn().mockRejectedValue(new Error("EDOH")),
      send,
    });
    await expect(erroredFetch("https://docs.example/mcp")).rejects.toThrow("EDOH");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects 302 redirects to private, literal Fake-IP, or DoH-private with 0 sends to redirect target", async () => {
    for (const [location, hop2Resolve, hop2Doh] of [
      ["https://internal.example/next", [{ address: "192.168.1.10", family: 4 }], publicAnswer],
      ["https://198.18.0.2/next", fakeIpAnswer, publicAnswer],
      ["https://fake2.example/next", fakeIpAnswer, [{ address: "127.0.0.1", family: 4 }]],
    ] as const) {
      const resolve = vi.fn().mockResolvedValueOnce(fakeIpAnswer).mockResolvedValueOnce(hop2Resolve);
      const resolveVerified = vi.fn().mockResolvedValueOnce(publicAnswer).mockResolvedValueOnce(hop2Doh);
      const send = vi.fn().mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location } }),
      );
      await expect(
        withPublicGetResponse("https://docs.example/start", {}, (r) => r.text(), {
          allowTunFakeIp: true,
          resolve,
          resolveVerified,
          send,
        }),
      ).rejects.toThrow("non-public");
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
});
