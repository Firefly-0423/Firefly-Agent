import { LOCAL_ENDPOINT_NO_AUTH } from "../../../shared/custom-endpoint-state";
import type {} from "../../global";
import { applyProviderEditorLayout } from "./provider-editor";
import { resolveApiEndpoint, resolveGoogleGenAiEndpoint, googleGenAiBaseUrl, GOOGLE_GENAI_DEFAULT_BASE, type ApiTransport } from "../../../shared/api-endpoint";
import { CUSTOM_ENDPOINT_PROVIDERS, getCustomEndpointMode, getCustomEndpointPresentation, validateCustomEndpointConfig } from "../custom-endpoint-state";
import { apiState } from "./state";
import { loadOllamaNativeDraft, OLLAMA_NATIVE_DEFAULT_BASE, toggleOllamaNativeDraft, validateOllamaNativeDraft } from "./ollama-native-draft";
import { loadGoogleCacheDraft, toggleGoogleCacheDraft } from "./google-cache-draft";
import { loadAnthropicNativeDraft, toggleAnthropicNativeDraft } from "./anthropic-native-draft";
import { apiForm, presetCards, presetWebsiteLink, displayNameInput, baseUrlInput, baseUrlResetBtn, modelInput, contextWindowInput, apiKeyInput, apiKeyLabel, apiKeyHint, transportSelect, transportHint, endpointPreview, customEndpointControls, localLlmPresets, customEndpointOverrides, customEndpointSummary, workFlowAdaptBtn, apiNoteText } from "./dom";
import { resetSuggestedContextWindow } from "./context-window-suggestion";
import type { ModelPreset } from "../shared/types";
import { selectButtons } from "../shared/option-group";
import { MODEL_PRESETS, sortPresetsForDisplay } from "./presets";
import { showHtmlModal } from "../shared/modal";
import { setSaveStatus } from "../shared/save-status";
import { t } from "../i18n";

const LOCAL_ENDPOINT_PRESETS: Record<string, { baseUrl: string; transport: ApiTransport }> = {
  ollama: { baseUrl: `${OLLAMA_NATIVE_DEFAULT_BASE}/v1`, transport: "openai" },
  lmstudio: { baseUrl: "http://127.0.0.1:1234/v1", transport: "openai" },
};

