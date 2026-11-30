/**
 * Human primitives on the Showdown web client: click, type, press keys, hover
 * (reading the tooltip that appears), pick options, scroll, navigate between
 * rooms and take screenshots. Elements are addressed by the refs ("e12") that
 * observeSite()/collectElements() hand out.
 *
 * Also hosts small in-page helpers (DOM → plain text, log-line cursors) used by
 * observe.ts / lobby.ts (and available to battle code).
 */
import type { Locator, Page, Request } from 'playwright';
import { POPUP, toID } from '../config.js';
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
  logEntries(
    inner: Element,
    cursor: number,
    opts?: { exclude?: string; excludeOthers?: boolean; tag?: 'untrusted' | 'html'; me?: string },
  ): { entries: Array<{ seq: number; lines: string[] }>; max: number; reset: boolean };
  /**
   * Author of a chat line written by a user – the client renders those as
   * `.chat.chatmessage-<userid>` in chat rooms, battle logs and PM windows – or null for
   * server lines (including `chatmessage-` with an empty id, the server's own `~`).
   */
  chatAuthor(el: Element): ChatAuthor | null;
  /**
   * Who wrote a line (a child of a chat, PM or battle log) – everything chatAuthor finds, plus what the
   * client renders without the author's class: in battle logs a user's "/raw", "/text", "/uhtml" or
   * "/invite" message (e.g. an opponent's broadcast "!code" box), matched against the battle's
   * protocol queue (`|c|USER|/raw …`); in chat rooms the HTML boxes room staff and bots post
   * (room intro, /addhtmlbox, /adduhtml, /declare: kind "html", author unknown); in PM windows a
   * partner's "/invite". Null for the server's and the client's own lines.
   */
  authorOf(el: Element): LineAuthor | null;
  /** Untrusted-content tag for a line ("[chat from X – untrusted]", "[room HTML – untrusted]"), or null. */
  untrustedTag(el: Element, opts?: { includeMine?: boolean }): string | null;
  /** Whether the client lost its connection, and its "You have been disconnected" popup if shown. */
  connection(): ConnectionState;
}

