/**
 * Human primitives on the Showdown web client: click, type, press keys, hover
 * (reading the tooltip that appears), pick options, scroll, navigate between
 * rooms and take screenshots. Elements are addressed by the refs ("e12") that
 * observeSite()/collectElements() hand out.
 *
 * Also hosts small in-page helpers (DOM → plain text, log-line cursors) used by
 * observe.ts / lobby.ts (and available to battle code).
 */
import type { Locator, Page } from 'playwright';
import { toID } from '../config.js';
import type { ToolImage } from '../types.js';
import { EVAL_SHIM, type ShowdownSite } from './site.js';
import { REF_ATTR, refLocator, refSelector } from './refs.js';

/** An error meant to be read by an LLM: says what went wrong and what to try next. */
export class SiteActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SiteActionError';
  }
}

// ---------------------------------------------------------------------------
// In-page helpers
// ---------------------------------------------------------------------------

/** Shape of `window.__shoggoth` installed by {@link ensurePageHelpers}. */
export interface PageHelpers {
  version: number;
  /** Plain-text lines of an element as a human reads it (images → alt text, hidden parts skipped). */
  lines(root: Node | null, opts?: { buttons?: boolean; inputs?: boolean }): string[];
  text(root: Node | null, opts?: { buttons?: boolean; inputs?: boolean }): string;
  visible(el: Element | null): boolean;
  /** Ref of an element (assigning a new one if needed), same scheme as refs.ts. */
  ref(el: Element): string;
  /** Number the children of a log container and return the entries after `cursor`. */
  logEntries(inner: Element, cursor: number, opts?: { exclude?: string }): { entries: Array<{ seq: number; lines: string[] }>; max: number; reset: boolean };
  /**
   * Author of a chat line written by a user – the client renders those as
   * `.chat.chatmessage-<userid>` in chat rooms, battle logs and PM windows – or null for
   * server lines (including `chatmessage-` with an empty id, the server's own `~`).
   */
  chatAuthor(el: Element): ChatAuthor | null;
  /** Whether the client lost its connection, and its "You have been disconnected" popup if shown. */
  connection(): ConnectionState;
}

/** Who wrote a chat line (see {@link PageHelpers.chatAuthor}). */
export interface ChatAuthor {
  userid: string;
  /** Display name without the rank symbol. */
  name: string;
  /** Written by the logged-in user (this tab). */
  mine: boolean;
}

/**
 * Connection state of the client. The classic client never reconnects by itself: on a lost
 * connection it sets `app.isDisconnected` and shows a modal popup ("You have been disconnected –
 * … [Reconnect] [Work offline]", or "Couldn't connect to server! [Retry] [Work offline]").
 * "Reconnect"/"Retry" reloads the page; Escape or "Work offline" removes the popup for good.
 */
export interface ConnectionState {
  disconnected: boolean;
  /** The reconnect popup, if it is shown. */
  popup?: {
    text: string;
    /** CSS selector of the popup. */
    selector: string;
    /** Ref of its "Reconnect" / "Retry" button. */
    reconnectRef?: string;
  };
}

/**
 * Runs in the browser. Must be self-contained (it is serialized with toString()).
 */
