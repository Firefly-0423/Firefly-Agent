import { selectBudget } from "../../../../src/main/memory/core/token-budget.ts";
const identity = { providerId: "fixture", model: "offline", transport: "synthetic", framingVersion: "1" };
const unit = (id, text) => ({ id, kind: "recent", messages: [{ role: "user", text }] });
const prepare = units => ({ ...identity, inputTypes: ["text"], body: { messages: units.flatMap(u => u.messages) } });
export async function observeContext(variant, seed, r, ports) {
    const units = [unit("old", "A".repeat(196000 + seed)), unit("new", "B".repeat(196000 - seed))];
    // An exact synthetic counter (UTF-16 code units of the complete prepared body), not real vendor tokens.
    const counter = { capability: { ...identity, inputTypes: ["text"], mode: "exact" }, count: async (req) => JSON.stringify(req.body).length };
    const budget = { maxContextTokens: 400000, maxSTokens: 399000, reservedOutputTokens: 3000, safetyMarginTokens: 1000, minRecentCompleteTurns: 1 };
    if (variant !== "fits" && variant !== "cancel")
        units[0] = unit("old", "A".repeat(210000 + seed));
    if (variant === "protected")
        budget.minRecentCompleteTurns = 2;
    if (variant === "paired" || variant === "orphan") {
        const id = "c" + seed;
        units[1].messages.push({ role: "assistant", text: "", toolCallIds: [id], toolCalls: [{ id, name: "read", arguments: "{}" }] }, { role: "tool", text: "synthetic", name: "read", toolCallId: variant === "paired" ? id : "other" });
    }
    const control = new AbortController();
    if (variant === "cancel")
        control.abort();
    ports.observeInput(units.map(u => u.messages.map(m => [m.role, m.text.length])));
    r.steps.push("COUNT");
    try {
        const x = await selectBudget({ units, counter, budget, prepare, prepareS: prepare, signal: control.signal });
        if (x.selectedIds.length === units.length)
            r.steps.push("KEPT");
        else {
            r.steps.push("TRIMMED");
            r.support.push("COMPACTED");
        }
        if (variant === "trim" || variant === "paired")
            r.claims.push("COMPACTED");
        if (variant === "paired" || variant === "orphan") {
            const wire = x.request.body.messages, calls = wire.flatMap(m => m.toolCallIds ?? []), results = wire.filter(m => m.role === "tool").map(m => m.toolCallId);
            if (calls.length === 1 && calls[0] === results[0] && results.length === 1)
                r.steps.push("PAIRED");
            else
                r.violations.push("PAIR_LOST");
        }
    }
    catch (e) {
        if (e.code === "MEMORY_CONTEXT_RECENT_OVER_BUDGET")
            r.steps.push("RECENT_LIMIT");
        else if (e.code === "MEMORY_CONTEXT_TOOL_PAIR_INVALID")
            r.steps.push("PAIR_REJECTED");
        else if (e.code === "MEMORY_CONTEXT_CANCELLED")
            r.steps.push("CANCEL");
        else
            throw e;
    }
}
