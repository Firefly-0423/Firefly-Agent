// Chromium does not repaint a custom ::-webkit-scrollbar-thumb when only the container's :hover changes, so the thumb would stay
// hidden (or stuck visible). Toggling an attribute on the scroller does restyle it; the CSS keys the thumb colour on that attribute.
export const SCROLLBAR_ACTIVE_ATTR = "data-scrollbar-active";
export const SCROLL_LINGER_MS = 800;

export function revealScrollbarOnHover(scroller: HTMLElement): void {
  let pointerInside = false;
  let focusInside = false;
  let scrolling = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sync = () => scroller.toggleAttribute(SCROLLBAR_ACTIVE_ATTR, pointerInside || focusInside || scrolling);
  scroller.addEventListener("pointerenter", () => { pointerInside = true; sync(); });
  scroller.addEventListener("pointerleave", () => { pointerInside = false; sync(); });
  scroller.addEventListener("focusin", () => { focusInside = true; sync(); });
  scroller.addEventListener("focusout", event => {
    if (!scroller.contains(event.relatedTarget as Node | null)) { focusInside = false; sync(); }
  });
  scroller.addEventListener("scroll", () => {
    scrolling = true;
    sync();
    clearTimeout(timer);
    timer = setTimeout(() => { scrolling = false; sync(); }, SCROLL_LINGER_MS);
  });
}
