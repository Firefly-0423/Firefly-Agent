import { isLocalModelEndpoint } from "../../../shared/custom-endpoint-state";
import type {} from "../../global";
import { type ApiTransport } from "../../../shared/api-endpoint";
import { presetModelsForEndpoint } from "../../../shared/model-presets";
import { apiState } from "./state";
import { createModelPicker, type PickerModel } from "./model-picker";
import { createInputModalitiesPanel, type InputModalitiesPanel } from "./input-modalities";
import { inputModalitiesSelect, inputModalitiesHint } from "./dom";
import type { InputModality } from "../../../shared/input-modalities";
import { apiKeyInput, baseUrlInput, modelInput, modelInputSuggestions, contextWindowInput, transportSelect, fetchModelsBtn, fetchModelsStatus, fetchModelsPicker, fetchModelsSearch, fetchModelsList, fetchModelsEmpty } from "./dom";
import { suggestContextWindowForModel } from "./context-window-suggestion";
import type { ModelPreset } from "../shared/types";
import { t } from "../i18n";

export function initFetchModelsController(hooks: { updateProfileDraftState: () => void; getApiKeyForRequest: () => string }) {
  const { updateProfileDraftState, getApiKeyForRequest } = hooks;
  // 表单每次被填成另一个档案 / 厂商，就作废还在路上的“获取模型列表”，并收起上一个档案的候选列表。
  // 输入类型面板：三态控件 + 生效结果说明；状态与保存口径见 api/input-modalities.ts。
  const inputModalities: InputModalitiesPanel = createInputModalitiesPanel({ select: inputModalitiesSelect, hint: inputModalitiesHint }, {
    getProvider: () => apiState.activeProvider,
    getModel: () => modelInput.value.trim(),
    resolve: (input) => window.settings?.resolveInputModalities?.(input) ?? Promise.resolve(undefined),
    t: (key) => t(key),
    onChange: () => updateProfileDraftState(),
  });
  /** 最近一次“获取模型列表”给出的各型号输入模态；选中某个型号时记为厂商接口记录。 */
  const fetchedInputModalities = new Map<string, InputModality[] | undefined>();
  const fetchedContextWindows = new Map<string, number | undefined>();
  /** The endpoint the fetched context windows came from: a window only fits models served there. */
  let fetchedEndpoint = "";
  const currentEndpoint = (): string => JSON.stringify([apiState.activeProvider, baseUrlInput.value.trim(), transportSelect.value]);
  const fetchedContextWindow = (id: string): number | undefined =>
    currentEndpoint() === fetchedEndpoint ? fetchedContextWindows.get(id) : undefined;
  let fetchModelsGeneration = 0;
  let closeFetchedModelPicker: () => void = () => {};
  const directory = document.getElementById("model-directory-items")!;
  const manage = document.getElementById("model-manage")!;
  let selected: string[] = [];
  let fetched: readonly PickerModel[] = [];
  function showCatalog(ids: string[]): void {
    catalogEndpoint = currentEndpoint();
    selected = [...new Set(ids.filter(Boolean))];
    directory.replaceChildren();
    modelInput.readOnly = selected.length > 0;
    modelInput.removeAttribute("list");
    if (!selected.length) modelInput.setAttribute("list", modelInputSuggestions.id);
    for (const id of selected) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ff-btn ff-btn--secondary";
      button.dataset.choice = id;
      button.textContent = id;
      button.title = id;
      button.addEventListener("click", () => pickModel(id));
      directory.append(button);
    }
    syncChoices();
  }
  function syncChoices() {
    for (const button of directory.querySelectorAll<HTMLButtonElement>("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.choice === modelInput.value.trim()));
    }
  }
  function pickModel(id: string) {
    if (!id) return;
    const old = modelInput.value.trim();
    let windows = modelWindows();
    const local = isLocalModelEndpoint({ provider: apiState.activeProvider, baseUrl: baseUrlInput.value });
    if (local && old !== id) {
      if (old && contextWindowInput.value) windows = { ...windows, [old]: contextWindowInput.valueAsNumber };
      contextWindowInput.value = Object.hasOwn(windows, id) ? String(windows[id]) : "";
    }
    modelInput.value = id;
    modelInput.dispatchEvent(new Event("input", { bubbles: true }));
    renderWindows(windows);
    updateProfileDraftState();
  }
  function fillModelSuggestions(models: readonly PickerModel[]): void {
    modelInputSuggestions.replaceChildren();
    for (const model of models) modelInputSuggestions.append(new Option(model.name ?? model.id, model.id));
  }
  const fields = document.getElementById("model-window-fields");
  const list = document.getElementById("model-window-list");
  function modelWindows(): Record<string, number> {
    const entries = Array.from(list?.querySelectorAll<HTMLInputElement>("input[data-model-window]") ?? []);
    return Object.fromEntries(entries.filter(field => field.value).map(field => [field.dataset.modelWindow!,field.valueAsNumber]));
  }
  function renderWindows(values = modelWindows()): void {
    if (!fields || !list) return;
    list.replaceChildren();
    fields.hidden = true;
    if (!isLocalModelEndpoint({provider:apiState.activeProvider, baseUrl:baseUrlInput.value})) return;
    for (const id of selected) {
      if (id === modelInput.value.trim()) continue;
      const row = document.createElement("label");
      row.textContent = id;
      const input = document.createElement("input");
      input.className = "ff-input";
      input.type = "number";
      input.min = "1";
      input.max = "1000000";
      input.dataset.modelWindow = id;
      if (Object.hasOwn(values,id)) input.value = String(values[id]);
      input.addEventListener("input", updateProfileDraftState);
      row.append(input);
      list.append(row);
    }
    fields.hidden = !list.childElementCount;
  }

  let catalogEndpoint = "";
  function resetCatalog(): void {
    if (catalogEndpoint === currentEndpoint()) return;
    ++fetchModelsGeneration;
    closeFetchedModelPicker();
    fetched = [];
    fetchedInputModalities.clear();
    fetchedContextWindows.clear();
    const ids = presetModelsForEndpoint(apiState.activeProvider, baseUrlInput.value);
    showCatalog([]);
    renderWindows({});
    fillModelSuggestions(ids.map(id => ({ id })));
  }
  baseUrlInput.addEventListener("input", resetCatalog);
  function fillModelOptions(preset: ModelPreset, preferredModel?: string): void {
    ++fetchModelsGeneration;
    fetched = [];
    fetchedInputModalities.clear();
    fetchedContextWindows.clear();
    closeFetchedModelPicker();
    if (fetchModelsStatus) {
      fetchModelsStatus.textContent = "";
      fetchModelsStatus.classList.remove("is-error", "is-ok");
    }
    const saved = apiState.profiles.find(item => item.id === apiState.editingProfileId && item.provider === preset.providerName);
    const ids = saved?.availableModels ?? presetModelsForEndpoint(preset.providerName, baseUrlInput.value);
    showCatalog(saved ? [saved.model, ...ids] : []);
    fillModelSuggestions(ids.map(id => ({ id })));
    modelInput.value = preferredModel ?? preset.mainModels[0] ?? "";
    renderWindows(saved?.modelWindows ?? {});
    syncChoices();
    inputModalities.modelChanged();
  }

  let fetching = false;
  const clearCredential = document.querySelector<HTMLInputElement>("#api-key-clear");
  function syncFetchAvailability(): void {
    resetCatalog();
    manage.disabled = fetching;
    if (fetchModelsBtn) fetchModelsBtn.disabled = fetching || Boolean(clearCredential?.checked);
  }
  function bind(): void {
    // ── 从厂商获取模型列表：型号由接入的厂商决定，预设只是拉不到时的兜底建议 ──
    if (!fetchModelsPicker || !fetchModelsSearch || !fetchModelsList || !fetchModelsEmpty) return;
    const modelPicker = createModelPicker({
      root: fetchModelsPicker, search: fetchModelsSearch, list: fetchModelsList, empty: fetchModelsEmpty, trigger: fetchModelsBtn,
    }, ids => {
      const current = modelInput.value.trim();
      showCatalog(ids);
      fillModelSuggestions(ids.map(id => ({ id })));
      pickModel(ids.includes(current) ? current : ids[0]);
    });
    closeFetchedModelPicker = () => modelPicker.close();
    manage.addEventListener("click", () => {
      const presets = presetModelsForEndpoint(apiState.activeProvider, baseUrlInput.value);
      modelPicker.open(fetched.length ? fetched : presets.map(id => ({ id })), availableModels(), manage);
    });
    modelInput.addEventListener("input", () => {
      const typed = modelInput.value.trim();
      syncChoices();
      renderWindows();
      inputModalities.modelChanged();
      // 原生 datalist 选中（或手填成了列表里的 id）不会经过自定义选择器；
      // 只要这个 id 是刚拉取到的厂商模型，就按厂商返回的模态记录，避免图片能力被静默丢掉。
      if (fetchedInputModalities.has(typed)) inputModalities.picked(typed, fetchedInputModalities.get(typed));
      if (suggestContextWindowForModel(contextWindowInput, fetchedContextWindow(typed))) {
        updateProfileDraftState();
      }
    });
    function fetchModelsErrorText(error: string): string {
      const status = /^HTTP_(\d+)$/.exec(error)?.[1];
      if (status === "401" || status === "403") return t("settings.panel.api.field.model.fetch.unauthorized", { status });
      if (status === "404") return t("settings.panel.api.field.model.fetch.notFound");
      if (status) return t("settings.panel.api.field.model.fetch.http", { status });
      if (error === "MISSING_API_KEY" || error === "MISSING_BASE_URL") return t("settings.panel.api.field.model.fetch.needKey");
      if (error === "TIMEOUT") return t("settings.panel.api.field.model.fetch.timeout");
      if (error === "OLLAMA_NATIVE_MODEL_LIST_UNAVAILABLE") return t("settings.ollamaNative.invalidEndpoint");
      if (error === "BAD_RESPONSE") return t("settings.panel.api.field.model.fetch.empty");
      return t("settings.panel.api.field.model.fetch.network");
    }
    const invalidateListing = () => {
      ++fetchModelsGeneration;
      fetched = [];
      fetchedInputModalities.clear();
      fetchedContextWindows.clear();
      modelPicker.close();
      if (fetchModelsStatus) fetchModelsStatus.textContent = "";
      fillModelSuggestions((selected.length ? selected : presetModelsForEndpoint(apiState.activeProvider, baseUrlInput.value)).map(id => ({ id })));
      syncFetchAvailability();
    };
    apiKeyInput.addEventListener("input", invalidateListing);
    clearCredential?.addEventListener("change", invalidateListing);
    fetchModelsBtn?.addEventListener("click", async () => {
      if (!fetchModelsBtn || !fetchModelsStatus || fetching || clearCredential?.checked) return;
      const show = (text: string, tone: "" | "is-error" | "is-ok" = "") => {
        fetchModelsStatus.textContent = text;
        fetchModelsStatus.classList.remove("is-error", "is-ok");
        if (tone) fetchModelsStatus.classList.add(tone);
      };
      show(t("settings.panel.api.field.model.fetch.loading"));
      modelPicker.close();
      fetching = true;
      syncFetchAvailability();
      const generation = fetchModelsGeneration;
      const requestedEndpoint = currentEndpoint();
      try {
        const result = await settings.fetchModels?.({
          provider: apiState.activeProvider,
          baseUrl: baseUrlInput.value.trim(),
          apiKey: getApiKeyForRequest(),
          ...(apiState.editingProfileId ? { profileId: apiState.editingProfileId } : {}),
          explicitTransport: transportSelect.value as ApiTransport,
        });
        // 等待期间切到了别的档案：结果属于上一个档案，丢掉，不要写进现在这个档案的候选里
        if (generation !== fetchModelsGeneration) return;
        if (clearCredential?.checked) { show(""); return; }
        // The address changed while waiting: these models belong to the old endpoint.
        if (currentEndpoint() !== requestedEndpoint) { show(""); return; }
        if (!result) { show(fetchModelsErrorText("NETWORK"), "is-error"); return; }
        if (!result.ok) { show(fetchModelsErrorText(result.error), "is-error"); return; }
        fetchedInputModalities.clear();
        fetchedContextWindows.clear();
        for (const model of result.models) {
          fetchedInputModalities.set(model.id, model.inputModalities);
          fetchedContextWindows.set(model.id, model.contextWindowTokens);
        }
        fetchedEndpoint = requestedEndpoint;
        fetched = result.models;
        if (!selected.length) fillModelSuggestions(fetched);
        modelPicker.open(fetched, availableModels());
        show(t("settings.panel.api.field.model.fetch.done", { count: result.models.length }), "is-ok");
      } catch {
        if (generation === fetchModelsGeneration) show(fetchModelsErrorText("NETWORK"), "is-error");
      } finally {
        fetching = false;
        syncFetchAvailability();
      }
    });

  }
  function availableModels(): string[] {
    const ids = catalogEndpoint === currentEndpoint() ? selected : [];
    return [...new Set([modelInput.value.trim(), ...ids].filter(Boolean))];
  }
  return { inputModalities, fillModelOptions, syncFetchAvailability, availableModels, modelWindows, bind };
}
