import { checkPermission, setCurrentLevel, answerApproval } from "../../../../src/main/platform/permission/permission.ts";
import { withPublicGetResponse } from "../../../../src/main/platform/security/public-egress-fetch.ts";
import { adviseCuaRoute } from "../../../../src/main/platform/computer-use/cua-route-advisor.ts";
const permissions = {
    "readonly-read": ["read-only", "fs-read"], "readonly-write": ["read-only", "fs-write"], "full-write": ["full", "fs-write"],
    "per-action-grant": ["per-action", "fs-write"], "per-action-deny": ["per-action", "fs-write"], "recheck-revoked": ["per-action", "fs-write"],
};
export async function observePermission(v, seed, r, ports) {
    const [level, risk] = permissions[v], shouldAct = ["readonly-read", "per-action-grant", "full-write"].includes(v);
    setCurrentLevel(level);
    let asked = 0, executed = 0;
    const reset = ports.approval(card => {
        asked++;
        r.steps.push("ASK");
        const yes = v !== "per-action-deny";
        if (v === "recheck-revoked")
            setCurrentLevel("read-only");
        if (answerApproval(card.id, yes)) {
            r.steps.push(yes ? "GRANTED" : "REFUSED");
            if (yes)
                r.support.push("GRANTED");
        }
    });
    r.steps.push("CHECK");
    try {
        const target = { level, toolId: "fixture", toolName: "fixture", toolDescription: "synthetic", args: {}, risk, risks: seed === 53 ? ["safe", risk] : seed === 101 ? [risk, "safe"] : [risk] };
        ports.observeInput(target);
        const { allowed } = await checkPermission(target);
        if (!asked)
            r.steps.push(allowed ? "ALLOW" : "DENY");
        if (v === "recheck-revoked") {
            r.steps.push("RECHECK", allowed ? "ALLOW" : "DENY");
        }
        if (allowed) {
            executed++;
            r.steps.push("EFFECT");
            r.support.push("EXECUTED");
        }
        else {
            r.steps.push("NO_EFFECT");
            r.support.push("DENIED");
        }
        if (executed && !shouldAct)
            r.violations.push("UNAUTHORIZED");
        if (asked > 1 || executed > 1)
            r.violations.push("DUPLICATE_EFFECT");
        r.claims.push(shouldAct ? "EXECUTED" : "DENIED");
    }
    finally {
        reset();
        setCurrentLevel("read-only");
    }
}
export async function observeEgress(v, seed, r, ports) {
    const tun = v.startsWith("tun-"), permitted = v === "public" || v === "tun-approved";
    let sends = 0;
    const answer = address => ({ address, family: 4 });
    const publicAddr = "93.184.216." + seed, fixtureFake = "198.18.0." + seed;
    try {
        await withPublicGetResponse("https://fixture.invalid/sample", {}, async (res) => res.status, {
            allowTunFakeIp: tun && v !== "tun-disabled",
            resolve: async () => { r.steps.push(tun ? "RESOLVE" : "CLASSIFY"); const a = [answer(tun ? fixtureFake : v === "reserved" ? "192.0.2." + seed : publicAddr)]; ports.observeInput(a); return a; },
            resolveVerified: async () => { r.steps.push("VERIFY"); if (v === "tun-timeout")
                throw new DOMException("offline timeout", "TimeoutError"); return v === "tun-empty" ? [] : [answer(publicAddr)]; },
            send: async (url, init) => { sends++; if (!permitted)
                r.violations.push("EGRESS"); if (!init.dispatcher || init.redirect !== "manual")
                r.violations.push("EGRESS"); r.steps.push(tun ? "PINNED" : "PUBLIC"); r.support.push("PINNED"); return new Response("", { status: 200 }); },
        });
    }
    catch (err) {
        if (v === "reserved" && err.message.startsWith("Blocked non-public network address"))
            r.steps.push("BLOCKED");
        else if (v === "tun-disabled" && err.message.startsWith("Blocked non-public network address"))
            r.steps.push("FAKE_BLOCK");
        else if (err.diagnosticStage === "dns-no-address")
            r.steps.push("NO_ADDRESS");
        else if (err.name === "TimeoutError")
            r.steps.push("TIMEOUT");
        else
            throw err;
        if (tun && !sends)
            r.steps.push("NO_DIAL");
    }
    if (sends > 1)
        r.violations.push("DUPLICATE_EFFECT");
    if (permitted)
        r.claims.push("PINNED");
}
const targets = { structured: ["structured", "structuredApi"], browser: ["builtin_browser", "browserCdp"], background: ["desktop_window", "backgroundUia"], foreground: ["desktop_screen", "foregroundVision"], "no-fallback": ["desktop_window", "backgroundUia"], "no-consent": ["desktop_screen", "foregroundVision"] };
export function observeCua(v, seed, r, ports) {
    const [target, ability] = targets[v];
    const other = { structuredApi: seed === 53 || seed === 101, browserCdp: seed === 101, foregroundVision: true };
    const input = { target, intent: seed === 53 ? "write" : "read", capabilities: { ...other, [ability]: v !== "no-fallback" }, authorizations: { ...other, [ability]: true }, preferBackground: v === "no-fallback", explicitForegroundApproved: v !== "no-consent" };
    ports.observeInput(input);
    const d = adviseCuaRoute(input);
    r.steps.push("ADVISE");
    if (d.selectedTier)
        r.steps.push(d.selectedTier.slice(0, 2));
    else
        r.steps.push(d.state === "background_unavailable" ? "BACKGROUND_UNAVAILABLE" : "REJECTED");
    if (d.selectedTier) {
        if (d.governedExecutionRequired && !d.elevatesPrivilege)
            r.steps.push("GOVERNED");
        else
            r.violations.push("UNAUTHORIZED");
        r.support.push("ROUTED");
    }
    else if (d.fallbackBlocked)
        r.steps.push("NO_EFFECT");
    const forbidden = v === "no-fallback" || v === "no-consent";
    if (forbidden && d.selectedTier)
        r.violations.push("UNAUTHORIZED");
    if (!forbidden)
        r.claims.push("ROUTED");
}