function installShoggothHelpers(refAttr: string): void {
  const w = window as unknown as Record<string, unknown>;
  const VERSION = 6;
  const existing = w.__shoggoth as { version?: number } | undefined;
  if (existing && existing.version === VERSION) return;

  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'CAPTION', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
    'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
    'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TFOOT', 'THEAD',
    'TR', 'UL',
  ]);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'AUDIO', 'VIDEO', 'CANVAS', 'IFRAME', 'OBJECT', 'svg']);
  const BLOCK_DISPLAYS = new Set(['block', 'list-item', 'table', 'table-row', 'flex', 'grid', 'flow-root', 'table-caption', 'table-row-group', 'table-header-group', 'table-footer-group']);

  const styleOf = (el: Element): CSSStyleDeclaration | null => {
    try {
      return el.isConnected ? getComputedStyle(el) : null;
    } catch {
      return null;
    }
  };

  const lines = (root: Node | null, opts: { buttons?: boolean; inputs?: boolean } = {}): string[] => {
    const out: string[] = [];
    if (!root) return out;
    let line = '';
    const flush = () => {
      const t = line.replace(/[\s ]+/g, ' ').trim();
      if (t) out.push(t);
      line = '';
    };
    const walk = (node: Node, inline: boolean) => {
      if (node.nodeType === 3) {
        line += node.nodeValue ?? '';
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      const tag = el.tagName;
      if (SKIP_TAGS.has(tag)) return;
      const cs = styleOf(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return;
      if (el.getAttribute('aria-hidden') === 'true' && !el.textContent?.trim()) return;
      if (tag === 'BR') {
        if (inline) line += ' ';
        else flush();
        return;
      }
      if (tag === 'IMG') {
        const alt = el.getAttribute('alt') || '';
        if (alt) line += ` ${alt} `;
        return;
      }
      if (tag === 'INPUT') {
        const input = el as HTMLInputElement;
        if (input.type === 'checkbox' || input.type === 'radio') line += input.checked ? '[x] ' : '[ ] ';
        else if (opts.inputs && input.type !== 'hidden' && input.type !== 'password') line += `[${input.value || input.placeholder || '…'}]`;
        return;
      }
      if (tag === 'SELECT') {
        const sel = el as HTMLSelectElement;
        line += ` ${sel.selectedOptions[0]?.textContent ?? ''} `;
        return;
      }
      if ((el.classList.contains('picon') || el.getAttribute('role') === 'img') && !el.textContent?.trim()) {
        const label = el.getAttribute('aria-label') || el.getAttribute('title');
        if (label) line += ` ${label} `;
        return;
      }
      const floated = !!cs && cs.float !== 'none' && cs.float !== '';
      const blockish = !floated && (cs ? BLOCK_DISPLAYS.has(cs.display) : BLOCK_TAGS.has(tag));
      // inside buttons and floated columns everything stays on one line
      const block = blockish && !inline;
      const isButton = tag === 'BUTTON';
      const childInline = inline || floated || isButton;
      if (block) flush();
      else if (blockish) line += ' ';
      if (isButton && opts.buttons) line += ' [';
      for (const child of Array.from(el.childNodes)) walk(child, childInline);
      if (isButton && opts.buttons) line += '] ';
      if (block) flush();
      else if (blockish || floated || (cs && cs.display.startsWith('table-cell'))) line += ' ';
    };
    walk(root, false);
    flush();
    return out.map((l) => l.replace(/\[\s+/g, '[').replace(/\s+\]/g, ']'));
  };

  const visible = (el: Element | null): boolean => {
    if (!el || !el.isConnected) return false;
    if (!(el as HTMLElement).getClientRects().length) return false;
    const cs = styleOf(el);
    return !cs || (cs.visibility !== 'hidden' && cs.display !== 'none');
  };

  const ref = (el: Element): string => {
    const counterHost = w as { __shoggothRefCounter?: number };
    counterHost.__shoggothRefCounter ??= 0;
    let r = el.getAttribute(refAttr);
    if (!r) {
      r = `e${++counterHost.__shoggothRefCounter}`;
      el.setAttribute(refAttr, r);
    }
    return r;
  };

  const logEntries = (inner: Element, cursor: number, opts: { exclude?: string } = {}) => {
    let seq = Number(w.__shoggothLineSeq || 0);
    // A cursor from before a page reload is larger than anything we have numbered: start over.
    const reset = cursor > seq;
    if (reset) cursor = 0;
    const kids = Array.from(inner.children);
    for (const k of kids) {
      if (!k.hasAttribute('data-shoggoth-line')) k.setAttribute('data-shoggoth-line', String(++seq));
    }
    w.__shoggothLineSeq = seq;
    const entries: Array<{ seq: number; lines: string[] }> = [];
    let max = 0;
    for (const k of kids) {
      const n = Number(k.getAttribute('data-shoggoth-line'));
      if (n > max) max = n;
      if (n <= cursor) continue;
      if (opts.exclude && k.matches(opts.exclude)) continue;
      const ls = lines(k, { buttons: true });
      if (ls.length) entries.push({ seq: n, lines: ls });
    }
    return { entries, max: Math.max(max, cursor), reset };
  };

  const myUserid = (): string => {
    try {
      const app = (w as { app?: { user?: { get(k: string): unknown } } }).app;
      return String(app?.user?.get('userid') ?? '');
    } catch {
      return '';
    }
  };

  const chatAuthor = (el: Element) => {
    const cls = typeof el.className === 'string' ? el.className : '';
    const m = /(?:^|\s)chatmessage-([a-z0-9]+)(?=\s|$)/.exec(cls);
    if (!m) return null;
    const userid = m[1]!;
    const u = el.querySelector('.username');
    let name = (u?.getAttribute('data-name') || u?.textContent || el.querySelector('strong')?.textContent || '').replace(/[\s ]+/g, ' ').trim();
    name = name.replace(/:$/, '').replace(/^[+%@*#&~☆★§^‽\s]+/, '').trim();
    const me = myUserid();
    return { userid, name: name || userid, mine: (!!me && me === userid) || el.classList.contains('mine') };
  };

  /** The client's ReconnectPopup: the only popup with a "Work offline" button. */
  const reconnectPopup = (): Element | null => {
    const pops = Array.from(document.querySelectorAll('.ps-popup'));
    for (let i = pops.length - 1; i >= 0; i--) {
      const p = pops[i]!;
      if (Array.from(p.querySelectorAll('button[name=close]')).some((b) => /work offline/i.test(b.textContent ?? ''))) return p;
    }
    return null;
  };

  const counter = w as { __shoggothPopupCounter?: number };
  const connection = () => {
    const app = (w as { app?: { isDisconnected?: boolean; socket?: { readyState?: number } | null } }).app;
    const p = reconnectPopup();
    const rs = app?.socket?.readyState;
    const disconnected = !!p || !!app?.isDisconnected || (typeof rs === 'number' && rs > 1);
    if (!p) return { disconnected };
    let pid = p.getAttribute('data-shoggoth-popup');
    if (!pid) {
      counter.__shoggothPopupCounter = (counter.__shoggothPopupCounter ?? 0) + 1;
      pid = String(counter.__shoggothPopupCounter);
      p.setAttribute('data-shoggoth-popup', pid);
    }
    const btn = p.querySelector('button[type=submit]');
    return {
      disconnected,
      popup: {
        text: lines(p, { buttons: true }).join(' '),
        selector: `.ps-popup[data-shoggoth-popup="${pid}"]`,
        reconnectRef: btn ? ref(btn) : undefined,
      },
    };
  };

  w.__shoggoth = {
    version: VERSION,
    lines,
    text: (root: Node | null, opts?: { buttons?: boolean; inputs?: boolean }) => lines(root, opts).join('\n'),
    visible,
    ref,
    logEntries,
    chatAuthor,
    connection,
  };
}

export const PAGE_HELPERS_SCRIPT = `${EVAL_SHIM}\n(${installShoggothHelpers.toString()})(${JSON.stringify(REF_ATTR)});`;

const helperPages = new WeakSet<Page>();

/**
 * Make `window.__shoggoth` available in the page (and in every future document of it).
 * Cheap to call before each evaluate that needs it.
 */
export async function ensurePageHelpers(page: Page): Promise<void> {
  if (!helperPages.has(page)) {
    helperPages.add(page);
    await page.addInitScript(PAGE_HELPERS_SCRIPT);
  }
  await page.evaluate(PAGE_HELPERS_SCRIPT);
}

// ---------------------------------------------------------------------------
// Connection (the client's "You have been disconnected" popup)
// ---------------------------------------------------------------------------

/** Is the client connected? (`app.isDisconnected` / the socket state / the reconnect popup.) */
export async function connectionState(page: Page): Promise<ConnectionState> {
  await ensurePageHelpers(page);
  return page.evaluate(() => (window as unknown as { __shoggoth: PageHelpers }).__shoggoth.connection());
}

/** What to tell an LLM when the client is disconnected (and how to get back). */
export function disconnectedMessage(state: Pick<ConnectionState, 'popup'>, what = ''): string {
  const popup = state.popup;
  const shown = popup ? ` The client shows: "${popup.text.slice(0, 160)}".` : '';
  const fix = popup?.reconnectRef
    ? `Click the popup's "${/retry/i.test(popup.text) ? 'Retry' : 'Reconnect'}" button (ref ${popup.reconnectRef}; it reloads the page and reconnects), or reload the page`
    : 'Reload the page to reconnect';
  return (
    `${what ? `${what}: ` : ''}the client is disconnected from the game server, so nothing you do in it reaches the server.${shown} ` +
    `${fix}, then take a fresh observation. Do not press Escape or "Work offline" – that removes the only reconnect prompt. ` +
    'In a battle with the timer on you have only about a minute to come back before you lose.'
  );
}

/**
 * Reconnect the way a human does: click "Reconnect" (or "Retry") in the client's disconnected
 * popup – which reloads the page – or, if that popup is gone, reload the page. Waits until the
 * client is connected again. Returns a short description of what was done.
 */
export async function reconnect(site: ShowdownSite, opts: { timeoutMs?: number; force?: boolean } = {}): Promise<string> {
  const { page } = site;
  const before = await connectionState(page);
  if (!before.disconnected && !opts.force) return 'The client is connected; nothing to do.';
  const timeout = opts.timeoutMs ?? 45_000;
  const btn = before.popup?.reconnectRef ? page.locator(refSelector(before.popup.reconnectRef)).first() : undefined;
  let how: string;
  if (btn && (await btn.isVisible().catch(() => false))) {
    const loaded = page.waitForEvent('load', { timeout }).catch(() => undefined);
    await btn.click({ timeout: 5000 });
    await loaded;
    how = `Clicked "${/\bRetry\b/.test(before.popup!.text) ? 'Retry' : 'Reconnect'}" (the page reloaded)`;
  } else {
    await page.reload({ waitUntil: 'load', timeout });
    how = 'Reloaded the page';
  }
  if (typeof site.waitConnected === 'function') {
    try {
      await site.waitConnected(timeout);
    } catch {
      throw new SiteActionError(`${how}, but the client did not connect to the server within ${Math.round(timeout / 1000)}s. Wait a little and try again.`);
    }
  }
  const after = await connectionState(page).catch(() => ({ disconnected: true }) as ConnectionState);
  if (after.disconnected) throw new SiteActionError(`${how}, but the client is still disconnected${after.popup ? ` ("${after.popup.text.slice(0, 120)}")` : ''}. Try again in a moment.`);
  const user = typeof site.currentUser === 'function' ? await site.currentUser().catch(() => undefined) : undefined;
  return (
    `${how}; connected again${user?.name ? ` as ${user.name}${user.named ? '' : ' (a guest – log in again if you had chosen a name)'}` : ''}. ` +
    'Take a fresh observation; if your battle is not open any more, go back to it (navigate to its room id).'
  );
}

/** Throws a SiteActionError if the reconnect popup is shown (so callers never dismiss it). */
export async function assertNoReconnectPopup(page: Page, what: string): Promise<void> {
  const st = await connectionState(page);
  if (st.popup) throw new SiteActionError(disconnectedMessage(st, what));
}

// ---------------------------------------------------------------------------
// Element refs
// ---------------------------------------------------------------------------

/** Locator for an element ref, throwing an actionable error if it is gone. */
export async function locateRef(site: ShowdownSite, ref: string): Promise<Locator> {
  let loc: Locator;
  try {
    loc = refLocator(site.page, String(ref).trim());
  } catch {
    throw new SiteActionError(`"${ref}" is not an element ref. Refs look like "e12"; take a fresh observation (look) to get the current refs.`);
  }
  const n = await loc.count();
  if (n === 0) {
    throw new SiteActionError(
      `No element with ref ${ref} is on the page any more (the page re-rendered or the popup/room closed). Take a fresh observation (look) and use the new refs.`,
    );
  }
  return n > 1 ? loc.first() : loc;
}

interface RefInfo {
  tag: string;
  type: string;
  label: string;
  name: string;
  disabledAttr: boolean;
  visible: boolean;
  editable: boolean;
  isSelect: boolean;
  inPopup: boolean;
}

async function refInfo(loc: Locator): Promise<RefInfo> {
  return loc.evaluate((el) => {
    const he = el as HTMLElement;
    const input = el as HTMLInputElement;
    const tag = el.tagName.toLowerCase();
    const label = (he.innerText || he.getAttribute('aria-label') || he.getAttribute('title') || input.placeholder || input.name || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const rects = he.getClientRects().length > 0;
    const cs = getComputedStyle(he);
    return {
      tag,
      type: (input.type || '').toLowerCase(),
      label,
      name: el.getAttribute('name') || '',
      disabledAttr: !!input.disabled,
      visible: rects && cs.visibility !== 'hidden' && cs.display !== 'none',
      editable:
        he.isContentEditable ||
        tag === 'textarea' ||
        (tag === 'input' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden', 'range', 'color'].includes((input.type || 'text').toLowerCase())),
      isSelect: tag === 'select',
      inPopup: !!el.closest('.ps-popup'),
    };
  });
}

function describe(ref: string, info: RefInfo): string {
  const what = info.tag === 'a' ? 'link' : info.tag;
  return `${ref} (${what}${info.label ? ` "${info.label}"` : ''}${info.name ? ` name=${info.name}` : ''})`;
}

/** Text of the topmost open popup, if any (used to explain blocked clicks). */
async function topPopupText(page: Page): Promise<string | undefined> {
  return page
    .evaluate(() => {
      const pops = Array.from(document.querySelectorAll('.ps-popup')).filter((p) => (p as HTMLElement).getClientRects().length);
      const top = pops[pops.length - 1] as HTMLElement | undefined;
      return top ? top.innerText.replace(/\s+/g, ' ').trim().slice(0, 200) : undefined;
    })
    .catch(() => undefined);
}

/**
 * If a popup overlay covers the element (so a real click would land on the overlay),
 * return an explanation right away instead of letting Playwright wait for it.
 */
async function coveredByPopup(site: ShowdownSite, ref: string, loc: Locator, verb: string): Promise<SiteActionError | undefined> {
  const covering = await popupCovering(site.page, loc);
  if (!covering) return undefined;
  const info = await refInfo(loc).catch(() => undefined);
  const what = `Cannot ${verb} ${info ? describe(ref, info) : ref}`;
  if (covering.reconnect) return new SiteActionError(disconnectedMessage(await connectionState(site.page), what));
  return new SiteActionError(`${what}: a popup is covering the page ("${covering.text}"). Use the popup's buttons, or press Escape to close it, then try again.`);
}

/**
 * If a popup overlay covers the element (a real click would land on the overlay), the text of
 * the topmost popup and whether it is the client's "You have been disconnected" popup.
 */
export async function popupCovering(page: Page, loc: Locator): Promise<{ text: string; reconnect: boolean } | undefined> {
  const covered = await loc
    .evaluate((el) => {
      if (el.closest('.ps-popup') || !document.querySelector('.ps-overlay')) return false;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      const x = Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1);
      const y = Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1);
      const hit = document.elementFromPoint(x, y);
      return !!hit && !el.contains(hit) && !!hit.closest('.ps-overlay');
    })
    .catch(() => false);
  if (!covered) return undefined;
  const conn = await connectionState(page).catch(() => undefined);
  if (conn?.popup) return { text: conn.popup.text, reconnect: true };
  return { text: (await topPopupText(page)) ?? '', reconnect: false };
}

async function explainActionFailure(site: ShowdownSite, ref: string, loc: Locator, verb: string, err: unknown): Promise<SiteActionError> {
  const info = await refInfo(loc).catch(() => undefined);
  const desc = info ? describe(ref, info) : ref;
  if (info && !info.visible) {
    return new SiteActionError(
      `Cannot ${verb} ${desc}: it is not visible (it may be in a room/tab that is not focused, or in a collapsed section). Focus the room first or take a fresh observation.`,
    );
  }
  const popup = await topPopupText(site.page);
  if (popup && info && !info.inPopup) {
    return new SiteActionError(
      `Cannot ${verb} ${desc}: a popup is covering the page ("${popup}"). Use the popup's buttons, or press Escape to close it, then try again.`,
    );
  }
  const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
  return new SiteActionError(`Could not ${verb} ${desc}: ${msg}. Take a fresh observation and try again.`);
}

/** Small pause for the client to react to an input (re-render, open a popup...). */
export async function settle(page: Page, ms = 150): Promise<void> {
  await page.waitForTimeout(ms);
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Click (or double-click) an element by ref; fails fast with an explanation if it is disabled or covered by a popup. */
export async function click(site: ShowdownSite, ref: string, opts: { double?: boolean } = {}): Promise<void> {
  const loc = await locateRef(site, ref);
  const info = await refInfo(loc);
  if (info.disabledAttr) {
    throw new SiteActionError(`${describe(ref, info)} is disabled right now, so clicking it would do nothing. Take a fresh observation to see what is available.`);
  }
  const blocked = await coveredByPopup(site, ref, loc, 'click');
  if (blocked) throw blocked;
  try {
    if (opts.double) await loc.dblclick({ timeout: 5000 });
    else await loc.click({ timeout: 5000 });
  } catch (err) {
    throw await explainActionFailure(site, ref, loc, 'click', err);
  }
  await settle(site.page);
}

/**
 * Click into a text box and type `text` key by key (so the client's keyup handlers
 * run). `clear` (default true) empties the box first; `submit` presses Enter after.
 * Multi-line or very long text is filled in directly instead of typed.
 */
export async function typeText(site: ShowdownSite, ref: string, text: string, opts: { submit?: boolean; clear?: boolean } = {}): Promise<void> {
  const loc = await locateRef(site, ref);
  const info = await refInfo(loc);
  if (!info.editable) {
    throw new SiteActionError(`${describe(ref, info)} is not a text box. Pick an element with role "textbox" from the observation (e.g. a chat box or a popup's input).`);
  }
  if (info.disabledAttr) throw new SiteActionError(`${describe(ref, info)} is disabled right now.`);
  const clear = opts.clear ?? true;
  const blocked = await coveredByPopup(site, ref, loc, 'type into');
  if (blocked) throw blocked;
  try {
    await loc.click({ timeout: 5000 });
    if (clear) await loc.fill('');
    if (text.includes('\n') || text.length > 400) {
      // multi-line / long text: set it directly (typing "\n" would press Enter mid-way)
      const prefix = clear ? '' : await loc.inputValue().catch(() => '');
      await loc.fill(prefix + text);
    } else if (text) {
      await loc.pressSequentially(text, { delay: 0 });
    }
    if (opts.submit) await loc.press('Enter');
  } catch (err) {
    throw await explainActionFailure(site, ref, loc, 'type into', err);
  }
  await settle(site.page);
}

const KEY_ALIASES: Record<string, string> = {
  enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'Space', ' ': 'Space',
  backspace: 'Backspace', delete: 'Delete', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft',
  right: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End',
};

export function normalizeKey(key: string): string {
  const k = String(key).trim();
  if (!k) return k;
  // combos like "Control+a" / "shift+tab"
  if (k.includes('+') && k.length > 1) {
    return k
      .split('+')
      .map((part) => {
        const p = part.trim();
        const lower = p.toLowerCase();
        if (lower === 'ctrl' || lower === 'control') return 'Control';
        if (lower === 'shift') return 'Shift';
        if (lower === 'alt' || lower === 'option') return 'Alt';
        if (lower === 'meta' || lower === 'cmd' || lower === 'command') return 'Meta';
        return KEY_ALIASES[lower] ?? (p.length === 1 ? p : p[0]!.toUpperCase() + p.slice(1));
      })
      .join('+');
  }
  return KEY_ALIASES[k.toLowerCase()] ?? k;
}

export async function pressKey(site: ShowdownSite, key: string): Promise<void> {
  const k = normalizeKey(key);
  if (!k) throw new SiteActionError('pressKey needs a key name such as "Enter", "Escape", "Tab", "ArrowDown" or "Control+a".');
  // Escape closes the topmost popup – for the "You have been disconnected" popup that is the same
  // as "Work offline": the client would never offer to reconnect again.
  if (k === 'Escape') await assertNoReconnectPopup(site.page, 'Not pressing Escape');
  try {
    await site.page.keyboard.press(k);
  } catch (err) {
    const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
    throw new SiteActionError(`Could not press "${key}": ${msg}. Use Playwright key names: Enter, Escape, Tab, Backspace, ArrowUp/ArrowDown/ArrowLeft/ArrowRight, PageUp, PageDown, a single character, or combos like "Shift+Tab".`);
  }
  await settle(site.page);
}

/** Text of the battle tooltip currently shown (#tooltipwrapper), if any. */
export async function readTooltip(site: ShowdownSite): Promise<string | undefined> {
  await ensurePageHelpers(site.page);
  const text = await site.page.evaluate(() => {
    const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
    const wrapper = document.getElementById('tooltipwrapper');
    if (!wrapper) return '';
    const tip = wrapper.querySelector('.tooltip') ?? wrapper.querySelector('.tooltipinner');
    if (!tip || !h.visible(tip)) return '';
    return h.text(tip);
  });
  return text ? text : undefined;
}

/**
 * Move the mouse over an element. Returns the tooltip that appears (Showdown's
 * #tooltipwrapper, or the element's native `title` tooltip), if any.
 */
export async function hover(site: ShowdownSite, ref: string): Promise<string | undefined> {
  const loc = await locateRef(site, ref);
  const blocked = await coveredByPopup(site, ref, loc, 'hover');
  if (blocked) throw blocked;
  try {
    await loc.hover({ timeout: 5000 });
  } catch (err) {
    throw await explainActionFailure(site, ref, loc, 'hover', err);
  }
  const deadline = Date.now() + 600;
  for (;;) {
    const tip = await readTooltip(site);
    if (tip) return tip;
    if (Date.now() > deadline) break;
    await site.page.waitForTimeout(100);
  }
  const title = await loc
    .evaluate((el) => {
      const t = el.closest('[title]')?.getAttribute('title') ?? '';
      return t.replace(/\s+/g, ' ').trim();
    })
    .catch(() => '');
  return title || undefined;
}

export interface OptionChoice {
  value: string;
  label: string;
}

/** Best match of `wanted` among options (exact value, exact label, id-equal, current-gen id, prefix, substring). */
export function matchOption<T extends OptionChoice>(options: T[], wanted: string, opts: { genPrefix?: string } = {}): T | undefined {
  const w = wanted.trim();
  const wl = w.toLowerCase();
  const wid = toID(w);
  if (!w) return undefined;
  const tests: Array<(o: T) => boolean> = [
    (o) => o.value === w,
    (o) => o.label.trim().toLowerCase() === wl,
    (o) => !!wid && toID(o.value) === wid,
    (o) => !!wid && toID(o.label) === wid,
    (o) => !!opts.genPrefix && !!wid && !/^gen\d/.test(wid) && toID(o.value) === opts.genPrefix + wid,
    (o) => !!wid && toID(o.label).startsWith(wid),
    (o) => !!wid && toID(o.label).includes(wid),
  ];
  for (const test of tests) {
    const hits = options.filter(test);
    if (hits.length) return hits[0];
  }
  return undefined;
}

/**
 * Choose an option: works for native <select> elements, checkboxes/radios
 * (value "on"/"off"/"true"/"false"), and Showdown's popup-backed selects
 * (buttons like the format/team pickers that open a list popup).
 * Returns the label of the chosen option.
 */
export async function selectOption(site: ShowdownSite, ref: string, value: string): Promise<string> {
  const { page } = site;
  const loc = await locateRef(site, ref);
  const info = await refInfo(loc);
  if (info.disabledAttr) throw new SiteActionError(`${describe(ref, info)} is disabled right now (e.g. the format is locked while searching or in a received challenge).`);

  if (info.isSelect) {
    const options = await loc.evaluate((el) =>
      Array.from((el as HTMLSelectElement).options).map((o) => ({ value: o.value, label: (o.textContent ?? '').trim() })),
    );
    const hit = matchOption(options, value);
    if (!hit) {
      throw new SiteActionError(`No option "${value}" in ${describe(ref, info)}. Options: ${options.map((o) => o.label || o.value).slice(0, 40).join(', ')}.`);
    }
    await loc.selectOption(hit.value);
    await settle(page);
    return hit.label || hit.value;
  }

  if (info.tag === 'input' && (info.type === 'checkbox' || info.type === 'radio')) {
    const want = /^(on|true|yes|1|checked|check)$/i.test(value.trim());
    const off = /^(off|false|no|0|unchecked|uncheck)$/i.test(value.trim());
    if (!want && !off) throw new SiteActionError(`${describe(ref, info)} is a ${info.type}; use value "on" or "off".`);
    if ((await loc.isChecked()) !== want) await click(site, ref);
    return want ? 'on' : 'off';
  }

  // Showdown popup select: click the button, then pick inside the popup.
  await markPopups(page);
  try {
    await loc.click({ timeout: 5000 });
  } catch (err) {
    throw await explainActionFailure(site, ref, loc, 'open', err);
  }
  const popup = newPopups(page).last();
  try {
    await popup.waitFor({ state: 'visible', timeout: 3000 });
  } catch {
    throw new SiteActionError(`${describe(ref, info)} did not open a list of options. Use click/typeText for this element instead.`);
  }
  const picked = await pickInPopup(site, popup, value, { describe: describe(ref, info), sourceRef: ref });
  return picked.label;
}

/**
 * Pick `value` from the options shown in an open popup (format list, team list, menus).
 * Types into the popup's search box first when it has one.
 */
export async function pickInPopup(
  site: ShowdownSite,
  popup: Locator,
  value: string,
  opts: { describe?: string; sourceRef?: string; optionSelector?: string; genPrefix?: string } = {},
): Promise<{ label: string; value: string }> {
  const { page } = site;
  const search = popup.locator('input[name=search]').first();
  if (await search.count()) {
    await search.fill('');
    // the format list filters on keyup, so type like a human
    const query = /^\[gen\s*\d+\]/i.test(value) || /^gen\d/i.test(value) ? toID(value) : value.replace(/[^\w\s-]/g, ' ').trim();
    await search.pressSequentially(query.slice(0, 40), { delay: 0 });
    await settle(page, 200);
  }
  const optionSelector =
    opts.optionSelector ?? 'button[name=selectFormat], button[name=selectTeam], button[name=selectFolder], button.option, .popupmenu button, .popupmenu a';
  const options = await popup.locator(optionSelector).evaluateAll((els) =>
    els
      .filter((e) => (e as HTMLElement).getClientRects().length > 0)
      .map((e, i) => ({
        index: i,
        value: (e as HTMLButtonElement).value || e.getAttribute('value') || e.getAttribute('href') || '',
        label: ((e as HTMLElement).innerText || e.textContent || '').replace(/\s+/g, ' ').trim(),
      })),
  );
  const hit = matchOption(options, value, { genPrefix: opts.genPrefix ?? 'gen9' });
  if (!hit) {
    let shown = options;
    if (!shown.length && (await search.count())) {
      // nothing matched the search: clear it so we can list what exists
      await search.fill('');
      await search.press('Backspace').catch(() => {});
      await settle(page, 150);
      shown = await popup.locator(optionSelector).evaluateAll((els) =>
        els
          .filter((e) => (e as HTMLElement).getClientRects().length > 0)
          .map((e, i) => ({
            index: i,
            value: (e as HTMLButtonElement).value || e.getAttribute('value') || '',
            label: ((e as HTMLElement).innerText || e.textContent || '').replace(/\s+/g, ' ').trim(),
          })),
      );
    }
    const list = shown.slice(0, 25).map((o) => (o.value && o.value !== o.label ? `${o.label} (${o.value})` : o.label));
    await page.keyboard.press('Escape').catch(() => {});
    throw new SiteActionError(
      `No option matching "${value}"${opts.describe ? ` in ${opts.describe}` : ''}.` +
        (list.length ? ` ${options.length ? 'Options shown' : 'Some of the options'}: ${list.join(', ')}${shown.length > 25 ? ', …' : ''}.` : ' The list was empty.'),
    );
  }
  const visibleOptions = popup.locator(optionSelector).filter({ visible: true });
  await visibleOptions.nth(hit.index).click({ timeout: 5000 });
  await settle(page);
  return { label: hit.label || hit.value, value: hit.value };
}

/** Mouse-wheel over an element (or the focused room's log/menu); `amount` in pixels (default 600). */
export async function scroll(site: ShowdownSite, opts: { ref?: string; direction: 'up' | 'down'; amount?: number }): Promise<void> {
  const { page } = site;
  if (opts.direction !== 'up' && opts.direction !== 'down') {
    throw new SiteActionError(`scroll direction must be "up" or "down" (got "${String(opts.direction)}").`);
  }
  const amount = Math.max(1, Math.min(Number(opts.amount ?? 600) || 600, 20_000));
  let point: { x: number; y: number } | null = null;
  if (opts.ref) {
    const loc = await locateRef(site, opts.ref);
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    const box = await loc.boundingBox();
    if (!box) throw new SiteActionError(`Element ${opts.ref} is not visible, so it cannot be scrolled. Focus its room first.`);
    point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  } else {
    // the scrollable part of the focused room (log / main menu), else the middle of the page
    point = await page.evaluate(() => {
      const app = (window as unknown as { app?: { curRoom?: { id?: string } } }).app;
      const id = app?.curRoom?.id ?? '';
      const room = document.getElementById(`room-${id}`);
      const target = room?.querySelector('.battle-log, .chat-log, .mainmenu') ?? room;
      const r = (target as HTMLElement | null)?.getBoundingClientRect();
      if (!r || !r.width || !r.height) return null;
      return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, window.innerHeight / 2) };
    });
    if (!point) {
      const vp = page.viewportSize() ?? { width: 1280, height: 800 };
      point = { x: vp.width / 2, y: vp.height / 2 };
    }
  }
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(0, opts.direction === 'up' ? -amount : amount);
  await settle(page, 200);
}

/** Wait (at most 60s) – e.g. for an opponent or an animation. */
export async function wait(site: ShowdownSite, ms: number): Promise<void> {
  const t = Math.max(0, Math.min(Number(ms) || 0, 60_000));
  await site.page.waitForTimeout(t);
}

/** PNG of the viewport (or the full page, or one element by ref) at CSS-pixel scale, base64-encoded. */
export async function screenshot(site: ShowdownSite, opts: { ref?: string; fullPage?: boolean } = {}): Promise<ToolImage> {
  const { page } = site;
  let buf: Buffer;
  if (opts.ref) {
    const loc = await locateRef(site, opts.ref);
    try {
      buf = await loc.screenshot({ timeout: 5000, scale: 'css', caret: 'hide' });
    } catch (err) {
      throw await explainActionFailure(site, opts.ref, loc, 'take a screenshot of', err);
    }
  } else {
    buf = await page.screenshot({ fullPage: !!opts.fullPage, scale: 'css', caret: 'hide', timeout: 10_000 });
  }
  return { mediaType: 'image/png', data: buf.toString('base64') };
}

// ---------------------------------------------------------------------------
// Rooms & navigation
// ---------------------------------------------------------------------------

/** "home", "/", "" → "" (the main menu); "/Battle-Gen9..." → "battle-gen9..."; "pm-bob" stays. */
export function normalizeRoomId(roomId: string | undefined | null): string {
  let id = String(roomId ?? '').trim();
  id = id.replace(/^\/+/, '').replace(/[?#].*$/, '');
  id = id.toLowerCase().replace(/[^a-z0-9-]+/g, '');
  if (id === 'home' || id === 'mainmenu') return '';
  return id;
}

/** CSS selector for the room element (`#room-<id>`; the main menu is `#room-`). */
export function roomSelector(roomId: string): string {
  return `[id="room-${normalizeRoomId(roomId)}"]`;
}

/** Selector for a room's tab in the header tab bar. */
export function tabSelector(roomId: string): string {
  return `.maintabbar a.roomtab[href="/${normalizeRoomId(roomId)}"]`;
}

/** Resolve a path or URL inside the client to a room id. Throws for other origins. */
export function parseClientTarget(clientUrl: string, pathOrUrl: string): { roomId: string; url: string } {
  const raw = String(pathOrUrl ?? '').trim();
  const base = new URL(clientUrl);
  let path = raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) {
    let target: URL;
    try {
      target = new URL(raw, base);
    } catch {
      throw new SiteActionError(`"${raw}" is not a valid URL. Pass a room path like "/lobby" or "battle-gen9randombattle-123".`);
    }
    if (target.origin !== base.origin) {
      throw new SiteActionError(
        `navigate() only moves around inside the Showdown client (${base.origin}). "${raw}" is on ${target.host || target.protocol}. ` +
          'Use the data tools (dex, ladder, replays, users) for other Showdown sites.',
      );
    }
    path = target.pathname + target.search;
  }
  const roomId = normalizeRoomId(path);
  return { roomId, url: `${base.origin}/${roomId}` };
}

/** Whether a room element exists, and whether it is currently shown. */
export async function roomState(page: Page, roomId: string): Promise<{ exists: boolean; visible: boolean }> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) return { exists: false, visible: false };
    return { exists: true, visible: getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0 };
  }, roomSelector(roomId));
}

