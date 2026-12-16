import { describe, expect, it } from "vitest";
import { MODEL_PRESETS, sortPresetsForDisplay } from "./presets";
import { getCapability } from "../../../main/model/providers/capabilities";

describe("MODEL_PRESETS — OpenRouter 预设", () => {
  const preset = MODEL_PRESETS.find((item) => item.providerName === "OpenRouter");

  it("存在于预设列表，短名为 OpenRouter，且可选（不是 disabled、不是隐藏或自定义端点）", () => {
    expect(preset).toBeDefined();
    expect(preset).toMatchObject({ providerName: "OpenRouter", shortName: "OpenRouter" });
    expect(preset?.disabled).toBeFalsy();
    expect(preset?.hiddenInPresetList).toBeFalsy();
    expect(preset?.customEndpointMode).toBeUndefined();
  });

  it("Base URL 为 OpenRouter 官方 OpenAI 兼容地址，协议显式为 openai（不走 Responses）", () => {
    expect(preset?.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(preset?.transport).toBe("openai");
  });

  it("不预置任何型号 id，型号由“获取模型列表”拉取后选择", () => {
    expect(preset?.mainModels).toEqual([]);
  });

  it("与厂商能力表对齐：同名条目的 Base URL 与协议一致", () => {
    const capability = getCapability("OpenRouter");
    expect(capability?.baseUrl).toBe(preset?.baseUrl);
    expect(capability?.transport).toBe(preset?.transport);
  });
});

describe("provider card display order", () => {
  const visible = (presets: typeof MODEL_PRESETS) =>
    presets.filter((item) => !item.hiddenInPresetList && !item.customEndpointMode).map((item) => item.shortName);

  it("lists vendors by first letter A to Z", () => {
    expect(visible(sortPresetsForDisplay(MODEL_PRESETS))).toEqual(
      ["ChatGPT", "Claude", "DeepSeek", "Gemini", "GLM", "Kimi", "MiMo", "MiniMax", "OpenRouter", "Qwen"],
    );
  });

  it("does not reorder the source list, which still decides the default new profile", () => {
    const before = MODEL_PRESETS.map((item) => item.providerName);

    sortPresetsForDisplay(MODEL_PRESETS);

    expect(MODEL_PRESETS.map((item) => item.providerName)).toEqual(before);
    expect(MODEL_PRESETS.find((item) => !item.disabled && !item.customEndpointMode)?.shortName).toBe("MiniMax");
  });

  it("gives OpenRouter its own brand icon instead of the generic custom-endpoint one", () => {
    const icon = MODEL_PRESETS.find((item) => item.providerName === "OpenRouter")?.iconUrl;

    expect(icon).toBe("../icons/providers/openrouter.svg");
  });
});

describe("1.2.1 preset model order", () => {
  it("preserves the complete ordered model list for every vendor and custom endpoint", () => {
    expect(MODEL_PRESETS.map(({ shortName, mainModels }) => [shortName, mainModels])).toEqual([
      ["MiniMax", ["MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.5"]],
      ["DeepSeek", ["deepseek-flash", "deepseek-v4-pro"]],
      ["GLM", ["glm-5.3", "glm-5.2", "glm-5.1", "glm-5-turbo", "glm-4.7"]],
      ["Kimi", ["kimi-k2.6", "kimi-k2.5", "kimi-k2-thinking"]],
      ["Qwen", ["qwen4-max", "qwen-max", "qwen-plus", "qwen-turbo"]],
      ["ChatGPT", ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-astra", "gpt-5.6", "gpt-5.6-terra", "gpt-5.6-luna"]],
      ["Claude", ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-opus-4-8", "claude-sonnet-4-6", "claude-fable-5"]],
      ["Gemini", ["gemini-4-neon", "gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.5-flash"]],
      ["Gemini", []],
      ["MiMo", ["mimo-v2.5-pro"]], ["OpenRouter", []], ["自定义", []], ["本地模型", []],
    ]);
  });

  it("uses the Google OpenAI endpoint and existing generic icon for Gemini", () => {
    expect(MODEL_PRESETS.find(item => item.providerName === "Gemini（Google）")).toEqual({
      providerName: "Gemini（Google）", shortName: "Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", transport: "openai",
      mainModels: ["gemini-4-neon", "gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.5-flash"],
      iconUrl: "../icons/providers/gemini.svg", websiteUrl: "https://aistudio.google.com/", hiddenInPresetList: true,
    });
    expect(getCapability("Gemini（Google）")?.id).toBe("gemini");
  });
});
