import { expect, it } from "vitest";
import { createTurnMeter, resolveHarnessTier } from "./turn-meter";

it.each([
  ["anthropic/claude-opus-5-5","frontier"], ["openai/gpt-6-astra","frontier"], ["gpt-6.3","frontier"],
  ["google/gemini-4-carbon","frontier"], ["gemini-3.1-pro-preview","frontier"], ["claude-sonnet-5","standard"],
  ["gemini-4-flash","standard"], ["gpt-6-mini","standard"], ["vendor/unknown","standard"],
])("uses %s as %s only for known BYO IDs", (model,tier) => expect(resolveHarnessTier({model})).toBe(tier));

it("defaults local endpoints to Standard and honors only explicit allowed overrides", () => {
  const local = {model:"gpt-6",baseUrl:"http://127.0.0.1:11434/v1"};
  expect(resolveHarnessTier(local)).toBe("standard");
  expect(resolveHarnessTier(local, "forged")).toBe("standard");
  expect(resolveHarnessTier(local, "frontier")).toBe("frontier");
  expect(resolveHarnessTier({model:"claude-opus-5"}, "standard")).toBe("standard");
});

it("recomputing a tail is not a round; missing usage and price stay unknown", () => {
  const meter = createTurnMeter("frontier");
  const first = "[Per-Turn Meter] Frontier · #1 · ctx≈123/1000 · cache=— · tokens=0 · cost=— · 0s";
  expect(meter.line(123,1000)).toBe(first);
  expect(meter.line(123,1000)).toBe(first);
  meter.record({input:100,output:32,cachedInput:75},2500);
  expect(meter.line(180,1000)).toBe("[Per-Turn Meter] Frontier · #2 · ctx≈180/1000 · cache=75% · tokens=132 · cost=— · 2.5s");
  meter.record(undefined,500);
  expect(meter.line(190,1000)).toContain("#3 · ctx≈190/1000 · cache=— · tokens≥132 · cost=— · 3s");
});

it("accounts Anthropic read/write tokens separately without changing the one-line Standard tail", () => {
  const meter = createTurnMeter("standard",{input:2,output:10,cacheRead:1,cacheWrite:3},undefined,"separate");
  meter.record({input:10000,output:1000,cachedInput:80000,cacheCreation:10000},500);
  expect(meter.snapshot()).toEqual({tier:"standard",round:1,cacheHitRate:0.8,elapsedMs:500,sessionTokens:101000,estimatedCostUsd:0.14});
  expect(meter.line(101000,128000)).toContain("cost≈$0.14");
  expect(meter.line(101000,128000)).toContain("避免重复读取");
  expect(meter.line(101000,128000).split("\n")).toHaveLength(1);
});
