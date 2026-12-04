import { describe, it, expect } from "vitest";
import {
    parseMemoryJudgeResult, parseMemoryReflectionResult, parseMemoryResolveResult, validateMemoryJudgeBusiness, isValidSlug, isValidSourceQuote,
    MEMORY_JUDGE_JSON_SCHEMA, MEMORY_REFLECTION_JSON_SCHEMA, MEMORY_RESOLVE_JSON_SCHEMA,
} from "./memory-schemas";
const candidate = { layer: "L2", content: "User practices watercolor painting", confidence: 0.87, triggerText: "I paint on Saturdays" };
const parse = (patch: Record<string, unknown>) => parseMemoryJudgeResult({ candidates: [{ ...candidate, ...patch }] }).candidates[0];
describe("judge response envelopes", () => {
    it("preserves the candidate contract and supplies an empty entity list", () => {
        const item = { ...candidate, layer: "L1", content: "User is studying watercolor techniques" };
        expect(parseMemoryJudgeResult({ candidates: [item] })).toEqual({ candidates: [item], entities: [] });
        const empty = parseMemoryJudgeResult({ candidates: [] });
        expect(validateMemoryJudgeBusiness(empty)).toEqual({ status: "accepted", value: { candidates: [], entities: [] } });
    });
    it("retains named entities and aliases in order while rejecting unknown types", () => {
        const entities = [{ name: "Lina", type: "person", aliases: ["Lin"] }, { name: "Kyoto", type: "place" }];
        expect(parseMemoryJudgeResult({ candidates: [], entities }).entities).toEqual(entities);
        expect(() => parseMemoryJudgeResult({ candidates: [], entities: [{ name: "Example", type: "not-a-type" }] })).toThrow(/entity type must be one of.*got "not-a-type"/);
    });
});
describe("L2 optional text fields", () => {
    it("trims accepted titles and verbatim quotes", () => {
        expect(parse({ slug: "  水彩练习  " }).slug).toEqual("水彩练习");
        expect(parse({ sourceQuote: "\tI used Krita 5.2, with a tablet.\n" }).sourceQuote).toEqual("I used Krita 5.2, with a tablet.");
        const quoted = "绘画、练习 与 调色！🎨";
        expect(parse({ sourceQuote: quoted }).sourceQuote).toEqual(quoted);
    });
    it.each(["水彩，练习", "水彩🎨", "长".repeat(21)])("drops an invalid title %j without dropping the candidate", slug => {
        const item = parse({ slug });
        expect(item.slug).toBeUndefined();
        expect(item.content).toEqual(candidate.content);
    });
    it.each(["L0", "L1"])("discards L2-only fields on %s candidates", layer => {
        const item = parse({ layer, field: "recentPreferences", slug: "水彩练习", sourceQuote: "I paint on Saturdays" });
        expect(item.slug).toBeUndefined();
        expect(item.sourceQuote).toBeUndefined();
    });
    it("accepts a 500-character quote and drops a 501-character or blank quote", () => {
        const limit = "q".repeat(500);
        expect(parse({ sourceQuote: limit }).sourceQuote).toEqual(limit);
        for (const sourceQuote of ["q".repeat(501), "\t \n"]) {
            const item = parse({ sourceQuote });
            expect(item.sourceQuote).toBeUndefined();
            expect(item.content).toEqual(candidate.content);
        }
    });
});
describe("text validators", () => {
    it.each(["水彩练习", "和同学画画", "Canvas绘画", "canvas_art-work", "日记_2042", "a".repeat(20)])("accepts a filename-safe title %j", value => expect(isValidSlug(value)).toEqual(true));
    it.each([undefined, null, 456, "", "\t ", "长".repeat(21), "水彩，练习", "水彩 练习", "水彩「练习」", "水彩🎨", "水彩/练习"])("rejects an unsafe title %j", value => expect(isValidSlug(value)).toEqual(false));
    it.each(["喜欢水彩", "I used Krita 5.2, with a tablet.", "绘画 很开心！🎨", "q".repeat(500)])("accepts verbatim evidence %j", value => expect(isValidSourceQuote(value)).toEqual(true));
    it.each([undefined, null, 456, "", "\t \n", "q".repeat(501)])("rejects unusable evidence %j", value => expect(isValidSourceQuote(value)).toEqual(false));
});

