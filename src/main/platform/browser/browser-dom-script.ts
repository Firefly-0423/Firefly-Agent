import type { BrowserDomInput } from "../../../shared/manual-browser";
import { ACCOUNT_ACTION_LABEL_SOURCE, ACCOUNT_PATH_SOURCE, SENSITIVE_FIELD_SOURCE } from "../../../shared/browser-account-policy";
/** Only ordinary anchor links are retargeted. Let Chromium perform the
 * default navigation, including site cancellation and Main's existing guards.
 */
const ordinaryLink = String.raw`
  // HTML target: an explicit attribute wins, even when it is empty.
  // https://html.spec.whatwg.org/multipage/semantics.html#the-base-element
  const anchorTarget = a => (a.getAttribute('target') ?? a.ownerDocument.querySelector('base[target]')?.getAttribute('target') ?? '').toLowerCase();
  const blankAnchor = a => a instanceof HTMLAnchorElement && a.isConnected && a.hasAttribute('href')
    && anchorTarget(a) === '_blank' && !a.hasAttribute('download');
  const useCurrentTab = a => {
    if (!blankAnchor(a)) return;
    const target = a.getAttribute('target');
    a.setAttribute('target', '_self');
    setTimeout(() => {
      if (a.getAttribute('target') !== '_self') return;
      if (target === null) a.removeAttribute('target');
      else a.setAttribute('target', target);
    }, 0);
  };
`;
/** The manual path handles real Chromium clicks only, not script popups or
 * synthetic DOM clicks. All window creation remains denied in Main.
 */
export function browserOrdinaryLinkScript(): string {
  return String.raw`(() => {
    ${ordinaryLink}
    if (location.protocol !== 'https:' || globalThis.__fireflyOrdinaryLinkDocument === document) return;
    globalThis.__fireflyOrdinaryLinkDocument = document;
    window.addEventListener('click', event => {
      if (!event.isTrusted || event.defaultPrevented || event.button !== 0
        || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const anchor = event.composedPath().find(node => node instanceof HTMLAnchorElement);
      if (!blankAnchor(anchor)) return;
      try {
        const url = new URL(anchor.href);
        if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return;
        // Public/private host policy belongs to Main's existing native navigation guard.
      } catch { return; }
      useCurrentTab(anchor);
    }, true);
  })()`;
}

/** Fixed source in an isolated world. Only JSON data crosses this boundary;
 * callers cannot supply JavaScript, selectors, evaluation expressions or a CDP command.
 */