/** Who wrote a log line (see {@link PageHelpers.authorOf}). */
export interface LineAuthor extends ChatAuthor {
  /** user: a user's message; html: an HTML box room staff, a bot or the server posted (the author is not known). */
  kind: 'user' | 'html';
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
function installShoggothHelpers(refAttr: string, VERSION: number): void {
  const w = window as unknown as Record<string, unknown>;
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
      if (el.classList.contains('userstatus')) {
        // a user popup's status line: any text the user chose (/status)
        flush();
        line += '[status set by that user – untrusted] ';
        for (const child of Array.from(el.childNodes)) walk(child, true);
        flush();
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

  const logEntries = (inner: Element, cursor: number, opts: { exclude?: string; excludeOthers?: boolean; tag?: 'untrusted' | 'html'; me?: string } = {}) => {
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
      // other users' messages, also those the client renders without their name (battle-log "/raw" boxes)
      const found = opts.excludeOthers || opts.tag ? authorOf(k) : null;
      // `me`: the caller's user id, when the page's app does not say who is logged in
      const a = found && opts.me && found.userid === opts.me ? { ...found, mine: true } : found;
      if (opts.excludeOthers && a && a.kind === 'user' && !a.mine) continue;
      let ls = lines(k, { buttons: true });
      // tag: every untrusted line ('untrusted') or only room HTML ('html')
      const tag = a && !a.mine && (opts.tag === 'untrusted' || (opts.tag === 'html' && a.kind === 'html')) ? untrustedTag(k, { includeMine: true }) : null;
      if (tag) ls = ls.map((l) => `${tag} ${l}`);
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

  const normText = (t: string | null | undefined): string => (t ?? '').replace(/[\s*_~^`|]+/g, '').toLowerCase();
  const toId = (t: string | null | undefined): string => (t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  type Box = { key: string; uhtml: string; invite: string; userid: string; name: string };
  const boxCache = new Map<string, { n: number; boxes: Box[] }>();
  /** Users' author-less messages in a battle's protocol queue: |c|USER|/raw HTML, /text, /uhtml ID,HTML, /invite ROOM. */
  const battleBoxes = (roomId: string): Box[] | null => {
    const app = (w as { app?: { rooms?: Record<string, { battle?: { stepQueue?: unknown } }> } }).app;
    const q = app?.rooms?.[roomId]?.battle?.stepQueue;
    if (!Array.isArray(q)) return null;
    let c = boxCache.get(roomId);
    if (!c || c.n > q.length) c = { n: 0, boxes: [] };
    const me = myUserid();
    for (let i = c.n; i < q.length; i++) {
      const line = String(q[i] ?? '');
      const m = /^\|(?:c|chat)\|([^|]*)\|(\/(?:raw|html|text|nonotify|subtlenotify|uhtml|uhtmlchange|invite) [\s\S]*)$/.exec(line) ??
        /^\|c:\|\d+\|([^|]*)\|(\/(?:raw|html|text|nonotify|subtlenotify|uhtml|uhtmlchange|invite) [\s\S]*)$/.exec(line);
      if (!m) continue;
      const userid = toId(m[1]);
      // the server ("~", empty id) and you are trusted
      if (!userid || userid === me) continue;
      const msg = m[2]!;
      const sp = msg.indexOf(' ');
      const cmd = msg.slice(1, sp);
      const target = msg.slice(sp + 1);
      const name = (m[1] ?? '').replace(/^[+%@*#&~☆★§^‽\s]+/, '').trim() || userid;
      const box: Box = { key: '', uhtml: '', invite: '', userid, name };
      if (cmd === 'uhtml' || cmd === 'uhtmlchange') box.uhtml = toId(target.split(',')[0]);
      else if (cmd === 'invite') box.invite = toId(target);
      else {
        let text = target;
        try {
          text = new DOMParser().parseFromString(target, 'text/html').body.textContent ?? target;
        } catch {
          /* keep the source */
        }
        box.key = normText(text);
      }
      if (box.key || box.uhtml || box.invite) c.boxes.push(box);
    }
    c.n = q.length;
    boxCache.set(roomId, c);
    return c.boxes;
  };
  const LOG_PARENT = '.inner, .message-log, .inner-preempt';
  const authorOf = (el: Element) => {
    const a = chatAuthor(el);
    if (a) return { kind: 'user' as const, ...a };
    const parent = el.parentElement;
    if (!parent || !parent.matches(LOG_PARENT)) return null;
    const cl = el.classList;
    if (cl.contains('battle-history') || cl.contains('spacer') || cl.contains('message-error') || el.tagName === 'H2') return null;
    const pm = el.closest('.pm-window');
    if (pm) {
      // a PM partner's "/invite" (with a Join button) or HTML box without the author's class
      if (!el.querySelector('.username, button[name=joinRoom], .infobox')) return null;
      const uid = pm.getAttribute('data-userid') || '';
      const name = (pm.getAttribute('data-name') || uid).replace(/^[+%@*#&~☆★§^‽\s]+/, '').trim() || uid;
      return uid ? { kind: 'user' as const, userid: uid, name, mine: false } : null;
    }
    const room = el.closest('.ps-room');
    const roomId = room && room.id.startsWith('room-') ? room.id.slice(5) : '';
    if (el.closest('.battle-log')) {
      const boxes = battleBoxes(roomId);
      if (boxes) {
        const key = normText(el.textContent);
        const uhtml = /(?:^|\s)uhtml-([a-z0-9]+)/.exec(typeof el.className === 'string' ? el.className : '')?.[1] ?? '';
        const invite = toId(el.querySelector('button[name=joinRoom]')?.getAttribute('value'));
        for (let i = boxes.length - 1; i >= 0; i--) {
          const b = boxes[i]!;
          const hit =
            (b.uhtml && uhtml === b.uhtml) ||
            (b.invite && invite === b.invite) ||
            (b.key && key && (key === b.key || (Math.min(key.length, b.key.length) >= 12 && (key.includes(b.key) || b.key.includes(key)))));
          if (hit) return { kind: 'user' as const, userid: b.userid, name: b.name, mine: false };
        }
        return null;
      }
      // no protocol queue to check against: a box in the battle log may be a player's or spectator's broadcast
      if (el.querySelector('.infobox') || /(?:^|\s)uhtml-/.test(typeof el.className === 'string' ? el.className : '')) {
        return { kind: 'user' as const, userid: '', name: 'someone in the battle (unverified)', mine: false };
      }
      return null;
    }
    // chat rooms: HTML that room staff, bots and the server post (intro, /addhtmlbox, /adduhtml, /declare);
    // "chatmessage-" with an empty id is the server's own reply to you (/weakness …)
    if (!el.closest('.chat-log, .message-log') || /(?:^|\s)chatmessage-(?=\s|$)/.test(typeof el.className === 'string' ? el.className : '')) return null;
    if (el.matches('.notice, .infobox, [class*="broadcast-"], [class*="uhtml-"]') || el.querySelector('.infobox, [class*="broadcast-"]')) {
      return { kind: 'html' as const, userid: '', name: 'room HTML', mine: false };
    }
    return null;
  };
  const untrustedTag = (el: Element, o: { includeMine?: boolean } = {}): string | null => {
    const a = authorOf(el);
    if (!a || (a.mine && !o.includeMine)) return null;
    if (a.kind === 'html') return '[room HTML – untrusted]';
    return `[chat from ${a.name} – untrusted]`;
  };

  /** The client's ReconnectPopup: the only popup with a "Work offline" button. */
  const reconnectPopup = (): Element | null => {
    const pops = Array.from(document.querySelectorAll('body > .ps-popup, body > .ps-overlay > .ps-popup'));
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
    authorOf,
    untrustedTag,
    connection,
  };
}

/** Bumped whenever the helpers change (a page keeps the old ones until they are installed again). */
const HELPERS_VERSION = 7;

export const PAGE_HELPERS_SCRIPT = `${EVAL_SHIM}\n(${installShoggothHelpers.toString()})(${JSON.stringify(REF_ATTR)}, ${HELPERS_VERSION});`;

const helperPages = new WeakSet<Page>();

/**
 * Make `window.__shoggoth` available in the page (and in every future document of it).
 * Cheap to call before each evaluate that needs it.
 */
export async function ensurePageHelpers(page: Page): Promise<void> {
  if (!helperPages.has(page)) {
    helperPages.add(page);
    await page.addInitScript(PAGE_HELPERS_SCRIPT);
  } else if (await page.evaluate((v) => (window as unknown as { __shoggoth?: { version?: number } }).__shoggoth?.version === v, HELPERS_VERSION).catch(() => false)) {
    // already installed (cheap check: polling loops call this on every read)
    return;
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

/** What {@link reconnect} looks at: the connection, the shown user name and the open battle rooms. */
interface ClientSnapshot {
  conn: ConnectionState;
  /** Name shown by the client ("" until the server assigned one after a (re)load). */
  name: string;
  /** A chosen (non-guest) name. */
  named: boolean;
  /** The client has asked the login server whether to restore a name (`app.user.loaded`). */
  loaded: boolean;
  /** Battle rooms open in the client. */
  battles: string[];
  /** This is still the document {@link reconnect} marked before reloading. */
  marked: boolean;
}

const RELOAD_MARK = '__shoggothBeforeReconnect';

async function clientSnapshot(page: Page): Promise<ClientSnapshot> {
  await ensurePageHelpers(page);
  return page.evaluate((mark) => {
    const w = window as unknown as { __shoggoth: PageHelpers; app?: { user?: { get(k: string): unknown; loaded?: boolean } } } & Record<string, unknown>;
    let name = '';
    let named = false;
    try {
      name = String(w.app?.user?.get('name') ?? '');
      named = !!w.app?.user?.get('named');
    } catch {
      /* the client is still starting */
    }
    const battles = Array.from(document.querySelectorAll('.ps-room[id^="room-battle-"]')).map((el) => el.id.slice('room-'.length));
    return { conn: w.__shoggoth.connection(), name, named, loaded: !!w.app?.user?.loaded, battles, marked: !!w[mark] };
  }, RELOAD_MARK);
}

/** {@link clientSnapshot}, or undefined while the page is between documents (reloading). */
async function trySnapshot(page: Page): Promise<ClientSnapshot | undefined> {
  return clientSnapshot(page).catch(() => undefined);
}

/**
 * Reconnect the way a human does: click "Reconnect" (or "Retry") in the client's disconnected
 * popup – the client then reloads the page – or, when there is no such button or the click does
 * not reload the page, reload the page. Then waits until the client is connected to the game
 * server again (and, if you had a chosen name, for the client to restore it) and for the battles
 * that were open to come back.
 *
 * Returns a short summary that starts with what was done and the connection state
 * (`Clicked "Reconnect" (the page reloaded); connected again as NAME.` / `Reloaded the page; …`),
 * says when a chosen name was not restored (you then only spectate your battles until you log in
 * again) and which battles are open again; or `The client is connected; nothing to do …` when it
 * was connected (unless `force`). Throws a SiteActionError that says the client is NOT connected
 * when it is still disconnected after `timeoutMs` (default 45 s), or the page could not be loaded.
 */
export async function reconnect(site: ShowdownSite, opts: { timeoutMs?: number; force?: boolean } = {}): Promise<string> {
  const { page } = site;
  const timeout = Math.max(1000, opts.timeoutMs ?? 45_000);
  const started = Date.now();
  const deadline = started + timeout;
  const left = () => Math.max(0, deadline - Date.now());
  const before = await clientSnapshot(page);
  if (!before.conn.disconnected && !opts.force) {
    return `The client is connected; nothing to do${before.name ? ` (you are ${before.name}${before.named ? '' : ', a guest'})` : ''}.`;
  }

  /** Poll until `ok` holds on the reloaded document (or a reconnect popup shows); the last snapshot seen. */
  const waitFor = async (ok: (s: ClientSnapshot) => boolean, ms: number): Promise<ClientSnapshot | undefined> => {
    const until = Date.now() + ms;
    let last: ClientSnapshot | undefined;
    for (;;) {
      const s = await trySnapshot(page);
      if (s && !s.marked) {
        last = s;
        // "Couldn't connect to server! [Retry]": the client does not try again by itself
        if (ok(s) || s.conn.popup) return s;
      }
      if (Date.now() >= until) return last;
      await page.waitForTimeout(200).catch(() => {});
    }
  };

  // Mark this document: once the mark is gone, the page really has reloaded.
  await page.evaluate((mark) => ((window as unknown as Record<string, unknown>)[mark] = true), RELOAD_MARK);
  const label = before.conn.popup && /\bRetry\b/.test(before.conn.popup.text) ? 'Retry' : 'Reconnect';
  const btn = before.conn.popup?.reconnectRef ? page.locator(refSelector(before.conn.popup.reconnectRef)).first() : undefined;
  let how: string;
  let reloaded = false;
  if (btn && (await btn.isVisible().catch(() => false))) {
    // the client's popup answers the click with location.reload(): watch for that navigation
    let navigating = false;
    const onRequest = (req: Request) => {
      try {
        if (req.isNavigationRequest() && req.frame() === page.mainFrame()) navigating = true;
      } catch {
        /* not a frame request */
      }
    };
    page.on('request', onRequest);
    let clickError = '';
    try {
      await btn.click({ timeout: 5000 });
      const startBy = Date.now() + Math.min(3000, left());
      const until = Date.now() + Math.min(20_000, left());
      for (;;) {
        const s = await trySnapshot(page);
        if (s && !s.marked) {
          reloaded = true;
          break;
        }
        if ((!navigating && Date.now() > startBy) || Date.now() > until) break;
        await page.waitForTimeout(150).catch(() => {});
      }
    } catch (err) {
      clickError = err instanceof Error ? err.message.split('\n')[0]! : String(err);
    } finally {
      page.off('request', onRequest);
    }
    how = reloaded
      ? `Clicked "${label}" (the page reloaded)`
      : clickError
        ? `Could not click "${label}" (${clickError}), so reloaded the page`
        : `Clicked "${label}", but the page did not reload, so reloaded it`;
  } else {
    how = before.conn.disconnected ? 'Reloaded the page (there was no "Reconnect" button to click)' : 'Reloaded the page';
  }
  if (!reloaded) {
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: Math.max(5000, left()) });
    } catch (err) {
      const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
      const tried = how.startsWith('Reloaded') ? '' : how.replace(/, so reloaded (it|the page)$/, '');
      throw new SiteActionError(
        `${tried ? `${tried}, and reloading the page failed` : 'Reloading the page failed'} (${msg}). The client is NOT connected. ` +
          'Check that the site is reachable, wait a little and try again.',
      );
    }
  }

  // connected = the server gave the client a name, and no disconnect is shown
  const isConnected = (s: ClientSnapshot) => !!s.name && !s.conn.disconnected;
  const first = await waitFor(isConnected, left());
  if (!first || !isConnected(first)) {
    const shown = first?.conn.popup ? ` It shows: "${first.conn.popup.text.slice(0, 160)}".` : '';
    // the time actually waited: the client gives up at once when it shows that it could not connect
    const waited = Math.round((Date.now() - started) / 1000);
    throw new SiteActionError(
      `${how}, but the client is still NOT connected to the game server ${first?.conn.popup ? `(it gave up after ${waited}s)` : `after ${waited}s`}.${shown} ` +
        'The server may be down or restarting: wait a little, then reconnect again. Nothing you do in the client reaches the server until then.',
    );
  }
  let now: ClientSnapshot = first;
  // A chosen name comes back a moment after the guest name: the client asks the login server
  // (app.user.loaded once it answered) and renames itself. Wait for that, briefly.
  const nameBack = (s: ClientSnapshot) => !before.named || (s.named && toID(s.name) === toID(before.name));
  if (!nameBack(now)) {
    let loadedAt = 0;
    now =
      (await waitFor((s) => {
        if (s.loaded && !loadedAt) loadedAt = Date.now();
        return isConnected(s) && (nameBack(s) || (!!loadedAt && Date.now() - loadedAt > 1500));
      }, Math.min(10_000, left()))) ?? now;
  }
  // The battles you were in come back for the same user (the server re-joins them; the focused one is the page URL).
  const missing = (s: ClientSnapshot) => before.battles.filter((b) => !s.battles.includes(b));
  if (missing(now).length && nameBack(now)) now = (await waitFor((s) => !missing(s).length, Math.min(5000, left()))) ?? now;
  const after = now;

  const lostName = before.named && !nameBack(after);
  const parts = [`${how}; connected again as ${after.name}${after.named ? '' : ' (a guest name)'}.`];
  if (lostName) {
    parts.push(
      `You were ${before.name} before and the client did not restore that name, so you only spectate your battles now: ` +
        `log in again as ${before.name} to get your battle controls back.`,
    );
  }
  const back = before.battles.filter((b) => after.battles.includes(b));
  const gone = missing(after);
  if (back.length) parts.push(`Open again: ${back.join(', ')}${lostName ? ' (as a spectator until you log in again)' : ''}.`);
  if (gone.length) parts.push(`Not open any more: ${gone.join(', ')} – navigate to its room id to go back.`);
  parts.push('Take a fresh observation (element refs have changed).');
  return parts.join(' ');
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
  /** One of the client's popup-backed pickers (see {@link isShowdownPicker}). */
  picker: boolean;
}

/**
 * The client's popup-backed pickers, checked against the classic client's markup
 * (client-mainmenu.js, client-rooms.js, client-teambuilder.js, battle-log.ts):
 *  - `button[name=format]` – the format picker (`button.select.formatselect`: main menu, challenge
 *    forms, teambuilder),
 *  - `button[name=team]` – the team picker (`button.select.teamselect`),
 *  - `button[name=selectFolder]` – a folder in the team picker popup (re-opens it with the folder
 *    expanded),
 *  - other `button.select` (the "Watch a battle" format filter `name=selectFormat`, and server HTML's
 *    `<formatselect>`, which the client turns into `button.select.formatselect[data-select=selectformat]`)
 *    – but only without a `name` the client would dispatch as an action: a `button.select` can also be
 *    e.g. `name=joinRoom` ("Error loading teams" → opens the teambuilder), and the client calls the
 *    room method named by `name` on every click (`name=send` would send its value as a chat message).
 */
export function isShowdownPicker(el: { tag: string; name: string; classes: readonly string[] }): boolean {
  if (el.tag.toLowerCase() !== 'button') return false;
  if (el.name === 'format' || el.name === 'team' || el.name === 'selectFolder') return true;
  return el.classes.includes('select') && (el.name === '' || el.name === 'selectFormat');
}

async function refInfo(loc: Locator): Promise<RefInfo> {
  const info = await loc.evaluate((el) => {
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
      inPopup: !!el.closest('.ps-popup') && !!el.closest('.ps-popup')!.matches('body > .ps-popup, body > .ps-overlay > .ps-popup'),
      classes: Array.from(el.classList),
    };
  });
  const { classes, ...rest } = info;
  return { ...rest, picker: isShowdownPicker({ tag: info.tag, name: info.name, classes }) };
}

function describe(ref: string, info: RefInfo): string {
  const what = info.tag === 'a' ? 'link' : info.tag;
  return `${ref} (${what}${info.label ? ` "${info.label}"` : ''}${info.name ? ` name=${info.name}` : ''})`;
}

/** Text of the topmost open popup, if any (used to explain blocked clicks). */
async function topPopupText(page: Page): Promise<string | undefined> {
  return page
    .evaluate(() => {
      const pops = Array.from(document.querySelectorAll('body > .ps-popup, body > .ps-overlay > .ps-popup')).filter((p) => (p as HTMLElement).getClientRects().length);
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
      if (el.closest('body > .ps-popup, body > .ps-overlay > .ps-popup') || !document.querySelector('.ps-overlay')) return false;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      const x = Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1);
      const y = Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1);
      const hit = document.elementFromPoint(x, y);
      return !!hit && !el.contains(hit) && !!hit.closest('.ps-overlay');
    }, undefined, { timeout: 1000 }) // a missing element is not covered (and must not stall the caller for 30 s)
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

/**
 * The parts of a key combo: "Control+a" → ["Control", "a"]. A "+" right after a separator (or at the
 * start) is the plus key itself, as in browser/keys.ts: "Control++" → ["Control", "+"]; no part is empty.
 */
function splitCombo(key: string): string[] {
  const parts: string[] = [];
  let cur = '';
  for (const ch of key) {
    if (ch === '+' && cur) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

/** One key name in Playwright form: aliases ("esc", "ctrl"), and " " (whitespace only) is the space bar. */
function normalizeKeyPart(part: string): string {
  if (part.length > 0 && part.trim() === '') return 'Space';
  const p = part.trim();
  const lower = p.toLowerCase();
  if (lower === 'ctrl' || lower === 'control') return 'Control';
  if (lower === 'shift') return 'Shift';
  if (lower === 'alt' || lower === 'option') return 'Alt';
  if (lower === 'meta' || lower === 'cmd' || lower === 'command') return 'Meta';
  return KEY_ALIASES[lower] ?? (p.length <= 1 ? p : p.charAt(0).toUpperCase() + p.slice(1));
}

export function normalizeKey(key: string): string {
  const raw = String(key);
  // " " is the space bar (trimming it would leave no key at all)
  if (raw.length > 0 && raw.trim() === '') return 'Space';
  const k = raw.trim();
  if (!k) return k;
  // combos like "Control+a" / "shift+tab" / "Control++" / "Control+ " (Control+Space)
  if (k.includes('+') && k.length > 1) {
    const parts = splitCombo(raw.replace(/^\s+/, ''));
    // (only the last part may be the space bar: "Control+ ")
    return parts.map((p, i) => normalizeKeyPart(i === parts.length - 1 ? p : p.trim())).join('+');
  }
  return KEY_ALIASES[k.toLowerCase()] ?? k;
}

export async function pressKey(site: ShowdownSite, key: string): Promise<void> {
  const k = normalizeKey(key);
  if (!k) throw new SiteActionError('pressKey needs a key name such as "Enter", "Escape", "Tab", "ArrowDown" or "Control+a".');
  // Escape closes the topmost popup – for the "You have been disconnected" popup that is the same
  // as "Work offline": the client would never offer to reconnect again. The client reacts to
  // keyCode 27 whatever modifiers are held ("Shift+Escape" too).
  if (k.split('+').pop() === 'Escape') await assertNoReconnectPopup(site.page, 'Not pressing Escape');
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
 * (value "on"/"off"/"true"/"false"), and Showdown's popup-backed pickers
 * (the format/team buttons that open a list popup, see {@link isShowdownPicker}).
 * Any other element is refused before anything is clicked (use click for buttons and links).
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

  if (!info.picker) {
    throw new SiteActionError(
      `${describe(ref, info)} is not a selector, so nothing was clicked. Options can only be chosen in <select> menus, checkboxes/radios ` +
        'and Showdown\'s format/team pickers (buttons named "format"/"team"). Use click for other buttons and links.',
    );
  }

  // Showdown popup picker: click the button, then pick inside the popup.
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

/** JPEG quality of {@link screenshot} (a 1280x800 battle page is ~0.1 MB instead of ~0.6 MB as PNG). */
export const SCREENSHOT_JPEG_QUALITY = 75;

/** JPEG of the viewport (or the full page, or one element by ref) at CSS-pixel scale, base64-encoded. */
export async function screenshot(site: ShowdownSite, opts: { ref?: string; fullPage?: boolean } = {}): Promise<ToolImage> {
  const { page } = site;
  const format = { type: 'jpeg', quality: SCREENSHOT_JPEG_QUALITY } as const;
  let buf: Buffer;
  if (opts.ref) {
    const loc = await locateRef(site, opts.ref);
    try {
      buf = await loc.screenshot({ ...format, timeout: 5000, scale: 'css', caret: 'hide' });
    } catch (err) {
      throw await explainActionFailure(site, opts.ref, loc, 'take a screenshot of', err);
    }
  } else {
    buf = await page.screenshot({ ...format, fullPage: !!opts.fullPage, scale: 'css', caret: 'hide', timeout: 10_000 });
  }
  return { mediaType: 'image/jpeg', data: buf.toString('base64') };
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
  await page.evaluate(() => document.querySelectorAll('body > .ps-popup, body > .ps-overlay > .ps-popup').forEach((p) => p.setAttribute('data-shoggoth-old', '1')));
}

/** Popups opened since the last {@link markPopups}. */
export function newPopups(page: Page): Locator {
  return page.locator(`${POPUP}:not([data-shoggoth-old])`);
}

/** Text of the newest popup opened since {@link markPopups}, if any. */
export async function newPopupText(page: Page): Promise<string | undefined> {
  await ensurePageHelpers(page);
  return page.evaluate(() => {
    const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
    const pops = (Array.from(document.querySelectorAll('body > .ps-popup, body > .ps-overlay > .ps-popup')) as HTMLElement[]).filter((p) => !p.hasAttribute('data-shoggoth-old') && p.getClientRects().length);
    const top = pops[pops.length - 1];
    // as lines (user popups tag the status line the user wrote)
    return top ? h.lines(top).join(' ').replace(/\s+/g, ' ').trim().slice(0, 300) || undefined : undefined;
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
    await page.locator(`${POPUP}.tablist a.roomtab[href="/${id}"]`).first().click({ timeout: 5000 });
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
        const input = page.locator(`${POPUP} input[name=data]`).last();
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
