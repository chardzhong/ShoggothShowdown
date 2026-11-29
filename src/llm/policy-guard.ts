/**
 * The operator's policy (ladder, chat, opponents, forfeit) applied to page-level input.
 *
 * Shared by the tool registry's generic tools (src/llm/tools.ts: click, type_text, press_key,
 * select_option) and the browser toolset executor (src/browser/toolset.ts: clicks, key, type,
 * form_input …), so that every way of acting on the page is checked the same way:
 *
 *  - chatTextRefusal: what may be submitted from a chat or PM box (deny by default: plain chat and
 *    unknown commands need allowChat; wrappers such as /msgroom and /msg are unwrapped).
 *  - clickRefusal:    activating an element (the Battle! button, Accept/Challenge in a PM window,
 *    a forfeit confirmation, buttons that send a chat command).
 *  - keyRefusal / typeRefusal / formInputRefusal: Enter/Space on the focused element, typing into
 *    chat boxes and password fields, setting form values.
 *
 * `guardProbe` runs IN THE BROWSER (passed to evaluate), so it must stay self-contained.
 */
import type { Locator, Page } from 'playwright';
import { toID } from '../config.js';
import { EVAL_SHIM } from '../site/site.js';
import type { ToolPolicy } from './tool-types.js';

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export const LADDER_DISABLED =
  'Laddering is disabled by the operator: you may not search for random opponents (the "Battle!" button / find_battle). ' +
  'Battle via challenges instead: challenge a user, or accept_challenge / wait_for_battle when someone challenges you.';
export const CHAT_DISABLED =
  'Chatting is disabled by the operator: you may not send chat messages or private messages. ' +
  'Read-only information commands such as /dt are still allowed through chat_command.';
export const FORFEIT_DISABLED = 'Forfeiting is disabled by the operator. Keep playing the battle to its end.';
export const MATCHMAKING_DISABLED =
  'Tournaments and open games pair you with opponents nobody chose, which the operator\'s rules do not allow ' +
  '(laddering is off or only certain opponents are allowed). Battle via challenges instead.';
export const PASSWORD_REFUSED = 'Do not type passwords. Use the login tool – the harness supplies credentials without showing them to you.';
export const LOCAL_REPLAY_REFUSED = 'Replays cannot be uploaded from this (local test) server – there is no replay to share. Skip this step.';
const NICK_FORFEITS =
  'Changing your name with /nick forfeits the battles you are playing, and forfeiting is disabled by the operator. Use the login tool to choose a name.';

/** Extra facts the checks need besides the policy. */
export interface GuardOptions {
  /** The client talks to a local test server (replay uploads would go to the official replay service). */
  localServer?: boolean;
}

// ---------------------------------------------------------------------------
// Opponents
// ---------------------------------------------------------------------------

export function opponentAllowed(policy: ToolPolicy, user: string): boolean {
  if (!policy.allowedOpponents?.length) return true;
  const id = toID(user);
  return policy.allowedOpponents.some((u) => toID(u) === id);
}

export function opponentRefusal(policy: ToolPolicy, user: string, verb: string): string | undefined {
  if (opponentAllowed(policy, user)) return undefined;
  return `You may only ${verb} these users: ${policy.allowedOpponents!.join(', ')}. "${user}" is not one of them.`;
}

// ---------------------------------------------------------------------------
// Chat commands
// ---------------------------------------------------------------------------

