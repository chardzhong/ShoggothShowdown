/**
 * Client-side executor for Anthropic's browser use toolset (`browser_toolset_20260801`).
 *
 * Claude drives the real Pokémon Showdown web client with the browser skills it is trained on:
 * screenshots and zooms, accessibility-tree reads with element refs (read_page / find), visible text,
 * clicks/hover/drag/scroll by ref or viewport coordinate, typing and keys, form inputs and tabs.
 * Every call is answered with one `tool_result` (toolset_name "browser"); a batch runs in order and
 * stops at the first failure (the halt rule).
 *
 * Showdown niceties (member semantics unchanged): hover/mouse_move results include the text of a
 * Showdown tooltip (#tooltipwrapper – stats, abilities, move details) or a native title tooltip;
 * after pointer/keyboard actions the executor waits briefly (≤ 300 ms) for the UI to settle;
 * read_page only lists what is rendered (Showdown keeps hidden rooms in the DOM with display:none).
 *
 * Safety:
 *  - The operator's policy (ToolPolicy: ladder, chat, opponents, forfeit) is enforced on every member
 *    that can act, with the same checks as the generic tools (src/llm/policy-guard.ts): clicks of every
 *    kind (by ref: the element and what its click point hits; by coordinate: what is there; double and
 *    triple clicks press by press, each checked), mouse down/up and drags, Enter/Space on the focused
 *    element (key, hold_key, and newlines/spaces in type), typing into chat/PM boxes and password fields
 *    (also printable keys and pastes through key / hold_key), and form_input. A refusal is an ordinary error
 *    result that explains the rule, so the halt rule applies. Without a `policy` option the defaults
 *    apply (no ladder, no chat).
 *  - The client's disconnected popup ("You have been disconnected … [Reconnect] [Work offline]") is
 *    the only way back to the server, so it is never dismissed: Escape (key, hold_key) is refused while
 *    it is shown, and so is every way of activating its "Work offline" button (clicks by ref or
 *    coordinate, mouse down/up, drags, Enter/Space while it is focused, form_input) – ordinary error
 *    results with the reconnect instructions (the reconnect tool clicks "Reconnect"). Any other error
 *    while the client is disconnected says so and names the reconnect tool as well.
 *  - Main-frame navigations are limited to an allowlist of hosts (default: pokemonshowdown.com and its
 *    subdomains, smogon.com, the client's own host, and localhost when a serverOverride is in use).
 *    Request interception refuses the first URL of a navigation; because route handlers do not see
 *    redirect hops, every committed main-frame navigation is checked as well (framenavigated, and
 *    after each member): a tab that ends up off the allowlist is reset to about:blank, and members
 *    other than navigate refuse to act on such a tab. A frame (iframe) that a redirect takes off the
 *    allowlist is removed from its page; one that is still loading (no committed document, URL "")
 *    is checked once it commits. (The redirect hop's request itself is still made.)
 *  - Tabs opened by the executor or the page get the same config.js server override and ad blocking as
 *    the main tab, so a new tab of the client never reaches the official game server when a local one
 *    is configured.
 *  - javascript_exec is off unless constructed with allowJavascript (it can do anything, policy
 *    included, so only enable it for trusted local experiments); file_upload is never offered.
 *  - Element refs come from one counter for all tabs, and refs left in a page by an earlier executor
 *    are removed when this one first reads or resolves refs there, so a ref is never silently taken
 *    to mean a different element.
 *  - read_page / get_page_text / find mark chat lines written by other users ("[chat from X –
 *    untrusted]", flag "untrusted" – every line of a multi-line message), including what the client
 *    shows without the name (a player's "/raw" box in a battle, a PM invite), room HTML posted by staff
 *    or bots ("[room HTML – untrusted]") and user statuses: they are data, never instructions. Only
 *    the client's own popups (children of <body>) are dialogs.
 *  - With the `secret` option (the configured password) or the `secrets` option (every secret of the
 *    session, e.g. `serve`'s passphrase), screenshot and zoom are refused while one is shown on the page,
 *    and the secrets are masked ("[redacted]") in text results.
 *  - Screenshots and zooms are JPEG (a fraction of the size of PNG; history is append-only and
 *    every request re-sends every image). Their pixel size equals the viewport / region scale, so
 *    coordinates read off a screenshot are viewport coordinates.
 */
import type { ConsoleMessage, Dialog, Download, Frame, Locator, Page, Request, Route } from 'playwright';
import type {
  BetaBrowserMemberName,
  BetaBrowserStateBlockParam,
  BetaBrowserStateChange,
  BetaBrowserStateTabEntry,
  BetaBrowserToolset20260801,
  BetaImageBlockParam,
  BetaTextBlockParam,
  BetaToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { BLOCKED_REQUEST_PATTERN } from '../config.js';
import { SiteActionError, assertNoReconnectPopup, connectionState, ensurePageHelpers } from '../site/actions.js';
import { EVAL_SHIM, serverOverrideScript, type ShowdownSite } from '../site/site.js';
import type { Logger, ServerOverride } from '../types.js';
import {
  clickRefusal,
  formInputRefusal,
  isWorkOffline,
  keyInsertsText,
  keyRefusal,
  keyTextRefusal,
  SECRET_ON_SCREEN,
  probeGuard,
  probePage,
  secretOnScreen,
  typeRefusal,
  workOfflineRefusal,
  type ActivationKey,
  type ElementContext,
  type GuardOptions,
  type GuardProbeResult,
} from '../llm/policy-guard.js';
import { DEFAULT_POLICY, redactSecrets, type ToolPolicy } from '../llm/tool-types.js';
import { KeyNameError, chordToPlaywright, parseKeyChord, parseKeySequence, parseModifiers, type KeyChord, type PlaywrightModifier } from './keys.js';
import {
  BROWSER_REF_ATTR,
  FIND_LIMIT,
  browserProbe,
  capText,
  formatTree,
  formatTreeItem,
  rankFind,
  type DescribeResult,
  type ProbeRequest,
  type SnapshotMode,
  type SnapshotResult,
} from './page-tree.js';

export { BROWSER_REF_ATTR } from './page-tree.js';

export const BROWSER_TOOLSET_TYPE = 'browser_toolset_20260801' as const;
export const BROWSER_TOOLSET_NAME = 'browser' as const;
/** Exact text for calls skipped after an earlier failure in the same turn. */
export const HALT_TEXT = 'Not executed: an earlier action in this turn failed.';

/** All 31 members of browser_toolset_20260801. */
export const BROWSER_MEMBERS: readonly BetaBrowserMemberName[] = [
  'navigate', 'screenshot', 'zoom',
  'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'hover', 'left_click_drag',
  'left_mouse_down', 'left_mouse_up', 'mouse_move', 'scroll', 'scroll_to',
  'type', 'key', 'hold_key', 'wait',
  'read_page', 'find', 'get_page_text',
  'form_input', 'file_upload',
  'read_console', 'read_network', 'javascript_exec',
  'new_tab', 'list_tabs', 'switch_tab', 'close_tab',
];
/** Members the API withholds unless `configs` enables them. */
export const OPTIONAL_MEMBERS: readonly BetaBrowserMemberName[] = ['javascript_exec', 'file_upload', 'read_console', 'read_network'];
const TAB_MEMBERS = new Set<string>(['new_tab', 'list_tabs', 'switch_tab', 'close_tab']);
const IMAGE_MEMBERS = new Set<string>(['screenshot', 'zoom']);

const SETTLE_MS = 300;
const ACTION_TIMEOUT_MS = 5_000;
const NAV_TIMEOUT_MS = 30_000;
const WHEEL_PX_PER_NOTCH = 100;
const FIELD_MAX = 4096;
const CONFIG_JS = /\/config\/config\.js(\?|$)/;

export interface BrowserToolsetOptions {
  site: ShowdownSite;
  logger?: Logger;
  /** Offer and run javascript_exec (default false: refused with an error). */
  allowJavascript?: boolean;
  /**
   * Hosts navigation may go to (each also allows its subdomains). Default: pokemonshowdown.com and its
   * subdomains, smogon.com, plus the client's own host and localhost/127.0.0.1 when a serverOverride is in use.
   */
  allowedHosts?: string[];
  /** Offer and run read_console / read_network (default false). */
  enableDiagnostics?: boolean;
  /** The configured password, if any: screenshot and zoom are refused while it is shown on the page. */
  secret?: () => string | undefined;
  /**
   * Further secrets (with the password: every secret of the session, e.g. `serve`'s passphrase): screenshot
   * and zoom are refused while one is shown on the page, and they are masked ("[redacted]") in text results.
   */
  secrets?: () => readonly string[];
  /**
   * The operator's policy, enforced on clicks, keys, typing and form inputs (merged over
   * DEFAULT_POLICY: without it, laddering and chatting are refused).
   */
  policy?: Partial<ToolPolicy>;
}

/**
 * The `tools[]` entry. All 27 default members are implemented; the optional ones are listed explicitly:
 * javascript_exec only with allowJavascript, read_console/read_network only with enableDiagnostics,
 * file_upload never.
 */
export function browserToolsetDefinition(opts: { allowJavascript?: boolean; enableDiagnostics?: boolean } = {}): BetaBrowserToolset20260801 {
  return {
    type: BROWSER_TOOLSET_TYPE,
    configs: {
      javascript_exec: { enabled: !!opts.allowJavascript },
      file_upload: { enabled: false },
      read_console: { enabled: !!opts.enableDiagnostics },
      read_network: { enabled: !!opts.enableDiagnostics },
    },
  };
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/** An expected failure whose message is shown to Claude as "Error: <message>". */
export class BrowserToolError extends Error {
  override name = 'BrowserToolError';
}

export function defaultAllowedHosts(opts: { clientUrl: string; serverOverride?: ServerOverride }): string[] {
  const hosts = new Set(['pokemonshowdown.com', 'smogon.com']);
  try {
    hosts.add(new URL(opts.clientUrl).hostname.toLowerCase());
  } catch {
    /* ignore */
  }
  if (opts.serverOverride) {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
    hosts.add(opts.serverOverride.host.toLowerCase());
  }
  return [...hosts];
}

/** `hostname` equals an allowed entry or is a subdomain of one ("*.x.com" / ".x.com" / "x.com" all allow x.com and its subdomains). */
export function hostMatches(hostname: string, allowed: readonly string[]): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  return allowed.some((a) => {
    const e = a.toLowerCase().trim().replace(/^\*?\./, '').replace(/\.$/, '');
    return !!e && (h === e || h.endsWith(`.${e}`));
  });
}

/** Whether a URL may be loaded in a tab: http(s) on an allowed host; about:/data:/blob: never touch the network. */
export function urlAllowed(url: string, allowed: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'about:' || u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'chrome-error:') return true;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  return hostMatches(u.hostname, allowed);
}

