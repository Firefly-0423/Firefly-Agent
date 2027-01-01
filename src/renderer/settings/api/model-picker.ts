import { t } from "../i18n";
import type { InputModality } from "../../../shared/input-modalities";

export interface PickerModel {
  id: string;
  name?: string;
  /** 厂商声明的输入模态；picker 本身不展示，选中时由设置页读取（见 input-modalities.ts）。 */
  inputModalities?: readonly InputModality[];
}

/** 按 id 和展示名做不区分大小写的包含匹配；空查询返回全部。 */
export function filterPickerModels(models: readonly PickerModel[], query: string): PickerModel[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...models];
  return models.filter((model) => model.id.toLowerCase().includes(needle) || (model.name ?? "").toLowerCase().includes(needle));
}

export interface ModelPickerElements {
  root: HTMLElement;
  search: HTMLInputElement;
  list: HTMLElement;
  empty: HTMLElement;
  /** Esc 收起列表时恢复焦点的目标元素（如触发按钮）。 */
  trigger?: HTMLElement | null;
}

export function createModelPicker(elements: ModelPickerElements, onApply: (ids: string[]) => void) {
  const { root, search, list, empty, trigger } = elements;
  const button = (id: string) => root.querySelector<HTMLButtonElement>("#" + id)!;
  const all = button("model-picker-all");
  const apply = button("model-picker-apply");
  const manual = root.querySelector<HTMLInputElement>("#model-manual")!;
  const count = root.querySelector<HTMLElement>("#model-count")!;
  let candidates: PickerModel[] = [];
  let selected = new Set<string>();
  let restore: HTMLElement | null = null;
  const visible = () => filterPickerModels(candidates, search.value);

  function close(focus = false) {
    if (root.hidden) return;
    root.hidden = true;
    if (root instanceof HTMLDialogElement && root.open) root.close();
    document.removeEventListener("keydown", escape);
    if (focus) (restore ?? trigger)?.focus();
  }
  function escape(event: KeyboardEvent) {
    if (!root.isConnected) { document.removeEventListener("keydown", escape); return; }
    if (event.key !== "Escape" || root.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  }
  function sync() {
    const rows = visible();
    all.disabled = !rows.length;
    all.textContent = t(rows.length && rows.every(row => selected.has(row.id)) ? "settings.api.clearAll" : "settings.api.selectAll");
    apply.disabled = !selected.size || selected.size > 1001;
    count.textContent = apply.disabled ? t("settings.api.selectionLimit") : t("settings.api.selectedCount", { count: selected.size });
  }
  function render() {
    list.replaceChildren();
    for (const model of visible()) {
      const row = document.createElement("label");
      row.className = "model-picker__item";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.dataset.modelId = model.id;
      box.checked = selected.has(model.id);
      box.addEventListener("change", () => {
        if (box.checked) selected.add(model.id);
        else selected.delete(model.id);
        sync();
      });
      const label = document.createElement("span");
      label.className = "model-picker__id";
      label.textContent = model.id;
      row.append(box, label);
      if (model.name && model.name !== model.id) {
        const name = document.createElement("span");
        name.className = "model-picker__name";
        name.textContent = model.name;
        row.append(name);
      }
      row.title = [model.id, model.name].filter(Boolean).join(" · ");
      list.append(row);
    }
    empty.hidden = !!list.childElementCount;
    sync();
  }
  all.addEventListener("click", () => {
    const rows = visible();
    const clear = rows.every(row => selected.has(row.id));
    for (const { id } of rows) {
      if (clear) selected.delete(id);
      else selected.add(id);
    }
    render();
  });
  function add() {
    const id = manual.value.trim();
    if (!id || id.length > 256 || /[\x00-\x1f]/.test(id)) return;
    if (!candidates.some(row => row.id === id)) candidates.unshift({ id });
    selected.add(id);
    search.value = manual.value = "";
    render();
    manual.focus();
  }
  button("model-add").addEventListener("click", add);
  button("model-picker-cancel").addEventListener("click", () => close(true));
  apply.addEventListener("click", () => {
    if (apply.disabled) return;
    close(true);
    onApply([...selected]);
  });
  search.addEventListener("input", render);
  root.addEventListener("keydown", escape);
  search.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    list.querySelector<HTMLInputElement>("input")?.click();
  });
  root.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    if (event.target === manual) add();
    else event.target.click();
  });
  root.addEventListener("cancel", () => close(true));
  return {
    open(models: readonly PickerModel[], ids: string[], opener = trigger) {
      restore = opener ?? null;
      selected = new Set(ids);
      const merged = new Map(models.map(model => [model.id, model]));
      for (const id of selected) if (!merged.has(id)) merged.set(id, { id, name: t("settings.api.configured") });
      candidates = [...merged.values()];
      search.value = manual.value = "";
      root.hidden = false;
      if (root instanceof HTMLDialogElement && !root.open) root.showModal?.();
      document.addEventListener("keydown", escape);
      render();
      search.focus();
    },
    close,
  };
}