/** Read-only information commands (they only show text to you; "!" would broadcast them). */
export const READ_ONLY_COMMANDS = new Set([
  'dt', 'data', 'dex', 'pokedex', 'details', 'weakness', 'weak', 'weaknesses', 'resist', 'eff', 'effectiveness',
  'coverage', 'cover', 'matchup', 'learn', 'learnset', 'learnall', 'learnlc', 'ds', 'dsearch', 'dexsearch', 'nds',
  'ms', 'msearch', 'movesearch', 'nms', 'is', 'isearch', 'itemsearch', 'as', 'asearch', 'abilitysearch', 'randbats',
  'randombattles', 'randdubs', 'randomdoublesbattle', 'randbatsodds', 'setodds', 'randbatsprobabilities',
  'randombattlesetprobabilities', 'babyrands', 'babyrandombattle', 'randffa', 'randffats', 'freeforallrandombattle',
  'calc', 'calculate', 'math', 'calculator', 'statcalc', 'rank', 'ladder', 'smogdex', 'analysis', 'strategy', 'tier',
  'tiers', 'formats', 'formathelp', 'help', 'h', 'commands', 'tiershift', 'ts', 'scale', 'scalemons', 'natureswap', 'ns',
  'crossevo', 'crossevolve', 'mixandmega', 'mnm', 'megastone', 'stone', 'orb', 'bnb', 'badnboosted', 'fuse',
  'franticfusions', 'flip', 'flipped', 'om', 'othermetas', 'showevo', 'reevo', 'pokemove', 'whois', 'offlinewhois',
  'regdate', 'regtime', 'groups', 'rules', 'faq', 'intro', 'introduction', 'uptime', 'servertime',
]);
const READ_ONLY_PATTERNS = [/^dt\d$/, /^(ds|ms|is|as)\d$/, /^learn\d$/, /^[a-z0-9]+learn$/, /^(ts|ns|scale|fuse|flip)\d$/];

/**
 * - readonly:    shows information to you only
 * - chat:        sends a message (needs allowChat); msg/pm/… run their text as a command when it is one
 * - wrapper:     /msgroom ROOM, TEXT runs TEXT in another room (checked like TEXT itself)
 * - ladder:      /search (needs allowLadder)
 * - matchmaking: tournaments / joining open games (needs allowLadder and no opponent restriction)
 * - forfeit:     ends or abandons a battle (/forfeit, /leavebattle, tie offers, /nick during a battle)
 * - challenge / accept: subject to allowedOpponents
 * - replay:      /savereplay (refused on a local test server)
 * - reject, game: allowed (timer, undo, choose, joining rooms …)
 * - other:       anything unknown – refused unless the operator allowed chatting (deny by default)
 */
export type CommandKind =
  | 'readonly'
  | 'chat'
  | 'wrapper'
  | 'ladder'
  | 'matchmaking'
  | 'forfeit'
  | 'challenge'
  | 'accept'
  | 'reject'
  | 'replay'
  | 'game'
  | 'other';

export const COMMAND_KINDS: Readonly<Record<string, CommandKind>> = {
  me: 'chat', mee: 'chat', msg: 'chat', pm: 'chat', w: 'chat', whisper: 'chat', r: 'chat', reply: 'chat', dm: 'chat',
  offlinemsg: 'chat', offlinepm: 'chat', opm: 'chat', offlinewhisper: 'chat', ofw: 'chat', botmsg: 'chat',
  invite: 'chat', inv: 'chat', invitebattle: 'chat', shrug: 'chat', tableflip: 'chat', tableunflip: 'chat',
  announce: 'chat', wall: 'chat', declare: 'chat', status: 'chat', away: 'chat', busy: 'chat', show: 'chat', requestshow: 'chat',
  msgroom: 'wrapper',
  search: 'ladder',
  tour: 'matchmaking', tours: 'matchmaking', tournament: 'matchmaking', tournaments: 'matchmaking', joingame: 'matchmaking', joinbattle: 'matchmaking',
  forfeit: 'forfeit', ff: 'forfeit', leavegame: 'forfeit', leavebattle: 'forfeit', partbattle: 'forfeit', offertie: 'forfeit',
  offerdraw: 'forfeit', requesttie: 'forfeit', accepttie: 'forfeit', acceptdraw: 'forfeit', nick: 'forfeit',
  challenge: 'challenge', chall: 'challenge', chal: 'challenge',
  accept: 'accept',
  reject: 'reject',
  savereplay: 'replay', uploadreplay: 'replay',
  timer: 'game', undo: 'game', choose: 'game', move: 'game', mv: 'game', switch: 'game', sw: 'game', team: 'game',
  cancelsearch: 'game', cancelchallenge: 'game', cchall: 'game', join: 'game', j: 'game', leave: 'game', part: 'game',
  rejecttie: 'game', confirmready: 'game', acceptopenteamsheets: 'game', rejectopenteamsheets: 'game',
};