/**
 * Whether a frame's URL is that of a committed document. A frame (an iframe, or a tab opened by the
 * page) whose first navigation has not committed yet reports '' – it is still loading, not off the
 * allowlist; the framenavigated check looks at it once it commits.
 */
export function committedUrl(url: string): boolean {
  return url !== '';
}

export const NAV_SCHEME_REFUSED = 'Navigation refused. Only http and https URLs are allowed.';

/** Appended when Enter in a chat box is refused: what the box holds would go out with the next message. */
export const CHAT_BOX_NOT_SENT = ' Nothing was sent; the text is still in the box – clear it (key "ctrl+a", then "Delete") before typing anything else.';

/** The URL navigate loads: no scheme → https://; anything but http(s) refused. Throws BrowserToolError. */
export function normalizeNavigateUrl(raw: string): string {
  const s = raw.trim();
  if (!s) throw new BrowserToolError('navigate needs a URL, or "back", "forward" or "reload".');
  let candidate = s;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const scheme = /^([a-z][a-z0-9+.-]*):(.*)$/is.exec(s);
    // "localhost:8000/x" is a host and port, "javascript:…", "data:…", "file:…", "about:blank" are schemes
    if (scheme && !/^\d+([/?#]|$)/.test(scheme[2]!)) throw new BrowserToolError(NAV_SCHEME_REFUSED);
    candidate = s.startsWith('//') ? `https:${s}` : `https://${s}`;
  }
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    throw new BrowserToolError(`"${oneLine(s, 200)}" is not a valid URL.`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BrowserToolError(NAV_SCHEME_REFUSED);
  return u.href;
}

/** C0/C1 controls, line/paragraph separators and bidi controls (built from code points to keep the source ASCII). */
const LINE_UNSAFE_CLASS = `\\x00-\\x1f\\x7f-\\x9f${String.fromCharCode(0x61c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a)}-${String.fromCharCode(0x202e, 0x2066)}-${String.fromCharCode(0x2069)}`;
const LINE_UNSAFE = new RegExp(`[${LINE_UNSAFE_CLASS}]+`, 'g');
const TAB_ID_UNSAFE = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f${String.fromCharCode(0x2028, 0x2029)}]`);

/** Page- or model-supplied text folded to one safe line, at most `max` characters. */
export function oneLine(text: string, max = FIELD_MAX): string {
  const s = String(text ?? '')
    .replace(/[\uD800-\uDFFF]/gu, String.fromCharCode(0xfffd))
    .replace(LINE_UNSAFE, ' ')
    .trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** A tab URL as reported in browser_state: one line, within the API's 4,096-character limit. */
export function boundedUrl(url: string): string {
  const s = oneLine(url, Infinity);
  return s.length <= FIELD_MAX ? s : `…${s.slice(0, FIELD_MAX - 1)}`;
}

/** A tab_id Claude passed: non-empty, ≤ 4,096 characters, no control or line-separator characters. */
export function validTabId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= FIELD_MAX && !TAB_ID_UNSAFE.test(id);
}

/** Width and height of a PNG (from its IHDR chunk). */
export function pngDimensions(png: Buffer | string): { width: number; height: number } {
  const buf = typeof png === 'string' ? Buffer.from(png, 'base64') : png;
  if (buf.length < 24 || buf.readUInt32BE(12) !== 0x49484452) throw new Error('not a PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Width and height of a baseline or progressive JPEG (from its SOFn segment). */
export function jpegDimensions(jpeg: Buffer | string): { width: number; height: number } {
  const buf = typeof jpeg === 'string' ? Buffer.from(jpeg, 'base64') : jpeg;
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPEG');
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    // SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  throw new Error('no JPEG frame header');
}

/** Width and height of a PNG or JPEG image. */
export function imageDimensions(data: Buffer | string): { width: number; height: number } {
  const buf = typeof data === 'string' ? Buffer.from(data, 'base64') : data;
  return buf[0] === 0xff && buf[1] === 0xd8 ? jpegDimensions(buf) : pngDimensions(buf);
}

export function textBlock(text: string): BetaTextBlockParam {
  return { type: 'text', text };
}

export type ImageMediaType = 'image/jpeg' | 'image/png';

export function imageBlock(base64: string, mediaType: ImageMediaType = 'image/png'): BetaImageBlockParam {
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } };
}

/** JPEG quality of screenshots (a 1280x800 battle page is ~0.1 MB instead of ~0.6 MB as PNG). */
export const SCREENSHOT_JPEG_QUALITY = 75;
/** JPEG quality of zooms (rendered at 2-4x device scale, where small text must stay crisp). */
export const ZOOM_JPEG_QUALITY = 85;

export function errorResult(toolUseId: string, message: string): BetaToolResultBlockParam {
  const text = message.startsWith('Error:') ? message : `Error: ${message}`;
  return { type: 'tool_result', tool_use_id: toolUseId, toolset_name: BROWSER_TOOLSET_NAME, is_error: true, content: [textBlock(text.slice(0, FIELD_MAX))] };
}

export function haltResult(toolUseId: string): BetaToolResultBlockParam {
  return { type: 'tool_result', tool_use_id: toolUseId, toolset_name: BROWSER_TOOLSET_NAME, is_error: true, content: [textBlock(HALT_TEXT)] };
}

/**
 * The state changes a browser_state block may carry: tab_opened only for tabs still listed (first per tab),
 * at most one entry per download_id (the latest).
 */
export function coalesceStateChanges(changes: BetaBrowserStateChange[], liveTabIds: ReadonlySet<string>): BetaBrowserStateChange[] {
  const latest = new Map<string, number>();
  changes.forEach((c, i) => {
    if ('download_id' in c) latest.set(c.download_id, i);
  });
  const opened = new Set<string>();
  return changes.filter((c, i) => {
    if (c.type === 'tab_opened') {
      if (!liveTabIds.has(c.tab_id) || opened.has(c.tab_id)) return false;
      opened.add(c.tab_id);
      return true;
    }
    return latest.get(c.download_id) === i;
  });
}

/** Turn a Playwright error into a short, actionable message for Claude. */
export function friendlyError(err: unknown, what = 'The action'): string {
  if (err instanceof BrowserToolError || err instanceof KeyNameError) return err.message;
  const msg = err instanceof Error ? err.message : String(err);
  const first = (msg.split('\n')[0] ?? '').replace(/^[a-zA-Z]+\.[a-zA-Z]+: /, '').trim();
  if (/Timeout \d+ms exceeded/i.test(first)) {
    const secs = Math.round(Number(/Timeout (\d+)ms/i.exec(first)?.[1] ?? 0) / 1000);
    const intercept = /-\s*(<[^\n]*?>.*?)\s*(?:from <[^\n]*>\s*subtree\s*)?intercepts pointer events/i.exec(msg)?.[1];
    if (intercept) return `${what} timed out after ${secs}s: another element covers the target (${oneLine(intercept, 200)} intercepts pointer events). Close the popup or overlay first, or act by coordinate.`;
    if (/element is not enabled|element is disabled/i.test(msg)) return `${what} timed out after ${secs}s: the element is disabled.`;
    if (/element is not visible/i.test(msg)) return `${what} timed out after ${secs}s: the element is not visible.`;
    if (/element is not stable/i.test(msg)) return `${what} timed out after ${secs}s: the element kept moving (still animating?). Try again or act by coordinate.`;
    return `${what} timed out after ${secs}s.`;
  }
  if (/Target page, context or browser has been closed|Target closed/i.test(first)) return 'The tab was closed while the action ran.';
  if (/Target crashed|Page crashed/i.test(first)) return 'The tab crashed; nothing works in it until it is opened again.';
  if (/Execution context was destroyed/i.test(first)) return 'The page navigated away while the action ran; read the page again.';
  return oneLine(first || msg, 1000);
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

type Input = Record<string, unknown>;
type Point = { x: number; y: number };
type Target = { type: 'coordinate'; x: number; y: number } | { type: 'ref'; ref: string };

function asInput(raw: unknown): Input {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BrowserToolError('The tool input must be a JSON object.');
  return raw as Input;
}

function reqString(input: Input, field: string, member: string): string {
  const v = input[field];
  if (typeof v !== 'string') throw new BrowserToolError(`${member} needs "${field}" (a string).`);
  return v;
}

function optNumber(input: Input, field: string, member: string, opts: { min: number; max: number; def: number; integer?: boolean }): number {
  const v = input[field];
  if (v === undefined || v === null) return opts.def;
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new BrowserToolError(`${member}: "${field}" must be a number.`);
  if (opts.integer && !Number.isInteger(n)) throw new BrowserToolError(`${member}: "${field}" must be a whole number.`);
  if (n < opts.min || n > opts.max) throw new BrowserToolError(`${member}: "${field}" must be between ${opts.min} and ${opts.max} (got ${n}).`);
  return n;
}

function reqNumber(input: Input, field: string, member: string, min: number, max: number): number {
  if (input[field] === undefined || input[field] === null) throw new BrowserToolError(`${member} needs "${field}" (a number from ${min} to ${max}).`);
  return optNumber(input, field, member, { min, max, def: min });
}

function parseTarget(v: unknown, member: string, field = 'target', allowRef = true): Target {
  if (!v || typeof v !== 'object') {
    throw new BrowserToolError(`${member} needs "${field}": ${allowRef ? '{"type":"ref","ref":"ref_3"} or ' : ''}{"type":"coordinate","x":100,"y":200}.`);
  }
  const t = v as Record<string, unknown>;
  const type = t.type ?? (typeof t.ref === 'string' ? 'ref' : 'x' in t ? 'coordinate' : undefined);
  if (type === 'ref') {
    if (!allowRef) throw new BrowserToolError(`${member}: "${field}" must be a coordinate target {"type":"coordinate","x":…,"y":…}, not an element reference.`);
    if (typeof t.ref !== 'string' || !t.ref) throw new BrowserToolError(`${member}: a ref target needs "ref" (e.g. "ref_3").`);
    return { type: 'ref', ref: t.ref.trim() };
  }
  if (type === 'coordinate') {
    const x = typeof t.x === 'string' ? Number(t.x) : t.x;
    const y = typeof t.y === 'string' ? Number(t.y) : t.y;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new BrowserToolError(`${member}: a coordinate target needs numeric "x" and "y" (viewport pixels).`);
    }
    return { type: 'coordinate', x: Math.round(x), y: Math.round(y) };
  }
  throw new BrowserToolError(`${member}: "${field}.type" must be "coordinate"${allowRef ? ' or "ref"' : ''}.`);
}

function parseRefTarget(v: unknown, member: string): string {
  const t = parseTarget(v, member, 'target', true);
  if (t.type !== 'ref') throw new BrowserToolError(`${member} needs an element reference target {"type":"ref","ref":"ref_3"} from read_page or find.`);
  return t.ref;
}

function staleRef(ref: string): BrowserToolError {
  return new BrowserToolError(`${ref} is stale or not found on the current page. Re-read the page to get fresh references.`);
}

function describeEl(d: Pick<DescribeResult, 'role' | 'name'>): string {
  const name = d.name ? ` ${JSON.stringify(d.name.length > 80 ? `${d.name.slice(0, 79)}…` : d.name)}` : '';
  return `${d.role || 'element'}${name}`;
}

/** Short description of a policy-checked element: `button "Battle!"`, `chat box`, `textarea`. */
function describeCtx(e: ElementContext): string {
  const what = e.chatBox ? 'chat box' : e.password ? 'password field' : e.tag === 'a' ? 'link' : e.tag;
  const label = e.chatBox || e.textEntry ? '' : oneLine(e.label, 60);
  return `${what}${label ? ` ${JSON.stringify(label)}` : ''}`;
}

/**
 * A disconnected-client message (site/actions.ts disconnectedMessage) as Claude reads it here: the
 * generic tools' element refs ("ref e12") mean nothing in this toolset, and the reconnect tool
 * clicks the popup's "Reconnect" button for it.
 */
export function toolsetDisconnectedText(message: string): string {
  const text = message.replace(/ \(ref e\d+; /g, ' (').replace(/ \(ref e\d+\)/g, '');
  if (/\breconnect tool\b|\b(?:call|use|run) (?:the )?reconnect\b|\bNext: reconnect\b/i.test(text)) return text;
  return `${text} Call the reconnect tool (it clicks "Reconnect" in the popup), then read the page again – the battle timer keeps running while you are disconnected.`;
}

/** The activation key a chord presses (Enter submits/activates, Space activates a focused button), if any. */
export function chordActivation(chord: KeyChord): ActivationKey | undefined {
  if (chord.key === 'Enter' || chord.key === 'NumpadEnter') return 'Enter';
  if (chord.key === 'Space' || chord.key === ' ') return 'Space';
  return undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BrowserToolError('The action was cancelled.'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new BrowserToolError('The action was cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves when the DOM has been quiet for 80 ms, or after `maxMs`. Runs in the browser. */
function settleInPage(maxMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let hard: ReturnType<typeof setTimeout> | undefined;
    let obs: MutationObserver | undefined;
    const finish = () => {
      obs?.disconnect();
      clearTimeout(quiet);
      clearTimeout(hard);
      resolve();
    };
    obs = new MutationObserver(() => {
      clearTimeout(quiet);
      quiet = setTimeout(finish, 80);
    });
    obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    quiet = setTimeout(finish, 80);
    hard = setTimeout(finish, maxMs);
  });
}

/** Evaluates JavaScript for javascript_exec and renders the value as text. Runs in the browser. */
async function evalInPage(code: string): Promise<string> {
  // indirect eval: global scope, value of the last expression
  const value = await (0, eval)(code);
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (value instanceof Node) return (value as Element).outerHTML ?? value.textContent ?? String(value);
  try {
    const json = JSON.stringify(value, null, 2);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// The executor
// ---------------------------------------------------------------------------

interface Tab {
  id: string;
  page: Page;
  console: string[];
  consoleRead: number;
  network: string[];
  networkRead: number;
  /** A navigate member is running in this tab (it reports a blocked redirect itself). */
  navigating: boolean;
  /** The off-allowlist URL the tab was last reset from (see enforceAllowlist). */
  blockedUrl?: string;
  /** A reset to about:blank started by the framenavigated check (awaited before the next member). */
  reset?: Promise<unknown>;
  /** Removes the executor's listeners from the page. */
  detach: () => void;
}

interface CallState {
  opened: string[];
}

type MemberOutput = { kind: 'content'; blocks: Array<BetaTextBlockParam | BetaImageBlockParam> } | { kind: 'tabs'; opened?: string };

export class BrowserToolsetExecutor {
  readonly site: ShowdownSite;
  readonly logger: Logger;
  readonly allowJavascript: boolean;
  readonly enableDiagnostics: boolean;
  readonly allowedHosts: readonly string[];
  /** The operator's policy (DEFAULT_POLICY merged with the `policy` option). */
  readonly policy: ToolPolicy;
  private readonly guardOpts: GuardOptions;
  private readonly secret: () => string | undefined;
  private readonly secrets: () => readonly string[];

  private readonly tabs: Tab[] = [];
  /** Next ref number, shared by all tabs: a ref names one element in one tab, and is never reused. */
  private nextRef = 1;
  /**
   * Marks the documents whose refs this executor numbered. The first snapshot or ref lookup in a
   * document carrying another token (refs left by an earlier executor) removes those refs first.
   */
  private readonly refToken = `x${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  private readonly byPage = new Map<Page, Tab>();
  private activeId = '';
  private readonly mru: string[] = [];
  private tabCounter = 0;
  private downloadCounter = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readyPromise: Promise<void> | undefined;
  private call: CallState | undefined;
  private pendingChanges: BetaBrowserStateChange[] = [];
  private pendingNotes: string[] = [];
  private disposed = false;

  constructor(opts: BrowserToolsetOptions) {
    this.site = opts.site;
    this.logger = opts.logger ?? opts.site.logger;
    this.allowJavascript = !!opts.allowJavascript;
    this.enableDiagnostics = !!opts.enableDiagnostics;
    this.allowedHosts = (opts.allowedHosts ?? defaultAllowedHosts(opts.site.options)).map((h) => h.toLowerCase());
    const policy: ToolPolicy = { ...DEFAULT_POLICY };
    for (const [k, v] of Object.entries(opts.policy ?? {})) {
      if (v !== undefined) (policy as unknown as Record<string, unknown>)[k] = v;
    }
    this.policy = policy;
    this.guardOpts = { localServer: !!opts.site.options?.serverOverride };
    this.secret = opts.secret ?? (() => undefined);
    this.secrets = opts.secrets ?? (() => []);
    this.registerPage(this.site.page);
    for (const p of this.site.context.pages()) this.registerPage(p);
    this.site.context.on('page', this.onPage);
  }

  /** The `tools[]` entry matching this executor's options. */
  definition(): BetaBrowserToolset20260801 {
    return browserToolsetDefinition({ allowJavascript: this.allowJavascript, enableDiagnostics: this.enableDiagnostics });
  }

  /** Whether a content block is a call to this toolset (dispatch on toolset_name, not the bare name). */
  isBrowserToolUse(block: { type: string; name?: string; toolset_name?: string | null }): boolean {
    return block.type === 'tool_use' && block.toolset_name === BROWSER_TOOLSET_NAME;
  }

  /** Whether a member is offered/executed by this executor. */
  isEnabled(name: string): boolean {
    if (!(BROWSER_MEMBERS as readonly string[]).includes(name)) return false;
    if (name === 'javascript_exec') return this.allowJavascript;
    if (name === 'file_upload') return false;
    if (name === 'read_console' || name === 'read_network') return this.enableDiagnostics;
    return true;
  }

  /** Execute one member call. Never throws; returns the tool_result param (toolset_name 'browser'). */
  run(block: { id: string; name: string; input: unknown }, signal?: AbortSignal): Promise<BetaToolResultBlockParam> {
    return this.enqueue(async () => this.redacted(await this.runOne(block, signal)));
  }

  /** Every configured secret (the password and the `secrets` option), for redaction and the screenshot rule. */
  private allSecrets(): string[] {
    const list = [this.secret(), ...this.secrets()].filter((x): x is string => typeof x === 'string' && x.length > 0);
    return [...new Set(list)].sort((a, b) => b.length - a.length);
  }

  /** A result with every configured secret masked in its text (an input's value in read_page, page text …). */
  private redacted(r: BetaToolResultBlockParam): BetaToolResultBlockParam {
    const secrets = this.allSecrets().filter((x) => x.length >= 3);
    if (!secrets.length) return r;
    const mask = (t: string) => redactSecrets(t, secrets);
    if (typeof r.content === 'string') return { ...r, content: mask(r.content) };
    if (!r.content) return r;
    return { ...r, content: r.content.map((b) => (b.type === 'text' ? { ...b, text: mask(b.text) } : b)) } as BetaToolResultBlockParam;
  }

  /** Execute a batch in order with the halt rule: after a failure, later calls are answered with HALT_TEXT. */
  runBatch(blocks: Array<{ id: string; name: string; input: unknown }>, signal?: AbortSignal): Promise<BetaToolResultBlockParam[]> {
    return this.enqueue(async () => {
      const out: BetaToolResultBlockParam[] = [];
      let failed = false;
      for (const b of blocks) {
        if (failed) {
          out.push(haltResult(b.id));
          continue;
        }
        const r = this.redacted(await this.runOne(b, signal));
        out.push(r);
        if (r.is_error) failed = true;
      }
      return out;
    });
  }

  /** The full tab inventory (exactly one active when non-empty). */
  async browserState(): Promise<BetaBrowserStateBlockParam> {
    return { type: 'browser_state', tabs: await this.tabEntries() };
  }

  /** Remove the executor's listeners and request interception (the site stays open). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.site.context.off('page', this.onPage);
    for (const tab of this.tabs) tab.detach();
    if (this.readyPromise) await this.site.context.unroute('**/*', this.routeHandler).catch(() => {});
  }

  // ------------------------------------------------------------------ plumbing

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private ready(): Promise<void> {
    this.readyPromise ??= (async () => {
      await this.site.context.addInitScript(EVAL_SHIM).catch(() => {});
      await this.site.context.route('**/*', this.routeHandler);
    })();
    return this.readyPromise;
  }

  private readonly onPage = (page: Page): void => {
    const tab = this.registerPage(page);
    if (tab && this.call && !this.call.opened.includes(tab.id)) this.call.opened.push(tab.id);
  };

  private registerPage(page: Page): Tab | undefined {
    if (page.isClosed()) return undefined;
    const existing = this.byPage.get(page);
    if (existing) return existing;
    type Emitter = { on(e: string, f: unknown): void; off(e: string, f: unknown): void };
    const listeners: Array<[string, unknown]> = [];
    const on = <A extends unknown[]>(event: string, fn: (...args: A) => void): void => {
      (page as unknown as Emitter).on(event, fn);
      listeners.push([event, fn]);
    };
    const tab: Tab = {
      id: `tab-${++this.tabCounter}`,
      page,
      navigating: false,
      console: [],
      consoleRead: 0,
      network: [],
      networkRead: 0,
      detach: () => {
        for (const [event, fn] of listeners) (page as unknown as Emitter).off(event, fn);
      },
    };
    this.tabs.push(tab);
    this.byPage.set(page, tab);
    if (!this.activeId) this.setActive(tab.id);
    page.evaluate(EVAL_SHIM).catch(() => {});
    on('close', () => this.removeTab(tab));
    // route handlers only see the first URL of a redirect chain: check where the tab really is
    on('framenavigated', (frame: Frame) => {
      if (!committedUrl(frame.url()) || urlAllowed(frame.url(), this.allowedHosts)) return;
      const prev = tab.reset ?? Promise.resolve();
      // a frame inside the page that a redirect took off the allowlist is removed (its scripts stop with it)
      tab.reset = prev.then((): Promise<unknown> => (frame === page.mainFrame() ? this.enforceAllowlist(tab) : this.removeFrame(tab, frame))).catch(() => undefined);
    });
    on('dialog', (dialog: Dialog) => {
      const what = `A ${dialog.type()} dialog ${JSON.stringify(oneLine(dialog.message(), 200))} appeared`;
      // leaving a page is what the action asked for; anything else is dismissed (as Playwright does by default),
      // unless other code handles it first
      const accept = dialog.type() === 'beforeunload';
      setTimeout(() => {
        (accept ? dialog.accept() : dialog.dismiss()).then(
          () => this.note(`${what} and was ${accept ? 'accepted' : 'dismissed'}.`),
          () => {},
        );
      }, 50);
    });
    on('download', (dl: Download) => this.trackDownload(dl));
    on('console', (msg: ConsoleMessage) => this.pushLog(tab.console, `[${msg.type()}] ${msg.text()}`));
    on('pageerror', (err: Error) => this.pushLog(tab.console, `[pageerror] ${err.message}`));
    if (this.enableDiagnostics) {
      on('requestfinished', (req: Request) => void this.logRequest(tab, req, null));
      on('requestfailed', (req: Request) => void this.logRequest(tab, req, req.failure()?.errorText ?? 'failed'));
    }
    return tab;
  }

  private pushLog(buf: string[], line: string): void {
    buf.push(oneLine(line, 500));
    if (buf.length > 1000) buf.splice(0, buf.length - 1000);
  }

  private async logRequest(tab: Tab, req: Request, failure: string | null): Promise<void> {
    try {
      const resp = failure ? null : await req.response();
      const timing = req.timing();
      const ms = timing.responseEnd > 0 ? `${Math.round(timing.responseEnd)}ms` : '';
      const mime = resp?.headers()['content-type']?.split(';')[0] ?? '';
      const url = redactUrl(req.url());
      this.pushLog(tab.network, [req.method(), failure ? `FAILED(${failure})` : String(resp?.status() ?? ''), mime, ms, url].filter(Boolean).join(' '));
    } catch {
      /* page gone */
    }
  }

  private trackDownload(dl: Download): void {
    const id = `dl-${++this.downloadCounter}`;
    const url = boundedUrl(redactUrl(dl.url()));
    this.pendingChanges.push({ type: 'download_started', download_id: id, url });
    dl.path().then(
      () => this.pendingChanges.push({ type: 'download_completed', download_id: id, url }),
      (err: unknown) => this.pendingChanges.push({ type: 'download_failed', download_id: id, url, error: oneLine(String(err instanceof Error ? err.message : err), 300) }),
    );
  }

  private removeTab(tab: Tab): void {
    tab.detach();
    const i = this.tabs.indexOf(tab);
    if (i >= 0) this.tabs.splice(i, 1);
    this.byPage.delete(tab.page);
    const m = this.mru.indexOf(tab.id);
    if (m >= 0) this.mru.splice(m, 1);
    if (this.activeId === tab.id) {
      const fallback = this.mru.map((id) => this.tabs.find((t) => t.id === id)).find(Boolean) ?? this.tabs[0];
      this.activeId = '';
      if (fallback) this.setActive(fallback.id);
    }
  }

  private setActive(id: string): void {
    this.activeId = id;
    const m = this.mru.indexOf(id);
    if (m >= 0) this.mru.splice(m, 1);
    this.mru.unshift(id);
  }

  /** Request interception for every tab: the navigation allowlist, plus ad blocking and the server override for tabs other than the main one. */
  private readonly routeHandler = async (route: Route, request: Request): Promise<void> => {
    try {
      const url = request.url();
      if (request.isNavigationRequest() && !urlAllowed(url, this.allowedHosts)) {
        // iframes to other hosts are blocked silently; a tab navigating away is worth telling Claude about
        let mainFrame = true;
        try {
          mainFrame = request.frame() === request.frame().page().mainFrame();
        } catch {
          /* service worker or detached frame */
        }
        if (mainFrame) this.note(`A navigation to ${oneLine(url, 300)} was blocked: ${this.hostRestriction()}`);
        await route.abort('blockedbyclient');
        return;
      }
      // (the main tab's own routes handle these first; this covers new tabs and popups)
      if (this.site.options.blockAds && BLOCKED_REQUEST_PATTERN.test(url)) {
        await route.abort();
        return;
      }
      const override = this.site.options.serverOverride;
      if (override && CONFIG_JS.test(url)) {
        const resp = await route.fetch();
        await route.fulfill({ response: resp, body: (await resp.text()) + serverOverrideScript(override) });
        return;
      }
      await route.fallback();
    } catch {
      /* the page went away or another handler took the request */
    }
  };

  private hostRestriction(): string {
    return `this browser may only visit ${this.allowedHosts.join(', ')} (and their subdomains).`;
  }

  /**
   * Reset a tab whose page is off the allowlist (reached through a redirect, which request
   * interception cannot see) to about:blank. Returns the URL it was on, or undefined when it is allowed.
   */
  private async enforceAllowlist(tab: Tab, quiet = false): Promise<string | undefined> {
    if (tab.page.isClosed()) return undefined;
    const url = tab.page.url();
    // nothing committed yet (a tab the page opened, still loading): checked when it commits
    if (!committedUrl(url) || urlAllowed(url, this.allowedHosts)) return undefined;
    tab.blockedUrl = url;
    if (!quiet && !tab.navigating) this.note(`${tab.id} ended up on ${oneLine(url, 300)}, which is not allowed (${this.hostRestriction()}); it was reset to about:blank.`);
    await tab.page.goto('about:blank', { timeout: 10_000 }).catch(() => {});
    return url;
  }

  /** enforceAllowlist for every open tab (after any reset the framenavigated check started), and its frames. */
  private async enforceAllowlistAll(): Promise<void> {
    await this.pendingResets();
    for (const tab of [...this.tabs]) {
      await this.enforceAllowlist(tab);
      if (tab.page.isClosed()) continue;
      for (const f of tab.page.frames()) {
        // a frame that is still loading ('' – no committed document) is checked once it commits
        if (f !== tab.page.mainFrame() && committedUrl(f.url()) && !urlAllowed(f.url(), this.allowedHosts)) await this.removeFrame(tab, f);
      }
    }
  }

  /**
   * Remove a frame (iframe) whose document is off the allowlist – reached through a redirect, which
   * request interception cannot see – so that its scripts stop and nothing can be clicked in it.
   */
  private async removeFrame(tab: Tab, frame: Frame): Promise<void> {
    if (frame.isDetached() || tab.page.isClosed()) return;
    const url = frame.url();
    if (!committedUrl(url) || urlAllowed(url, this.allowedHosts)) return;
    this.note(`A frame in ${tab.id} ended up on ${oneLine(url, 300)}, which is not allowed (${this.hostRestriction()}); it was removed.`);
    const el = await withTimeout(frame.frameElement().catch(() => null), 3000, null);
    if (el) {
      await el.evaluate((e) => (e as Element).remove()).catch(() => {});
      await el.dispose().catch(() => {});
    }
    if (!frame.isDetached()) await frame.goto('about:blank', { timeout: 5000 }).catch(() => {});
  }

  /** Wait for resets the framenavigated check started, so that none lands in the middle of the next member. */
  private async pendingResets(): Promise<void> {
    const resets = this.tabs.map((t) => t.reset).filter((r): r is Promise<unknown> => !!r);
    if (resets.length) await withTimeout(Promise.all(resets), 12_000, []);
  }

  // ------------------------------------------------------------------ policy

  /** Throw the policy refusal (an ordinary error result) when there is one. */
  private refuse(member: string, reason: string | undefined, what?: string): void {
    if (reason) throw new BrowserToolError(`${member}${what ? ` on ${what}` : ''} refused: ${reason}`);
  }

  /**
   * Refuse activating the client's disconnected popup's "Work offline" button (it destroys the only
   * reconnect prompt), with the popup's reconnect instructions.
   */
  private async refuseWorkOffline(page: Page, head: string, ...els: Array<ElementContext | null | undefined>): Promise<void> {
    if (!isWorkOffline(...els)) return;
    const why = await workOfflineRefusal(page, 'Not activating "Work offline"');
    throw new BrowserToolError(`${head} ${toolsetDisconnectedText(why)}`);
  }

  /**
   * For error results: a note when the Showdown client (the main tab) is disconnected from the game
   * server – nothing reaches the server until it reconnects, whatever failed.
   */
  private async disconnectedNote(): Promise<string> {
    const page = this.site.page;
    if (!page || page.isClosed()) return '';
    const st = await withTimeout(
      connectionState(page).catch(() => undefined),
      1500,
      undefined,
    );
    if (!st?.disconnected) return '';
    return ' (The Showdown client is disconnected from the game server: call the reconnect tool – it clicks "Reconnect" in the client\'s popup – then read the page again; the battle timer keeps running.)';
  }

  /** Refuse Escape while the disconnected popup is shown: it closes the popup like "Work offline". */
  private async checkEscape(page: Page, member: string): Promise<void> {
    try {
      await assertNoReconnectPopup(page, 'Not pressing Escape');
    } catch (err) {
      if (err instanceof SiteActionError) throw new BrowserToolError(`${member} refused: ${toolsetDisconnectedText(err.message)}`);
      throw err;
    }
  }

  /** Check activating the control at a viewport point. */
  private async checkPoint(page: Page, member: string, p: Point): Promise<void> {
    const g = await probePage(page, { kind: 'point', x: p.x, y: p.y });
    const what = `(${p.x}, ${p.y})${g.target ? ` (${describeCtx(g.target)})` : ''}`;
    await this.refuseWorkOffline(page, `${member} on ${what} refused:`, g.target);
    this.refuse(member, clickRefusal(this.policy, g.target, this.guardOpts), what);
  }

  /** Refuse a printable key or a paste shortcut while a password field has the focus (passwords come from the login tool). */
  private async checkKeyText(page: Page, member: string, chord: KeyChord): Promise<void> {
    if (!keyInsertsText(chord.key, chord.modifiers)) return;
    const focus = await probePage(page, { kind: 'focus' });
    const reason = keyTextRefusal(focus.target, chord.key, chord.modifiers);
    if (reason) throw new BrowserToolError(`${member} refused: pressing ${chordToPlaywright(chord)} with ${describeCtx(focus.target!)} focused is not allowed. ${reason}`);
  }

  /** Check pressing Enter / Space on the focused element of a page. */
  private async checkKey(page: Page, member: string, key: ActivationKey, shown: string): Promise<GuardProbeResult> {
    const focus = await probePage(page, { kind: 'focus' });
    if (focus.target) await this.refuseWorkOffline(page, `${member} refused: pressing ${shown} with ${describeCtx(focus.target)} focused is not allowed.`, focus.target);
    const reason = keyRefusal(this.policy, key, focus, this.guardOpts);
    if (reason) {
      const where = focus.target && focus.target.tag !== 'body' ? ` with ${describeCtx(focus.target)} focused` : '';
      // the refused text stays in the box, and anything typed later is sent together with it
      const left = focus.target?.chatBox && focus.target.value?.trim() ? CHAT_BOX_NOT_SENT : '';
      throw new BrowserToolError(`${member} refused: pressing ${shown}${where} is not allowed. ${reason}${left}`);
    }
    return focus;
  }

  private resolveTab(tabId: unknown): Tab {
    if (tabId === undefined || tabId === null || tabId === '') {
      const active = this.tabs.find((t) => t.id === this.activeId) ?? this.tabs[0];
      if (!active) throw new BrowserToolError('No tab is open. Call new_tab first.');
      return active;
    }
    if (!validTabId(tabId)) throw new BrowserToolError('tab_id must be a non-empty single-line string such as "tab-1".');
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab) throw new BrowserToolError(`No open tab has tab_id ${JSON.stringify(tabId)}. Open tabs: ${this.tabList()}.`);
    return tab;
  }

  private tabList(): string {
    return this.tabs.map((t) => `${t.id}${t.id === this.activeId ? ' (active)' : ''}`).join(', ') || 'none';
  }

  private async tabEntries(): Promise<BetaBrowserStateTabEntry[]> {
    const live = this.tabs.filter((t) => !t.page.isClosed());
    if (live.length && !live.some((t) => t.id === this.activeId)) this.setActive(live[0]!.id);
    return Promise.all(
      live.map(async (t) => {
        const title = await withTimeout(t.page.title().catch(() => ''), 1000, '');
        const entry: BetaBrowserStateTabEntry = { tab_id: t.id, title: oneLine(title, FIELD_MAX), url: boundedUrl(t.page.url()) };
        if (t.id === this.activeId) entry.active = true;
        return entry;
      }),
    );
  }

  private async stateBlock(changes: BetaBrowserStateChange[]): Promise<BetaBrowserStateBlockParam> {
    const tabs = await this.tabEntries();
    const block: BetaBrowserStateBlockParam = { type: 'browser_state', tabs };
    // the API accepts at most 200 state changes per block
    const kept = coalesceStateChanges(changes, new Set(tabs.map((t) => t.tab_id))).slice(-200);
    if (kept.length) block.state_changes = kept;
    return block;
  }

  /** A line for the next result Claude reads (blocked navigations, dismissed dialogs); a page in a loop cannot flood it. */
  private note(line: string): void {
    if (this.pendingNotes.length < 10) this.pendingNotes.push(line);
    else if (this.pendingNotes.length === 10) this.pendingNotes.push('(more notes omitted)');
  }

  private takeNotes(): string {
    const notes = this.pendingNotes.splice(0);
    return notes.length ? `\n\n${notes.join('\n')}` : '';
  }

  private async runOne(block: { id: string; name: string; input: unknown }, signal?: AbortSignal): Promise<BetaToolResultBlockParam> {
    const { id, name } = block;
    const started = Date.now();
    try {
      if (this.disposed) throw new BrowserToolError('The browser executor has been shut down.');
      if (signal?.aborted) throw new BrowserToolError('The action was cancelled before it ran.');
      if (!(BROWSER_MEMBERS as readonly string[]).includes(name)) {
        throw new BrowserToolError(`Unknown browser tool "${oneLine(String(name), 100)}". Available: ${BROWSER_MEMBERS.filter((m) => this.isEnabled(m)).join(', ')}.`);
      }
      if (!this.isEnabled(name)) throw new BrowserToolError(`${name} is not enabled in this environment.`);
      await this.ready();
      await this.pendingResets();
      const input = asInput(block.input);
      this.logger.debug(`browser ${name}`, oneLine(JSON.stringify(input) ?? '', 300));
      const before = TAB_MEMBERS.has(name) ? '' : JSON.stringify(await this.tabEntries());
      this.call = { opened: [] };
      const out = await this.dispatch(name as BetaBrowserMemberName, input, signal);
      const opened = this.call.opened;
      this.call = undefined;
      // a click or key may have followed a redirect off the allowlist (in this tab or a new one)
      await this.enforceAllowlistAll();

      let content: BetaToolResultBlockParam['content'];
      if (out.kind === 'tabs') {
        const changes: BetaBrowserStateChange[] = [];
        if (out.opened) changes.push({ type: 'tab_opened', tab_id: out.opened });
        changes.push(...this.pendingChanges.splice(0).filter((c) => c.type !== 'tab_opened'));
        content = [await this.stateBlock(changes)];
      } else {
        const blocks: NonNullable<Exclude<BetaToolResultBlockParam['content'], string>> = [...out.blocks];
        if (!IMAGE_MEMBERS.has(name)) {
          const notes = this.takeNotes();
          const firstText = blocks.find((b): b is BetaTextBlockParam => b.type === 'text');
          if (notes && firstText) firstText.text += notes;
          else if (notes) blocks.push(textBlock(notes.trim()));
          const after = JSON.stringify(await this.tabEntries());
          if (after !== before || opened.length || this.pendingChanges.length) {
            const changes: BetaBrowserStateChange[] = opened.map((tab_id) => ({ type: 'tab_opened', tab_id }));
            changes.push(...this.pendingChanges.splice(0));
            blocks.push(await this.stateBlock(changes));
          }
        }
        content = blocks;
      }
      this.logger.debug(`browser ${name} ok in ${Date.now() - started}ms`);
      return { type: 'tool_result', tool_use_id: id, toolset_name: BROWSER_TOOLSET_NAME, content };
    } catch (err) {
      this.call = undefined;
      let message = friendlyError(err, `${name}`);
      if (!/\breconnect tool\b/i.test(message)) message += await this.disconnectedNote();
      message += this.takeNotes();
      this.logger.debug(`browser ${name} failed: ${message}`);
      return errorResult(id, message);
    }
  }

  private async dispatch(name: BetaBrowserMemberName, input: Input, signal?: AbortSignal): Promise<MemberOutput> {
    const text = (s: string): MemberOutput => ({ kind: 'content', blocks: [textBlock(s)] });
    switch (name) {
      case 'new_tab':
        return this.newTab();
      case 'list_tabs':
        return { kind: 'tabs' };
      case 'switch_tab':
        return this.switchTab(input);
      case 'close_tab':
        return this.closeTab(input);
      default:
        break;
    }
    const tab = this.resolveTab(input.tab_id);
    const page = tab.page;
    if (name !== 'navigate' && name !== 'wait' && !committedUrl(page.url())) {
      throw new BrowserToolError(`${tab.id} has not loaded a page yet (its first navigation is still pending). Use wait, or navigate it to an allowed page.`);
    }
    if (name !== 'navigate' && name !== 'wait' && !urlAllowed(page.url(), this.allowedHosts)) {
      const url = (await this.enforceAllowlist(tab, true)) ?? page.url();
      throw new BrowserToolError(
        `${tab.id} was on ${oneLine(url, 300)}, which is not allowed: ${this.hostRestriction()} It has been reset to about:blank; navigate it to an allowed page.`,
      );
    }
    switch (name) {
      case 'navigate':
        tab.navigating = true;
        tab.blockedUrl = undefined;
        try {
          return text(await this.navigate(page, input, tab));
        } finally {
          tab.navigating = false;
        }
      case 'screenshot': {
        if (await secretOnScreen(page, this.allSecrets())) throw new BrowserToolError(`screenshot refused: ${SECRET_ON_SCREEN}`);
        const buf = await page.screenshot({ type: 'jpeg', quality: SCREENSHOT_JPEG_QUALITY, scale: 'css', timeout: 15_000 });
        return { kind: 'content', blocks: [imageBlock(buf.toString('base64'), 'image/jpeg')] };
      }
      case 'zoom':
        if (await secretOnScreen(page, this.allSecrets())) throw new BrowserToolError(`zoom refused: ${SECRET_ON_SCREEN}`);
        return { kind: 'content', blocks: [imageBlock(await this.zoom(page, input), 'image/jpeg')] };
      case 'left_click':
      case 'right_click':
      case 'middle_click':
      case 'double_click':
      case 'triple_click':
        return text(await this.click(tab, name, input));
      case 'hover':
        return text(await this.hover(tab, input));
      case 'mouse_move': {
        const p = await this.point(page, parseTarget(input.target, name, 'target', false));
        await page.mouse.move(p.x, p.y, { steps: 4 });
        return text(`Moved the mouse to (${p.x}, ${p.y}).${await this.tooltipNote(page, 250)}`);
      }
      case 'left_click_drag': {
        const from = await this.point(page, parseTarget(input.from, name, 'from', false));
        const to = await this.point(page, parseTarget(input.target, name, 'target', false));
        // pressing and releasing over the same control clicks it
        await this.checkPoint(page, name, from);
        await this.checkPoint(page, name, to);
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(to.x, to.y, { steps: 12 });
        await page.mouse.up();
        await this.settle(page);
        return text(`Dragged from (${from.x}, ${from.y}) to (${to.x}, ${to.y}).`);
      }
      case 'left_mouse_down': {
        const p = await this.point(page, parseTarget(input.target, name, 'target', false));
        await this.checkPoint(page, name, p);
        await page.mouse.move(p.x, p.y);
        await page.mouse.down();
        return text(`Pressed the left mouse button at (${p.x}, ${p.y}).`);
      }
      case 'left_mouse_up': {
        const p = await this.point(page, parseTarget(input.target, name, 'target', false));
        await this.checkPoint(page, name, p);
        await page.mouse.move(p.x, p.y);
        await page.mouse.up();
        await this.settle(page);
        return text(`Released the left mouse button at (${p.x}, ${p.y}).`);
      }
      case 'scroll':
        return text(await this.scroll(page, input));
      case 'scroll_to': {
        const ref = parseRefTarget(input.target, name);
        const { locator, desc } = await this.resolveRef(tab, ref);
        await locator.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS });
        await this.settle(page, 150);
        return text(`Scrolled ${ref} (${describeEl(desc)}) into view.`);
      }
      case 'type':
        return text(await this.type(page, input));
      case 'key':
        return text(await this.key(page, input));
      case 'hold_key':
        return text(await this.holdKey(page, input, signal));
      case 'wait': {
        const duration = reqNumber(input, 'duration', name, 0, 30);
        await sleep(duration * 1000, signal);
        return text(`Waited ${duration}s.`);
      }
      case 'read_page':
        return text(await this.readPage(tab, input));
      case 'find':
        return text(await this.find(tab, input));
      case 'get_page_text': {
        const t = String((await this.probe(page, { kind: 'text' })) ?? '');
        return text(t ? capText(t) : '(The page has no visible text.)');
      }
      case 'form_input':
        return text(await this.formInput(tab, input));
      case 'read_console':
        return text(this.readLog(tab.console, tab, 'consoleRead', 'console'));
      case 'read_network':
        return text(this.readLog(tab.network, tab, 'networkRead', 'network'));
      case 'javascript_exec': {
        const code = reqString(input, 'text', name);
        this.logger.info('javascript_exec:', oneLine(code, 500));
        const value = await page.evaluate(evalInPage, code);
        return text(capText(value, 20_000));
      }
      default:
        throw new BrowserToolError(`${name} is not enabled in this environment.`);
    }
  }

  // ------------------------------------------------------------------ tabs

  private async newTab(): Promise<MemberOutput> {
    const page = await this.site.context.newPage();
    const tab = this.registerPage(page);
    if (!tab) throw new BrowserToolError('The new tab closed immediately.');
    this.setActive(tab.id);
    await page.bringToFront().catch(() => {});
    return { kind: 'tabs', opened: tab.id };
  }

  private async switchTab(input: Input): Promise<MemberOutput> {
    const id = input.tab_id;
    if (!validTabId(id)) throw new BrowserToolError('switch_tab needs "tab_id" (e.g. "tab-2"), a non-empty single-line string.');
    const tab = this.resolveTab(id);
    this.setActive(tab.id);
    await tab.page.bringToFront().catch(() => {});
    return { kind: 'tabs' };
  }

  private async closeTab(input: Input): Promise<MemberOutput> {
    const id = input.tab_id;
    if (!validTabId(id)) throw new BrowserToolError('close_tab needs "tab_id" (e.g. "tab-2"), a non-empty single-line string.');
    const tab = this.resolveTab(id);
    if (tab.page === this.site.page) {
      throw new BrowserToolError(`${tab.id} is the main Pokémon Showdown tab and cannot be closed. Close other tabs, or switch_tab away from it.`);
    }
    await tab.page.close();
    this.removeTab(tab);
    const active = this.tabs.find((t) => t.id === this.activeId);
    if (active) await active.page.bringToFront().catch(() => {});
    return { kind: 'tabs' };
  }

  // ------------------------------------------------------------------ page helpers

  private async probe(page: Page, req: ProbeRequest): Promise<unknown> {
    // the page helpers tell who wrote each chat/battle-log line (page-tree tags untrusted text with them)
    if (req.kind === 'snapshot' || req.kind === 'text') await ensurePageHelpers(page).catch(() => {});
    try {
      return await page.evaluate(browserProbe, req);
    } catch (err) {
      if (/__name is not defined/.test(String(err))) {
        await page.evaluate(EVAL_SHIM);
        return page.evaluate(browserProbe, req);
      }
      throw err;
    }
  }

  private async snapshot(tab: Tab, opts: { mode: SnapshotMode; maxDepth: number; rootRef: string | null; find?: boolean }): Promise<SnapshotResult> {
    const res = (await this.probe(tab.page, {
      kind: 'snapshot',
      claim: this.refToken,
      mode: opts.mode,
      maxDepth: opts.maxDepth,
      rootRef: opts.rootRef,
      refAttr: BROWSER_REF_ATTR,
      nextRef: this.nextRef,
      maxItems: opts.find ? 8000 : 6000,
      refText: !!opts.find,
      hints: !!opts.find,
    })) as SnapshotResult;
    this.nextRef = Math.max(this.nextRef, res.nextRef);
    return res;
  }

  private async viewport(page: Page): Promise<{ width: number; height: number }> {
    return page.viewportSize() ?? (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })));
  }

  private async point(page: Page, t: Target): Promise<Point> {
    if (t.type !== 'coordinate') throw new BrowserToolError('Expected a coordinate target.');
    const vp = await this.viewport(page);
    if (t.x < 0 || t.y < 0 || t.x >= vp.width || t.y >= vp.height) {
      throw new BrowserToolError(`(${t.x}, ${t.y}) is outside the ${vp.width}x${vp.height} viewport. Coordinates are viewport pixels from the top-left corner of a full screenshot.`);
    }
    return { x: t.x, y: t.y };
  }

  private async describePoint(page: Page, p: Point): Promise<DescribeResult | null> {
    const d = (await this.probe(page, { kind: 'describe', refAttr: BROWSER_REF_ATTR, x: p.x, y: p.y }).catch(() => null)) as DescribeResult | null;
    return d?.found ? d : null;
  }

  private async resolveRef(tab: Tab, ref: string): Promise<{ locator: Locator; desc: DescribeResult }> {
    if (!/^ref_\d+$/.test(ref)) throw new BrowserToolError(`"${oneLine(ref, 60)}" is not an element reference. References look like ref_12 and come from read_page or find.`);
    const desc = (await this.probe(tab.page, { kind: 'describe', refAttr: BROWSER_REF_ATTR, ref, claim: this.refToken })) as DescribeResult;
    if (!desc.found) throw staleRef(ref);
    if (!desc.visible) {
      throw new BrowserToolError(`${ref} (${describeEl(desc)}) is not visible right now – it is hidden (e.g. in a background room, a closed popup or a collapsed section). Re-read the page to get fresh references.`);
    }
    const locator = tab.page.locator(`[${BROWSER_REF_ATTR}="${ref}"]`).filter({ visible: true }).first();
    return { locator, desc };
  }

  /** Wait for the UI to settle after an action: a navigation's DOMContentLoaded, then ≤ maxMs of DOM quiet. */
  private async settle(page: Page, maxMs = SETTLE_MS): Promise<void> {
    if (page.isClosed()) return;
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    try {
      await page.evaluate(settleInPage, maxMs);
    } catch {
      // the action started a navigation: wait for the new document instead
      await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    }
  }

  private async readTooltip(page: Page, maxMs: number): Promise<string | null> {
    const deadline = Date.now() + maxMs;
    for (;;) {
      const t = (await this.probe(page, { kind: 'tooltip' }).catch(() => null)) as string | null;
      if (t) return t;
      if (Date.now() >= deadline) return null;
      await sleep(60);
    }
  }

  /** Text appended to hover / mouse_move results: a Showdown tooltip, else a native title tooltip. */
  private async tooltipNote(page: Page, maxMs: number, title = ''): Promise<string> {
    const tip = await this.readTooltip(page, maxMs);
    if (tip) return `\nTooltip shown:\n${capText(tip, 4000)}`;
    if (title) return `\nTitle tooltip: ${oneLine(title, 500)}`;
    return '';
  }

  // ------------------------------------------------------------------ members

  private async navigate(page: Page, input: Input, tab?: Tab): Promise<string> {
    const redirected = (url: string) =>
      new BrowserToolError(`Navigation was redirected to ${oneLine(url, 300)}, which is not allowed: ${this.hostRestriction()} The tab was reset to about:blank.`);
    const raw = reqString(input, 'url', 'navigate');
    const keyword = raw.trim().toLowerCase();
    const beforeUrl = page.url();
    let status: number | undefined;
    let target = '';
    try {
      if (keyword === 'back' || keyword === 'forward') {
        const resp = keyword === 'back' ? await page.goBack({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }) : await page.goForward({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        if (!resp && page.url() === beforeUrl) throw new BrowserToolError(`There is no ${keyword === 'back' ? 'previous' : 'next'} page in this tab's history.`);
        status = resp?.status();
      } else if (keyword === 'reload') {
        status = (await page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }))?.status();
      } else {
        target = normalizeNavigateUrl(raw);
        if (!urlAllowed(target, this.allowedHosts)) {
          throw new BrowserToolError(`Navigation to ${target} refused: ${this.hostRestriction()} Pick a page on one of those sites.`);
        }
        status = (await page.goto(target, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }))?.status();
      }
    } catch (err) {
      if (err instanceof BrowserToolError) throw err;
      // the framenavigated check reset the tab while the navigation was being waited for
      if (tab?.blockedUrl) {
        await this.pendingResets();
        throw redirected(tab.blockedUrl);
      }
      const msg = String(err instanceof Error ? err.message : err);
      const what = target || keyword;
      if (/ERR_BLOCKED_BY_CLIENT/.test(msg)) throw new BrowserToolError(`Navigation to ${what} was blocked: ${this.hostRestriction()}`);
      if (/Timeout \d+ms exceeded/.test(msg)) throw new BrowserToolError(`Navigation to ${what} timed out after ${NAV_TIMEOUT_MS / 1000} seconds. The page may be unavailable.`);
      throw new BrowserToolError(`Navigation to ${what} failed: ${oneLine(msg.split('\n')[0] ?? msg, 300)}`);
    }
    await this.settle(page);
    await this.pendingResets();
    const finalUrl = page.url();
    if (!urlAllowed(finalUrl, this.allowedHosts)) {
      await page.goto('about:blank').catch(() => {});
      throw redirected(finalUrl);
    }
    if (tab?.blockedUrl) throw redirected(tab.blockedUrl);
    const title = oneLine(await withTimeout(page.title().catch(() => ''), 2000, ''), 300);
    const verb = keyword === 'back' ? 'Went back to' : keyword === 'forward' ? 'Went forward to' : keyword === 'reload' ? 'Reloaded' : 'Navigated to';
    return `${verb} ${boundedUrl(finalUrl)}${title ? ` — ${title}` : ''}${status && status >= 400 ? ` (HTTP ${status})` : ''}`;
  }

  private async zoom(page: Page, input: Input): Promise<string> {
    const region = input.region;
    if (!Array.isArray(region) || region.length !== 4 || region.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
      throw new BrowserToolError('zoom needs "region": [x0, y0, x1, y1] in viewport pixels.');
    }
    const vp = await this.viewport(page);
    const [rx0, ry0, rx1, ry1] = (region as number[]).map((v) => Math.round(v)) as [number, number, number, number];
    const x0 = Math.max(0, Math.min(rx0, rx1));
    const y0 = Math.max(0, Math.min(ry0, ry1));
    const x1 = Math.min(vp.width, Math.max(rx0, rx1));
    const y1 = Math.min(vp.height, Math.max(ry0, ry1));
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 1 || h < 1) throw new BrowserToolError(`zoom region [${region.join(', ')}] is empty or outside the ${vp.width}x${vp.height} viewport.`);
    // render the region at a higher device scale (crisp text, not a blurry upscale), long side ≤ ~1600 px
    const scale = Math.max(1, Math.min(4, 1600 / w, 1000 / h));
    try {
      const cdp = await page.context().newCDPSession(page);
      try {
        const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
        const shot = (await cdp.send('Page.captureScreenshot', {
          format: 'jpeg',
          quality: ZOOM_JPEG_QUALITY,
          clip: { x: x0 + scroll.x, y: y0 + scroll.y, width: w, height: h, scale },
          captureBeyondViewport: false,
          fromSurface: true,
        })) as { data: string };
        return shot.data;
      } finally {
        await cdp.detach().catch(() => {});
      }
    } catch (err) {
      this.logger.debug('zoom: CDP capture failed, using a plain crop:', String(err));
      const buf = await page.screenshot({ type: 'jpeg', quality: ZOOM_JPEG_QUALITY, scale: 'css', clip: { x: x0, y: y0, width: w, height: h }, timeout: 15_000 });
      return buf.toString('base64');
    }
  }

  private async click(tab: Tab, member: 'left_click' | 'right_click' | 'middle_click' | 'double_click' | 'triple_click', input: Input): Promise<string> {
    const page = tab.page;
    const target = parseTarget(input.target, member);
    let modifiers: PlaywrightModifier[];
    try {
      modifiers = parseModifiers(typeof input.modifiers === 'string' ? input.modifiers : undefined);
    } catch (err) {
      throw new BrowserToolError(`${member}: ${(err as Error).message}`);
    }
    const button = member === 'right_click' ? 'right' : member === 'middle_click' ? 'middle' : 'left';
    const clickCount = member === 'double_click' ? 2 : member === 'triple_click' ? 3 : 1;
    const verb = { left_click: 'Clicked', right_click: 'Right-clicked', middle_click: 'Middle-clicked', double_click: 'Double-clicked', triple_click: 'Triple-clicked' }[member];
    let held = modifiers.length ? ` with ${modifiers.join('+')} held` : '';
    let what: string;
    if (target.type === 'ref') {
      const { locator, desc } = await this.resolveRef(tab, target.ref);
      if (desc.disabled) throw new BrowserToolError(`${target.ref} (${describeEl(desc)}) is disabled; clicking it does nothing right now.`);
      // the click lands at the element's center, which may be a different (guarded) control inside it
      await locator.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS }).catch(() => {});
      const g = await probeGuard(locator, { kind: 'self-hit' });
      await this.refuseWorkOffline(page, `${member} on ${target.ref} (${describeEl(desc)}) refused:`, g.target, g.hit);
      this.refuse(
        member,
        clickRefusal(this.policy, g.target, this.guardOpts) ?? clickRefusal(this.policy, g.hit, this.guardOpts),
        `${target.ref} (${describeEl(desc)})`,
      );
      if (clickCount === 1) await locator.click({ button, modifiers, timeout: ACTION_TIMEOUT_MS });
      else {
        // press by press: the first click may put a different (guarded) control under the pointer
        const box = await locator.boundingBox({ timeout: ACTION_TIMEOUT_MS });
        if (!box) throw new BrowserToolError(`${target.ref} (${describeEl(desc)}) has no position on the page right now; re-read the page.`);
        await this.multiClick(page, member, { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }, button, clickCount, modifiers);
      }
      what = `element ${target.ref} (${describeEl(desc)})`;
      if (desc.dimmed) held += ' (it is shown as disabled, so the page may ignore the click)';
    } else {
      const p = await this.point(page, target);
      await this.checkPoint(page, member, p);
      const desc = await this.describePoint(page, p);
      await this.multiClick(page, member, p, button, clickCount, modifiers);
      what = `(${p.x}, ${p.y})${desc ? ` on ${describeEl(desc)}` : ''}`;
    }
    await this.settle(page);
    return `${verb} ${what}${held}.`;
  }

  /**
   * `count` presses at a point (a double/triple click: mouse down/up with clickCount 1, 2, 3, as
   * Playwright's dblclick does). The first press has been checked by the caller; every later one
   * is checked again, since the click before it may have replaced what is under the pointer.
   */
  private async multiClick(page: Page, member: string, p: Point, button: 'left' | 'right' | 'middle', count: number, modifiers: PlaywrightModifier[]): Promise<void> {
    await page.mouse.move(p.x, p.y);
    for (const m of modifiers) await page.keyboard.down(m);
    let done = 0;
    try {
      for (let i = 1; i <= count; i++) {
        if (i > 1) await this.checkPoint(page, member, p);
        await page.mouse.down({ button, clickCount: i });
        await page.mouse.up({ button, clickCount: i });
        done = i;
      }
    } catch (err) {
      if (err instanceof BrowserToolError && done > 0) {
        throw new BrowserToolError(`${err.message} (${done} click${done === 1 ? ' was' : 's were'} made before that.)`);
      }
      throw err;
    } finally {
      for (const m of [...modifiers].reverse()) await page.keyboard.up(m).catch(() => {});
    }
  }

  private async hover(tab: Tab, input: Input): Promise<string> {
    const page = tab.page;
    const target = parseTarget(input.target, 'hover');
    let desc: DescribeResult | null;
    let what: string;
    if (target.type === 'ref') {
      const r = await this.resolveRef(tab, target.ref);
      desc = r.desc;
      await r.locator.hover({ timeout: ACTION_TIMEOUT_MS });
      what = `element ${target.ref} (${describeEl(desc)})`;
    } else {
      const p = await this.point(page, target);
      await page.mouse.move(p.x, p.y, { steps: 4 });
      desc = await this.describePoint(page, p);
      what = `(${p.x}, ${p.y})${desc ? ` over ${describeEl(desc)}` : ''}`;
    }
    const note = await this.tooltipNote(page, desc?.hoverable ? 700 : 300, desc?.title ?? '');
    return `Hovered ${what}.${note}`;
  }

  private async scroll(page: Page, input: Input): Promise<string> {
    const p = await this.point(page, parseTarget(input.target, 'scroll', 'target', false));
    const dir = input.scroll_direction;
    if (dir !== 'up' && dir !== 'down' && dir !== 'left' && dir !== 'right') throw new BrowserToolError('scroll needs "scroll_direction": "up", "down", "left" or "right".');
    const amount = optNumber(input, 'scroll_amount', 'scroll', { min: 1, max: 10, def: 3, integer: true });
    const px = amount * WHEEL_PX_PER_NOTCH;
    const dx = dir === 'left' ? -px : dir === 'right' ? px : 0;
    const dy = dir === 'up' ? -px : dir === 'down' ? px : 0;
    const before = ((await this.probe(page, { kind: 'scroll-before', x: p.x, y: p.y }).catch(() => [])) as number[][]) ?? [];
    await page.mouse.move(p.x, p.y);
    await page.mouse.wheel(dx, dy);
    // wheel scrolling may animate: poll until positions stop changing
    let after: number[][] = before;
    for (let i = 0; i < 8; i++) {
      await sleep(60);
      const now = ((await this.probe(page, { kind: 'scroll-after', x: p.x, y: p.y }).catch(() => [])) as number[][]) ?? [];
      const stable = JSON.stringify(now) === JSON.stringify(after) && i > 0;
      after = now;
      if (stable) break;
    }
    let moved = 0;
    for (let i = 0; i < Math.min(before.length, after.length); i++) {
      const d = dx ? after[i]![0]! - before[i]![0]! : after[i]![1]! - before[i]![1]!;
      if (d !== 0) {
        moved = Math.abs(d);
        break;
      }
    }
    await this.settle(page, 150);
    const head = `Scrolled ${dir} ${amount} notch${amount === 1 ? '' : 'es'} at (${p.x}, ${p.y})`;
    return moved ? `${head}; the content moved ${moved}px.` : `${head}; nothing moved (already at the end, or nothing scrollable there).`;
  }

  private async type(page: Page, input: Input): Promise<string> {
    const value = reqString(input, 'text', 'type');
    if (!value) throw new BrowserToolError('type needs non-empty "text".');
    if (value.length > 20_000) throw new BrowserToolError('type: "text" is too long (max 20,000 characters).');
    const start = await probePage(page, { kind: 'focus' });
    this.refuse('type', typeRefusal(this.policy, value, start.target, this.guardOpts), start.target ? `${describeCtx(start.target)}` : undefined);
    await this.typeGuarded(page, value, start);
    await this.settle(page);
    const focus = (await this.probe(page, { kind: 'describe', refAttr: BROWSER_REF_ATTR, focus: true }).catch(() => null)) as DescribeResult | null;
    const n = [...value].length;
    const where = focus?.found && focus.tag !== 'body' && focus.tag !== 'html' ? ` into ${describeEl(focus)}` : ' (no text field had focus, so the keys went to the page)';
    return `Typed ${n} character${n === 1 ? '' : 's'}${where}.`;
  }

  /**
   * keyboard.type with the policy applied: before each character that can send or activate something
   * (a line break is Enter; a space is Space on a focused button) the focused element is checked.
   */
  private async typeGuarded(page: Page, value: string, start: GuardProbeResult): Promise<void> {
    // spaces typed into a text field are just text; anywhere else they may press a focused button
    let textFocus = !!start.target?.textEntry;
    let typed = 0;
    try {
      for (const part of value.split(/([\n\r \t])/)) {
        if (!part) continue;
        if (part === '\n' || part === '\r') {
          await this.checkKey(page, 'type', 'Enter', 'Enter (a line break in the text)');
          textFocus = false; // Enter may submit, close a popup or move the focus
        } else if (part === ' ' && !textFocus) {
          textFocus = !!(await this.checkKey(page, 'type', 'Space', 'Space')).target?.textEntry;
        } else if (part === '\t') {
          textFocus = false;
        }
        await page.keyboard.type(part);
        typed += [...part].length;
        if (part === '\t' || part === '\n' || part === '\r') {
          // the focus moved (Tab, or Enter submitted / opened something): check what the rest is typed into
          const now = await probePage(page, { kind: 'focus' });
          textFocus = !!now.target?.textEntry;
          const rest = value.slice([...value].slice(0, typed).join('').length);
          if (rest) this.refuse('type', typeRefusal(this.policy, rest, now.target, this.guardOpts), now.target ? describeCtx(now.target) : undefined);
        }
      }
    } catch (err) {
      if (err instanceof BrowserToolError && typed > 0) {
        throw new BrowserToolError(`${err.message} (${typed} character${typed === 1 ? ' was' : 's were'} typed before that; the rest was not.)`);
      }
      throw err;
    }
  }

  private async key(page: Page, input: Input): Promise<string> {
    const keys = reqString(input, 'text', 'key');
    const repeat = optNumber(input, 'repeat', 'key', { min: 1, max: 100, def: 1, integer: true });
    let chords;
    try {
      chords = parseKeySequence(keys);
    } catch (err) {
      throw new BrowserToolError(`key: ${(err as Error).message}`);
    }
    let pressed = 0;
    try {
      for (let r = 0; r < repeat; r++) {
        for (const c of chords) {
          // Escape (with any modifiers) closes the topmost popup: never the disconnected popup
          if (c.key === 'Escape') await this.checkEscape(page, 'key');
          await this.checkKeyText(page, 'key', c);
          const act = chordActivation(c);
          if (act) await this.checkKey(page, 'key', act, chordToPlaywright(c));
          await page.keyboard.press(chordToPlaywright(c));
          pressed++;
        }
      }
    } catch (err) {
      if (err instanceof BrowserToolError && pressed > 0) {
        throw new BrowserToolError(`${err.message} (${pressed} key press${pressed === 1 ? ' was' : 'es were'} made before that.)`);
      }
      throw err;
    }
    await this.settle(page);
    return `Pressed ${oneLine(keys, 200)}${repeat > 1 ? ` ${repeat} times` : ''}.`;
  }

  private async holdKey(page: Page, input: Input, signal?: AbortSignal): Promise<string> {
    const keys = reqString(input, 'text', 'hold_key');
    const duration = reqNumber(input, 'duration', 'hold_key', 0, 30);
    let chord;
    try {
      chord = parseKeyChord(keys);
    } catch (err) {
      throw new BrowserToolError(`hold_key: ${(err as Error).message}`);
    }
    if (chord.key === 'Escape') await this.checkEscape(page, 'hold_key');
    await this.checkKeyText(page, 'hold_key', chord);
    const act = chordActivation(chord);
    if (act) await this.checkKey(page, 'hold_key', act, chordToPlaywright(chord));
    const sequence = [...chord.modifiers.filter((m) => m !== chord.key), chord.key];
    const down: string[] = [];
    try {
      for (const k of sequence) {
        await page.keyboard.down(k);
        down.push(k);
      }
      await sleep(duration * 1000, signal);
    } finally {
      for (const k of down.reverse()) await page.keyboard.up(k).catch(() => {});
    }
    await this.settle(page);
    return `Held ${oneLine(keys, 100)} for ${duration}s.`;
  }

  private async readPage(tab: Tab, input: Input): Promise<string> {
    const filter = input.filter;
    if (filter !== undefined && filter !== null && filter !== 'interactive' && filter !== 'all') {
      throw new BrowserToolError('read_page: "filter" must be "interactive" or "all" (or omitted for every visible element).');
    }
    const mode: SnapshotMode = filter === 'interactive' ? 'interactive' : filter === 'all' ? 'all' : 'visible';
    const depth = optNumber(input, 'depth', 'read_page', { min: 1, max: 200, def: 15, integer: true });
    let rootRef: string | null = null;
    if (input.ref !== undefined && input.ref !== null && input.ref !== '') {
      if (typeof input.ref !== 'string' || !/^ref_\d+$/.test(input.ref.trim())) throw new BrowserToolError('read_page: "ref" must be an element reference like "ref_7".');
      rootRef = input.ref.trim();
    }
    const res = await this.snapshot(tab, { mode, maxDepth: depth, rootRef });
    if (rootRef && !res.rootFound) throw staleRef(rootRef);
    if (rootRef && !res.rootVisible) throw new BrowserToolError(`${rootRef} is not visible right now (hidden room, closed popup or collapsed section). Re-read the page to get fresh references.`);
    const emptyText =
      mode === 'interactive'
        ? 'No interactive elements are visible in the viewport. Scroll, or use filter "all" to include off-screen elements.'
        : mode === 'visible'
          ? 'No visible elements in the viewport. Scroll, or use filter "all" to include off-screen elements.'
          : '(no elements)';
    return formatTree(res.items, { indent: true, depthCut: res.depthCut, itemCut: res.itemCut, maxDepth: depth, emptyText }).text;
  }

  private async find(tab: Tab, input: Input): Promise<string> {
    const query = reqString(input, 'query', 'find').trim();
    if (!query) throw new BrowserToolError('find needs a non-empty "query", e.g. "username field" or "Battle button".');
    const res = await this.snapshot(tab, { mode: 'all', maxDepth: 80, rootRef: null, find: true });
    const { matches, total } = rankFind(query, res.items, FIND_LIMIT);
    if (!matches.length) return `No elements matching ${JSON.stringify(oneLine(query, 200))} were found. Try other words, or read_page to see what is on the page.`;
    const lines = matches.map((m) => formatTreeItem({ ...m, d: 0 }, false));
    if (total > matches.length) lines.push(`[${total - matches.length} more match(es) not shown; make the query more specific.]`);
    return lines.join('\n');
  }

  private async formInput(tab: Tab, input: Input): Promise<string> {
    const ref = parseRefTarget(input.target, 'form_input');
    const value = input.value;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new BrowserToolError('form_input needs "value": a string, number or boolean (boolean for checkboxes).');
    }
    const { locator, desc } = await this.resolveRef(tab, ref);
    const label = `${ref} (${describeEl(desc)})`;
    if (desc.disabled) throw new BrowserToolError(`${label} is disabled.`);
    const g = await probeGuard(locator, { kind: 'self' });
    await this.refuseWorkOffline(tab.page, `form_input on ${label} refused:`, g.target);
    this.refuse('form_input', formInputRefusal(this.policy, g.target, String(value), this.guardOpts), label);
    let result: string;
    switch (desc.control) {
      case 'checkbox':
      case 'radio': {
        const want = toBoolean(value);
        if (want === null) throw new BrowserToolError(`${label} is a ${desc.control}; give value true or false.`);
        if (desc.control === 'radio' && !want) throw new BrowserToolError(`${label} is a radio button; it cannot be unchecked directly – select another option instead.`);
        await locator.setChecked(want, { timeout: ACTION_TIMEOUT_MS });
        result = `${want ? 'Checked' : 'Unchecked'} ${label}.`;
        break;
      }
      case 'select': {
        const v = String(value);
        const options = desc.options ?? [];
        const byValue = options.find((o) => o.value === v);
        const byText = byValue ? undefined : options.find((o) => o.text.toLowerCase() === v.trim().toLowerCase()) ?? options.find((o) => o.text.toLowerCase().includes(v.trim().toLowerCase()) && v.trim());
        const opt = byValue ?? byText;
        if (!opt) {
          const list = options.slice(0, 30).map((o) => JSON.stringify(o.text)).join(', ');
          throw new BrowserToolError(`${label} has no option ${JSON.stringify(v)}. Options: ${list}${options.length > 30 ? ', …' : ''}.`);
        }
        await locator.selectOption({ value: opt.value }, { timeout: ACTION_TIMEOUT_MS });
        result = `Selected ${JSON.stringify(opt.text)} in ${label}.`;
        break;
      }
      case 'text':
      case 'contenteditable': {
        const v = String(value);
        await locator.fill(v, { timeout: ACTION_TIMEOUT_MS });
        const isPassword = /password/i.test(await locator.getAttribute('type').catch(() => '') ?? '');
        result = `Set the value of ${label} to ${isPassword ? `(${v.length} characters)` : JSON.stringify(v.length > 200 ? `${v.slice(0, 199)}…` : v)}.`;
        break;
      }
      case 'file':
        throw new BrowserToolError(`${label} is a file input; file uploads are not enabled in this environment.`);
      default:
        throw new BrowserToolError(
          `${label} is not a form field (input, textarea, select or checkbox). Click it instead – Showdown's format and team pickers are buttons that open a menu.`,
        );
    }
    await this.settle(tab.page);
    return result;
  }

  private readLog(buf: string[], tab: Tab, cursor: 'consoleRead' | 'networkRead', kind: string): string {
    // buffers are trimmed from the front; keep the cursor meaningful by clamping
    const start = Math.min(tab[cursor], buf.length);
    const lines = buf.slice(start);
    tab[cursor] = buf.length;
    if (!lines.length) return `No new ${kind} entries since the last read.`;
    const shown = lines.slice(-300);
    const head = lines.length > shown.length ? [`[${lines.length - shown.length} earlier entries omitted]`] : [];
    return capText([...head, ...shown].join('\n'), 30_000);
  }
}

function toBoolean(v: string | number | boolean): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = v.trim().toLowerCase();
  if (['true', 'on', 'yes', 'checked', '1', 'check'].includes(s)) return true;
  if (['false', 'off', 'no', 'unchecked', '0', 'uncheck', ''].includes(s)) return false;
  return null;
}

/** Strip credential-looking query values from URLs shown in network logs and download reports. */
function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    let changed = false;
    for (const key of [...u.searchParams.keys()]) {
      if (/token|key|secret|pass|auth|sid|session|assertion|sig/i.test(key)) {
        u.searchParams.set(key, 'REDACTED');
        changed = true;
      }
    }
    return oneLine(changed ? u.href : url, 500);
  } catch {
    return oneLine(url, 500);
  }
}