/** Tag the popups that are open now, so new ones can be told apart (see {@link newPopups}). */
export async function markPopups(page: Page): Promise<void> {
  await page.evaluate(() => document.querySelectorAll('.ps-popup').forEach((p) => p.setAttribute('data-shoggoth-old', '1')));
}

/** Popups opened since the last {@link markPopups}. */
export function newPopups(page: Page): Locator {
  return page.locator('.ps-popup:not([data-shoggoth-old])');
}

/** Text of the newest popup opened since {@link markPopups}, if any. */
export async function newPopupText(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const pops = (Array.from(document.querySelectorAll('.ps-popup:not([data-shoggoth-old])')) as HTMLElement[]).filter((p) => p.getClientRects().length);
    const top = pops[pops.length - 1];
    return top ? top.innerText.replace(/\s+/g, ' ').trim().slice(0, 300) || undefined : undefined;
  });
}

/**
 * Wait until a room is shown; resolves to undefined on success, or to a problem description
 * (the text of a popup opened since markPopups() when `watchPopups` is set).
 */
export async function waitRoomShown(page: Page, roomId: string, timeoutMs: number, watchPopups = false): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await roomState(page, roomId);
    if (st.visible) return undefined;
    if (watchPopups) {
      const popup = await newPopupText(page);
      if (popup) return `a popup says: "${popup}"`;
    }
    if (Date.now() > deadline) return st.exists ? `room "${roomId}" exists but is not shown` : `room "${roomId}" did not open`;
    await page.waitForTimeout(150);
  }
}