/** 收集 schema 中每个 object 节点（含数组 items、嵌套属性）及其路径 */
function collectObjects(node: unknown, path: string, out: Array<{ path: string; node: Record<string, unknown> }> = []) {
    if (!node || typeof node !== "object") return out;
    const record = node as Record<string, unknown>;
    const types = Array.isArray(record.type) ? record.type : [record.type];
    if (types.includes("object")) out.push({ path, node: record });
    const properties = (record.properties ?? {}) as Record<string, unknown>;
    for (const [key, child] of Object.entries(properties)) collectObjects(child, `${path}.${key}`, out);
    if (record.items) collectObjects(record.items, `${path}[]`, out);
    return out;
}

describe("strict JSON-schema contract of memory schemas", () => {
    const schemas = { judge: MEMORY_JUDGE_JSON_SCHEMA, reflect: MEMORY_REFLECTION_JSON_SCHEMA, resolve: MEMORY_RESOLVE_JSON_SCHEMA };
    it.each(Object.entries(schemas))("%s: every object forbids extra keys and requires all of its properties", (name, schema) => {
        const objects = collectObjects(schema, name);
        expect(objects.length).toBeGreaterThan(0);
        for (const { path, node } of objects) {
            const keys = Object.keys(node.properties as Record<string, unknown>).sort();
            expect({ path, additionalProperties: node.additionalProperties, required: [...(node.required as string[])].sort() })
                .toEqual({ path, additionalProperties: false, required: keys });
        }
    });
    it("judge candidate: formerly optional fields are nullable and the core fields are not", () => {
        const candidate = collectObjects(MEMORY_JUDGE_JSON_SCHEMA, "judge").find(item => item.path === "judge.candidates[]")!.node;
        const props = candidate.properties as Record<string, { type: string | string[]; enum?: unknown[] }>;
        const nullable = Object.keys(props).filter(key => Array.isArray(props[key].type) && props[key].type.includes("null")).sort();
        expect(nullable).toEqual([
            "attribution", "certainty", "contextSummary", "evidenceQuotes", "field", "forbiddenOverclaims",
            "importance", "reason", "shouldWrite", "slug", "sourceQuote", "stability", "summary",
        ]);
        expect(props.importance.enum).toEqual(["low", "medium", "high", null]);
        expect(props.layer.type).toEqual("string");
    });
});

describe("null replies for formerly optional fields", () => {
    it("judge: a candidate and entity with null extras parse identically to the omitted form", () => {
        const withNulls = {
            candidates: [{
                ...candidate, field: null, summary: null, slug: null, sourceQuote: null, importance: null, stability: null,
                certainty: null, attribution: null, evidenceQuotes: null, contextSummary: null, shouldWrite: null, reason: null,
                forbiddenOverclaims: null,
            }],
            entities: [{ name: "Lina", type: "person", aliases: null }],
        };
        const omitted = { candidates: [candidate], entities: [{ name: "Lina", type: "person" }] };
        expect(parseMemoryJudgeResult(withNulls)).toStrictEqual(parseMemoryJudgeResult(omitted));
        expect(parseMemoryJudgeResult(withNulls).candidates[0]).toStrictEqual(candidate);
    });
    it("reflection: a null field parses identically to an omitted field", () => {
        const base = { layer: "L1", content: "Studying watercolor", confidence: 0.8 };
        expect(parseMemoryReflectionResult({ updates: [{ ...base, field: null }] })).toStrictEqual(parseMemoryReflectionResult({ updates: [base] }));
    });
    it("resolve: null summaries and null action flags parse identically to omitted ones", () => {
        const base = { resolutionType: "direct_conflict", reason: "User changed their mind", confidence: 0.9 };
        const omitted = { ...base, actions: { createResolvedMemory: true } };
        const withNulls = {
            ...base, resolvedSummary: null, currentSummary: null, historicalSummary: null,
            actions: { createResolvedMemory: true, oldMemoryStatus: null, newMemoryStatus: null, shouldUpdateCoreMemory: null, shouldAskUser: null, clarificationNeeded: null },
        };
        expect(parseMemoryResolveResult(withNulls)).toStrictEqual(parseMemoryResolveResult(omitted));
        expect(parseMemoryResolveResult(withNulls)).toStrictEqual({ ...base, actions: { createResolvedMemory: true } });
    });
});