const operation = String.raw`((input, captureVisual) => {
  ${ordinaryLink}
  const denied = () => ({ok:false});
  if (location.href !== input.url || location.protocol !== 'https:') return denied();
  const sensitive = new RegExp(${JSON.stringify(SENSITIVE_FIELD_SOURCE)}, 'i');
  const account = new RegExp(${JSON.stringify(ACCOUNT_PATH_SOURCE)}, 'i');
  try { if (account.test(decodeURIComponent(location.pathname))) return denied(); } catch { return denied(); }
  const accountAction = new RegExp(${JSON.stringify(ACCOUNT_ACTION_LABEL_SOURCE)}, 'i');
  const safeUrl = value => {
    try {
      const u = new URL(value, location.href);
      if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || account.test(decodeURIComponent(u.pathname))) return false;
      if (input.hosts) return input.hosts.includes(u.hostname);
      const h = u.hostname.toLowerCase();
      if (h === 'localhost' || h === '[::1]' || h.includes(':') || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(h)) return false;
      return true;
    } catch { return false; }
  };
  const visible = el => {
    if (!el.isConnected || el.closest('[hidden],[inert]')) return false;
    for (let node = el; node; node = node.parentElement) { const style = getComputedStyle(node); if (style.display === 'none' || style.visibility === 'hidden') return false; }
    return true;
  };
  const textInput = el => (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && ['text','search','url'].includes(el.type)))
    && !el.disabled && !el.readOnly && !sensitive.test([el.name,el.id,el.autocomplete,el.getAttribute('aria-label'),el.getAttribute('placeholder')].join(' '))
    && !el.closest('form')?.querySelector('input[type=password],input[autocomplete=one-time-code],input[autocomplete^=cc-],input[type=file]');
  // Deliberately narrow: an explicit search form, one query field, and a
  // conventional search endpoint. GET alone does not make arbitrary forms safe.
  const searchSubmit = el => {
    const form = el.form;
    if (!form || !(form.getAttribute('role') === 'search' || form.closest('search'))
      || form.method.toLowerCase() !== 'get' || (form.target && form.target !== '_self')
      || ['formaction','formmethod','formtarget','formenctype'].some(name => el.hasAttribute(name))
      || el.name || !safeUrl(form.action) || !/^\/search\/?$/.test(new URL(form.action).pathname)) return false;
    const fields = Array.from(form.elements).filter(field => !field.disabled && field !== el
      && !(field.tagName === 'BUTTON' && !field.name));
    return fields.length === 1 && fields[0].tagName === 'INPUT' && fields[0].type === 'search'
      && ['q','query','search'].includes(fields[0].name) && textInput(fields[0]);
  };
  const clickable = el => {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('[download]') || accountAction.test(el.getAttribute('aria-label') || el.innerText || el.textContent || '')) return false;
    const a = el.closest('a[href]');
    if (a) return safeUrl(a.href) && !a.download && (!anchorTarget(a) || anchorTarget(a) === '_self' || blankAnchor(a));
    if (el.tagName === 'BUTTON' && el.type === 'submit' && el.form) return searchSubmit(el);
    if (el.tagName === 'INPUT') return false;
    return ['BUTTON','SUMMARY'].includes(el.tagName) || el.getAttribute('role') === 'button';
  };
  if (input.kind === 'observe') {
    const refs = new Map(), elements = [];
    for (const el of document.querySelectorAll('a[href],button,input,textarea,summary,[role=button]')) {
      if (elements.length >= 160) break;
      if (!visible(el) || !(textInput(el) || clickable(el))) continue;
      const ref = String(elements.length + 1); refs.set(ref, el);
      const name = (el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('placeholder') || el.name || '').trim().slice(0,200);
      elements.push({ref,tag:el.tagName.toLowerCase(),role:el.getAttribute('role') || (textInput(el)?'textbox':el.tagName==='A'?'link':'button'),name,
        ...(textInput(el)?{value:el.value.slice(0,1000)}:{}), ...(el.tagName==='A'?{href:el.href.slice(0,2048)}:{})});
    }
    globalThis.__fireflyBrowserDom = {snapshotId:input.snapshotId,document,refs};
    const body = document.body;
    let text = body?.innerText;
    if (text === undefined && body) { const copy = body.cloneNode(true); for(const hidden of copy.querySelectorAll('script,style,noscript,template,[hidden]')) hidden.remove(); text=copy.textContent; }
    return {snapshotId:input.snapshotId,url:location.href,title:document.title.slice(0,500),text:(text || '').slice(0,20000),elements};
  }
  const state = globalThis.__fireflyBrowserDom;
  if (!state || state.document !== document || state.snapshotId !== input.snapshotId) return denied();
  if (input.kind === 'scroll') {
    if (document.visibilityState !== 'visible' || !['up','down'].includes(input.direction)
      || (input.distance !== undefined && !['small','half','page'].includes(input.distance))) return denied();
    const root = document.scrollingElement;
    const noScroll = () => ({outcome:'not_scrollable',deltaY:0});
    if (!root) return noScroll();
    const viewport = root.clientHeight, max = root.scrollHeight - viewport;
    const rootOverflow = getComputedStyle(root).overflowY;
    const overflow = root === document.documentElement && (!rootOverflow || rootOverflow === 'visible') && document.body
      ? getComputedStyle(document.body).overflowY : rootOverflow;
    if (viewport <= 0 || max <= 0 || overflow === 'hidden' || overflow === 'clip') return noScroll();
    const before = root.scrollTop, sign = input.direction === 'down' ? 1 : -1;
    if ((sign < 0 && before <= 0) || (sign > 0 && before >= max - 0.5)) return {outcome:'boundary',deltaY:0};
    const fraction = input.distance === 'small' ? 0.25 : input.distance === 'page' ? 1 : 0.5;
    root.scrollBy({top:sign * Math.max(1,Math.round(viewport * fraction)),behavior:'instant'});
    const deltaY = root.scrollTop - before;
    return deltaY * sign > 0 ? {outcome:'moved',deltaY} : denied();
  }
  const el = state.refs.get(input.ref);
  if (!el || !visible(el)) return denied();
  // Presentation receipt only; never another query or a prerequisite for an action.
  // Only the already-authorized target. Clipped/obscured/unmeasurable targets
  // have no marker. No text, selectors, href or input value are included.
  const visualTarget = () => {
    if (!captureVisual) return {};
    try {
      if (window.visualViewport && window.visualViewport.scale !== 1) return {};
      const rect = el.getBoundingClientRect(), viewportWidth = innerWidth, viewportHeight = innerHeight;
      if (![rect.x,rect.y,rect.width,rect.height,viewportWidth,viewportHeight].every(Number.isFinite)) return {};
      const x = Math.max(0,rect.left), y = Math.max(0,rect.top);
      const right = Math.min(viewportWidth,rect.right), bottom = Math.min(viewportHeight,rect.bottom);
      const width = right - x, height = bottom - y;
      if (width <= 0 || height <= 0 || !el.contains(document.elementFromPoint(x + width/2,y + height/2))) return {};
      return { visualTarget: { x,y,width,height,viewportWidth,viewportHeight } };
    } catch { return {}; }
  };
  if (input.kind === 'click' && clickable(el)) {
    const visual = visualTarget();
    const anchor = el.closest('a[href]');
    useCurrentTab(anchor);
    // Navigation API identifies the actual link source, unlike a URL or
    // matching renderer window-open event. Listen only during this click.
    // https://html.spec.whatwg.org/multipage/nav-history-apis.html#dom-navigateevent-sourceelement
    const nav = window.navigation;
    if (!(anchor instanceof HTMLAnchorElement) || !nav) { el.click(); return {ok:true,...visual}; }
    const href = anchor.href;
    let event, count = 0;
    const record = value => { if (++count === 1) event = value; };
    nav.addEventListener('navigate', record);
    try { el.click(); } finally { nav.removeEventListener('navigate', record); }
    if (count === 1 && event.isTrusted && event.sourceElement === anchor &&
      !event.defaultPrevented && !event.signal.aborted && event.downloadRequest === null &&
      event.formData === null && ['push','replace'].includes(event.navigationType) &&
      event.destination.url === href && safeUrl(href)) {
      return {ok:true,navigation:{url:href},...visual};
    }
    return {ok:true,...visual};
  }
  if (input.kind === 'type' && textInput(el) && typeof input.text === 'string' && input.text.length <= 4000) {
    const visual = visualTarget();
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,input.text);
    el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return {ok:true,...visual};
  }
  return denied();
})`;
export function browserDomScript(input: BrowserDomInput, captureVisual = false): string { return `${operation}(${JSON.stringify(input)}${captureVisual === true ? ",true" : ""})`; }