/** PM-style chat commands whose text the server runs as a command when it is one ("/msg bob, /search …"). */
const PM_WRAPPERS = new Set(['msg', 'pm', 'w', 'whisper', 'dm', 'offlinemsg', 'offlinepm', 'opm', 'offlinewhisper', 'ofw', 'botmsg']);
const REPLY_WRAPPERS = new Set(['r', 'reply']);
const MAX_NESTING = 4;

export interface ParsedCommand {
  /** Lower-case command name as the server reads it (the text up to the first space). */
  id: string;
  args: string;
  /** "!cmd" shows the output to everyone in the room. */
  broadcast: boolean;
  kind: CommandKind;
}

/**
 * Parse "/dt pikachu" / "!dt pikachu" the way the server does (the command is the text up to the
 * first space); undefined for plain messages (incl. "//escaped" and "!!"). A command name that is
 * not plain letters/digits ("/d-t", "/dt,x") is kind "other".
 */
export function parseCommand(text: string): ParsedCommand | undefined {
  const t = text.trim();
  if (!/^[/!]/.test(t) || t.startsWith('//') || t.startsWith('!!')) return undefined;
  // the server reads "!" + punctuation as a plain message
  if (t.startsWith('!') && /^[^A-Za-z0-9]/.test(t.charAt(1))) return undefined;
  const space = t.search(/\s/);
  let id = (space < 0 ? t.slice(1) : t.slice(1, space)).toLowerCase();
  if (id.endsWith(',')) id = id.slice(0, -1);
  const args = space < 0 ? '' : t.slice(space + 1).trim();
  const broadcast = t.charAt(0) === '!';
  if (!/^[a-z0-9]+$/.test(id)) return { id, args, broadcast, kind: 'other' };
  let kind: CommandKind = COMMAND_KINDS[id] ?? 'other';
  if (READ_ONLY_COMMANDS.has(id) || READ_ONLY_PATTERNS.some((re) => re.test(id))) kind = 'readonly';
  return { id, args, broadcast, kind };
}

/** The text after the first comma ("/msgroom lobby, hi" → "hi"), or '' without a comma. */
function afterComma(args: string): string {
  const i = args.indexOf(',');
  return i < 0 ? '' : args.slice(i + 1).trim();
}

/**
 * Whether submitting `text` from a chat or PM box is allowed by the policy. Every line is checked
 * (each one is sent separately). Returns the refusal reason, or undefined when allowed.
 */
export function chatTextRefusal(policy: ToolPolicy, text: string, opts: GuardOptions = {}): string | undefined {
  return linesRefusal(policy, text, opts, 0);
}

function linesRefusal(policy: ToolPolicy, text: string, opts: GuardOptions, depth: number): string | undefined {
  for (const line of String(text ?? '').split(/\r\n|\r|\n/)) {
    if (!line.trim()) continue;
    const r = lineRefusal(policy, line, opts, depth);
    if (r) return r;
  }
  return undefined;
}

