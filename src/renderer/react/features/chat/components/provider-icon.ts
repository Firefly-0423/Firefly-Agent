// Maps a model profile's provider (and model fallback) to the bundled SVG logos in public/icons/providers/.
export interface ProviderIconSpec {
  /** Relative URL safe for both Vite dev (/react/index.html) and packaged Electron (file://). */
  url: string;
  /** Optional dark-theme variant when a separate SVG exists (e.g. Kimi). */
  darkUrl?: string;
  /** True when the SVG relies on currentColor (renders dark by default in <img> and should invert in dark mode). */
  monochrome?: boolean;
}

const PROVIDER_RULES: ReadonlyArray<{ aliases: readonly string[]; spec: ProviderIconSpec }> = [
  { aliases: ["anthropic", "claude"], spec: { url: "../icons/providers/claude.svg" } },
  { aliases: ["openai", "chatgpt"], spec: { url: "../icons/providers/openai.svg", monochrome: true } },
  { aliases: ["gemini", "google"], spec: { url: "../icons/providers/gemini.svg" } },
  { aliases: ["deepseek", "深度求索"], spec: { url: "../icons/providers/deepseek.svg" } },
  { aliases: ["glm", "智谱", "zhipu", "z.ai"], spec: { url: "../icons/providers/glm.svg", monochrome: true } },
  {
    aliases: ["kimi", "moonshot", "月之暗面"],
    spec: { url: "../icons/providers/kimi-light.svg", darkUrl: "../icons/providers/kimi.svg" },
  },
  { aliases: ["minimax", "稀宇"], spec: { url: "../icons/providers/minimax.svg" } },
  { aliases: ["qwen", "通义", "dashscope"], spec: { url: "../icons/providers/qwen.svg" } },
  { aliases: ["mimo", "小米"], spec: { url: "../icons/providers/xiaomimimo.svg", monochrome: true } },
  { aliases: ["openrouter"], spec: { url: "../icons/providers/openrouter.svg" } },
];

const MODEL_FALLBACK_RULES: ReadonlyArray<{ pattern: RegExp; spec: ProviderIconSpec }> = [
  { pattern: /(?:^|\/)claude/i, spec: { url: "../icons/providers/claude.svg" } },
  { pattern: /(?:^|\/)(?:gpt-|o[134](?:[-.]|$)|chatgpt)/i, spec: { url: "../icons/providers/openai.svg", monochrome: true } },
  { pattern: /(?:^|\/)gemini/i, spec: { url: "../icons/providers/gemini.svg" } },
  { pattern: /(?:^|\/)deepseek/i, spec: { url: "../icons/providers/deepseek.svg" } },
  { pattern: /(?:^|\/)glm/i, spec: { url: "../icons/providers/glm.svg", monochrome: true } },
  { pattern: /(?:^|\/)kimi/i, spec: { url: "../icons/providers/kimi-light.svg", darkUrl: "../icons/providers/kimi.svg" } },
  { pattern: /(?:^|\/)minimax/i, spec: { url: "../icons/providers/minimax.svg" } },
  { pattern: /(?:^|\/)qwen/i, spec: { url: "../icons/providers/qwen.svg" } },
  { pattern: /(?:^|\/)mimo/i, spec: { url: "../icons/providers/xiaomimimo.svg", monochrome: true } },
];

const CUSTOM_ALIASES = ["custom", "自定义", "本地模型", "local"];

export function resolveProviderIcon(provider?: string, model?: string): ProviderIconSpec | null {
  const normalizedProvider = provider?.trim().toLowerCase() ?? "";
  if (normalizedProvider) {
    for (const rule of PROVIDER_RULES) {
      if (rule.aliases.some((alias) => normalizedProvider.includes(alias))) {
        return rule.spec;
      }
    }
  }
  const normalizedModel = model?.trim() ?? "";
  if (normalizedModel) {
    for (const rule of MODEL_FALLBACK_RULES) {
      if (rule.pattern.test(normalizedModel)) {
        return rule.spec;
      }
    }
  }
  if (normalizedProvider && CUSTOM_ALIASES.some((alias) => normalizedProvider.includes(alias))) {
    return { url: "../icons/providers/custom-endpoint.svg" };
  }
  return null;
}