export function initEndpointView(hooks: { fillModelOptions: (preset: ModelPreset, preferredModel?: string) => void; updateProfileDraftState: () => void; syncFetchAvailability: () => void }) {
  const { fillModelOptions, updateProfileDraftState, syncFetchAvailability } = hooks;
  function presetLogo(preset: ModelPreset): HTMLSpanElement {
    const logo = document.createElement("span");
    logo.className = "preset-card__logo";
    if (!preset.iconUrl) {
      logo.textContent = preset.shortName.charAt(0);
      return logo;
    }
    const image = document.createElement("img");
    Object.assign(image, { src: preset.iconUrl, alt: "", width: 24, height: 24 });
    logo.appendChild(image);
    return logo;
  }

  function fillPresetOptions(): void {
    if (!presetCards) return;
    presetCards.replaceChildren();
    const visible = sortPresetsForDisplay(MODEL_PRESETS).filter(preset => !preset.hiddenInPresetList && !preset.customEndpointMode);
    visible.forEach(preset => {
      const choice = document.createElement("button");
      choice.type = "button";
      choice.className = "preset-card";
      choice.dataset.provider = preset.providerName;
      if (preset.disabled) {
        choice.classList.add("is-disabled");
        choice.disabled = true;
      }
      choice.appendChild(presetLogo(preset));
      const name = document.createElement("span");
      name.className = "preset-card__name";
      name.textContent = preset.shortName;
      if (preset.disabled) name.textContent += t("settings.preset.disabledSuffix");
      choice.append(name);
      if (preset.transport === "google-genai") {
        const badge = document.createElement("span");
        badge.className = "preset-card__badge";
        badge.dataset.i18n = "settings.providerUi.tagNative";
        badge.textContent = t(badge.dataset.i18n);
        choice.append(badge);
      }
      presetCards.appendChild(choice);
    });
  }

  function setActivePresetCard(provider: string): void {
    if (!presetCards) return;
    const selected = getCustomEndpointMode(provider) ? CUSTOM_ENDPOINT_PROVIDERS.cloud : provider;
    for (const card of presetCards.querySelectorAll<HTMLElement>(".preset-card")) {
      card.classList.toggle("is-active", card.dataset.provider === selected);
    }
  }

  function findPreset(provider: string): ModelPreset {
    const firstAvailable = MODEL_PRESETS.find(candidate => !candidate.disabled) ?? MODEL_PRESETS[0];
    return MODEL_PRESETS.find(candidate => candidate.providerName === provider) ?? firstAvailable;
  }

  /** 模式按钮已删除——模型名永远从 input 读取。保留函数名供旧调用点用，语义不变。 */
  function getCurrentModelValue(): string {
    return modelInput.value;
  }

  function getApiKeyForRequest(): string {
    const key = apiKeyInput.value.trim();
    if (apiState.editingProfileId || getCustomEndpointMode(apiState.activeProvider) !== "local" || key) return key;
    return LOCAL_ENDPOINT_NO_AUTH;
  }

  function validateActiveCustomEndpoint(): string | null {
    const kind = getCustomEndpointMode(apiState.activeProvider);
    if (transportSelect.value === "ollama-native") {
      if (kind !== "local") return t("settings.ollamaNative.invalidEndpoint");
      try { resolveApiEndpoint(baseUrlInput.value, "ollama-native"); } catch { return t("settings.ollamaNative.invalidEndpoint"); }
      const invalid = validateOllamaNativeDraft();
      if (invalid) return invalid;
    }
    if (transportSelect.value === "google-genai") {
      try { googleGenAiBaseUrl(baseUrlInput.value); } catch { return "Google GenAI 只接受官方 Developer API 地址"; }
    }
    return kind ? validateCustomEndpointConfig(kind, {
      baseUrl: baseUrlInput.value,
      model: getCurrentModelValue(),
      apiKey: apiKeyInput.value || (apiState.profiles.find(profile => profile.id === apiState.editingProfileId)?.hasApiKey ? "configured" : ""),
    }) : null;
  }

  function updateEndpointPreview(): void {
    const protocol = transportSelect.value as ApiTransport;
    const address = baseUrlInput.value.trim();
    const defaultSuffix = protocol === "ollama-native" ? "/api/chat" : protocol === "google-genai" ? "/v1beta/models/MODEL:streamGenerateContent?alt=sse" : protocol === "anthropic" ? "/v1/messages" : protocol === "responses" ? "/responses" : "/chat/completions";
    if (!address) {
      endpointPreview.textContent = t("settings.api.endpointPreview.default", { defaultSuffix });
      return;
    }
    let resolved;
    try {
      resolved = protocol === "google-genai"
        ? resolveGoogleGenAiEndpoint(address, modelInput.value.trim() || "MODEL", true)
        : resolveApiEndpoint(address, protocol);
    } catch {
      if (protocol === "ollama-native") {
        endpointPreview.textContent = t("settings.ollamaNative.invalidEndpoint");
        return;
      }
      endpointPreview.textContent = "请使用 Google 官方 Developer API 地址和有效的模型名";
      return;
    }
    endpointPreview.textContent = resolved.appendedSuffix
      ? t("settings.api.endpointPreview.suffix", { appendedSuffix: resolved.appendedSuffix, url: resolved.url })
      : t("settings.api.endpointPreview.full", { url: resolved.url });
  }

  function applyCustomEndpointUI(preset: ModelPreset): void {
    const mode = getCustomEndpointMode(preset.providerName);
    customEndpointControls.hidden = mode === null || Boolean(apiState.editingProfileId);
    customEndpointOverrides.hidden = mode === null;
    transportSelect.disabled = false;
    toggleOllamaNativeDraft(mode === "local", transportSelect.value);
    syncFetchAvailability();
    if (mode) {
      apiState.customEndpointMode = mode;
      const view = getCustomEndpointPresentation(mode);
      selectButtons(customEndpointControls, "[data-custom-endpoint-mode]", button => button.dataset.customEndpointMode === mode);
      customEndpointSummary.textContent = t(mode === "local" ? "settings.customEndpoint.localHint" : "settings.customEndpoint.cloudHint");
      apiKeyLabel.textContent = view.apiKeyOptional ? t("settings.customEndpoint.apiKey.optional") : "API Key";
      apiKeyHint.textContent = t(view.apiKeyOptional ? "settings.customEndpoint.apiKey.localHint" : "settings.customEndpoint.apiKey.proxyHint");
      apiKeyInput.placeholder = view.apiKeyOptional ? t("settings.customEndpoint.apiKey.optionalPlaceholder") : "sk-...";
      baseUrlInput.placeholder = view.baseUrlPlaceholder;
      modelInput.placeholder = t("settings.customEndpoint.modelPlaceholder");
      transportHint.textContent = t("settings.customEndpoint.transportHint");
      baseUrlResetBtn.title = t("settings.customEndpoint.baseUrlResetTitle");
      apiNoteText.textContent = t("settings.customEndpoint.note");
      contextWindowInput.placeholder = mode === "local" ? t("panel.api.field.model.localContextWindowPlaceholder") : "1000000";
      contextWindowInput.min = mode === "local" ? "1" : "4096";
      if (localLlmPresets) {
        localLlmPresets.hidden = mode !== "local";
        const currentUrl = baseUrlInput.value.trim().replace(/\/+$/, "");
        selectButtons(localLlmPresets, "[data-local-preset]", button => {
          const preset = LOCAL_ENDPOINT_PRESETS[button.dataset.localPreset ?? ""];
          return Boolean(preset && preset.baseUrl === currentUrl && preset.transport === transportSelect.value);
        });
      }
      return;
    }
    if (localLlmPresets) localLlmPresets.hidden = true;
    contextWindowInput.placeholder = "1000000";
    contextWindowInput.min = "4096";
    apiKeyLabel.textContent = "API Key";
    apiKeyHint.textContent = t("settings.api.keyHint.default");
    apiKeyInput.placeholder = "sk-...";
    baseUrlInput.placeholder = "https://api.deepseek.com";
    modelInput.placeholder = t("settings.api.modelPlaceholder.default");
    transportHint.textContent = t("settings.api.transportHint.default");
    baseUrlResetBtn.title = t("settings.api.baseUrlResetTitle.default");
    apiNoteText.textContent = t("settings.api.note.default");
  }

  function presetAddress(preset: ModelPreset, protocol: ApiTransport, address: string): string {
    if (protocol === "ollama-native" && (!address || address === LOCAL_ENDPOINT_PRESETS.ollama.baseUrl)) return OLLAMA_NATIVE_DEFAULT_BASE;
    if (protocol === "google-genai" && (address === preset.baseUrl || address === "")) return GOOGLE_GENAI_DEFAULT_BASE;
    if (preset.transport === "google-genai" && protocol === "openai" && address === GOOGLE_GENAI_DEFAULT_BASE) return GOOGLE_GENAI_DEFAULT_BASE + "/openai";
    if (!preset.anthropicBaseUrl) return address;
    if (protocol === "anthropic" && address === preset.baseUrl) return preset.anthropicBaseUrl;
    if ((protocol === "openai" || protocol === "responses") && address === preset.anthropicBaseUrl) return preset.baseUrl;
    return address;
  }

  function showPresetWebsite(preset: ModelPreset): void {
    if (!preset.websiteUrl) {
      presetWebsiteLink.style.display = "none";
      return;
    }
    presetWebsiteLink.href = preset.websiteUrl;
    presetWebsiteLink.title = t("settings.preset.websiteTitle", { shortName: preset.shortName });
    presetWebsiteLink.style.display = "";
  }

  function applyPreset(
    providerName: string,
    preferredModel?: string,
    preferredApiKey?: string,
    preferredBaseUrl?: string,
    preferredDisplayName?: string,
    preferredExplicitTransport?: ApiTransport,
  ): void {
    const chosen = findPreset(providerName);
    resetSuggestedContextWindow();
    setActivePresetCard(chosen.providerName);
    displayNameInput.value = preferredDisplayName && preferredDisplayName !== chosen.shortName ? preferredDisplayName : "";
    displayNameInput.placeholder = chosen.shortName;
    const protocol = preferredExplicitTransport ?? chosen.transport;
    baseUrlInput.value = presetAddress(chosen, protocol, preferredBaseUrl ?? chosen.baseUrl);
    transportSelect.value = protocol;
    apiState.activeProvider = chosen.providerName;
    fillModelOptions(chosen, preferredModel);
    const custom = getCustomEndpointMode(chosen.providerName);
    // 无鉴权的本地标记不显示在输入框；切换档案必须清掉上一份密钥。
    apiKeyInput.value = (preferredApiKey === LOCAL_ENDPOINT_NO_AUTH || preferredApiKey === "********") ? "" : preferredApiKey ?? "";
    loadOllamaNativeDraft(custom === "local", protocol, apiState.profiles.find(profile => profile.id === apiState.editingProfileId)?.ollamaNative);
    loadGoogleCacheDraft(protocol, modelInput.value, apiState.profiles.find(profile => profile.id === apiState.editingProfileId)?.googleContextCaching);
    loadAnthropicNativeDraft(chosen.providerName, protocol, apiState.profiles.find(profile => profile.id === apiState.editingProfileId)?.anthropicNative);
    applyCustomEndpointUI(chosen);
    const hasKey = Boolean(apiState.profiles.find(profile => profile.id === apiState.editingProfileId)?.hasApiKey);
    if (hasKey) apiKeyInput.placeholder = t("settings.credentials.configured");
    const clear = apiForm.querySelector<HTMLInputElement>("#api-key-clear");
    if (clear) { clear.checked = false; clear.disabled = !hasKey; clear.dispatchEvent(new Event("change")); }
    updateEndpointPreview();
    showPresetWebsite(chosen);
    applyProviderEditorLayout(apiForm, custom ? "custom" : "preset", Boolean(apiState.editingProfileId));
  }

  // ── 模型厂商 Work 流程适配说明 ──────────────────────────────
  // 展示各厂商结构化输出档位与实测兼容性；「详细文档」在 app 内本地渲染完整实测报告。
  // 模型厂商 Work 流程适配（手写 HTML，避免引入 markdown 渲染依赖）
  const WORK_FLOW_COMPAT_MD = `
  <h2>模型兼容性</h2>
  <blockquote>流萤会根据不同厂商自动选择对应的 Structured Output Profile。</blockquote>
  <table>
    <thead>
      <tr><th>厂商</th><th>支持状态</th><th>档位</th><th>已实测模型</th><th>说明</th></tr>
    </thead>
    <tbody>
      <tr><td>OpenAI</td><td>⚠️ 文档适配</td><td>A</td><td>-</td><td>已完成官方协议适配，等待实测。</td></tr>
      <tr><td>Claude</td><td>⚠️ 文档适配</td><td>A</td><td>-</td><td>已完成官方协议适配，等待实测。</td></tr>
      <tr><td>Kimi</td><td>✅ 已实测</td><td>A</td><td>K2.6、K2.7 Code</td><td>推荐普通 API，Coding 端点不建议用于 Work。</td></tr>
      <tr><td>DeepSeek</td><td>✅ 已实测</td><td>B</td><td>V4.1 Flash、V4 Pro</td><td>推荐，速度快、稳定。</td></tr>
      <tr><td>Qwen</td><td>✅ 已实测</td><td>B</td><td>Qwen3.7 Max</td><td>推荐，表现稳定。</td></tr>
      <tr><td>GLM</td><td>✅ 已实测</td><td>B</td><td>GLM 5.1、5.2</td><td>推荐，4.7 不建议。</td></tr>
      <tr><td>MiMo</td><td>✅ 已实测</td><td>B</td><td>MiMo 2.5、2.5 Pro</td><td>推荐，表现稳定。</td></tr>
      <tr><td>MiniMax</td><td>✅ 已实测</td><td>M</td><td>MiniMax M3</td><td>推荐，需使用 M 档适配。</td></tr>
      <tr><td>OpenRouter</td><td>⚠️ 文档适配</td><td>D</td><td>-</td><td>聚合网关，型号由所选模型决定，未实测；请自行验证。</td></tr>
      <tr><td>其他模型</td><td>⚠️ 文档适配</td><td>D</td><td>-</td><td>使用通用兼容模式，请自行验证。</td></tr>
    </tbody>
  </table>
  <h3>档位说明</h3>
  <ul>
    <li><strong>A</strong>：原生 JSON Schema / Function Calling</li>
    <li><strong>B</strong>：JSON Object + 本地校验</li>
    <li><strong>M</strong>：MiniMax 专用适配</li>
    <li><strong>D</strong>：通用兼容模式（未知模型 / 自定义端点）</li>
  </ul>
  `.trim();

  function buildWorkFlowAdaptBody(): string {
    return [
      '<div class="custom-endpoint-guide-warning work-flow-adapt-meta">',
      "  <strong>模型厂商 Work 流程适配</strong>",
      '  <span class="work-flow-adapt-date">最新更新于 2026/7/24</span>',
      "</div>",
      `<div class="work-flow-adapt-table">${WORK_FLOW_COMPAT_MD}</div>`,
    ].join("\n");
  }

  workFlowAdaptBtn?.addEventListener("click", () => {
    void showHtmlModal({
      title: t("settings.workFlow.adaptTitle"),
      icon: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8"/><path d="M12 10.5V17" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="7.25" r="1.1" fill="currentColor"/></svg>',
      htmlBody: buildWorkFlowAdaptBody(),
    });
  });

  baseUrlResetBtn.addEventListener("click", () => {
    const chosen = findPreset(apiState.activeProvider);
    if (!chosen) return;
    baseUrlInput.value = presetAddress(chosen, transportSelect.value as ApiTransport, chosen.baseUrl);
    updateEndpointPreview();
    syncFetchAvailability();
    setSaveStatus(t("settings.api.baseUrlResetOk"));
    updateProfileDraftState();
  });

  function changeTransport(): void {
    const chosen = findPreset(apiState.activeProvider);
    const stripSlash = (url: string): string => url.replace(/\/$/, "");
    const address = stripSlash(baseUrlInput.value.trim());
    const known = [chosen.baseUrl, chosen.anthropicBaseUrl].filter((url): url is string => Boolean(url)).map(stripSlash);
    const protocol = transportSelect.value;
    if (protocol === "ollama-native" && (!address || address === LOCAL_ENDPOINT_PRESETS.ollama.baseUrl)) {
      baseUrlInput.value = OLLAMA_NATIVE_DEFAULT_BASE;
    } else if (known.includes(address) || address === GOOGLE_GENAI_DEFAULT_BASE || !address) {
      if (protocol === "google-genai") baseUrlInput.value = GOOGLE_GENAI_DEFAULT_BASE;
      else if (chosen.transport === "google-genai" && protocol === "openai") baseUrlInput.value = GOOGLE_GENAI_DEFAULT_BASE + "/openai";
      else if (protocol === "anthropic" && chosen.anthropicBaseUrl) baseUrlInput.value = chosen.anthropicBaseUrl;
      else if (protocol === "openai" || protocol === "responses") baseUrlInput.value = chosen.baseUrl;
    }
    toggleAnthropicNativeDraft(chosen.providerName, protocol);
    toggleGoogleCacheDraft(protocol, modelInput.value);
    toggleOllamaNativeDraft(getCustomEndpointMode(chosen.providerName) === "local", protocol);
    syncFetchAvailability();
    syncLocalPresetSelection();
    updateEndpointPreview();
    if (protocol === "anthropic" && !chosen.anthropicBaseUrl && chosen.transport !== "anthropic") {
      transportHint.textContent = t("settings.api.anthropicHintMissing");
    }
    setSaveStatus(t("settings.status.dirty"));
    updateProfileDraftState();
  }
  function syncLocalPresetSelection(): void {
    if (!localLlmPresets) return;
    const currentUrl = baseUrlInput.value.trim().replace(/\/+$/, "");
    selectButtons(localLlmPresets, "[data-local-preset]", button => {
      const preset = LOCAL_ENDPOINT_PRESETS[button.dataset.localPreset ?? ""];
      return Boolean(preset && preset.baseUrl === currentUrl && preset.transport === transportSelect.value);
    });
  }

  localLlmPresets?.addEventListener("click", (event) => {
    const choice = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-local-preset]");
    const preset = choice?.dataset.localPreset ? LOCAL_ENDPOINT_PRESETS[choice.dataset.localPreset] : undefined;
    if (!preset) return;
    baseUrlInput.value = preset.baseUrl;
    transportSelect.value = preset.transport;
    toggleOllamaNativeDraft(true, preset.transport);
    toggleGoogleCacheDraft(preset.transport, modelInput.value);
    syncFetchAvailability();
    updateEndpointPreview();
    syncLocalPresetSelection();
    updateProfileDraftState();
  });

  baseUrlInput.addEventListener("input", () => {
    updateEndpointPreview();
    syncLocalPresetSelection();
  });
  transportSelect.addEventListener("change", changeTransport);
  document.getElementById("google-cache-opt-in")?.addEventListener("change", updateProfileDraftState);
  modelInput.addEventListener("input", () => {
    toggleGoogleCacheDraft(transportSelect.value, modelInput.value);
    if (transportSelect.value === "google-genai") updateEndpointPreview();
  });


  return { fillPresetOptions, findPreset, applyPreset, getCurrentModelValue, getApiKeyForRequest, validateActiveCustomEndpoint };
}