function lineRefusal(policy: ToolPolicy, line: string, opts: GuardOptions, depth: number): string | undefined {
  const c = parseCommand(line);
  if (!c) return policy.allowChat ? undefined : CHAT_DISABLED;
  if (c.broadcast && !policy.allowChat) {
    return `"!${c.id}" would post its output to everyone in the room, which counts as chatting (disabled). Use "/${c.id}" to see the result privately.`;
  }
  const nested = (inner: string): string | undefined => {
    if (depth >= MAX_NESTING) return `/${c.id}: commands nested this deeply are not allowed.`;
    return linesRefusal(policy, inner, opts, depth + 1);
  };
  switch (c.kind) {
    case 'readonly':
    case 'reject':
    case 'game':
      return undefined;
    case 'chat': {
      if (!policy.allowChat) return CHAT_DISABLED;
      // "/msg bob, /search gen9ou" runs /search: check a command inside a PM like the command itself
      const inner = REPLY_WRAPPERS.has(c.id) ? c.args : PM_WRAPPERS.has(c.id) ? afterComma(c.args) : '';
      return inner && parseCommand(inner) ? nested(inner) : undefined;
    }
    case 'wrapper': {
      // "/msgroom ROOM, TEXT" runs TEXT in ROOM exactly as if it had been typed there
      const inner = afterComma(c.args);
      return inner ? nested(inner) : undefined;
    }
    case 'ladder':
      return policy.allowLadder ? undefined : LADDER_DISABLED;
    case 'matchmaking':
      return policy.allowLadder && !policy.allowedOpponents?.length ? undefined : MATCHMAKING_DISABLED;
    case 'forfeit':
      if (policy.allowForfeit) return undefined;
      return c.id === 'nick' ? NICK_FORFEITS : FORFEIT_DISABLED;
    case 'challenge':
    case 'accept': {
      const user = c.args.split(',')[0]?.trim() ?? '';
      if (policy.allowedOpponents?.length && !user) return `/${c.id} needs a user name here (you may only battle ${policy.allowedOpponents.join(', ')}).`;
      return user ? opponentRefusal(policy, user, c.kind === 'challenge' ? 'challenge' : 'accept challenges from') : undefined;
    }
    case 'replay':
      return opts.localServer ? LOCAL_REPLAY_REFUSED : undefined;
    case 'other':
    default:
      if (policy.allowChat) return undefined;
      return (
        `"/${c.id}" is not a command you may send while chatting is disabled by the operator. Allowed are read-only information ` +
        'commands (/dt, /weakness, /learn, /ds, /randbats, /calc …) and game commands (/timer, /undo, /choose …); the dedicated tools ' +
        'cover everything else.'
      );
  }
}

// ---------------------------------------------------------------------------
// Element context (read in the page)
// ---------------------------------------------------------------------------

/** What the checks need to know about an element. */
export interface ElementContext {
  /** Lower-case tag name. */
  tag: string;
  /** name attribute. */
  name: string;
  /** Lower-case type of an input/button ('submit' for a <button> without type), '' otherwise. */
  type: string;
  /** Visible label (≤ 80 characters). */
  label: string;
  /** data-userid of the enclosing PM window. */
  pmUser: string | null;
  /** Text of the enclosing Showdown popup (≤ 300 characters). */
  popupText: string | null;
  /** A chat or PM text box (not inside a popup). */
  chatBox: boolean;
  inMainMenu: boolean;
  /** Keys typed here are inserted as text (text inputs, textareas, contenteditable). */
  textEntry: boolean;
  password: boolean;
  /** Current value of a (non-password) text field. */
  value: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  /** The command a Showdown "send" / "parseCommand" button sends when clicked (its value). */
  sendText: string | null;
  /** data-submitsend of the enclosing form: the command a submit sends. */
  formSendText: string | null;
  /** Can submit its form when activated (submit button, submit/image input). */
  submits: boolean;
  /** For a single-line input in a form: the button an Enter key press would activate (implicit submission). */
  implicitSubmit: ElementContext | null;
}

export type GuardProbeRequest =
  /** The element itself (resolved to the control a click on it activates). */
  | { kind: 'self' }
  /** The element, plus whatever a click at its center hits (Playwright clicks there). */
  | { kind: 'self-hit' }
  /** Whatever a click at viewport point (x, y) activates. */
  | { kind: 'point'; x: number; y: number }
  /** The focused element (document.activeElement). */
  | { kind: 'focus' };

