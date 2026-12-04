import { describe, expect, it } from "vitest";
import { resolveReasoningCapability, type ReasoningPreference } from "../../../shared/reasoning";
import { getAdapterForConfig } from "./index";
import { resolveInputModalities } from "./multimodal";
import { resolveStructuredOutputProfile } from "../structured/profiles";

const five = ["low", "medium", "high", "xhigh", "max"];
const three = ["low", "medium", "high"];
// Expected values are contracts, independent of the registry under test.
const claudeRows = [
  ["claude-opus-5-5", five, "medium", false, "adaptive"],
  ["claude-sonnet-5-5", five, "high", true, "between_tools"],
  ["claude-haiku-5-5", five, "medium", true, "disabled"],
  ["claude-fable-5-2", five, "high", false, "adaptive"],
  ["claude-fable-5-1", five, "high", false, "adaptive"],
  ["claude-fable-5", five, "high", false, "adaptive"],
  ["claude-sonnet-5", five, "high", true, "disabled"],
  ["claude-opus-5", five, "high", true, "disabled"],
  ["claude-opus-4-8", five, "high", true, "disabled"],
  ["claude-opus-4-7", five, "high", true, "disabled"],
  ["claude-opus-4-6", ["low", "medium", "high", "max"], "high", true, "disabled"],
  ["claude-sonnet-4-6", ["low", "medium", "high", "max"], "high", true, "disabled"],
] as const;
const gptModels = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-astra"];
const geminiRows = [
  ["gemini-4-neon", ["low", "medium", "high", "xhigh"], "high", "prompt_json"],
  ["gemini-4-argon", three, "medium", "prompt_json"],
  ["gemini-4-carbon", three, "medium", "prompt_json"],
  ["gemini-4-hydrogen", ["low", "medium", "high", "xhigh"], "high", "prompt_json"],
] as const;

function build(provider: string, model: string, reasoning: ReasoningPreference, extraBody?: Record<string, unknown>, stream = false) {
  const cfg = { provider, model, reasoning, apiKey: "test-preset-key", baseUrl: provider === "Gemini（Google）"
    ? "https://generativelanguage.googleapis.com/v1beta/openai/" : "https://api.anthropic.com/v1" };
  const adapter = getAdapterForConfig(cfg);
  const request = { model, messages: [{ role: "user" as const, content: "Hello" }], extraBody };
  return stream ? adapter.buildStreamRequest(request, cfg) : adapter.buildRequest(request, cfg);
}

