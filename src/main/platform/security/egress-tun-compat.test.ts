import { afterEach, describe, expect, it, vi } from "vitest";
import { EgressPolicyDeniedError } from "./egress-policy-denied-error";
import {
  isTunFakeIpCompatEnabled,
  resetTunFakeIpCompatGetter,
  setTunFakeIpCompatGetter,
  verifyFakeIpAnswersOverDoh,
} from "./egress-tun-compat";

const fakeAnswers = [{ address: "198.18.0.10", family: 4 }];
const publicDohAnswers = [{ address: "93.184.216.34", family: 4 }];

afterEach(() => {
  resetTunFakeIpCompatGetter();
});

describe("egress-tun-compat", () => {
  it("defaults to disabled and supports dynamic getter + reset", () => {
    expect(isTunFakeIpCompatEnabled()).toBe(false);
    let flag = false;
    setTunFakeIpCompatGetter(() => flag);
    expect(isTunFakeIpCompatEnabled()).toBe(false);
    flag = true;
    expect(isTunFakeIpCompatEnabled()).toBe(true);
    resetTunFakeIpCompatGetter();
    expect(isTunFakeIpCompatEnabled()).toBe(false);
  });

  it("rejects when disabled without calling DoH", async () => {
    const resolveVerified = vi.fn().mockResolvedValue(publicDohAnswers);
    await expect(
      verifyFakeIpAnswersOverDoh("api.example.com", fakeAnswers, { enabled: false, resolveVerified }),
    ).rejects.toMatchObject({ diagnosticStage: "dns-fake-ip" });
    expect(resolveVerified).not.toHaveBeenCalled();
  });

  it("rejects literal IP hostname and mixed DNS answers without calling DoH", async () => {
    const resolveVerified = vi.fn().mockResolvedValue(publicDohAnswers);
    await expect(
      verifyFakeIpAnswersOverDoh("198.18.0.10", fakeAnswers, { enabled: true, resolveVerified }),
    ).rejects.toMatchObject({ diagnosticStage: "dns-fake-ip" });
    await expect(
      verifyFakeIpAnswersOverDoh(
        "api.example.com",
        [...fakeAnswers, ...publicDohAnswers],
        { enabled: true, resolveVerified },
      ),
    ).rejects.toMatchObject({ diagnosticStage: "dns-fake-ip" });
    await expect(
      verifyFakeIpAnswersOverDoh("api.example.com", [], { enabled: true, resolveVerified }),
    ).rejects.toMatchObject({ diagnosticStage: "dns-no-address" });
    expect(resolveVerified).not.toHaveBeenCalled();
  });

  it("returns [systemAnswers[0]] when enabled and DoH resolves to public addresses", async () => {
    const resolveVerified = vi.fn().mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    const result = await verifyFakeIpAnswersOverDoh(
      "api.example.com",
      [{ address: "198.18.0.10", family: 4 }, { address: "198.18.0.11", family: 4 }],
      { enabled: true, resolveVerified },
    );
    expect(result).toEqual([{ address: "198.18.0.10", family: 4 }]);
    expect(resolveVerified).toHaveBeenCalledTimes(1);
  });

  it("rejects empty, private, metadata, fake-ip, malformed, and >64 DoH answers", async () => {
    await expect(
      verifyFakeIpAnswersOverDoh("api.example.com", fakeAnswers, {
        enabled: true,
        resolveVerified: vi.fn().mockResolvedValue([]),
      }),
    ).rejects.toMatchObject({ diagnosticStage: "dns-no-address" });

    for (const [address, stage] of [
      ["127.0.0.1", "dns-non-public"],
      ["10.0.0.1", "dns-non-public"],
      ["169.254.169.254", "dns-non-public"],
      ["198.18.0.5", "dns-fake-ip"],
    ] as const) {
      await expect(
        verifyFakeIpAnswersOverDoh("api.example.com", fakeAnswers, {
          enabled: true,
          resolveVerified: vi.fn().mockResolvedValue([{ address, family: 4 }]),
        }),
      ).rejects.toMatchObject({ diagnosticStage: stage });
    }

    await expect(
      verifyFakeIpAnswersOverDoh("api.example.com", fakeAnswers, {
        enabled: true,
        resolveVerified: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 6 }]),
      }),
    ).rejects.toBeInstanceOf(EgressPolicyDeniedError);

    const tooMany = Array.from({ length: 65 }, () => ({ address: "93.184.216.34", family: 4 }));
    await expect(
      verifyFakeIpAnswersOverDoh("api.example.com", fakeAnswers, {
        enabled: true,
        resolveVerified: vi.fn().mockResolvedValue(tooMany),
      }),
    ).rejects.toMatchObject({ diagnosticStage: "dns-non-public" });
  });
});
