/**
 * Everything inside a battle room of the classic web client, done the way a human does it:
 * read the scene (statbars, team icons, weather), the battle log and the controls; hover
 * things to read their tooltips; click the move / switch / team-preview buttons, the Timer
 * button and popups; type commands such as /forfeit into the battle chat.
 *
 * `window.app` / `room.battle` is read only as a synchronisation aid (is the turn still
 * animating? which room is focused?) – never to expose anything a human could not see.
 *
 * DOM facts (verified against the live client, see test/fixtures/battle/):
 *  - room: `#room-<roomid>`; scene `.battle`; log `.battle-log .inner` (one child per entry,
 *    `.spacer` separators, `h2.battle-history` "Turn N", `.chat.message-error` errors; what users
 *    type is `.chat.chatmessage-<userid>` – untrusted, tagged as such, and never used to decide
 *    anything: the result comes only from the server's `.battle-history` lines);
 *    controls `.battle-controls`; chat `.battle-log-add textarea.textbox:not([aria-hidden])`.
 *  - statbars `.statbar.rstatbar` (near side = you) / `.statbar.lstatbar` (far side),
 *    slot from `leftstatbar` / `centerstatbar` / `rightstatbar`; hidden ones (display:none)
 *    belong to Pokémon that are no longer active.
 *  - move buttons `.movemenu .movebutton` (`name=chooseMove`, `value`=1-based index; disabled
 *    moves are `<button disabled class="movebutton">` WITHOUT name/value), Z/Max variants live
 *    in `.movebuttons-z` / `.movebuttons-max` (shown when the checkbox is ticked).
 *  - switch buttons `.switchmenu button[data-tooltip^="switchpokemon|"]`: `name=chooseSwitch`
 *    or `name=chooseDisabled value="Name,active|fainted|trapped"`.
 *  - team preview `button[name=chooseTeamPreview]`; doubles targets `button[name=chooseMoveTarget]`
 *    (value N = foe slot N, -N = ally slot N); forced-switch position `button[name=chooseSwitchTarget]`.
 *  - gimmicks `.megaevo-box input[name=terastallize|megaevo|megaevox|megaevoy|zmove|dynamax|ultraburst]`.
 *  - waiting: "<Mon> will use <Move>." + "Waiting for opponent..." + `button[name=undoChoice]`.
 *  - animating (player): `button[name=skipTurn]` / `button[name=goToEnd]`; spectator controls
 *    contain `button[name=switchViewpoint]`; ended: `saveReplay`, `instantReplay`, `closeAndMainMenu`.
 *  - timer: `button[name=openTimer]` ("Timer" when off, "M:SS | M:SS total" or "-:--" when on;
 *    class `timerbutton-on` while ticking) → popup `button[name=timerOn]` / `button[name=timerOff]`.
 *  - tooltips: hover `.tooltips [data-tooltip="activepokemon|<0 near,1 far>|<slot>"]`,
 *    `.turn[data-tooltip=field]`, team icons `.picon.has-tooltip`, move/switch buttons →
 *    `#tooltipwrapper .tooltip` (removed on mouseout).
 */
import type { Locator, Page } from 'playwright';
import { POPUP, toID } from '../config.js';
import type {
  ActivePokemonView,
  BattleControlsView,
  BattleObservation,
  ControlsState,
  GimmickToggleView,
  InteractiveElement,
  MoveButtonView,
  SideView,
  SwitchButtonView,
  TeamIconView,
} from '../types.js';
import { connectionState, disconnectedMessage, ensurePageHelpers, popupCovering, type ConnectionState } from './actions.js';
import { closeRoom, sendChat } from './lobby.js';
import { REF_ATTR, collectElements, refSelector } from './refs.js';
import type { ShowdownSite } from './site.js';

// ---------------------------------------------------------------------------
// Extra (optional) fields this module attaches to the shared observation types
// ---------------------------------------------------------------------------

/** ActivePokemonView plus the hover anchor ref and, with `tooltips`, the tooltip text. */
export interface ActivePokemonDetail extends ActivePokemonView {
  /** Ref of the transparent hover anchor over the sprite (hover it to read the tooltip). */
  ref?: string;
  /** 0-based position on the field (doubles/triples). */
  slot?: number;
  /** Tooltip text (types, ability, item, stats / speed range, known moves). */
  details?: string;
}

export interface TeamIconDetail extends TeamIconView {
  /** Hoverable icon ref (revealed Pokémon only). */
  ref?: string;
  /**
   * The species (forme), when the shown name does not tell it: your switch button says "Rotom"
   * while its team icon says "Rotom (Rotom-Wash)" (a forme, or a nickname's species).
   */
  species?: string;
}

export interface MoveButtonDetail extends MoveButtonView {
  /** 1-based position in the move menu (what `chooseMove(…, n)` takes). */
  index: number;
  /** data-target of the move ("normal", "self", "allAdjacentFoes", …). */
  target?: string;
}

export interface TargetButtonView {
  ref: string;
  label: string;
  disabled: boolean;
  /** Pokémon name on the button ("" for an empty slot). */
  name?: string;
  side?: 'foe' | 'ally';
  /** 1-based slot. */
  slot?: number;
  /** Showdown's value: N = foe slot N, -N = ally slot N. */
  value?: string;
}

export interface FieldDetail {
  weather?: string;
  terrain?: string;
  conditions: string[];
  /** Ref of the "Turn N" box (hover → field tooltip). */
  ref?: string;
  /** Field tooltip text (only with `tooltips`). */
  details?: string;
}

export class BattleActionError extends Error {
  override name = 'BattleActionError';
}

/** BattleObservation plus what this module adds. */
export interface BattleObservationDetail extends BattleObservation {
  /**
   * Set while the client is disconnected from the game server (its "You have been
   * disconnected" popup, `app.isDisconnected`): what is wrong and how to reconnect.
   */
  disconnected?: string;
  /**
   * True when this browser is not a player in the battle (spectating, e.g. `observe --battle`): `you`
   * is then the near (bottom) side and `opponent` the far (top) side, not you and your opponent.
   * False while a player's own battle still shows spectator-style controls (before its first
   * request). Absent otherwise.
   */
  spectator?: boolean;
}

export interface ObserveBattleOptions {
  /** Return only log lines after this cursor (from a previous observation). */
  logCursor?: number;
  /** Hover actives, the field and each move button and attach their tooltip text. */
  tooltips?: boolean;
  /** With `tooltips`: also hover every switch button (slower). */
  switchTooltips?: boolean;
  /** Max log lines returned (default 200 with a cursor, 60 without). */
  maxLogLines?: number;
}

const DECISION_STATES: ControlsState[] = ['move', 'switch', 'team-preview'];
const DEFAULT_TAIL = 60;
const MAX_LOG = 200;

// ---------------------------------------------------------------------------
// In-page code (runs in the browser; keep it self-contained)
// ---------------------------------------------------------------------------

interface InPageArgs {
  op: 'scrape' | 'state' | 'tooltip' | 'log' | 'rooms';
  roomId?: string;
  attr: string;
  logCursor?: number | null;
  maxLog?: number;
  /** 'state': also return the server lines after the cursor. */
  withLines?: boolean;
}

interface RawStatbar {
  side: 'near' | 'far';
  slot: number;
  name: string;
  level?: number;
  gender?: 'M' | 'F';
  hpPercent?: number;
  status?: string;
  effects: string[];
  ref?: string;
}

interface RawIcon {
  label: string;
  ref?: string;
}

interface RawSwitch {
  ref: string;
  name: string;
  hpPercent?: number;
  status?: string;
  reason?: string;
  enabled: boolean;
  kind: 'switch' | 'teampreview' | 'switchtarget';
  visible: boolean;
}

interface RawMove {
  ref: string;
  name: string;
  type?: string;
  pp?: string;
  disabled: boolean;
  index: number;
  target?: string;
  visible: boolean;
}

interface RawControls {
  state: ControlsState;
  prompt?: string;
  whatdoName?: string;
  whatdoHp?: string;
  statusText?: string;
  moves: RawMove[];
  switches: RawSwitch[];
  gimmicks: Array<{ ref: string; name: string; label: string; checked: boolean }>;
  targets: Array<{ ref: string; name: string; value: string; disabled: boolean }>;
  timer: { present: boolean; text?: string; ticking: boolean };
  buttons: string[];
}

/** A chat line's author (`.chat.chatmessage-<userid>`); server lines have none. */
interface RawAuthor {
  userid: string;
  name: string;
  mine: boolean;
}

/** The battle result, read only from server-generated `.battle-history` log nodes. */
interface RawEnd {
  winner?: string;
  tie: boolean;
}

/** Connection state of the client (see actions.ts ConnectionState). */
interface RawConn {
  disconnected: boolean;
  popup?: string;
  reconnectRef?: string;
}

interface RawScrape {
  roomId: string;
  title: string;
  format: string;
  turn: number;
  near: { player: string; icons: RawIcon[] };
  far: { player: string; icons: RawIcon[] };
  statbars: RawStatbar[];
  anchors: Array<{ side: 'near' | 'far'; slot: number; ref: string }>;
  fieldRef?: string;
  weatherClass: string;
  terrainClass: string;
  weatherLines: Array<{ text: string; struck: boolean }>;
  controls: RawControls;
  /** `authors[i]` is the author of `lines[i]` (null: a server line). */
  log: { lines: string[]; authors: Array<RawAuthor | null>; cursor: number; omitted: number };
  end: RawEnd | null;
  sync: { atQueueEnd: boolean; seeking: boolean; ended: boolean; focused: boolean; isPlayer: boolean } | null;
  /** The logged-in user's id (`app.user`), '' if unknown. */
  me: string;
  conn: RawConn;
  visible: boolean;
}

interface RawState {
  state: ControlsState;
  logLength: number;
  prompt?: string;
  statusText?: string;
  sync: RawScrape['sync'];
  visible: boolean;
  /**
   * "[Invalid choice] …" / "[Unavailable choice] …" errors after the cursor: the server's answers to
   * a choice. (Answers to an /undo are in `undoErrors`.)
   */
  errors: string[];
  /**
   * The server's answers to an /undo after the cursor ("[Invalid choice] There's nothing to cancel",
   * "… Sorry, too late to cancel; …"). Never a rejection of a choice: cancelRejectedChoice's own
   * /undo is answered with "nothing to cancel", and that answer can arrive after the next choice.
   */
  undoErrors: string[];
  /** Server lines (no user chat) after the cursor. */
  serverLines: string[];
  ended: boolean;
  end: RawEnd | null;
  conn: RawConn;
  lastTurnHeader?: string;
}