describe("1.2.1 model reasoning and wire contracts", () => {
  it.each(claudeRows)("%s uses adaptive thinking with supported efforts and safe off behavior", (model, efforts, defaultEffort, supportsDisable, off) => {
    const cap = resolveReasoningCapability("claude", model);
    expect([cap.control, cap.requestStyle, cap.supportedEfforts, cap.defaultEffort, cap.supportsDisable])
      .toEqual(["toggle-effort", "anthropic-adaptive", efforts, defaultEffort, supportsDisable]);
    for (const mode of ["auto", "on", "off"] as const) {
      for (const stream of [false, true]) {
        const http = build("Claude（Anthropic）", model, { mode }, { thinking: { type: "enabled", budget_tokens: 2048 } }, stream);
        const body = JSON.parse(http.body);
        if (mode === "auto" && /4-6$/.test(model)) {
          expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
        } else {
          expect(body.thinking).toEqual({ type: mode === "off" ? off : "adaptive" });
          expect(http.body).not.toContain("budget_tokens");
        }
        expect(body.stream).toBe(stream);
      }
    }
  });

  it("preserves legacy thinking budgets for Claude 4.5 outside the adaptive rules", () => {
    const http = build("Claude（Anthropic）", "claude-sonnet-4-5", { mode: "auto" }, { thinking: { type: "enabled", budget_tokens: 2048 } });
    expect(JSON.parse(http.body).thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(resolveReasoningCapability("claude", "claude-sonnet-4-5")).toEqual({ control: "none", requestStyle: "none", supportsDisable: false });
  });

  it.each(gptModels)("%s retains GPT-6 effort and vision support", model => {
    expect(resolveReasoningCapability("chatgpt", model)).toEqual({
      control: "effort", requestStyle: "openai-effort", supportedEfforts: five, defaultEffort: "medium", supportsDisable: false,
    });
    expect(resolveInputModalities({ provider: "ChatGPT（OpenAI）", model })).toEqual({ image: true, source: "catalog" });
    // Strict schemas stay off for new GPT-6 IDs and the Responses profile until the memory schemas meet the strict contract.
    expect(resolveStructuredOutputProfile({ provider: "chatgpt", model, transport: "openai", endpointKind: "official" }).mode)
      .toBe(/^gpt-6\./.test(model) ? "prompt_json" : "provider_json_schema");
    expect(resolveStructuredOutputProfile({ provider: "chatgpt", model, transport: "responses", endpointKind: "official" }).mode).toBe("prompt_json");
    const cfg = { provider: "ChatGPT（OpenAI）", model, baseUrl: "https://api.openai.com/v1", apiKey: "test-preset-key", reasoning: { mode: "on" as const, effort: "max" as const } };
    const adapter = getAdapterForConfig(cfg);
    const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
    const http = adapter.buildRequest({ model, messages: [{ role: "user", content: "Hello" }], structuredOutput: { mode: "json_schema", name: "answer", strict: true, schema } }, cfg);
    expect(http.url).toBe("https://api.openai.com/v1/responses");
    expect(JSON.parse(http.body).reasoning).toEqual({ effort: "max" });
    expect(JSON.parse(http.body).text).toEqual({ format: { type: "json_schema", name: "answer", strict: true, schema } });
    expect(http.body).not.toContain("budget_tokens");
  });

  it.each(geminiRows)("%s serializes supported effort on Google's endpoint", (model, efforts, defaultEffort, structuredMode) => {
    expect(resolveReasoningCapability("gemini", model)).toEqual({
      control: "effort", requestStyle: "openai-effort", supportedEfforts: efforts, defaultEffort, supportsDisable: false, disableRejected: true,
    });
    const http = build("Gemini（Google）", model, { mode: "off" });
    expect(http.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(http.headers.Authorization).toBe("Bearer test-preset-key");
    expect(JSON.parse(http.body)).toEqual({ model, messages: [{ role: "user", content: "Hello" }], stream: false, reasoning_effort: defaultEffort });
    expect(resolveInputModalities({ provider: "Gemini（Google）", model })).toEqual({ image: true, source: "catalog" });
    expect(resolveStructuredOutputProfile({ provider: "gemini", model, transport: "openai", endpointKind: "official" }).mode).toBe(structuredMode);
    expect(resolveReasoningCapability("gemini", model, { efforts: ["low", "high"], allowOff: true }).supportsDisable).toBe(false);
    expect(JSON.parse(build("Gemini（Google）", model, { mode: "on", effort: "max" }).body).reasoning_effort).toBe(defaultEffort);
  });

  it.each(["qwen4-max", "qwen3-max"])("%s uses the Qwen thinking toggle without guessing effort or vision", model => {
    expect(resolveReasoningCapability("qwen", model)).toEqual({ control: "toggle", requestStyle: "qwen-enable-thinking", supportsDisable: true });
    expect(resolveInputModalities({ provider: "Qwen（通义千问）", model })).toEqual({ image: false, source: "unknown" });
  });

  it("keeps the deprecated Gemini 3.5 alias conservative until its forwarding contract is verified", () => {
    const model = "gemini-3.5-flash";
    expect(resolveReasoningCapability("gemini", model)).toEqual({ control: "none", requestStyle: "none", supportsDisable: false });
    expect(JSON.parse(build("Gemini（Google）", model, { mode: "on", effort: "max" }).body))
      .toEqual({ model, messages: [{ role: "user", content: "Hello" }], stream: false });
    expect(resolveStructuredOutputProfile({ provider: "gemini", model, transport: "openai", endpointKind: "official" }).mode).toBe("prompt_json");
    expect(resolveInputModalities({ provider: "Gemini（Google）", model })).toEqual({ image: true, source: "catalog" });
  });

  it.each(claudeRows)("%s has structured output and vision on the official Anthropic transport", model => {
    expect(resolveStructuredOutputProfile({ provider: "claude", model, transport: "anthropic", endpointKind: "official" }).mode).toBe("provider_json_schema");
    expect(resolveInputModalities({ provider: "Claude（Anthropic）", model })).toEqual({ image: true, source: "catalog" });
  });

  it("removes legacy budgets without mutating caller data or losing the thinking display option", () => {
    const extraBody = { thinking: { type: "enabled", budget_tokens: 2048, display: "summarized" } };
    const http = build("Claude（Anthropic）", "claude-fable-5-2", { mode: "auto" }, extraBody);
    expect(JSON.parse(http.body).thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(extraBody).toEqual({ thinking: { type: "enabled", budget_tokens: 2048, display: "summarized" } });
  });

  it.each(["openai", "responses"] as const)("also strips Claude budgets from the %s builder in auto mode", explicitTransport => {
    const model = "claude-fable-5-2";
    const cfg = { provider: "Claude（Anthropic）", model, baseUrl: "https://gateway.invalid/v1", apiKey: "test-preset-key", explicitTransport };
    const http = getAdapterForConfig(cfg).buildRequest({ model, messages: [{ role: "user", content: "Hello" }], extraBody: { thinking: { type: "enabled", budget_tokens: 2048 } } }, cfg);
    expect(http.body).not.toContain("budget_tokens");
    const body = JSON.parse(http.body);
    if (explicitTransport === "openai") expect(body.thinking).toEqual({ type: "adaptive" });
    else expect(body.reasoning).toEqual({ effort: "minimal" });
  });

  it.each(["claude-fable-5-20", "claude-opus-5-50", "claude-haiku-5-50", "claude-sonnet-5-50"])("does not promote the unverified structured output model %s", model => {
    expect(resolveStructuredOutputProfile({ provider: "claude", model, transport: "anthropic", endpointKind: "official" }).mode).toBe("prompt_json");
  });
});
