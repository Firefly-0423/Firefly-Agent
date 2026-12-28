// 元素在模块加载时绑定，空值约定由各面板决定。
function control<T extends HTMLElement | null>(id: string): T {
  return document.getElementById(id) as T;
}

export const tunFakeIpCompatCheckbox = control<HTMLInputElement | null>("tun-fake-ip-compat-enabled");
export const publicQuerySelect = control<HTMLSelectElement | null>("public-web-query");
export const minimaxVisionCheckbox = control<HTMLInputElement | null>("minimax-vision-enabled");
export const searchMinimaxKeyInput = control<HTMLInputElement | null>("search-minimax-key");
export const searchMinimaxRow = control<HTMLElement | null>("search-minimax-row");
