import { describe, it, expect } from "vitest";
import { validateSearchApiKey as validate, filterToolsBySearchBackend as filter, publicQueryAllowed, type SearchBackend } from "./search-backend-filter";

describe("Search credential validation", () => {
  it("accepts printable ASCII, normalizes surrounding spaces, and reports only metadata", () => {
    const key = "key-agenda-private84";
    const plain = validate(key, "Search credential");
    expect(plain.valid).toEqual(true);
    expect(plain.normalized).toEqual(key);
    expect(plain.diagnostics.hasNonAscii).toEqual(false);
    expect(plain.diagnostics.hasControlChars).toEqual(false);
    expect(plain.diagnostics.length).toEqual(20);
    expect(JSON.stringify(plain.diagnostics)).not.toContain(key);
    const padded = validate("  key-84  ", "Search credential");
    expect(padded.valid).toEqual(true);
    expect(padded.normalized).toEqual("key-84");
    expect(padded.diagnostics.trimmed).toEqual(true);
    expect(validate("  xyz  ", "Search credential").diagnostics.length).toEqual(3);
  });

  it.each(["", "    "])("rejects an empty normalized credential %j", (raw) => {
    const result = validate(raw, "Search credential");
    expect(result.valid).toEqual(false);
    expect(result.error).toContain("不能为空");
    if (raw.length) expect(result.diagnostics.trimmed).toEqual(true);
  });

  it.each(["key-测试84", "key-\u201C84"])("rejects non-ASCII input %j", (raw) => {
    const result = validate(raw, "Search credential");
    expect(result.valid).toEqual(false);
    expect(result.diagnostics.hasNonAscii).toEqual(true);
    expect(result.error).toContain("非 ASCII");
  });

  it.each(["key-\0agenda", "key-\nagenda", "key-\tagenda"])("rejects embedded control characters %j", (raw) => {
    const result = validate(raw, "Search credential");
    expect(result.valid).toEqual(false);
    expect(result.diagnostics.hasControlChars).toEqual(true);
    expect(result.error).toContain("控制字符");
  });
});

describe("Unified public query exposure", () => {
  const inventory = ["calendar_read", "web_search", "fetch_url", "weather", "plan_trip", "minimax-web-search-web_search", "minimax-web-search-understand_image", "agenda_export"].map(id => ({id}));
  it.each(["off", "bocha", "tavily", "minimax", "anySearch"] as const)("ignores old search routing %s but preserves MiniMax vision", backend => {
    const actual = filter(inventory,backend,"work",{publicWebQueryEnabled:true},true).map(tool=>tool.id);
    const expected = ["calendar_read","web_search","fetch_url",...(backend==="minimax"?["minimax-web-search-understand_image"]:[]),"agenda_export"];
    expect(actual).toEqual(expected);
  });
  it("honors disabled and non-foreground settings without suppressing unrelated tools", () => {
    const expected = ["calendar_read","agenda_export"];
    expect(filter(inventory,"off","chat",{publicWebQueryEnabled:false},true).map(t=>t.id)).toEqual(expected);
    expect(filter(inventory,"off","chat",{publicWebQueryEnabled:true},false).map(t=>t.id)).toEqual(expected);
    expect(filter([],"off","chat",{publicWebQueryEnabled:true},true)).toEqual([]);
    expect(publicQueryAllowed("web_search","work",{publicWebQueryEnabled:true,toolModeOverrides:{"minimax-web-search-web_search":{work:false}}},true)).toBe(false);
  });
});