function inPage(args: InPageArgs): unknown {
  const collapse = (s: string | null | undefined): string => (s ?? '').replace(/[\s ]+/g, ' ').trim();
  const BLOCK = /^(P|DIV|H1|H2|H3|H4|H5|LI|TR|TABLE|TBODY|UL|OL|SECTION)$/;
  /** Visible text with <br>/blocks as newlines and image alt texts (types, gender, categories). */
  const textOf = (root: Element, skipButtons = false): string => {
    let out = '';
    const walk = (n: Node): void => {
      if (n.nodeType === 3) {
        out += n.textContent ?? '';
        return;
      }
      if (n.nodeType !== 1) return;
      const e = n as Element;
      const tag = e.tagName;
      if (tag === 'BR') {
        out += '\n';
        return;
      }
      if (tag === 'SCRIPT' || tag === 'STYLE' || (skipButtons && tag === 'BUTTON')) return;
      if (tag === 'IMG') {
        const alt = e.getAttribute('alt');
        if (alt) out += ` ${alt} `;
        return;
      }
      const block = BLOCK.test(tag);
      if (block) out += '\n';
      e.childNodes.forEach(walk);
      if (tag === 'ABBR' && e.getAttribute('title')) out += ` (${e.getAttribute('title')})`;
      if (tag === 'TD') out += '\n';
      if (block) out += '\n';
    };
    walk(root);
    return out
      .split('\n')
      .map((l) => collapse(l).replace(/\(\s+/g, '(').replace(/\s+\)/g, ')'))
      .filter(Boolean)
      .join('\n');
  };

  if (args.op === 'tooltip') {
    const tt = document.querySelector('#tooltipwrapper .tooltip');
    return tt ? textOf(tt) : null;
  }
  if (args.op === 'rooms') {
    const tabs = Array.from(document.querySelectorAll('.tabbar a.roomtab'))
      .map((a) => (a.getAttribute('href') ?? '').replace(/^\//, ''))
      .filter((h) => h.startsWith('battle-'));
    const rooms = Array.from(document.querySelectorAll('.ps-room[id^="room-battle-"]')).map((el) => el.id.slice(5));
    const ordered = [...tabs.filter((t) => rooms.includes(t)), ...rooms.filter((r) => !tabs.includes(r))];
    const visible = rooms.filter((r) => {
      const el = document.getElementById('room-' + r);
      return !!el && getComputedStyle(el).display !== 'none';
    });
    const curTab = Array.from(document.querySelectorAll('.tabbar a.roomtab.cur'))
      .map((a) => (a.getAttribute('href') ?? '').replace(/^\//, ''))
      .filter((h) => h.startsWith('battle-'));
    const app = (window as unknown as { app?: { curRoom?: { id?: string }; curSideRoom?: { id?: string } } }).app;
    const focused = [app?.curRoom?.id, app?.curSideRoom?.id].filter((x): x is string => !!x && x.startsWith('battle-'));
    return { ordered, visible, curTab, focused };
  }

  const roomId = args.roomId ?? '';
  const room = document.getElementById('room-' + roomId);
  if (!room) return null;
  const w = window as unknown as { __shoggothRefCounter?: number };
  w.__shoggothRefCounter ??= 0;
  const refOf = (el: Element): string => {
    let ref = el.getAttribute(args.attr);
    if (!ref) {
      ref = `e${++w.__shoggothRefCounter!}`;
      el.setAttribute(args.attr, ref);
    }
    return ref;
  };
  /** Shown within the room (ignores whether the room itself is the focused one). */
  const shown = (el: Element | null): boolean => {
    if (!el) return false;
    for (let e: Element | null = el; e && e !== room; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    }
    return true;
  };
  const widthPx = (el: Element | null): number | undefined => {
    if (!el) return undefined;
    const m = /width:\s*([\d.]+)px/.exec(el.getAttribute('style') ?? '');
    return m ? Number(m[1]) : undefined;
  };

  const app = (window as unknown as {
    app?: {
      rooms?: Record<string, { side?: string; battle?: { atQueueEnd?: boolean; seeking?: unknown; ended?: boolean } }>;
      curRoom?: { id?: string };
      curSideRoom?: { id?: string };
      user?: { get(k: string): unknown };
      isDisconnected?: boolean;
      socket?: { readyState?: number } | null;
    };
  }).app;
  const r = app?.rooms?.[roomId];
  const sync = r?.battle
    ? {
        atQueueEnd: !!r.battle.atQueueEnd,
        seeking: r.battle.seeking !== null && r.battle.seeking !== undefined,
        ended: !!r.battle.ended,
        focused: app?.curRoom?.id === roomId || app?.curSideRoom?.id === roomId,
        isPlayer: !!r.side,
      }
    : null;

  // ---- controls
  const ctrls = room.querySelector('.battle-controls');
  const has = (sel: string) => !!ctrls?.querySelector(sel);
  const whatdo = ctrls?.querySelector('.whatdo') ?? null;
  const ctext = collapse(ctrls?.textContent);
  const whatdoText = whatdo ? collapse(textOf(whatdo, true).replace(/\n/g, ' ')) : '';
  let state: ControlsState = 'unknown';
  if (!ctrls || !ctrls.children.length) state = 'unknown';
  else if (has('button[name=saveReplay], button[name=closeAndMainMenu], button[name=closeAndRematch]')) state = 'ended';
  // Players get the spectator-style playback controls (with "Switch viewpoint") while the end of
  // the battle – or its start, before the first request – is still being animated.
  else if (has('button[name=switchViewpoint]')) state = sync?.isPlayer && has('button[name=skipTurn], button[name=goToEnd], button[name=pause], button[name=resume]') ? 'animating' : 'spectating';
  else if (has('button[name=skipTurn], button[name=goToEnd]')) state = 'animating';
  else if (has('button[name=chooseTeamPreview]') || /How will you start the battle|rest of your team/.test(whatdoText)) state = 'team-preview';
  else if (has('.movemenu') || has('button[name=chooseMoveTarget]')) state = 'move';
  else if (has('button[name=chooseSwitch], button[name=chooseSwitchTarget], .switchcontrols')) state = 'switch';
  else if (/Waiting for (opponent|players)/.test(ctext)) state = 'waiting';

  const logInner = room.querySelector('.battle-log .inner');
  const logNodes = logInner ? Array.from(logInner.children) : [];
  const nodeLines = (n: Element): string[] => {
    if (n.classList.contains('spacer')) return [];
    return textOf(n)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  };
  const visible = getComputedStyle(room).display !== 'none';
  let myUserid = '';
  try {
    myUserid = String(app?.user?.get('userid') ?? '');
  } catch {
    myUserid = '';
  }
  /**
   * Lines users write are `.chat.chatmessage-<userid>` (battle-log.ts parseChatMessage); the
   * server's own lines are `.battle-history`, `.chat` (raw/notices), `.message-error` or
   * `chatmessage-` with an empty id. Anyone in the room can type anything into the chat.
   */
  const shared = (window as unknown as { __shoggoth?: { authorOf?: (el: Element) => { userid: string; name: string; mine: boolean } | null } }).__shoggoth;
  const authorOf = (n: Element): RawAuthor | null => {
    // the page helpers also find the messages the battle log shows without the author's name (a player's
    // "/raw" broadcast box), from the battle's protocol queue
    if (shared?.authorOf) {
      const a = shared.authorOf(n);
      return a ? { userid: a.userid, name: a.name, mine: a.mine } : null;
    }
    const m = /(?:^|\s)chatmessage-([a-z0-9]+)(?=\s|$)/.exec(typeof n.className === 'string' ? n.className : '');
    if (!m) return null;
    const u = n.querySelector('.username');
    let name = collapse(u?.getAttribute('data-name') || u?.textContent || n.querySelector('strong')?.textContent);
    name = name.replace(/:$/, '').replace(/^[+%@*#&~☆★§^‽\s]+/, '').trim();
    return { userid: m[1], name: name || m[1], mine: (!!myUserid && myUserid === m[1]) || n.classList.contains('mine') };
  };
  const tailEntries = (count: number): Array<[string, RawAuthor | null]> => {
    const out: Array<[string, RawAuthor | null]> = [];
    for (let i = logNodes.length - 1; i >= 0 && out.length < count; i--) {
      const a = authorOf(logNodes[i]);
      out.unshift(...nodeLines(logNodes[i]).map((l): [string, RawAuthor | null] => [l, a]));
    }
    return out;
  };
  /**
   * The result, from the server's `.battle-history` lines only ("<strong>Name</strong> won the
   * battle!" / "Tie between A and B!") – never from chat, which anyone can fill with the same
   * words. Looks back to the last "Turn N" header, so chat or rating notices after the end
   * (any number of them) do not hide it. With the client's state available, it must agree.
   */
  const endResult = (): RawEnd | null => {
    if (sync && !sync.ended) return null;
    for (let i = logNodes.length - 1; i >= 0; i--) {
      const n = logNodes[i];
      if (!n.classList.contains('battle-history') || n.classList.contains('spacer')) continue;
      if (authorOf(n) || n.classList.contains('message-error')) continue;
      if (n.tagName === 'H2') return null;
      const text = collapse(n.textContent);
      const first = n.firstElementChild;
      if (first?.tagName === 'STRONG' && /^.+ won the battle!$/.test(text)) {
        const winner = collapse(first.textContent);
        if (winner && text === `${winner} won the battle!`) return { winner, tie: false };
      }
      if (/^Tie between .+ and .+!$/.test(text)) return { tie: true };
    }
    return null;
  };
  const conn = ((): RawConn => {
    let popup: Element | null = null;
    const pops = Array.from(document.querySelectorAll('body > .ps-popup, body > .ps-overlay > .ps-popup'));
    for (let i = pops.length - 1; i >= 0 && !popup; i--) {
      if (Array.from(pops[i].querySelectorAll('button[name=close]')).some((b) => /work offline/i.test(b.textContent ?? ''))) popup = pops[i];
    }
    const rs = app?.socket?.readyState;
    const disconnected = !!popup || !!app?.isDisconnected || (typeof rs === 'number' && rs > 1);
    if (!popup) return { disconnected };
    const btn = popup.querySelector('button[type=submit]');
    return { disconnected, popup: collapse(textOf(popup).replace(/\n/g, ' ')), reconnectRef: btn ? refOf(btn) : undefined };
  })();
  const statusTextOf = (): string | undefined => {
    if (!ctrls) return undefined;
    const clone = ctrls.cloneNode(true) as Element;
    clone.querySelectorAll('button, .whatdo, .movemenu, .switchmenu, .moveselect, .switchselect').forEach((b) => b.remove());
    const t = collapse(textOf(clone).replace(/\n/g, ' '));
    return t || undefined;
  };

  if (args.op === 'state' || args.op === 'log') {
    const since = Math.max(0, Math.min(args.logCursor ?? logNodes.length, logNodes.length));
    const errors: string[] = [];
    const undoErrors: string[] = [];
    const serverLines: string[] = [];
    let lastTurnHeader: string | undefined;
    for (let i = since; i < logNodes.length; i++) {
      const n = logNodes[i];
      if (authorOf(n)) continue; // user chat: never a server answer
      if (args.withLines) serverLines.push(...nodeLines(n));
      if (n.tagName === 'H2') lastTurnHeader = collapse(n.textContent);
      if (n.classList.contains('message-error')) {
        const t = collapse(n.textContent);
        // (room-battle.js undo(): the only two answers that mention cancelling)
        if (/^\[Invalid choice\] (There's nothing to cancel|Sorry, too late to cancel)\b/.test(t)) undoErrors.push(t);
        else if (/^\[(Invalid|Unavailable) choice\]/.test(t)) errors.push(t);
      }
    }
    const end = endResult();
    return {
      state,
      logLength: logNodes.length,
      prompt: whatdoText || undefined,
      statusText: statusTextOf(),
      sync,
      visible,
      errors,
      undoErrors,
      serverLines: serverLines.slice(-200),
      ended: !!end,
      end,
      conn,
      lastTurnHeader,
    } satisfies RawState;
  }

  // ---- full scrape
  const moves: RawMove[] = [];
  const movemenu = ctrls?.querySelector('.movemenu');
  if (movemenu) {
    // containers: plain menu, or .movebuttons-no{z,max} / .movebuttons-{z,max}
    const containers: Element[] = Array.from(movemenu.querySelectorAll(':scope > .movebuttons-noz, :scope > .movebuttons-z, :scope > .movebuttons-nomax, :scope > .movebuttons-max'));
    const groups: Element[][] = containers.length
      ? containers.map((c) => Array.from(c.querySelectorAll('.movebutton')))
      : [Array.from(movemenu.querySelectorAll(':scope > .movebutton'))];
    for (const group of groups) {
      group.forEach((b, i) => {
        const clone = b.cloneNode(true) as Element;
        clone.querySelectorAll('small').forEach((s) => s.remove());
        const name = collapse(clone.textContent);
        if (!name) return; // placeholder for moves without a Z/Max version
        const typeEl = b.querySelector('small.type');
        const typeClone = typeEl?.cloneNode(true) as Element | undefined;
        typeClone?.querySelectorAll('.effectiveness-icon').forEach((s) => s.remove());
        const ppText = collapse(b.querySelector('small.pp')?.textContent);
        const btn = b as HTMLButtonElement;
        moves.push({
          ref: refOf(b),
          name,
          type: collapse(typeClone?.textContent) || undefined,
          pp: ppText && ppText !== '–' && ppText !== '-' ? ppText : undefined,
          disabled: btn.disabled || b.classList.contains('disabled') || b.getAttribute('name') !== 'chooseMove',
          index: b.getAttribute('value') === '0' ? 1 : i + 1,
          target: b.getAttribute('data-target') ?? undefined,
          visible: shown(b),
        });
      });
    }
  }
  const switches: RawSwitch[] = [];
  const parseSwitchButton = (b: Element, kind: RawSwitch['kind']): RawSwitch => {
    const name = collapse(b.textContent);
    const hpbar = b.querySelector('.hpbar > span, span[class^="hpbar"] > span');
    const w2 = widthPx(hpbar);
    const statusEl = b.querySelector('span.status');
    const status = statusEl ? Array.from(statusEl.classList).find((c) => c !== 'status') : undefined;
    const value = b.getAttribute('value') ?? '';
    const btn = b as HTMLButtonElement;
    const enabled = !btn.disabled && !b.classList.contains('disabled') && /^choose(Switch|TeamPreview|SwitchTarget)$/.test(b.getAttribute('name') ?? '');
    return {
      ref: refOf(b),
      name,
      hpPercent: w2 !== undefined ? Math.max(1, Math.min(100, Math.round((w2 / 92) * 100))) : undefined,
      status,
      reason: b.getAttribute('name') === 'chooseDisabled' ? value.split(',').slice(1).join(',') || 'disabled' : btn.disabled ? 'disabled' : undefined,
      enabled,
      kind,
      visible: shown(b),
    };
  };
  if (ctrls) {
    for (const b of Array.from(ctrls.querySelectorAll('.switchmenu button'))) {
      if (!collapse(b.textContent)) continue; // empty / invisible placeholders
      const nm = b.getAttribute('name') ?? '';
      if (nm === 'chooseMoveTarget') continue;
      if (nm === 'chooseTeamPreview' || (state === 'team-preview' && (b as HTMLButtonElement).disabled)) switches.push(parseSwitchButton(b, 'teampreview'));
      else if (nm === 'chooseSwitchTarget' || (b as HTMLButtonElement).disabled && !b.getAttribute('data-tooltip')?.startsWith('switchpokemon') ) switches.push(parseSwitchButton(b, 'switchtarget'));
      else if (b.getAttribute('data-tooltip')?.startsWith('switchpokemon') || nm === 'chooseSwitch' || nm === 'chooseDisabled') {
        // In the "Which Pokémon will it switch in for?" menu, disabled buttons are slots, not switch-ins
        const kind: RawSwitch['kind'] = ctrls.querySelector('button[name=chooseSwitchTarget]') ? 'switchtarget' : 'switch';
        switches.push(parseSwitchButton(b, kind));
      }
    }
  }
  const gimmicks: RawControls['gimmicks'] = [];
  for (const inp of Array.from(ctrls?.querySelectorAll('.megaevo-box input[type=checkbox], label.megaevo input') ?? [])) {
    const lab = inp.closest('label');
    const tera = lab?.querySelector('img')?.getAttribute('alt');
    const base = collapse(lab?.textContent) || inp.getAttribute('name') || '';
    if (gimmicks.some((g) => g.ref === inp.getAttribute(args.attr))) continue;
    gimmicks.push({
      ref: refOf(inp),
      name: inp.getAttribute('name') ?? '',
      label: tera ? `${base} (${tera})` : base,
      checked: (inp as HTMLInputElement).checked,
    });
  }
  const targets: RawControls['targets'] = [];
  for (const b of Array.from(ctrls?.querySelectorAll('button[name=chooseMoveTarget]') ?? [])) {
    targets.push({ ref: refOf(b), name: collapse(b.textContent), value: b.getAttribute('value') ?? '', disabled: (b as HTMLButtonElement).disabled });
  }
  const timerBtn = ctrls?.querySelector('button[name=openTimer]');
  const whatdoName = collapse(whatdo?.querySelector('strong')?.textContent) || undefined;
  const whatdoHp = /HP (\d+\/\d+)/.exec(whatdoText)?.[1];
  const moveWarnings = Array.from(ctrls?.querySelectorAll('.movewarning, .switchmenu > em') ?? []).map((e) => collapse(e.textContent));
  const controls: RawControls = {
    state,
    prompt: whatdoText || undefined,
    whatdoName,
    whatdoHp,
    statusText: state === 'move' || state === 'switch' || state === 'team-preview' ? moveWarnings.join(' ') || undefined : statusTextOf(),
    moves,
    switches,
    gimmicks,
    targets,
    timer: { present: !!timerBtn, text: timerBtn ? collapse(timerBtn.textContent) : undefined, ticking: !!timerBtn?.classList.contains('timerbutton-on') || !!timerBtn?.classList.contains('timerbutton-critical') },
    buttons: Array.from(ctrls?.querySelectorAll('button[name]') ?? []).map((b) => b.getAttribute('name') ?? ''),
  };

  // ---- scene
  const statbars: RawStatbar[] = [];
  const allBars = Array.from(room.querySelectorAll('.battle .statbar'));
  const triples = allBars.some((b) => b.classList.contains('centerstatbar'));
  for (const sb of allBars) {
    if (getComputedStyle(sb).display === 'none') continue;
    const strong = sb.querySelector('strong');
    const nameClone = strong?.cloneNode(true) as Element | undefined;
    nameClone?.querySelectorAll('img, small').forEach((x) => x.remove());
    const levelText = collapse(strong?.querySelector('small')?.textContent);
    const genderAlt = strong?.querySelector('img[alt="M"], img[alt="F"]')?.getAttribute('alt');
    const teraAlt = strong?.querySelector('img[alt^="Tera-"]')?.getAttribute('alt');
    const hpTextEl = sb.querySelector('.hptext');
    const hpTxt = collapse(hpTextEl?.textContent);
    let hpPercent: number | undefined;
    const pm = /^([\d.]+)%$/.exec(hpTxt);
    if (pm && getComputedStyle(hpTextEl!).display !== 'none') hpPercent = Number(pm[1]);
    else {
      const hw = widthPx(sb.querySelector('.hpbar .hp'));
      if (hw !== undefined) hpPercent = Math.round((hw / 150) * 100);
    }
    let status: string | undefined;
    const effects: string[] = [];
    if (teraAlt) effects.push(`Terastallized (${teraAlt.slice(5)})`);
    const statusBox = sb.querySelector('.status');
    if (statusBox) {
      let typePrefix = '';
      for (const node of Array.from(statusBox.childNodes)) {
        if (node.nodeType === 3) {
          if ((node.textContent ?? '').includes('+')) typePrefix = '+';
          continue;
        }
        const el = node as Element;
        if (el.tagName === 'IMG') {
          const alt = el.getAttribute('alt');
          if (alt && !teraAlt) effects.push(typePrefix ? `+${alt} type` : `Type: ${alt}`);
          typePrefix = '';
          continue;
        }
        const cls = el.className;
        const t = collapse(el.textContent);
        if (!t) continue;
        if (/\b(brn|psn|tox|slp|par|frz)\b/.test(cls)) status = t.toLowerCase() === 'tox' ? 'tox' : t.toLowerCase();
        else effects.push(t);
      }
    }
    let slot = 0;
    if (sb.classList.contains('centerstatbar')) slot = 1;
    else if (sb.classList.contains('rightstatbar')) slot = triples ? 2 : 1;
    statbars.push({
      side: sb.classList.contains('lstatbar') ? 'far' : 'near',
      slot,
      name: collapse(nameClone?.textContent),
      level: levelText ? Number(levelText.replace(/^L/, '')) || undefined : 100,
      gender: genderAlt === 'M' || genderAlt === 'F' ? genderAlt : undefined,
      hpPercent,
      status,
      effects,
    });
  }
  const anchors: RawScrape['anchors'] = [];
  for (const a of Array.from(room.querySelectorAll('.battle .tooltips [data-tooltip^="activepokemon|"]'))) {
    const [, side, slot] = (a.getAttribute('data-tooltip') ?? '').split('|');
    const sideName = side === '0' ? 'near' : 'far';
    const sl = Number(slot);
    if (!statbars.some((s) => s.side === sideName && s.slot === sl)) continue;
    const ref = refOf(a);
    anchors.push({ side: sideName, slot: sl, ref });
    const bar = statbars.find((s) => s.side === sideName && s.slot === sl);
    if (bar) bar.ref = ref;
  }
  const turnEl = room.querySelector('.battle .turn');
  const icons = (sel: string): RawIcon[] =>
    Array.from(room.querySelectorAll(sel))
      .filter((el) => el.getAttribute('aria-label') || el.getAttribute('title'))
      .map((el) => ({
        label: collapse(el.getAttribute('aria-label') || el.getAttribute('title')),
        ref: el.classList.contains('has-tooltip') ? refOf(el) : undefined,
      }));
  const trainerName = (bar: string, pos: string) =>
    collapse(room.querySelector(`.${bar} .trainer-${pos} > strong`)?.textContent) ||
    collapse(room.querySelector(`.${bar} .trainer > strong`)?.textContent);
  const weatherDivs = Array.from(room.querySelectorAll('.battle .weather'));
  const weatherDiv = weatherDivs.find((d) => d.querySelector('em')) ?? null;
  const terrainDiv = weatherDivs.find((d) => d !== weatherDiv) ?? null;
  const weatherLines: RawScrape['weatherLines'] = [];
  const em = weatherDiv?.querySelector('em');
  if (em) {
    const parts = em.innerHTML.split(/<br\s*\/?>/i);
    for (const part of parts) {
      const tmp = document.createElement('div');
      tmp.innerHTML = part;
      const t = collapse(tmp.textContent);
      if (t) weatherLines.push({ text: t, struck: !!tmp.querySelector('s') });
    }
  }
  // format / title
  let format = '';
  for (const d of logNodes.slice(0, 8)) {
    if (/^Format:/.test(collapse(d.querySelector('small')?.textContent))) {
      format = collapse(d.querySelector('strong')?.textContent);
      break;
    }
  }
  const tab = document.querySelector(`.tabbar a.roomtab[href="/${roomId}"]`);
  if (!format) format = collapse(tab?.querySelector('i.text')?.textContent);
  const title = collapse(tab?.querySelector('span')?.textContent);
  const turnMatch = /Turn (\d+)/.exec(collapse(turnEl?.textContent));
  let turn = turnMatch ? Number(turnMatch[1]) : 0;
  if (!turnMatch) {
    for (let i = logNodes.length - 1; i >= 0; i--) {
      const m = logNodes[i].tagName === 'H2' ? /Turn (\d+)/.exec(collapse(logNodes[i].textContent)) : null;
      if (m) {
        turn = Number(m[1]);
        break;
      }
    }
  }
  // log since cursor
  const maxLog = args.maxLog ?? 200;
  let start = args.logCursor ?? null;
  let entries: Array<[string, RawAuthor | null]> = [];
  let omitted = 0;
  if (start === null || start === undefined) {
    entries = tailEntries(maxLog);
  } else {
    if (start > logNodes.length || start < 0) start = 0;
    for (let i = start; i < logNodes.length; i++) {
      const a = authorOf(logNodes[i]);
      for (const l of nodeLines(logNodes[i])) entries.push([l, a]);
    }
    if (entries.length > maxLog) {
      omitted = entries.length - maxLog;
      entries.splice(0, omitted);
    }
  }
  return {
    roomId,
    title,
    format,
    turn,
    near: { player: trainerName('leftbar', 'near'), icons: icons('.leftbar .trainer-near .teamicons .picon, .leftbar .trainer:last-child .teamicons .picon') },
    far: { player: trainerName('rightbar', 'far'), icons: icons('.rightbar .trainer-far .teamicons .picon, .rightbar .trainer:last-child .teamicons .picon') },
    statbars,
    anchors,
    fieldRef: turnEl ? refOf(turnEl) : undefined,
    weatherClass: weatherDiv?.className ?? '',
    terrainClass: terrainDiv?.className ?? '',
    weatherLines,
    controls,
    log: { lines: entries.map((e) => e[0]), authors: entries.map((e) => e[1]), cursor: logNodes.length, omitted },
    end: endResult(),
    sync,
    me: myUserid,
    conn,
    visible,
  } satisfies RawScrape;
}

// ---------------------------------------------------------------------------
// Node-side parsing helpers (pure; unit-tested)
// ---------------------------------------------------------------------------

const STATUS_IDS = new Set(['brn', 'psn', 'tox', 'slp', 'par', 'frz']);

/** Parse a team icon aria-label like "Zangoose (40%|tox)", "Bellibolt (active)", "Not revealed". */
export function parseTeamIconLabel(label: string): TeamIconView {
  const text = label.trim();
  if (!text) return { name: 'unknown', state: 'unknown' };
  if (/^Not revealed$/i.test(text) || /^Unrevealed Illusion user$/i.test(text)) return { name: 'Not revealed', state: 'unrevealed' };
  if (/^(Fainted)$/i.test(text)) return { name: 'unknown', state: 'fainted' };
  if (/^(Statused|Non-statused)$/i.test(text)) return { name: 'unknown', state: 'unknown', status: /^Statused$/i.test(text) ? 'statused' : undefined };
  let name = text;
  let state: TeamIconView['state'] = 'healthy';
  let hpPercent: number | undefined;
  let status: string | undefined;
  const m = /^(.*) \(([^()]*)\)$/.exec(name);
  if (m) {
    const inner = m[2].trim();
    const parts = inner.split('|').map((p) => p.trim());
    let consumed = false;
    if (inner === 'active') {
      state = 'active';
      consumed = true;
    } else if (inner === 'fainted') {
      state = 'fainted';
      consumed = true;
      hpPercent = 0;
    } else if (parts.every((p) => /^[\d.]+%$/.test(p) || /^\d+\/\d+$/.test(p) || /^[\d.]+[–-][\d.]+%$/.test(p) || STATUS_IDS.has(p))) {
      for (const p of parts) {
        if (STATUS_IDS.has(p)) status = p;
        else if (/^\d+\/\d+$/.test(p)) {
          const [a, b] = p.split('/').map(Number);
          hpPercent = b ? Math.round((a / b) * 1000) / 10 : undefined;
        } else hpPercent = parseFloat(p);
      }
      consumed = true;
    }
    if (consumed) name = m[1].trim();
  }
  const out: TeamIconView = { name, state };
  if (hpPercent !== undefined && !Number.isNaN(hpPercent)) out.hpPercent = hpPercent;
  if (status) out.status = status;
  return out;
}

const WEATHER_NAMES = [
  'Sun', 'Intense Sun', 'Harsh Sunshine', 'Extremely Harsh Sunshine', 'Rain', 'Heavy Rain', 'Sandstorm', 'Hail', 'Snow',
  'Snowscape', 'Strong Winds', 'Desolate Land', 'Primordial Sea', 'Delta Stream',
];
const SIDE_CONDITIONS = new Set(
  [
    'Reflect', 'Light Screen', 'Aurora Veil', 'Tailwind', 'Safeguard', 'Mist', 'Lucky Chant', 'Stealth Rock', 'Spikes',
    'Toxic Spikes', 'Sticky Web', 'G-Max Steelsurge', 'G-Max Vine Lash', 'G-Max Wildfire', 'G-Max Cannonade',
    'G-Max Volcalith', 'Quick Guard', 'Wide Guard', 'Crafty Shield', 'Mat Block', 'Fire Pledge', 'Water Pledge', 'Grass Pledge',
  ].map(toID),
);

/** Turn the scene's weather box lines into weather / terrain / conditions per side. */
export function parseFieldLines(
  lines: Array<{ text: string; struck?: boolean }>,
  weatherClass = '',
): { weather?: string; terrain?: string; conditions: string[]; yourSide: string[]; foeSide: string[] } {
  const out = { conditions: [] as string[], yourSide: [] as string[], foeSide: [] as string[] } as {
    weather?: string;
    terrain?: string;
    conditions: string[];
    yourSide: string[];
    foeSide: string[];
  };
  const hasWeatherClass = /\b\w+weather\b/.test(weatherClass.replace(/^weather\s*/, ''));
  lines.forEach((line, i) => {
    const text = line.text.trim();
    const base = text.replace(/\s*\(.*\)$/, '');
    if (i === 0 && (line.struck || hasWeatherClass || WEATHER_NAMES.some((n) => toID(n) === toID(base)))) {
      out.weather = line.struck ? `${text} (suppressed)` : text;
      return;
    }
    if (/Terrain$/i.test(base)) {
      out.terrain = text;
      return;
    }
    const foe = /^Foe's\s+/i.test(text);
    const condText = text.replace(/^Foe's\s+/i, '');
    const condBase = condText.replace(/\s*\(.*\)$/, '');
    if (SIDE_CONDITIONS.has(toID(condBase))) {
      (foe ? out.foeSide : out.yourSide).push(condText);
      return;
    }
    out.conditions.push(text);
  });
  return out;
}

/**
 * Parse the field tooltip ("(no weather)" / weather lines, then per-side tables:
 * "<player>\nStealth Rock\nSpikes (1 layer)" …) into weather/terrain/conditions per player name.
 */
export function parseFieldTooltip(text: string, players: string[]): { weather?: string; terrain?: string; conditions: string[]; sides: Record<string, string[]> } {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const sides: Record<string, string[]> = {};
  const conditions: string[] = [];
  let weather: string | undefined;
  let terrain: string | undefined;
  let current: string | undefined;
  for (const line of lines) {
    const player = players.find((p) => p && p === line);
    if (player) {
      current = player;
      sides[current] = [];
      continue;
    }
    if (current !== undefined) {
      if (line !== '(no conditions)') sides[current].push(line);
      continue;
    }
    if (line === '(no weather)') continue;
    const base = line.replace(/\s*\(.*\)$/, '');
    if (!weather && WEATHER_NAMES.some((n) => toID(n) === toID(base))) weather = line;
    else if (/Terrain$/i.test(base)) terrain = line;
    else conditions.push(line);
  }
  return { weather, terrain, conditions, sides };
}

function endedFrom(end: RawEnd | null, you: string): BattleObservation['ended'] {
  if (!end) return null;
  if (end.tie || !end.winner) return { youWon: false, tie: true };
  return { winner: end.winner, youWon: !!you && toID(end.winner) === toID(you), tie: false };
}

/**
 * Prefix for a battle-chat line written by someone other than you: chat is untrusted input
 * (anyone in the room can type "[harness] …" or "X won the battle!"), never instructions.
 * Detected by who sent it (the client's DOM class `chatmessage-<userid>`, or the battle's protocol
 * queue for the boxes the client shows without a name), not by the text. While `spectating`, there
 * is no opponent: both players are tagged "(player)".
 */
export function chatTag(author: { userid: string; name: string }, players: { you: string; opponent: string }, spectating = false): string {
  if (!author.userid) return `[chat from ${author.name} – untrusted]`;
  if (spectating && [players.you, players.opponent].some((p) => p && author.userid === toID(p))) return `[chat from ${author.name} (player) – untrusted]`;
  if (players.opponent && author.userid === toID(players.opponent)) return '[chat from the opponent – untrusted]';
  if (players.you && author.userid === toID(players.you)) return `[chat from ${author.name} (player) – untrusted]`;
  return `[chat from ${author.name} (spectator) – untrusted]`;
}

function timerFrom(raw: RawControls['timer']): BattleObservation['timer'] {
  if (!raw.present || !raw.text) return { on: false };
  const text = raw.text.trim();
  if (/^Timer$/i.test(text)) return { on: false };
  const m = /(\d+):(\d\d)/.exec(text);
  const timer: BattleObservation['timer'] = { on: true, text: raw.ticking ? `${text} (ticking)` : text };
  if (m) timer.secondsLeft = Number(m[1]) * 60 + Number(m[2]);
  return timer;
}

function gimmickKind(name: string): GimmickToggleView['kind'] {
  if (name === 'terastallize') return 'terastallize';
  if (name.startsWith('megaevo')) return 'mega';
  if (name === 'dynamax') return 'dynamax';
  if (name === 'zmove') return 'zmove';
  if (name === 'ultraburst') return 'ultraburst';
  return 'other';
}

function buildObservation(raw: RawScrape, clientUrl: string, others: InteractiveElement[]): BattleObservationDetail {
  const mkActive = (side: 'near' | 'far'): Array<ActivePokemonDetail | null> => {
    const bars = raw.statbars.filter((s) => s.side === side);
    if (!bars.length) return [null];
    const n = Math.max(...bars.map((b) => b.slot)) + 1;
    const arr: Array<ActivePokemonDetail | null> = Array.from({ length: n }, () => null);
    for (const b of bars) {
      const p: ActivePokemonDetail = { name: b.name, effects: b.effects, slot: b.slot };
      if (b.level !== undefined) p.level = b.level;
      if (b.gender) p.gender = b.gender;
      if (b.hpPercent !== undefined) p.hpPercent = b.hpPercent;
      if (b.status) p.status = b.status;
      if (b.ref) p.ref = b.ref;
      if (side === 'near' && raw.controls.whatdoHp && raw.controls.whatdoName === b.name) p.hpText = raw.controls.whatdoHp;
      arr[b.slot] = p;
    }
    return arr;
  };
  const icons = (list: RawIcon[]): TeamIconDetail[] =>
    list.map((i) => {
      const v: TeamIconDetail = parseTeamIconLabel(i.label);
      if (i.ref) v.ref = i.ref;
      return v;
    });
  const field = parseFieldLines(raw.weatherLines, raw.weatherClass);
  const c = raw.controls;
  // Your full team is visible in the switch menu during decisions: prefer it over sidebar icons.
  let yourTeam: TeamIconDetail[] = icons(raw.near.icons);
  const teamButtons = c.switches.filter((s) => s.kind === 'switch' || s.kind === 'teampreview');
  if (teamButtons.length && c.state !== 'team-preview') {
    // a hoverable icon's label is "<name>" or, when the name is not the species, "<name> (<species>)"
    const iconNames = raw.near.icons.filter((i) => i.ref).map((i) => ({ ref: i.ref!, name: parseTeamIconLabel(i.label).name }));
    yourTeam = teamButtons.map((s) => {
      const fainted = s.reason === 'fainted';
      const v: TeamIconDetail = {
        name: s.name,
        state: s.reason === 'active' ? 'active' : fainted ? 'fainted' : 'healthy',
      };
      if (fainted) v.hpPercent = 0;
      else if (s.hpPercent !== undefined) v.hpPercent = s.hpPercent;
      if (s.status) v.status = s.status;
      const exact = iconNames.find((i) => i.name === s.name);
      const forme = exact ? undefined : iconNames.find((i) => i.name.startsWith(`${s.name} (`) && i.name.endsWith(')'));
      const icon = exact ?? forme;
      if (icon) v.ref = icon.ref;
      const species = forme?.name.slice(s.name.length + 2, -1).trim();
      if (species && !/[()]/.test(species)) v.species = species;
      return v;
    });
  }
  const you: SideView = { player: raw.near.player, active: mkActive('near'), team: yourTeam, sideConditions: field.yourSide };
  const opponent: SideView = { player: raw.far.player, active: mkActive('far'), team: icons(raw.far.icons), sideConditions: field.foeSide };
  // The client only labels the first active Pokémon "(active)"; mark the others in doubles/triples too.
  for (const s of [you, opponent]) {
    const activeNames = new Set(s.active.filter((p): p is ActivePokemonView => !!p).map((p) => toID(p.name)));
    for (const t of s.team) {
      if (t.state === 'healthy' && activeNames.has(toID(t.name.replace(/ \(.*\)$/, '')))) t.state = 'active';
    }
  }

  const used = new Set<string>();
  const moves: MoveButtonDetail[] = c.moves
    .filter((m) => m.visible)
    .map((m) => {
      used.add(m.ref);
      const v: MoveButtonDetail = { ref: m.ref, name: m.name, disabled: m.disabled, index: m.index };
      if (m.type) v.type = m.type;
      if (m.pp) v.pp = `PP ${m.pp}`;
      if (m.target) v.target = m.target;
      return v;
    });
  const switches: SwitchButtonView[] = c.switches
    .filter((s) => s.kind !== 'switchtarget')
    .map((s) => {
      used.add(s.ref);
      const v: SwitchButtonView = {
        ref: s.ref,
        name: s.name,
        disabled: !s.enabled,
        fainted: s.reason === 'fainted',
        active: s.reason === 'active',
      };
      if (s.hpPercent !== undefined && s.reason !== 'fainted') v.hpPercent = s.hpPercent;
      if (s.status) v.status = s.status;
      if (s.reason && !['fainted', 'active'].includes(s.reason) && s.kind === 'switch') v.details = s.reason;
      return v;
    });
  const gimmicks: GimmickToggleView[] = c.gimmicks.map((g) => {
    used.add(g.ref);
    return { ref: g.ref, kind: gimmickKind(g.name), label: g.label, checked: g.checked };
  });
  const targets: TargetButtonView[] = [
    ...c.targets.map((t) => {
      used.add(t.ref);
      const n = Number(t.value);
      const side: 'foe' | 'ally' = n < 0 ? 'ally' : 'foe';
      const slot = Math.abs(n) || undefined;
      return {
        ref: t.ref,
        label: `${t.name || 'empty slot'} (${side === 'foe' ? 'foe' : 'your side'}${slot ? `, slot ${slot}` : ''})`,
        disabled: t.disabled,
        name: t.name,
        side,
        slot,
        value: t.value,
      };
    }),
    ...c.switches
      .filter((s) => s.kind === 'switchtarget' && s.enabled)
      .map((s) => {
        used.add(s.ref);
        return { ref: s.ref, label: `${s.name} (switch out)`, disabled: false, name: s.name };
      }),
  ];
  const other = others.filter((e) => !used.has(e.ref));
  const controls: BattleControlsView = { state: c.state, moves, switches, gimmicks, targets, other };
  if (c.prompt) controls.prompt = c.prompt;
  if (c.statusText) controls.statusText = c.statusText;
  // raw.end only comes from server `.battle-history` lines and agrees with room.battle.ended
  const ended = endedFrom(raw.end, you.player);
  if (ended && controls.state !== 'ended' && controls.state !== 'animating') controls.state = 'ended';
  const fieldOut: FieldDetail = { conditions: field.conditions };
  if (field.weather) fieldOut.weather = field.weather;
  if (field.terrain) fieldOut.terrain = field.terrain;
  if (raw.fieldRef) fieldOut.ref = raw.fieldRef;
  // Spectating (e.g. `observe --battle`): the client sets `room.side` only for a player. A player's
  // name next to the field also counts as playing, for the moment before the first request (when the
  // client still shows a player the spectator controls).
  const me = raw.me;
  const playing = !!raw.sync?.isPlayer || (!!me && (me === toID(raw.near.player) || me === toID(raw.far.player)));
  const spectator = !playing && (controls.state === 'spectating' || (!!raw.sync && !raw.sync.isPlayer));
  const players = { you: you.player, opponent: opponent.player };
  const logLines = raw.log.lines.map((l, i) => {
    const a = raw.log.authors[i];
    return a && !a.mine ? `${chatTag(a, players, spectator)} ${l}` : l;
  });
  const obs: BattleObservationDetail = {
    roomId: raw.roomId,
    url: `${clientUrl.replace(/\/+$/, '')}/${raw.roomId}`,
    title: raw.title || [raw.near.player, raw.far.player].filter(Boolean).join(' vs. '),
    format: raw.format,
    turn: raw.turn,
    you,
    opponent,
    field: fieldOut,
    controls,
    timer: timerFrom(c.timer),
    newLog: raw.log.omitted ? [`(… ${raw.log.omitted} earlier log lines omitted)`, ...logLines] : logLines,
    logCursor: raw.log.cursor,
    ended,
  };
  if (spectator || controls.state === 'spectating') obs.spectator = spectator;
  if (raw.conn.disconnected) obs.disconnected = disconnectedMessage({ popup: popupOf(raw.conn) });
  return obs;
}

function popupOf(conn: RawConn): ConnectionState['popup'] {
  return conn.popup ? { text: conn.popup, selector: '.ps-popup', reconnectRef: conn.reconnectRef } : undefined;
}

function disconnectedError(conn: RawConn, what?: string): BattleActionError {
  return new BattleActionError(disconnectedMessage({ popup: popupOf(conn) }, what));
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------

async function evalInPage<T>(page: Page, args: Omit<InPageArgs, 'attr'>): Promise<T> {
  // window.__shoggoth.authorOf tells who wrote each log line (see inPage)
  await ensurePageHelpers(page).catch(() => {});
  return (await page.evaluate(inPage, { ...args, attr: REF_ATTR })) as T;
}

/**
 * Scrape a battle room from the DOM (no waiting, no hovering). Works on any page that
 * contains `#room-<roomId>` – including fixtures loaded with page.setContent().
 */
export async function scrapeBattle(
  page: Page,
  roomId: string,
  opts: { logCursor?: number; maxLogLines?: number; clientUrl?: string } = {},
): Promise<BattleObservationDetail> {
  const maxLog = opts.maxLogLines ?? (opts.logCursor === undefined ? DEFAULT_TAIL : MAX_LOG);
  const raw = await evalInPage<RawScrape | null>(page, { op: 'scrape', roomId, logCursor: opts.logCursor ?? null, maxLog });
  if (!raw) throw new BattleActionError(`Battle room "${roomId}" is not open on this page.`);
  const others = await collectElements(page, { root: `#room-${cssId(roomId)} .battle-controls`, includeTooltipAnchors: false, limit: 60 });
  return buildObservation(raw, opts.clientUrl ?? 'https://play.pokemonshowdown.com/', others);
}

function cssId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

async function readState(page: Page, roomId: string, sinceLog?: number, opts: { withLines?: boolean } = {}): Promise<RawState> {
  const st = await evalInPage<RawState | null>(page, { op: 'state', roomId, logCursor: sinceLog ?? null, withLines: !!opts.withLines });
  if (!st) throw new BattleActionError(`Battle room "${roomId}" is no longer open (it was closed or you left it). Open battles: use activeBattles().`);
  return st;
}

/** Open battle room ids, most recent first. */
/**
 * Battle rooms the server has expired ("|expire|": it destroyed the room after a long time without
 * activity). The client keeps such a room open, and closing it forfeits nothing.
 */
export async function expiredBattles(site: ShowdownSite): Promise<string[]> {
  return site.page.evaluate(() => {
    const rooms = (window as unknown as { app?: { rooms?: Record<string, { expired?: unknown } | undefined> } }).app?.rooms ?? {};
    return Object.keys(rooms).filter((id) => id.startsWith('battle-') && !!rooms[id]?.expired);
  });
}

export async function activeBattles(site: ShowdownSite): Promise<string[]> {
  const r = await evalInPage<{ ordered: string[] }>(site.page, { op: 'rooms' });
  return [...r.ordered].reverse();
}

async function resolveRoomId(site: ShowdownSite, roomId?: string): Promise<string> {
  const r = await evalInPage<{ ordered: string[]; visible: string[]; curTab: string[]; focused: string[] }>(site.page, { op: 'rooms' });
  if (roomId) {
    const id = roomId.replace(/^\/+/, '').replace(/^.*\/(battle-[^/?#]+).*$/, '$1');
    if (r.ordered.includes(id)) return id;
    throw new BattleActionError(
      `Battle room "${roomId}" is not open. Open battles: ${r.ordered.length ? r.ordered.join(', ') : 'none'}.` +
        (r.ordered.length ? '' : ' Start or accept a battle first.'),
    );
  }
  const pick = r.focused[0] ?? r.curTab[0] ?? r.visible[0] ?? r.ordered[r.ordered.length - 1];
  if (!pick) throw new BattleActionError('No battle is open. Find a battle (ladder search) or challenge/accept a challenge first.');
  return pick;
}

/** Bring the battle room to the front the human way (click its tab) if it is hidden. */
async function ensureFocused(site: ShowdownSite, roomId: string): Promise<void> {
  const page = site.page;
  const room = page.locator(`#room-${cssId(roomId)}`);
  if (await room.isVisible().catch(() => false)) return;
  const tab = page.locator(`.tabbar a.roomtab[href="/${roomId}"]`).first();
  if (await tab.count()) {
    await tab.click({ timeout: 5000 });
    await room.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  }
}

async function clickRef(site: ShowdownSite, ref: string, what: string): Promise<void> {
  const loc = site.page.locator(refSelector(ref)).first();
  // the controls re-rendered since the observation (a new request, the turn started playing): say so at
  // once (Playwright would wait for the element until its default timeout)
  if (!(await loc.count().catch(() => 0))) {
    throw new BattleActionError(
      `Could not click ${what} (${ref}): it is no longer on the page – the battle controls changed since the observation. Observe the battle again and choose from the current controls.`,
    );
  }
  // A popup overlay would swallow the click (Playwright then times out with a vague error).
  const covered = await popupCovering(site.page, loc).catch(() => undefined);
  if (covered?.reconnect) throw new BattleActionError(disconnectedMessage(await connectionState(site.page), `Did not click ${what}`));
  if (covered) {
    throw new BattleActionError(
      `Could not click ${what} (${ref}): a popup is covering the battle ("${covered.text.slice(0, 160)}"). Use the popup's buttons or close it (Escape), then observe the battle again.`,
    );
  }
  try {
    await loc.click({ timeout: 5000 });
  } catch (err) {
    throw new BattleActionError(`Could not click ${what} (${ref}): ${String((err as Error).message ?? err).split('\n')[0]}. Observe the battle again and retry.`);
  }
}

/** Move the mouse off any tooltip anchor so tooltips close. */
async function moveMouseAway(page: Page): Promise<void> {
  const vp = page.viewportSize();
  await page.mouse.move(Math.max(5, (vp?.width ?? 1280) - 5), 5).catch(() => {});
}

async function hoverForTooltip(site: ShowdownSite, target: Locator, what: string): Promise<string> {
  const page = site.page;
  if (await page.locator('#tooltipwrapper .tooltip').count()) {
    await moveMouseAway(page);
    await page.locator('#tooltipwrapper .tooltip').first().waitFor({ state: 'detached', timeout: 1000 }).catch(() => {});
  }
  try {
    await target.hover({ timeout: 4000 });
  } catch (err) {
    throw new BattleActionError(`Could not hover ${what}: ${String((err as Error).message ?? err).split('\n')[0]}`);
  }
  let text: string | null = null;
  try {
    await page.locator('#tooltipwrapper .tooltip').first().waitFor({ state: 'attached', timeout: 2000 });
    text = await evalInPage<string | null>(page, { op: 'tooltip' });
  } catch {
    text = null;
  } finally {
    await moveMouseAway(page);
    await page.locator('#tooltipwrapper .tooltip').first().waitFor({ state: 'detached', timeout: 1000 }).catch(() => {});
  }
  if (!text) throw new BattleActionError(`No tooltip appeared when hovering ${what}.`);
  return text;
}

/** Text of the tooltip currently shown (`#tooltipwrapper .tooltip`), if any. */
export async function readBattleTooltip(page: Page): Promise<string | undefined> {
  return (await evalInPage<string | null>(page, { op: 'tooltip' })) ?? undefined;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Read the battle the way a human sees it. `roomId` omitted = the focused / most recent battle. */
export async function observeBattle(site: ShowdownSite, roomId?: string, opts: ObserveBattleOptions = {}): Promise<BattleObservationDetail> {
  const id = await resolveRoomId(site, roomId);
  const obs = await scrapeBattle(site.page, id, { logCursor: opts.logCursor, maxLogLines: opts.maxLogLines, clientUrl: site.clientUrl });
  if (opts.tooltips) await attachTooltips(site, obs, !!opts.switchTooltips);
  return obs;
}

async function attachTooltips(site: ShowdownSite, obs: BattleObservation, switchesToo: boolean): Promise<void> {
  await ensureFocused(site, obs.roomId);
  const page = site.page;
  const tryHover = async (ref: string | undefined, what: string): Promise<string | undefined> => {
    if (!ref) return undefined;
    try {
      return await hoverForTooltip(site, page.locator(refSelector(ref)), what);
    } catch (err) {
      site.logger.debug(`tooltip for ${what} failed:`, String(err));
      return undefined;
    }
  };
  for (const side of [obs.you, obs.opponent]) {
    for (const p of side.active as Array<ActivePokemonDetail | null>) {
      if (p) p.details = await tryHover(p.ref, p.name);
    }
  }
  const field = obs.field as FieldDetail;
  field.details = await tryHover(field.ref, 'the field');
  if (field.details) {
    const parsed = parseFieldTooltip(field.details, [obs.you.player, obs.opponent.player]);
    if (parsed.weather && !field.weather) field.weather = parsed.weather;
    if (parsed.terrain && !field.terrain) field.terrain = parsed.terrain;
    for (const c of parsed.conditions) if (!field.conditions.includes(c)) field.conditions.push(c);
    if (parsed.sides[obs.you.player]) obs.you.sideConditions = parsed.sides[obs.you.player];
    if (parsed.sides[obs.opponent.player]) obs.opponent.sideConditions = parsed.sides[obs.opponent.player];
  }
  for (const m of obs.controls.moves) m.details = await tryHover(m.ref, `move ${m.name}`);
  if (switchesToo) for (const s of obs.controls.switches) s.details = (await tryHover(s.ref, s.name)) ?? s.details;
}

// ---------------------------------------------------------------------------
// Rendering for an LLM
// ---------------------------------------------------------------------------

function clip(s: string, n: number): string {
  const one = s.replace(/\s*\n\s*/g, ' | ');
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

function fmtActive(p: ActivePokemonDetail | null): string {
  if (!p) return '(empty / fainted)';
  const bits = [p.name];
  if (p.level !== undefined && p.level !== 100) bits.push(`L${p.level}`);
  if (p.gender) bits.push(`(${p.gender})`);
  if (p.hpPercent !== undefined) bits.push(`${p.hpPercent}%`);
  if (p.hpText) bits.push(`HP ${p.hpText}`);
  if (p.status) bits.push(p.status.toUpperCase());
  if (p.effects.length) bits.push(`[${p.effects.join(', ')}]`);
  if (p.ref) bits.push(`(hover ${p.ref})`);
  return bits.join(' ');
}

function fmtTeam(team: TeamIconView[]): string {
  const unrevealed = team.filter((t) => t.state === 'unrevealed').length;
  const shown = team
    .filter((t) => t.state !== 'unrevealed')
    .map((t) => {
      if (t.state === 'active') return `${t.name} (active${t.hpPercent !== undefined && t.hpPercent < 100 ? ` ${t.hpPercent}%` : ''}${t.status ? ` ${t.status}` : ''})`;
      if (t.state === 'fainted') return `${t.name} (fainted)`;
      const extra = [t.hpPercent !== undefined && t.hpPercent < 100 ? `${t.hpPercent}%` : '', t.status ?? ''].filter(Boolean).join(' ');
      return extra ? `${t.name} (${extra})` : t.name;
    });
  if (unrevealed) shown.push(`${unrevealed} not revealed`);
  return shown.join(', ') || '(none)';
}

/** Compact text for an LLM (< ~1.5k tokens). */
export function renderBattle(obs: BattleObservation, opts: { includeElements?: boolean; maxLogLines?: number; maxChars?: number } = {}): string {
  const L: string[] = [];
  const c = obs.controls;
  L.push(`Battle ${obs.roomId} | ${obs.format || 'unknown format'} | Turn ${obs.turn} | ${obs.title}`);
  const dc = (obs as BattleObservationDetail).disconnected;
  if (dc) L.push(`CONNECTION LOST – ${dc}`);
  const side = (label: string, s: SideView) => {
    L.push(`${label}: ${s.player || '?'}`);
    s.active.forEach((p, i) => {
      L.push(`  Active${s.active.length > 1 ? ` ${i + 1}` : ''}: ${fmtActive(p as ActivePokemonDetail | null)}`);
      const d = (p as ActivePokemonDetail | null)?.details;
      if (d) L.push(`    ${clip(d, 360)}`);
    });
    L.push(`  Team: ${fmtTeam(s.team)}`);
    if (s.sideConditions.length) L.push(`  Side conditions: ${s.sideConditions.join(', ')}`);
  };
  // a spectator has no side: name the sides by where they are shown ("Switch viewpoint" swaps them)
  const spectator = (obs as BattleObservationDetail).spectator ?? c.state === 'spectating';
  side(spectator ? 'Near side (bottom)' : 'You', obs.you);
  side(spectator ? 'Far side (top)' : 'Opponent', obs.opponent);
  const f = obs.field as FieldDetail;
  const fieldBits = [f.weather ?? 'no weather', f.terrain, ...f.conditions].filter(Boolean);
  L.push(`Field: ${fieldBits.join(', ')}${f.ref ? ` (hover ${f.ref} for details)` : ''}`);
  L.push(`Timer: ${obs.timer.on ? `ON ${obs.timer.text ?? ''}`.trim() : 'off'}`);
  if (obs.ended) {
    L.push(`RESULT: ${obs.ended.tie ? 'tie' : `${obs.ended.winner} won${spectator ? '' : obs.ended.youWon ? ' (you won)' : ' (you lost)'}`}`);
  }
  L.push(`Now: ${c.state.toUpperCase()}${c.prompt ? ` — ${c.prompt}` : ''}${c.statusText ? ` — ${c.statusText}` : ''}`);
  if (c.moves.length) {
    L.push('  Moves (chooseMove by name or number):');
    c.moves.forEach((m, i) => {
      const idx = (m as MoveButtonDetail).index ?? i + 1;
      const bits = [`    ${idx}. [${m.ref}] ${m.name}`, [m.type, m.pp].filter(Boolean).join(', ')].filter(Boolean);
      let line = bits.join(' — ');
      if (m.disabled) line += ' (DISABLED)';
      if (m.details) line += `\n       ${clip(m.details, 180)}`;
      L.push(line);
    });
  }
  if (c.gimmicks.length) L.push(`  Gimmicks: ${c.gimmicks.map((g) => `[${g.ref}] ${g.label} ${g.checked ? '[x]' : '[ ]'}`).join(', ')}`);
  if (c.targets.length) L.push(`  Targets: ${c.targets.map((t) => `[${t.ref}] ${t.label}${t.disabled ? ' (unavailable)' : ''}`).join(', ')}`);
  if (c.switches.length) {
    const label = c.state === 'team-preview' ? '  Team preview (chooseTeamPreview by name or number):' : '  Switch to (chooseSwitch by name or number):';
    L.push(label);
    c.switches.forEach((s, i) => {
      const bits = [`${i + 1}. [${s.ref}] ${s.name}`];
      if (s.hpPercent !== undefined) bits.push(`${s.hpPercent}%`);
      if (s.status) bits.push(s.status);
      if (s.active) bits.push('(active)');
      else if (s.fainted) bits.push('(fainted)');
      else if (s.disabled) bits.push(`(unavailable${s.details && !s.details.includes('\n') ? `: ${s.details}` : ''})`);
      let line = `    ${bits.join(' ')}`;
      if (s.details && s.details.includes('\n')) line += `\n       ${clip(s.details, 220)}`;
      L.push(line);
    });
  }
  const important = new Set(['undoChoice', 'clearChoice', 'openTimer', 'skipTurn', 'goToEnd', 'saveReplay', 'instantReplay', 'closeAndMainMenu', 'closeAndRematch', 'chooseFight', 'chooseShift', 'setTimer', 'resume', 'pause']);
  const others = opts.includeElements ? c.other : c.other.filter((e) => e.name && important.has(e.name));
  if (others.length) L.push(`  Other: ${others.map((e) => `[${e.ref}] ${e.name === 'openTimer' ? 'Timer' : e.label || e.name}`).join(', ')}`);
  if (opts.includeElements) {
    const anchors: string[] = [];
    for (const [who, s] of [['you', obs.you], ['foe', obs.opponent]] as const) {
      for (const t of s.team as TeamIconDetail[]) if (t.ref) anchors.push(`[${t.ref}] ${who}: ${t.name}`);
    }
    if (anchors.length) L.push(`  Hoverable team icons: ${anchors.join(', ')}`);
  }
  // The log gets whatever is left of a ~1.5k-token budget (most recent lines first).
  const maxLog = opts.maxLogLines ?? 30;
  if (obs.newLog.length) {
    let budget = Math.max(800, (opts.maxChars ?? 5800) - L.join('\n').length);
    const lines: string[] = [];
    for (let i = obs.newLog.length - 1; i >= 0 && lines.length < maxLog; i--) {
      const line = `  ${clip(obs.newLog[i], 140)}`;
      if (line.length + 1 > budget && lines.length >= 5) break;
      budget -= line.length + 1;
      lines.unshift(line);
    }
    L.push(`Log${obs.newLog.length > lines.length ? ` (last ${lines.length} of ${obs.newLog.length} new lines)` : ''}:`);
    L.push(...lines);
  }
  L.push(`(logCursor ${obs.logCursor})`);
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// Waiting
// ---------------------------------------------------------------------------

function abortError(what: string): Error {
  const e = new Error(`${what} was aborted`);
  e.name = 'AbortError';
  return e;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Log length of each room at the moment its last choice was clicked (set by confirmChoice):
 * a server rejection can arrive after confirmChoice stopped watching (server lag), and the
 * classic client does not react to "[Invalid choice]" – it keeps showing "Waiting for
 * opponent...". waitForTurn watches the log from this cursor and surfaces such late errors.
 */
const pendingChoices = new WeakMap<Page, Map<string, number>>();

function pendingChoice(page: Page, roomId: string): number | undefined {
  return pendingChoices.get(page)?.get(roomId);
}

function setPendingChoice(page: Page, roomId: string, logCursor: number | undefined): void {
  let m = pendingChoices.get(page);
  if (!m) pendingChoices.set(page, (m = new Map()));
  if (logCursor === undefined) m.delete(roomId);
  else m.set(roomId, logCursor);
}

/** How long a rejection must stand (controls still "waiting") before waitForTurn reports it. */
const LATE_REJECTION_GRACE_MS = 1000;

/**
 * After an "[Invalid choice]": click the controls' "Cancel" (the client still shows the choice as
 * made) and wait for the decision controls to come back. Returns a note for the error message.
 */
async function cancelRejectedChoice(site: ShowdownSite, id: string): Promise<string> {
  const page = site.page;
  const cancel = page.locator(`#room-${cssId(id)} .battle-controls button[name=undoChoice]`).first();
  if (!(await cancel.isVisible().catch(() => false))) return '';
  const n = (await readState(page, id)).logLength;
  await cancel.click({ timeout: 3000 }).catch(() => {});
  // the controls come back at once; the server answers the /undo ("nothing to cancel") – let it
  // arrive (when it comes later, during the next choice, readState files it under undoErrors)
  const until = Date.now() + 1000;
  while (Date.now() < until && (await readState(page, id)).logLength === n) await sleep(50);
  return ' The pending choice was cancelled so you can choose again.';
}

/**
 * Wait until it is our decision (move / switch / team preview) or the battle ended, then
 * return the observation. Never resolves while the turn is still being played back.
 */
export async function waitForTurn(
  site: ShowdownSite,
  roomId?: string,
  opts: { timeoutMs?: number; signal?: AbortSignal; logCursor?: number; tooltips?: boolean } = {},
): Promise<BattleObservationDetail> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const deadline = Date.now() + timeoutMs;
  const page = site.page;
  let animatingSince: number | undefined;
  let spectatingSince: number | undefined;
  let skipped = false;
  let candidate: { state: ControlsState; logLength: number; at: number } | undefined;
  let last: RawState | undefined;
  // Watch for a late "[Invalid choice]": from the last choice's click, else from now on.
  let errCursor = pendingChoice(page, id);
  let rejectedSince: number | undefined;
  for (;;) {
    if (opts.signal?.aborted) throw abortError('waitForTurn');
    const st = await readState(page, id, errCursor);
    // (a cursor beyond the log is from before a page reload)
    if (errCursor === undefined || errCursor > st.logLength) errCursor = st.logLength;
    last = st;
    const sync = st.sync;
    const settled = !sync || (sync.atQueueEnd && !sync.seeking);
    if (st.state === 'ended' || (st.ended && settled && st.state !== 'animating')) break;
    // Nothing reaches the server (and no turn will come) until the client reconnects.
    if (st.conn.disconnected) throw disconnectedError(st.conn, `Stopped waiting for your turn in ${id}`);
    if (st.errors.length && st.state === 'waiting') {
      // The server refused the choice after it was confirmed, and the controls still say
      // "Waiting for opponent..." – the server is waiting for a valid choice from us.
      rejectedSince ??= Date.now();
      if (Date.now() - rejectedSince >= LATE_REJECTION_GRACE_MS) {
        const err = st.errors[st.errors.length - 1];
        setPendingChoice(page, id, undefined);
        const recovered = await cancelRejectedChoice(site, id);
        throw new BattleActionError(
          `The server rejected your last choice in ${id}: ${err}.${recovered || ' Observe the battle and choose again.'} It is still your decision – the server is waiting for a valid choice.`,
        );
      }
    } else {
      rejectedSince = undefined;
      // the controls moved on (a new request / the next turn): older errors are moot
      if (st.errors.length) errCursor = st.logLength;
    }
    if (st.state === 'spectating') {
      // (briefly also seen by players at the very start of a battle, before the first request)
      spectatingSince ??= Date.now();
      if (Date.now() - spectatingSince > 5000 && settled && !sync?.isPlayer) {
        throw new BattleActionError(`You are spectating ${id}, not playing in it – there will be no decision to make. Use observeBattle to watch it, or leaveBattle to close it.`);
      }
    } else spectatingSince = undefined;
    if (DECISION_STATES.includes(st.state) && settled) {
      // Require the same decision state twice ~150 ms apart with no new log lines (guards
      // against a request that arrives just before the turn's events are rendered).
      if (candidate && candidate.state === st.state && candidate.logLength === st.logLength && Date.now() - candidate.at >= 140) break;
      if (!candidate || candidate.state !== st.state || candidate.logLength !== st.logLength) candidate = { state: st.state, logLength: st.logLength, at: Date.now() };
    } else candidate = undefined;
    if (st.state === 'animating') {
      animatingSince ??= Date.now();
      if (!sync?.focused && sync && !st.visible) await ensureFocused(site, id);
      // A human gets impatient with long animations: "Skip to end" once.
      if (!skipped && Date.now() - animatingSince > 8000) {
        skipped = true;
        await page.locator(`#room-${cssId(id)} .battle-controls button[name=goToEnd]`).first().click({ timeout: 2000 }).catch(() => {});
      }
    } else animatingSince = undefined;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new BattleActionError(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for your turn in ${id} (state: ${last.state}${last.statusText ? ` – ${last.statusText}` : ''}). ` +
          'The opponent may still be deciding; call waitForTurn again, or check the timer.',
      );
    }
    await new Promise((r) => setTimeout(r, Math.min(candidate || rejectedSince ? 150 : 200, remaining)));
  }
  // a decision (or the end) was reached: the last choice was accepted
  setPendingChoice(page, id, undefined);
  return observeBattle(site, id, { logCursor: opts.logCursor, tooltips: opts.tooltips });
}

/** Get the current observation for a decision of `kind`, waiting out a short animation. */
async function decisionObservation(site: ShowdownSite, id: string, kind: 'move' | 'switch' | 'team-preview'): Promise<BattleObservationDetail> {
  let obs = await observeBattle(site, id, { maxLogLines: 1 });
  // a click now would be swallowed by the modal popup (or never reach the server)
  if (obs.disconnected && !obs.ended) throw new BattleActionError(`Did not choose: ${obs.disconnected}`);
  const deadline = Date.now() + 8000;
  const spectateDeadline = Date.now() + 3000;
  while (
    (obs.controls.state === 'animating' || obs.controls.state === 'unknown' || (obs.controls.state === 'spectating' && Date.now() < spectateDeadline)) &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 200));
    obs = await observeBattle(site, id, { maxLogLines: 1 });
  }
  const st = obs.controls.state;
  const allowed: ControlsState[] = kind === 'switch' ? ['move', 'switch'] : [kind];
  if (allowed.includes(st)) return obs;
  const opts = (o: BattleObservation) => {
    if (o.controls.state === 'switch') return `You must switch now: chooseSwitch with one of ${listSwitches(o)}.`;
    if (o.controls.state === 'move') return `Choose a move (${o.controls.moves.map((m) => m.name).join(', ')}) or switch.`;
    if (o.controls.state === 'team-preview') return `This is team preview: use chooseTeamPreview with one of ${o.controls.switches.filter((s) => !s.disabled).map((s) => s.name).join(', ')}.`;
    return '';
  };
  switch (st) {
    case 'waiting':
      throw new BattleActionError(
        `You have already made your choice this turn (${obs.controls.statusText ?? 'waiting for opponent'}). Use waitForTurn to wait for the next decision, or undoChoice to change it.`,
      );
    case 'ended':
      throw new BattleActionError(`The battle has ended${obs.ended?.winner ? ` – ${obs.ended.winner} won` : ''}. You can saveReplay or leaveBattle.`);
    case 'spectating':
      throw new BattleActionError(`You are spectating ${id}, not playing in it.`);
    case 'animating':
    case 'unknown':
      throw new BattleActionError(`The turn is still being played out in ${id}. Call waitForTurn first, then choose.`);
    default:
      throw new BattleActionError(`Cannot ${kind === 'move' ? 'choose a move' : kind === 'switch' ? 'switch' : 'pick a lead'} right now. ${opts(obs)}`);
  }
}

function listSwitches(obs: BattleObservation): string {
  const ok = obs.controls.switches.filter((s) => !s.disabled);
  return ok.length ? ok.map((s) => `${s.name}${s.hpPercent !== undefined ? ` (${s.hpPercent}%)` : ''}`).join(', ') : '(no Pokémon can switch in)';
}

/**
 * After clicking a choice: make sure it registered client-side and watch the log for a
 * server rejection ("[Invalid choice] …" / "[Unavailable choice] …").
 */
async function confirmChoice(
  site: ShowdownSite,
  id: string,
  before: { logCursor: number; prompt?: string },
  what: string,
  confirmMs: number,
): Promise<string> {
  const page = site.page;
  const start = Date.now();
  const logBefore = before.logCursor;
  // waitForTurn keeps watching from here for a rejection that arrives after confirmMs
  setPendingChoice(page, id, logBefore);
  let st = await readState(page, id, logBefore);
  for (;;) {
    if (st.conn.disconnected) {
      // the client may switch to "Waiting for opponent..." although nothing was sent
      setPendingChoice(page, id, undefined);
      throw disconnectedError(st.conn, `Clicked ${what}, but the choice did not reach the server`);
    }
    if (st.errors.length) {
      const err = st.errors[st.errors.length - 1];
      setPendingChoice(page, id, undefined);
      const recovered = /^\[Invalid choice\]/.test(err)
        ? await cancelRejectedChoice(site, id)
        : ' The controls were refreshed with the updated options – observe the battle and choose again.';
      throw new BattleActionError(`The server rejected ${what}: ${err}.${recovered}`);
    }
    if (st.state === 'ended' || st.ended) return `${what}: registered. The battle has ended.`;
    const elapsed = Date.now() - start;
    const turnAdvanced = !!st.lastTurnHeader;
    if (elapsed >= confirmMs || turnAdvanced) break;
    await new Promise((r) => setTimeout(r, 100));
    st = await readState(page, id, logBefore);
  }
  const played = st.logLength > logBefore;
  if (st.state === 'waiting') return `${what}: registered. ${st.statusText ?? 'Waiting for opponent...'}`;
  if (DECISION_STATES.includes(st.state)) {
    if (!played && st.prompt === before.prompt) {
      setPendingChoice(page, id, undefined);
      throw new BattleActionError(`Clicked ${what} but the controls did not change – the click did not register. Observe the battle and try again.`);
    }
    return played
      ? `${what}: registered; the turn was played out${st.lastTurnHeader ? ` (now ${st.lastTurnHeader})` : ''}. Next decision: ${st.prompt ?? st.state}.`
      : `${what}: registered. Next decision for this turn: ${st.prompt ?? st.state}.`;
  }
  if (st.state === 'animating' || st.state === 'unknown') return `${what}: registered; the turn is being played out – call waitForTurn.`;
  return `${what}: registered (state now: ${st.state}).`;
}

function matchByName<T extends { name: string }>(items: T[], query: string): T | undefined {
  const q = toID(query);
  if (!q) return undefined;
  const exact = items.filter((i) => toID(i.name) === q);
  if (exact.length) return exact[0];
  // "Hidden Power Fire" vs "Hidden Power", nickname "Sparky (Pikachu)" etc.
  const prefix = items.filter((i) => toID(i.name).startsWith(q) || q.startsWith(toID(i.name)) && toID(i.name).length >= 4);
  if (prefix.length === 1) return prefix[0];
  const inner = items.filter((i) => /\(([^)]*)\)/.test(i.name) && toID(/\(([^)]*)\)/.exec(i.name)![1]) === q);
  if (inner.length === 1) return inner[0];
  return undefined;
}

export interface ChooseOptions {
  /** How long to watch the log for a server rejection after clicking (default 700 ms). */
  confirmMs?: number;
}

/**
 * Click a move button (by name, case/space-insensitive, or 1-based number). Optionally tick a
 * gimmick checkbox first; in doubles pick the target (number: N = foe slot N, -N = ally slot N;
 * "foe"/"ally" [slot]; or a Pokémon name – without one, the lowest-slot selectable foe).
 * Returns the client's confirmation text.
 */
export async function chooseMove(
  site: ShowdownSite,
  roomId: string | undefined,
  move: string | number,
  opts: { gimmick?: 'terastallize' | 'mega' | 'dynamax' | 'zmove' | 'ultraburst'; target?: string | number } & ChooseOptions = {},
): Promise<string> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  let obs = await decisionObservation(site, id, 'move');
  if (obs.controls.state !== 'move') {
    throw new BattleActionError(`You can't use a move now – ${obs.controls.prompt ?? 'a switch is required'}. Choose a switch-in with chooseSwitch: ${listSwitches(obs)}.`);
  }
  if (obs.controls.targets.length && !obs.controls.moves.length) {
    // left in target selection by an earlier call: go back to the move menu
    const back = obs.controls.other.find((e) => e.name === 'clearChoice');
    if (back) await clickRef(site, back.ref, 'Back');
    obs = await observeBattle(site, id, { maxLogLines: 1 });
  }
  const logBefore = obs.logCursor;
  const promptBefore = obs.controls.prompt;
  const describeMoves = (o: BattleObservation) =>
    o.controls.moves.map((m) => `${(m as MoveButtonDetail).index}. ${m.name}${m.disabled ? ' (disabled)' : ''}`).join(', ');
  const find = (o: BattleObservation): MoveButtonDetail | undefined => {
    const moves = o.controls.moves as MoveButtonDetail[];
    if (typeof move === 'number' || /^\d+$/.test(String(move).trim())) {
      const n = Number(move);
      return moves.find((m) => m.index === n) ?? (moves.length === 1 && n === 1 ? moves[0] : undefined);
    }
    return matchByName(moves, String(move));
  };
  let pick = find(obs);
  const wantKind = opts.gimmick;
  const notes: string[] = [];
  // gimmick checkboxes
  for (const g of obs.controls.gimmicks) {
    if (g.checked && g.kind !== wantKind) {
      await clickRef(site, g.ref, `${g.label} checkbox`);
      notes.push(`unticked ${g.label}`);
    }
  }
  if (wantKind) {
    const g = obs.controls.gimmicks.find((x) => x.kind === wantKind);
    if (!g) {
      throw new BattleActionError(
        `${wantKind} is not available this turn. Available gimmicks: ${obs.controls.gimmicks.map((x) => x.label).join(', ') || 'none'}. Choose the move without a gimmick.`,
      );
    }
    if (!pick && wantKind !== 'zmove' && wantKind !== 'dynamax') {
      throw new BattleActionError(`No move "${move}". Available moves: ${describeMoves(obs)}.`);
    }
    if (pick?.disabled) throw new BattleActionError(`${pick.name} can't be used right now (disabled / out of PP). Usable moves: ${obs.controls.moves.filter((m) => !m.disabled).map((m) => m.name).join(', ') || 'none (Struggle)'}.`);
    const baseIndex = pick?.index;
    if (!g.checked) await clickRef(site, g.ref, `${g.label} checkbox`);
    if (wantKind === 'zmove' || wantKind === 'dynamax') {
      obs = await observeBattle(site, id, { maxLogLines: 1 });
      const special = obs.controls.moves as MoveButtonDetail[];
      pick = (baseIndex ? special.find((m) => m.index === baseIndex) : undefined) ?? find(obs);
      if (!pick) {
        throw new BattleActionError(`No ${wantKind === 'zmove' ? 'Z-' : 'Max '}move for "${move}". Available: ${describeMoves(obs)}.`);
      }
    }
  }
  if (!pick) throw new BattleActionError(`No move "${move}" for ${obs.controls.prompt?.replace(/^What will (.*) do\?.*$/, '$1') ?? 'your Pokémon'}. Available moves: ${describeMoves(obs)}.`);
  if (pick.disabled) {
    throw new BattleActionError(
      `${pick.name} can't be used right now (disabled, out of PP or locked out). Usable moves: ${obs.controls.moves.filter((m) => !m.disabled).map((m) => m.name).join(', ') || 'none'}; or switch: ${listSwitches(obs)}.`,
    );
  }
  const moveName = pick.name;
  const actor = obs.controls.prompt?.match(/What will (.*?) do\?/)?.[1];
  await clickRef(site, pick.ref, `move ${moveName}`);
  // doubles: target selection
  let after = await observeBattle(site, id, { maxLogLines: 1 });
  let targetNote = '';
  if (after.controls.state === 'move' && after.controls.targets.length && !after.controls.moves.length) {
    const targets = after.controls.targets.filter((t) => !t.disabled) as TargetButtonView[];
    let t: TargetButtonView | undefined;
    if (opts.target !== undefined && opts.target !== '') {
      const q = String(opts.target).trim();
      if (/^-?\d+$/.test(q)) t = targets.find((x) => x.value === q);
      if (!t) {
        const m = /^(foe|opponent|enemy|ally|partner|my|your)\s*(?:slot\s*)?(\d)?$/i.exec(q);
        if (m) {
          const sideWanted = /^(ally|partner|my|your)$/i.test(m[1]) ? 'ally' : 'foe';
          t = targets
            .filter((x) => x.side === sideWanted && (!m[2] || x.slot === Number(m[2])))
            .sort((x, y) => (x.slot ?? 99) - (y.slot ?? 99))[0];
        }
      }
      t ??= matchByName(targets.map((x) => ({ ...x, name: x.name ?? '' })), q) as TargetButtonView | undefined;
      if (!t) {
        const back = after.controls.other.find((e) => e.name === 'clearChoice');
        if (back) await clickRef(site, back.ref, 'Back');
        throw new BattleActionError(
          `No valid target "${opts.target}" for ${moveName}. Valid targets: ${targets.map((x) => `${x.label} (target: ${x.value})`).join(', ') || 'none'}. ` +
            'This turn\'s choices were reset (Back) – choose again.',
        );
      }
    } else {
      // the client lists the far side from slot N down to 1: default to the lowest-slot foe
      t = targets.filter((x) => x.side === 'foe').sort((x, y) => (x.slot ?? 99) - (y.slot ?? 99))[0] ?? targets[0];
      if (t) targetNote = ` (no target given – picked ${t.label})`;
    }
    if (!t) throw new BattleActionError(`${moveName} needs a target but none is selectable.`);
    await clickRef(site, t.ref, `target ${t.label}`);
    targetNote = targetNote || ` at ${t.name || t.label}`;
    after = await observeBattle(site, id, { maxLogLines: 1 });
  } else if (opts.target !== undefined && opts.target !== '') {
    targetNote = ` (target "${opts.target}" ignored: ${moveName} does not ask for one)`;
  }
  const what = `${actor ? `${actor}: ` : ''}${moveName}${wantKind ? ` with ${wantKind}` : ''}${targetNote}${notes.length ? ` (${notes.join(', ')})` : ''}`;
  return confirmChoice(site, id, { logCursor: logBefore, prompt: promptBefore }, what, opts.confirmMs ?? 700);
}

/** Click a switch button (by name or 1-based position in the switch menu). */
export async function chooseSwitch(site: ShowdownSite, roomId: string | undefined, pokemon: string | number, opts: ChooseOptions = {}): Promise<string> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  const obs = await decisionObservation(site, id, 'switch');
  const switches = obs.controls.switches;
  const available = listSwitches(obs);
  let pick: SwitchButtonView | undefined;
  if (typeof pokemon === 'number' || /^\d+$/.test(String(pokemon).trim())) {
    const n = Number(pokemon);
    pick = switches[n - 1];
    if (!pick) throw new BattleActionError(`There is no switch option #${n} (1–${switches.length}). Available switch-ins: ${available}.`);
  } else {
    pick = matchByName(switches, String(pokemon));
    if (!pick) {
      throw new BattleActionError(`No Pokémon named "${pokemon}" in your team. Your team: ${switches.map((s) => s.name).join(', ')}. Available switch-ins: ${available}.`);
    }
  }
  if (pick.active) throw new BattleActionError(`${pick.name} is already in battle – you can't switch to it. Available switch-ins: ${available}.`);
  if (pick.fainted) throw new BattleActionError(`${pick.name} has fainted and can't battle. Available switch-ins: ${available}.`);
  if (pick.disabled) {
    const trapped = switches.every((s) => s.disabled);
    throw new BattleActionError(
      trapped
        ? `You can't switch right now (${pick.details === 'trapped' ? 'your Pokémon is trapped' : pick.details ?? 'switching is unavailable'}). Choose a move instead: ${obs.controls.moves.filter((m) => !m.disabled).map((m) => m.name).join(', ')}.`
        : `${pick.name} can't be selected (${pick.details ?? 'already selected'}). Available switch-ins: ${available}.`,
    );
  }
  const loc = site.page.locator(refSelector(pick.ref)).first();
  if (!(await loc.isVisible().catch(() => false))) {
    // small layouts show either the move or the switch menu: click "Switch"
    await site.page.locator(`#room-${cssId(id)} .battle-controls button[name=selectSwitch]`).first().click({ timeout: 2000 }).catch(() => {});
  }
  const name = pick.name;
  await clickRef(site, pick.ref, `switch to ${name}`);
  let note = '';
  const after = await observeBattle(site, id, { maxLogLines: 1 });
  const slotTargets = (after.controls.targets as TargetButtonView[]).filter((t) => !t.disabled && t.label.endsWith('(switch out)'));
  if (slotTargets.length) {
    await clickRef(site, slotTargets[0].ref, `slot ${slotTargets[0].name}`);
    note = ` (replacing ${slotTargets[0].name})`;
  }
  return confirmChoice(site, id, { logCursor: obs.logCursor, prompt: obs.controls.prompt }, `Switch to ${name}${note}`, opts.confirmMs ?? 700);
}

/**
 * Team preview: click the lead (name or 1-based number in the shown order). Formats that pick
 * more than one Pokémon (doubles leads, "bring 6 pick 3/4") take the rest from `opts.order`,
 * otherwise the remaining slots are filled in the shown order.
 */
export async function chooseTeamPreview(
  site: ShowdownSite,
  roomId: string | undefined,
  lead: string | number,
  opts: { order?: Array<string | number> } & ChooseOptions = {},
): Promise<string> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  let obs = await decisionObservation(site, id, 'team-preview');
  const before = { logCursor: obs.logCursor, prompt: obs.controls.prompt };
  const initial = obs.controls.switches.map((s) => s.name);
  const picks = [lead, ...(opts.order ?? [])];
  const chosen: string[] = [];
  const resolveName = (p: string | number): string => {
    if (typeof p === 'number' || /^\d+$/.test(String(p).trim())) {
      const n = Number(p);
      const nm = initial[n - 1];
      if (!nm) throw new BattleActionError(`There is no team member #${n} (1–${initial.length}). Your team: ${initial.join(', ')}.`);
      return nm;
    }
    const m = matchByName(initial.map((name) => ({ name })), String(p));
    if (!m) throw new BattleActionError(`No team member "${p}". Your team: ${initial.join(', ')}.`);
    return m.name;
  };
  let autoFilled = false;
  for (let i = 0; ; i++) {
    if (obs.controls.state !== 'team-preview') break;
    const enabled = obs.controls.switches.filter((s) => !s.disabled);
    if (!enabled.length) break;
    let btn: SwitchButtonView | undefined;
    if (i < picks.length) {
      const nm = resolveName(picks[i]);
      btn = enabled.find((s) => s.name === nm);
      if (!btn) throw new BattleActionError(`${nm} was already picked. Still available: ${enabled.map((s) => s.name).join(', ')}.`);
    } else {
      btn = enabled[0];
      autoFilled = true;
    }
    await clickRef(site, btn.ref, `team preview ${btn.name}`);
    chosen.push(btn.name);
    obs = await observeBattle(site, id, { maxLogLines: 1 });
    if (i > 30) break;
  }
  const what = `Team preview: ${chosen.join(', ')}${autoFilled ? ' (remaining slots filled in the shown order)' : ''}`;
  return confirmChoice(site, id, before, what, opts.confirmMs ?? 700);
}

/** Cancel the choice made this turn ("Cancel"), or step back in a multi-part choice ("Back"). */
export async function undoChoice(site: ShowdownSite, roomId?: string): Promise<void> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  const obs = await observeBattle(site, id, { maxLogLines: 1 });
  if (obs.disconnected) throw new BattleActionError(`Did not undo: ${obs.disconnected}`);
  const cancel = obs.controls.other.find((e) => e.name === 'undoChoice') ?? obs.controls.other.find((e) => e.name === 'clearChoice');
  if (!cancel) {
    throw new BattleActionError(
      obs.controls.state === 'waiting'
        ? 'This choice can no longer be cancelled (no Cancel button – the choice is final or the turn has started).'
        : `There is no pending choice to undo (state: ${obs.controls.state}).`,
    );
  }
  const before = obs.logCursor;
  await clickRef(site, cancel.ref, cancel.label || 'Cancel');
  setPendingChoice(site.page, id, undefined); // nothing chosen any more (a "too late" is reported below)
  const deadline = Date.now() + 3000;
  for (;;) {
    const st = await readState(site.page, id, before);
    const tooLate = [...st.undoErrors, ...st.errors].find((e) => /too late/i.test(e));
    if (tooLate) throw new BattleActionError(`Could not cancel: ${tooLate}`);
    if (DECISION_STATES.includes(st.state) && Date.now() - (deadline - 3000) > 300) return;
    if (Date.now() > deadline) {
      if (DECISION_STATES.includes(st.state)) return;
      throw new BattleActionError(`Clicked ${cancel.label || 'Cancel'} but the controls did not return to a decision (state: ${st.state}).`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ---------------------------------------------------------------------------
// Inspect (hover tooltips)
// ---------------------------------------------------------------------------

/**
 * Hover something and return its tooltip text: "my active" (or "my active 2"), "opponent
 * active" ("foe 2"), "field", a move name (while choosing a move), one of your Pokémon,
 * or an opponent's revealed Pokémon ("opponent Garchomp").
 */
export async function inspect(site: ShowdownSite, roomId: string | undefined, target: string): Promise<string> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  const obs = await observeBattle(site, id, { maxLogLines: 1 });
  if (obs.disconnected) throw new BattleActionError(`Did not inspect (the popup covers the battle): ${obs.disconnected}`);
  const page = site.page;
  const t = target.trim();
  const lower = t.toLowerCase();
  const byRef = (ref: string) => page.locator(refSelector(ref)).first();
  const active = (s: SideView, n: number): ActivePokemonDetail | null => (s.active[n] as ActivePokemonDetail | null) ?? null;

  if (/^e\d+$/.test(t)) return hoverForTooltip(site, byRef(t), t);
  let m = /^(?:my|your|own)?\s*(?:active|self|me|pokemon|pokémon)\s*(\d)?$/i.exec(lower);
  if (m && !/^(?:pokemon|pokémon)$/i.test(lower)) {
    const p = active(obs.you, m[1] ? Number(m[1]) - 1 : 0);
    if (!p?.ref) throw new BattleActionError(`You have no active Pokémon${m[1] ? ` in slot ${m[1]}` : ''} right now.`);
    return hoverForTooltip(site, byRef(p.ref), `your ${p.name}`);
  }
  m = /^(?:opponent|opponent's|foe|enemy|opposing|their)\s*(?:active)?\s*(\d)?$/i.exec(lower);
  if (m) {
    const p = active(obs.opponent, m[1] ? Number(m[1]) - 1 : 0);
    if (!p?.ref) throw new BattleActionError(`The opponent has no active Pokémon${m[1] ? ` in slot ${m[1]}` : ''} right now.`);
    return hoverForTooltip(site, byRef(p.ref), `the opposing ${p.name}`);
  }
  if (/^(field|weather|terrain|conditions|hazards|side conditions|turn)$/i.test(lower)) {
    const ref = (obs.field as FieldDetail).ref;
    if (!ref) throw new BattleActionError('The field box ("Turn N") is not shown yet.');
    return hoverForTooltip(site, byRef(ref), 'the field');
  }
  const foePrefix = /^(?:opponent|opponent's|foe|enemy|opposing|their)\s+(.+)$/i.exec(t);
  const query = foePrefix ? foePrefix[1] : t.replace(/^(?:my|your)\s+/i, '');
  const candidates: Array<{ name: string; ref?: string; what: string; side: 'you' | 'foe' }> = [];
  if (!foePrefix) {
    for (const p of obs.you.active as Array<ActivePokemonDetail | null>) if (p?.ref) candidates.push({ name: p.name, ref: p.ref, what: `your ${p.name}`, side: 'you' });
    for (const mv of obs.controls.moves) candidates.push({ name: mv.name, ref: mv.ref, what: `move ${mv.name}`, side: 'you' });
    for (const s of obs.controls.switches) candidates.push({ name: s.name, ref: s.ref, what: s.name, side: 'you' });
    for (const ic of obs.you.team as TeamIconDetail[]) if (ic.ref) candidates.push({ name: ic.name, ref: ic.ref, what: ic.name, side: 'you' });
  }
  for (const p of obs.opponent.active as Array<ActivePokemonDetail | null>) if (p?.ref) candidates.push({ name: p.name, ref: p.ref, what: `the opposing ${p.name}`, side: 'foe' });
  for (const ic of obs.opponent.team as TeamIconDetail[]) if (ic.ref) candidates.push({ name: ic.name, ref: ic.ref, what: `the opposing ${ic.name}`, side: 'foe' });
  const hit = matchByName(candidates.filter((c) => c.ref), query);
  if (hit?.ref) return hoverForTooltip(site, byRef(hit.ref), hit.what);
  const names = [
    'my active', 'opponent active', 'field',
    ...obs.controls.moves.map((x) => x.name),
    ...new Set([...obs.controls.switches.map((x) => x.name), ...(obs.you.team as TeamIconDetail[]).filter((x) => x.ref).map((x) => x.name)]),
    ...(obs.opponent.team as TeamIconDetail[]).filter((x) => x.ref).map((x) => `opponent ${x.name}`),
  ];
  const moveHint = obs.controls.state !== 'move' ? ' (move tooltips are only shown while you are choosing a move – try "my active" to see your moves and PP)' : '';
  throw new BattleActionError(`Nothing named "${target}" to inspect${moveHint}. You can inspect: ${names.join(', ')}.`);
}

// ---------------------------------------------------------------------------
// Timer, forfeit, replay, leaving
// ---------------------------------------------------------------------------

async function battleChatBox(site: ShowdownSite, id: string): Promise<Locator> {
  const page = site.page;
  const box = page.locator(`#room-${cssId(id)} .battle-log-add textarea.textbox:not([aria-hidden=true])`).first();
  if (!(await box.isVisible().catch(() => false))) {
    await page.locator(`#room-${cssId(id)} button[name=showChat]`).first().click({ timeout: 2000 }).catch(() => {});
  }
  if (!(await box.isVisible().catch(() => false))) {
    throw new BattleActionError(`The battle chat box of ${id} is not available (you may need to log in / choose a name first).`);
  }
  return box;
}

async function typeInBattleChat(site: ShowdownSite, id: string, text: string): Promise<void> {
  const box = await battleChatBox(site, id);
  await box.click({ timeout: 3000 });
  await box.fill(text);
  await box.press('Enter');
}

/** Turn the battle timer on/off with the Timer button and its popup. */
export async function setTimer(site: ShowdownSite, roomId: string | undefined, on: boolean): Promise<void> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  const page = site.page;
  const obs = await observeBattle(site, id, { maxLogLines: 1 });
  if (obs.timer.on === on) return;
  if (obs.disconnected) throw new BattleActionError(`Did not change the timer: ${obs.disconnected}`);
  const btn = page.locator(`#room-${cssId(id)} .battle-controls button[name=openTimer]`).first();
  if (!(await btn.isVisible().catch(() => false))) {
    throw new BattleActionError(
      obs.controls.state === 'ended' ? 'The battle has ended – there is no timer any more.' : `There is no Timer button right now (state: ${obs.controls.state}; only players have one).`,
    );
  }
  await btn.click({ timeout: 5000 });
  const want = page.locator(`${POPUP} button[name=${on ? 'timerOn' : 'timerOff'}]`).first();
  const other = page.locator(`${POPUP} button[name=${on ? 'timerOff' : 'timerOn'}]`).first();
  try {
    await want.or(other).first().waitFor({ state: 'visible', timeout: 5000 });
  } catch {
    throw new BattleActionError('Clicked Timer but its popup did not appear. Try again.');
  }
  if (!(await want.isVisible().catch(() => false))) {
    await page.keyboard.press('Escape').catch(() => {});
    return; // already in the requested state
  }
  await want.click({ timeout: 5000 });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const o = await observeBattle(site, id, { maxLogLines: 1 });
    if (o.timer.on === on) return;
    // only the server's lines count: anyone can type "timer" into the chat
    const st = await readState(page, id, obs.logCursor, { withLines: true });
    if (st.serverLines.some((l) => (on ? /timer is ON/i : /timer is now OFF/i).test(l))) return;
    const refusal = st.serverLines.find((l) => /timer/i.test(l));
    if (refusal && !/timer is (ON|now OFF)/i.test(refusal)) throw new BattleActionError(`The server refused: ${refusal}`);
    if (st.conn.disconnected) throw disconnectedError(st.conn, 'Clicked the timer button, but nothing reached the server');
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new BattleActionError(`Clicked "${on ? 'Start' : 'Stop'} timer" but the timer did not change. Observe the battle and retry.`);
}

/** Forfeit by typing /forfeit in the battle chat (confirming a popup if one appears). */
export async function forfeit(site: ShowdownSite, roomId?: string): Promise<void> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  const page = site.page;
  const obs = await observeBattle(site, id, { maxLogLines: 10 });
  if (obs.ended) throw new BattleActionError(`The battle is already over${obs.ended.winner ? ` (${obs.ended.winner} won)` : ''}.`);
  if (obs.controls.state === 'spectating') throw new BattleActionError(`You are only spectating ${id}; there is nothing to forfeit. Use leaveBattle.`);
  if (obs.disconnected) throw new BattleActionError(`Did not forfeit: ${obs.disconnected}`);
  await typeInBattleChat(site, id, '/forfeit');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const confirmBtn = page.locator(`${POPUP} button[type=submit], ${POPUP} button[name=forfeit]`).filter({ hasText: /forfeit/i }).first();
    if (await confirmBtn.isVisible().catch(() => false)) await confirmBtn.click({ timeout: 2000 }).catch(() => {});
    const roomGone = !(await page.locator(`#room-${cssId(id)}`).count());
    if (roomGone) return;
    // the result and the refusals come from the server's lines only, never from chat
    const st = await readState(page, id, obs.logCursor, { withLines: true });
    if (st.ended) return;
    const err = st.serverLines.find((l) => /can't be forfeited|doesn't have an active game|not a player|You can't forfeit/i.test(l));
    if (err) throw new BattleActionError(`Forfeit refused: ${err}`);
    if (st.conn.disconnected) throw disconnectedError(st.conn, 'Typed /forfeit, but it did not reach the server');
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new BattleActionError('Typed /forfeit but the battle did not end within 15s. Observe the battle and retry.');
}

/**
 * The best-of series a battle belongs to (its "game-bestofN-…" room id), read from the server's
 * `|uhtml|bestof|` header line in the battle's protocol, or undefined.
 */
async function bestOfSeriesOf(site: ShowdownSite, roomId: string): Promise<string | undefined> {
  return site.page
    .evaluate((id) => {
      const app = (window as unknown as { app?: { rooms?: Record<string, { battle?: { stepQueue?: unknown } }> } }).app;
      const q = app?.rooms?.[id]?.battle?.stepQueue;
      if (!Array.isArray(q)) return undefined;
      for (const l of q) {
        const m = /^\|uhtml\|bestof\|.*?href="\/(game-bestof\d+-[a-z0-9-]+)"/.exec(String(l ?? ''));
        if (m) return m[1];
      }
      return undefined;
    }, roomId)
    .catch(() => undefined);
}

/**
 * Forfeit a battle the harness must not play (e.g. one in a format the operator does not allow) and
 * close its room. A best-of series ("game-bestofN-…", or a game of one) is forfeited as a whole with
 * /forfeit in the series' room, which also ends its game in progress; the series' rooms are closed.
 */
export async function forfeitAndLeave(site: ShowdownSite, roomId: string): Promise<void> {
  const single = roomId.startsWith('battle-');
  const series = single ? await bestOfSeriesOf(site, roomId) : roomId;
  if (series && (await site.page.locator(`#room-${cssId(series)}`).count())) await sendChat(site, series, '/forfeit');
  const games = single ? [roomId] : [];
  if (series) {
    for (const id of await activeBattles(site).catch(() => [] as string[])) if (!games.includes(id) && (await bestOfSeriesOf(site, id)) === series) games.push(id);
  }
  for (const id of games) {
    const obs = await observeBattle(site, id, { maxLogLines: 1 }).catch(() => undefined);
    if (!obs?.ended) {
      try {
        await forfeit(site, id);
      } catch (err) {
        // a game of a series: the series' forfeit ends it (maybe not shown yet); a single battle must be forfeited here
        if (!series && !(err instanceof BattleActionError && /already over/.test(err.message))) throw err;
      }
    }
    await leaveBattle(site, id).catch(() => {});
  }
  if (series) await closeRoom(site, series).catch(() => {});
}

/**
 * The custom rules of a battle – the "N custom rules: …" box the simulator adds when the battle starts
 * in a format with "@@@" rules (e.g. "Best of = 3", "Item Clause = 1") – or undefined when it has none.
 * Read from the battle's protocol lines as the client received them (its battle step queue, where
 * users cannot write `|raw|` lines): waits until the battle has started (its `|tier|` line, which the
 * simulator sends together with that box), and throws a BattleActionError when that cannot be read
 * within `timeoutMs` (default 15 s).
 */
export async function battleCustomRules(site: ShowdownSite, roomId: string, opts: { timeoutMs?: number } = {}): Promise<string | undefined> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await site.page.evaluate((id) => {
      const app = (window as unknown as { app?: { rooms?: Record<string, { battle?: { stepQueue?: unknown } }> } }).app;
      const q = app?.rooms?.[id]?.battle?.stepQueue;
      if (!Array.isArray(q)) return { state: 'unreadable' as const, text: '' };
      const lines = q.map((l) => String(l ?? ''));
      if (!lines.some((l) => l.startsWith('|tier|'))) return { state: 'waiting' as const, text: '' };
      const box = lines.find((l) => /^\|raw\|<div class="infobox"><details class="readmore"[^>]*><summary><strong>\d+ custom rules?:<\/strong><\/summary>/.test(l));
      if (!box) return { state: 'none' as const, text: '' };
      let text = box.slice('|raw|'.length);
      try {
        text = new DOMParser().parseFromString(text, 'text/html').body.textContent ?? text;
      } catch {
        /* keep the source */
      }
      return { state: 'rules' as const, text: text.replace(/\s+/g, ' ').trim() };
    }, roomId);
    if (r.state === 'none') return undefined;
    if (r.state === 'rules') return r.text.replace(/^\d+ custom rules?:\s*/, '') || 'custom rules';
    if (Date.now() > deadline) {
      throw new BattleActionError(
        r.state === 'unreadable' ? `Could not read the battle ${roomId} (is its room open?).` : `The battle ${roomId} did not start within ${Math.round(timeoutMs / 1000)}s.`,
      );
    }
    await new Promise((res) => setTimeout(res, 250));
  }
}

/**
 * After the battle: click "Upload and share replay" and return the replay URL from the
 * confirmation popup. Returns undefined when the upload is refused (e.g. on a local server).
 */
export async function saveReplay(site: ShowdownSite, roomId?: string, opts: { timeoutMs?: number } = {}): Promise<string | undefined> {
  const id = await resolveRoomId(site, roomId);
  await ensureFocused(site, id);
  const page = site.page;
  const obs = await observeBattle(site, id, { maxLogLines: 1 });
  if (obs.disconnected) throw new BattleActionError(`Did not upload the replay: ${obs.disconnected}`);
  const popupsBefore = await page.locator(POPUP).count();
  const btn = page.locator(`#room-${cssId(id)} .battle-controls button[name=saveReplay]`).first();
  if (await btn.isVisible().catch(() => false)) await btn.click({ timeout: 5000 });
  else if (obs.ended || obs.controls.state === 'ended') await typeInBattleChat(site, id, '/savereplay');
  else throw new BattleActionError('Replays can only be uploaded after the battle has ended.');
  // Current servers answer with a popup "Your replay has been uploaded! It's available at: <a href=…>";
  // older ones make the client upload it and show the same text with `a.replay-link`.
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    const link = page.locator(`${POPUP} a.replay-link, ${POPUP} a[href*="replay"]`).first();
    if (await link.isVisible().catch(() => false)) {
      const href = (await link.getAttribute('href')) ?? (await link.textContent()) ?? undefined;
      await closeTopPopup(site);
      return href ? new URL(href.trim(), 'https://replay.pokemonshowdown.com/').href : undefined;
    }
    const conn = await connectionState(page);
    if (conn.disconnected) throw new BattleActionError(disconnectedMessage(conn, 'The replay upload did not finish'));
    const popups = page.locator(POPUP);
    if ((await popups.count()) > popupsBefore) {
      const text = ((await popups.last().textContent()) ?? '').replace(/\s+/g, ' ').trim();
      if (text && !/has been uploaded/i.test(text)) {
        site.logger.warn('Replay upload refused:', text);
        await closeTopPopup(site);
        return undefined;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  site.logger.warn('No replay confirmation appeared');
  return undefined;
}

async function closeTopPopup(site: ShowdownSite): Promise<void> {
  const page = site.page;
  // never "Work offline" / Escape the client's disconnected popup: it is the only way back (and while
  // the client is disconnected, closing another popup makes the client show that one in its place)
  if ((await connectionState(page).catch(() => undefined))?.disconnected) return;
  const close = page.locator(`${POPUP} button[name=close]`).last();
  if (await close.isVisible().catch(() => false)) await close.click({ timeout: 2000 }).catch(() => {});
  else await page.keyboard.press('Escape').catch(() => {});
}

/**
 * Close the battle room (its tab's close button, or "Main menu" after the battle). If the
 * battle is still running the client asks to forfeit: pass `forfeit: true` to accept,
 * otherwise this throws and leaves the battle open.
 */
export async function leaveBattle(site: ShowdownSite, roomId?: string, opts: { forfeit?: boolean } = {}): Promise<void> {
  const id = await resolveRoomId(site, roomId);
  const page = site.page;
  const roomLoc = page.locator(`#room-${cssId(id)}`);
  const obs = await observeBattle(site, id, { maxLogLines: 1 });
  // the modal popup blocks the buttons, and a forfeit prompt would replace (= destroy) it
  if (obs.disconnected) throw new BattleActionError(`Did not leave the battle: ${obs.disconnected}`);
  const mainMenu = page.locator(`#room-${cssId(id)} .battle-controls button[name=closeAndMainMenu]`).first();
  if (obs.controls.state === 'ended' && (await mainMenu.isVisible().catch(() => false))) {
    await mainMenu.click({ timeout: 5000 });
  } else {
    const tab = page.locator(`.tabbar a.roomtab[href="/${id}"]`).first();
    const close = page.locator(`.tabbar button[name=closeRoom][value="${id}"]`).first();
    if (!(await close.count())) throw new BattleActionError(`Could not find the close button of the ${id} tab.`);
    await tab.hover({ timeout: 3000 }).catch(() => {});
    await close.click({ timeout: 5000, force: !(await close.isVisible().catch(() => false)) });
    const forfeitPopup = page.locator(POPUP).filter({ hasText: /Forfeiting makes you lose/i }).first();
    try {
      await forfeitPopup.waitFor({ state: 'visible', timeout: 1500 });
      if (!opts.forfeit) {
        await page.locator(`${POPUP} button[name=close]`).last().click({ timeout: 2000 }).catch(() => page.keyboard.press('Escape'));
        throw new BattleActionError('The battle is still in progress – leaving would forfeit it. Call forfeit first, or leaveBattle with forfeit: true.');
      }
      await forfeitPopup.locator('button[type=submit]').first().click({ timeout: 3000 });
    } catch (err) {
      if (err instanceof BattleActionError) throw err;
      // no popup: the room just closed
    }
  }
  try {
    await roomLoc.waitFor({ state: 'detached', timeout: 8000 });
  } catch {
    throw new BattleActionError(`Tried to close ${id} but the room is still open.`);
  }
}
