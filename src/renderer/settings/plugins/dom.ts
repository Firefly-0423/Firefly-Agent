// 元素在模块加载时绑定，空值约定由各面板决定。
function control<T extends HTMLElement | null>(id: string): T {
  return document.getElementById(id) as T;
}

export const musicEnabledCheckbox = control<HTMLInputElement | null>("plugin-music-enabled");
export const permissionBlocksWrap = control<HTMLElement | null>("plugin-file-permission");
export const permissionNote = control<HTMLElement | null>("plugin-file-note");