export interface GuardProbeResult {
  target: ElementContext | null;
  /** self-hit: the control under the element's center point. */
  hit: ElementContext | null;
  /** focus: a forfeit confirmation popup is open. */
  forfeitPopupOpen: boolean;
}

/* eslint-disable */
/** Reads ElementContexts in the page. `root` is the element evaluated on (any element for point/focus). Runs in the browser. */
export function guardProbe(root: Element, req: GuardProbeRequest): GuardProbeResult {
  const collapse = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
  const NON_TEXT_INPUTS = ['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'hidden', 'file', 'range', 'color'];
  const ACTIVATABLE =
    'button, input, select, textarea, summary, a[href], label, [role=button], [role=link], [role=menuitem], [role=option], [role=tab], [role=checkbox], [contenteditable=""], [contenteditable=true]';

  /** The control a click on `el` activates: the closest interactive ancestor; a label's control. */
  const activation = (el: Element): Element => {
    let t: Element = el.closest(ACTIVATABLE) ?? el;
    if (t.tagName === 'LABEL') t = (t as HTMLLabelElement).control ?? t;
    return t;
  };

  const context = (el: Element, withImplicit: boolean): ElementContext => {
    const he = el as HTMLElement;
    const input = el as HTMLInputElement;
    const tag = el.tagName.toLowerCase();
    const rawType = (input as unknown as { type?: unknown }).type;
    const type = typeof rawType === 'string' ? rawType.toLowerCase() : '';
    const popup = el.closest('.ps-popup') as HTMLElement | null;
    const pm = el.closest('.pm-window');
    const textEntry = tag === 'textarea' || (tag === 'input' && !NON_TEXT_INPUTS.includes(type || 'text')) || (!!he.isContentEditable && tag !== 'body' && tag !== 'html');
    const password = tag === 'input' && type === 'password';
    let value: string | null = null;
    let selectionStart: number | null = null;
    let selectionEnd: number | null = null;
    if (textEntry && !password) {
      value = tag === 'input' || tag === 'textarea' ? String(input.value ?? '') : he.innerText ?? '';
      if (value.length > 20000) value = value.slice(0, 20000);
      try {
        selectionStart = typeof input.selectionStart === 'number' ? input.selectionStart : null;
        selectionEnd = typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
      } catch {
        /* input types without a selection */
      }
    }
    const name = el.getAttribute('name') ?? '';
    const form = ((input as unknown as { form?: HTMLFormElement | null }).form ?? el.closest('form')) as HTMLFormElement | null;
    const submits = (tag === 'button' && type === 'submit') || (tag === 'input' && (type === 'submit' || type === 'image'));
    let implicitSubmit: ElementContext | null = null;
    if (withImplicit && form && tag === 'input' && type !== 'submit' && type !== 'image' && type !== 'button') {
      const def = form.querySelector('button:not([type]), button[type=submit], button[type=SUBMIT], input[type=submit], input[type=image]');
      if (def) implicitSubmit = context(def, false);
    }
    return {
      tag,
      name,
      type,
      label: (he.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || input.placeholder || (submits ? input.value : '') || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80),
      pmUser: pm?.getAttribute('data-userid') ?? null,
      popupText: popup ? collapse(popup.innerText).slice(0, 300) : null,
      chatBox: textEntry && !popup && !!el.closest('form.chatbox, .pm-log-add, .chat-log-add, .battle-log-add'),
      inMainMenu: !!el.closest('.mainmenu'),
      textEntry,
      password,
      value,
      selectionStart,
      selectionEnd,
      sendText: (tag === 'button' || tag === 'input') && (name === 'send' || name === 'parseCommand') ? (el.getAttribute('value') ?? '') : null,
      formSendText: form?.getAttribute('data-submitsend') ?? null,
      submits,
      implicitSubmit,
    };
  };

  /** The point Playwright clicks for an element: the center of its first box inside the viewport. */
  const clickPoint = (el: Element): { x: number; y: number } | null => {
    const W = window.innerWidth;
    const H = window.innerHeight;
    for (const r of Array.from(el.getClientRects())) {
      const l = Math.max(0, r.left);
      const t = Math.max(0, r.top);
      const rr = Math.min(W, r.right);
      const b = Math.min(H, r.bottom);
      if ((rr - l) * (b - t) > 0.99) return { x: (l + rr) / 2, y: (t + b) / 2 };
    }
    return null;
  };

  const res: GuardProbeResult = { target: null, hit: null, forfeitPopupOpen: false };
  if (req.kind === 'self' || req.kind === 'self-hit') {
    res.target = context(activation(root), true);
    if (req.kind === 'self-hit') {
      const p = clickPoint(root);
      const hitEl = p ? document.elementFromPoint(p.x, p.y) : null;
      if (hitEl) res.hit = context(activation(hitEl), true);
    }
  } else if (req.kind === 'point') {
    const hitEl = document.elementFromPoint(req.x, req.y);
    if (hitEl) res.target = context(activation(hitEl), true);
  } else {
    const a = document.activeElement;
    if (a) res.target = context(a, true);
    res.forfeitPopupOpen = Array.from(document.querySelectorAll('.ps-popup')).some((p) => {
      const he = p as HTMLElement;
      return he.getClientRects().length > 0 && /forfeit/i.test(he.innerText || '') && !!p.querySelector('button[type=submit], button:not([type]), input[type=submit]');
    });
  }
  return res;
}
/* eslint-enable */

/** Run guardProbe on an element (or on the page's root element for point/focus requests). */
export async function probeGuard(target: Locator, req: GuardProbeRequest): Promise<GuardProbeResult> {
  try {
    return await target.evaluate(guardProbe, req, { timeout: 5_000 });
  } catch (err) {
    // under tsx, helpers in the probe reference esbuild's __name: install the shim and retry
    if (!/__name is not defined/.test(String(err))) throw err;
    await target.page().evaluate(EVAL_SHIM).catch(() => {});
    return target.evaluate(guardProbe, req, { timeout: 5_000 });
  }
}

/** guardProbe for a viewport point or the focused element of `page`. */
export function probePage(page: Page, req: Extract<GuardProbeRequest, { kind: 'point' | 'focus' }>): Promise<GuardProbeResult> {
  return probeGuard(page.locator(':root'), req);
}

// ---------------------------------------------------------------------------
// Element checks
// ---------------------------------------------------------------------------

function sendRefusal(policy: ToolPolicy, text: string, opts: GuardOptions): string | undefined {
  if (!text.trim()) return undefined;
  const r = chatTextRefusal(policy, text, opts);
  if (!r) return undefined;
  const shown = text.length > 80 ? `${text.slice(0, 79)}…` : text;
  return `That control sends ${JSON.stringify(shown)} to the server. ${r}`;
}

/** Whether activating (clicking) the element is allowed. Returns the refusal reason, or undefined. */
export function clickRefusal(policy: ToolPolicy, e: ElementContext | null | undefined, opts: GuardOptions = {}): string | undefined {
  if (!e) return undefined;
  if (e.tag === 'button' && e.name === 'search' && e.inMainMenu && !policy.allowLadder) return LADDER_DISABLED;
  if ((e.name === 'acceptChallenge' || e.name === 'makeChallenge') && e.pmUser) {
    const r = opponentRefusal(policy, e.pmUser, e.name === 'acceptChallenge' ? 'accept challenges from' : 'challenge');
    if (r) return r;
  }
  if (!policy.allowForfeit && e.popupText && /forfeit/i.test(e.popupText) && (e.type === 'submit' || /forfeit/i.test(e.label))) return FORFEIT_DISABLED;
  if (e.sendText !== null) {
    const r = sendRefusal(policy, e.sendText, opts);
    if (r) return r;
  }
  if (e.submits && e.formSendText) {
    const r = sendRefusal(policy, e.formSendText, opts);
    if (r) return r;
  }
  return undefined;
}

export type ActivationKey = 'Enter' | 'Space';

/** The activation key a Playwright key name stands for ("Enter", "NumpadEnter", "Space", " "), if any. */
export function activationKey(key: string): ActivationKey | undefined {
  const k = key.trim() === '' && key.length > 0 ? 'Space' : key.trim();
  if (/^(enter|return|numpadenter|kp_enter)$/i.test(k)) return 'Enter';
  if (/^(space|spacebar)$/i.test(k) || key === ' ') return 'Space';
  return undefined;
}

/**
 * Whether pressing Enter / Space with `focus` (a 'focus' probe) is allowed: Enter in a chat box sends
 * its text, Enter/Space activate a focused button, Enter in a form's input submits the form.
 */
export function keyRefusal(policy: ToolPolicy, key: ActivationKey, focus: GuardProbeResult | null | undefined, opts: GuardOptions = {}): string | undefined {
  const e = focus?.target;
  if (!e || e.tag === 'body' || e.tag === 'html') {
    if (key === 'Enter' && !policy.allowForfeit && focus?.forfeitPopupOpen) return `${FORFEIT_DISABLED} (A forfeit confirmation is open – close it with Escape.)`;
    return undefined;
  }
  if (key === 'Space') return e.textEntry ? undefined : clickRefusal(policy, e, opts);
  if (e.chatBox) return chatTextRefusal(policy, e.value ?? '', opts);
  if (
    !policy.allowForfeit &&
    e.popupText &&
    /forfeit/i.test(e.popupText) &&
    !(e.tag === 'button' && e.type === 'button' && !/forfeit/i.test(e.label))
  ) {
    return FORFEIT_DISABLED;
  }
  if (e.tag === 'textarea' || (e.textEntry && e.tag !== 'input')) return undefined; // a new line
  const own = clickRefusal(policy, e, opts);
  if (own) return own;
  if (e.tag === 'input') {
    if (e.formSendText) {
      const r = sendRefusal(policy, e.formSendText, opts);
      if (r) return r;
    }
    return clickRefusal(policy, e.implicitSubmit, opts);
  }
  return undefined;
}

/** The value a text field will have after typing `text` at its caret (replacing the selection). */
export function valueAfterTyping(e: ElementContext, text: string): string {
  const v = e.value ?? '';
  const start = Math.max(0, Math.min(e.selectionStart ?? v.length, v.length));
  const end = Math.max(start, Math.min(e.selectionEnd ?? start, v.length));
  return v.slice(0, start) + text + v.slice(end);
}

/** Whether typing `text` into the focused element is allowed (chat/PM boxes and password fields). */
export function typeRefusal(policy: ToolPolicy, text: string, focus: ElementContext | null | undefined, opts: GuardOptions = {}): string | undefined {
  if (!focus) return undefined;
  if (focus.password) return PASSWORD_REFUSED;
  if (focus.chatBox) return chatTextRefusal(policy, valueAfterTyping(focus, text), opts);
  return undefined;
}

/** Whether setting a form control to `value` is allowed (chat boxes, password fields, guarded checkboxes/selects). */
export function formInputRefusal(policy: ToolPolicy, e: ElementContext | null | undefined, value: string, opts: GuardOptions = {}): string | undefined {
  if (!e) return undefined;
  if (e.password) return PASSWORD_REFUSED;
  if (e.chatBox) return chatTextRefusal(policy, value, opts);
  if (e.textEntry) return undefined;
  return clickRefusal(policy, e, opts);
}