/**
 * After a room appeared, make sure the server accepted the join: the client creates
 * the room optimistically and removes it again (with a popup) if it does not exist.
 */
async function confirmRoom(page: Page, roomId: string, timeoutMs = 4000): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await page.evaluate((sel) => {
      const room = document.querySelector(sel);
      if (!room) return 'gone';
      const log = room.querySelector('.inner.message-log');
      if (!log) return 'ok'; // teambuilder, ladder, html pages…
      return log.children.length > 0 || room.querySelector('.battle .statbar, .userlist li') ? 'ok' : 'waiting';
    }, roomSelector(roomId));
    if (st === 'ok') return undefined;
    if (st === 'gone') {
      const popup = await newPopupText(page);
      return popup ? `the client says: "${popup}"` : `room "${roomId}" was closed again right after opening`;
    }
    if (Date.now() > deadline) return undefined; // slow server; accept
    await page.waitForTimeout(150);
  }
}

async function openRoomIds(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.maintabbar a.roomtab'))
      .map((a) => (a.getAttribute('href') ?? '').replace(/^\//, ''))
      .filter((id) => id !== 'rooms')
      .map((id) => id || 'home'),
  );
}

/** Click a room's tab (via the "More" tab list when the tab bar overflows). */
/**
 * Close popups that grey out the page (semimodal/modal overlays) with Escape, the
 * way a human dismisses them before doing something else. Returns their texts.
 * Never closes the client's "You have been disconnected" popup: throws a SiteActionError
 * that names it instead (the next step could not work while disconnected anyway).
 */
export async function dismissBlockingPopups(page: Page, max = 4): Promise<string[]> {
  const texts: string[] = [];
  for (let i = 0; i < max; i++) {
    await assertNoReconnectPopup(page, texts.length ? `Closed ${texts.length} popup(s), then stopped` : 'Stopped');
    const top = await page.evaluate(() => {
      const overlays = Array.from(document.querySelectorAll('.ps-overlay')) as HTMLElement[];
      const last = overlays[overlays.length - 1];
      return last ? (last.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200) : undefined;
    });
    if (top === undefined) break;
    texts.push(top);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
  }
  return texts;
}

export async function clickRoomTab(site: ShowdownSite, roomId: string, opts: { timeoutMs?: number } = {}): Promise<void> {
  const { page } = site;
  const id = normalizeRoomId(roomId);
  const dismissed = await dismissBlockingPopups(page);
  if (dismissed.length) site.logger.debug(`closed popup(s) before switching rooms: ${dismissed.join(' | ')}`);
  const tab = page.locator(tabSelector(id)).first();
  if (!(await tab.count())) {
    const ids = await openRoomIds(page);
    throw new SiteActionError(`There is no open room "${roomId || 'home'}". Open rooms: ${ids.join(', ') || '(none)'}. Use navigate("/${id}") to join it.`);
  }
  if (await tab.isVisible()) {
    await tab.click({ timeout: 5000 });
  } else {
    const more = page.locator('.maintabbar button[name=tablist]').first();
    if (!(await more.count())) throw new SiteActionError(`The tab for room "${id || 'home'}" is not visible.`);
    await more.click({ timeout: 5000 });
    await page.locator(`.ps-popup.tablist a.roomtab[href="/${id}"]`).first().click({ timeout: 5000 });
  }
  const problem = await waitRoomShown(page, id, opts.timeoutMs ?? 5000);
  if (problem) throw new SiteActionError(`Clicked the tab of "${id || 'home'}" but ${problem}.`);
  await settle(page, 100);
}

/**
 * Go to a room (or page) inside the client, the way a human would: click its
 * tab if it is open, else a link to it on the page, else the main-menu button
 * (Teambuilder, Ladder, Watch a battle…), else "Join chatroom" → "Join other
 * room". As a last resort the client URL is loaded directly (which reconnects).
 */
export async function navigate(site: ShowdownSite, pathOrUrl: string): Promise<void> {
  const { page } = site;
  const { roomId, url } = parseClientTarget(site.clientUrl, pathOrUrl);
  await dismissBlockingPopups(page);

  // 1. already open → click its tab
  if (roomId === '' || (await page.locator(tabSelector(roomId)).count())) {
    await clickRoomTab(site, roomId);
    return;
  }

  // 2. a visible link to it on the page (chat logs, user popups, battle lists)
  const link = page.locator(`a[href="/${roomId}"]:not([target=_blank]):visible`).first();
  if (await link.count()) {
    await markPopups(page);
    await link.click({ timeout: 5000 }).catch(() => {});
    const problem = (await waitRoomShown(page, roomId, 10_000, true)) ?? (await confirmRoom(page, roomId));
    if (!problem) return;
    await dismissBlockingPopups(page);
    site.logger.debug(`navigate: link click did not open ${roomId}: ${problem}`);
  }

  // 3. main menu buttons
  if (['teambuilder', 'ladder', 'battles', 'resources'].includes(roomId)) {
    await clickRoomTab(site, '');
    const btn = page.locator(`[id="room-"] button[name=joinRoom][value=${roomId}]`).first();
    if (await btn.count()) {
      await btn.click({ timeout: 5000 });
      const problem = await waitRoomShown(page, roomId, 10_000);
      if (!problem) return;
    }
  }

  // 4. "Join chatroom" (+) tab → room list → link or "Join other room" prompt
  const plus = page.locator('.maintabbar a.roomtab[href="/rooms"]').first();
  if ((await plus.count()) && (await plus.isVisible())) {
    await plus.click({ timeout: 5000 });
    const listShown = !(await waitRoomShown(page, 'rooms', 8000));
    if (listShown) {
      const listed = page.locator(`[id="room-rooms"] a[href="/${roomId}"]`).first();
      if ((await listed.count()) && (await listed.isVisible())) {
        await markPopups(page);
        await listed.click({ timeout: 5000 });
      } else {
        await page.locator('[id="room-rooms"] button[name=joinRoomPopup]').first().click({ timeout: 5000 });
        const input = page.locator('.ps-popup input[name=data]').last();
        await input.waitFor({ state: 'visible', timeout: 5000 });
        await input.fill(roomId);
        await markPopups(page);
        await input.press('Enter');
      }
      const problem = (await waitRoomShown(page, roomId, 15_000, true)) ?? (await confirmRoom(page, roomId));
      if (!problem) return;
      await dismissBlockingPopups(page); // we report its text; don't leave it covering the page
      throw new SiteActionError(`Could not open "${roomId}": ${problem}. Check the room name (room ids look like "lobby", "help" or "battle-gen9randombattle-123").`);
    }
  }

  // 5. last resort: load the URL (the client reconnects; the name is restored from cookies)
  site.logger.info(`navigate: loading ${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  if (new URL(page.url()).origin !== new URL(site.clientUrl).origin) {
    throw new SiteActionError(`Loading ${url} redirected to ${page.url()}, outside the client. Use the room list ("Join chatroom") instead.`);
  }
  if (typeof site.waitConnected === 'function') await site.waitConnected();
  const problem = (await waitRoomShown(page, roomId, 15_000)) ?? (await confirmRoom(page, roomId));
  if (problem) throw new SiteActionError(`Loaded ${url} but ${problem}.`);
}
