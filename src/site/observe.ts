/**
 * observeSite(): what a human sees on the Showdown client right now – who they
 * are, which rooms/tabs are open, popups, challenges, the ladder search state,
 * a compact text rendering of the focused room, and the interactive elements
 * (with refs for actions.ts).
 */
import type { ChallengeObservation, InteractiveElement, PopupObservation, RoomTab, ServerOverride, SiteObservation } from '../types.js';
import { collectElements, formatElements } from './refs.js';
import type { ShowdownSite } from './site.js';
import { disconnectedMessage, ensurePageHelpers, type ConnectionState, type PageHelpers } from './actions.js';

/** A challenge as shown in a PM window, with its state and buttons. */
export interface ChallengeInfo extends ChallengeObservation {
  /**
   * received: someone challenges us (Accept/Reject) · accepted: we clicked Accept, waiting for the battle ·
   * draft: our challenge form is filled in but not sent (Challenge/Cancel) · sent: waiting for them (Cancel) ·
   * cancelled: they withdrew their challenge (OK)
   */
  state: 'received' | 'accepted' | 'draft' | 'sent' | 'cancelled';
  /** Format id behind the shown name, e.g. gen9randombattle. */
  formatId?: string;
  /** The form's first line, e.g. "Bob wants to battle!" / "Waiting for Bob...". */
  message: string;
  /** Draft only: the "Challenge" (send) button and the format picker. */
  makeRef?: string;
  formatRef?: string;
  /** "OK" button that dismisses a cancelled challenge. */
  dismissRef?: string;
}

export interface PopupInfo extends PopupObservation {
  /** CSS selector addressing this popup (stable until it closes). */
  selector: string;
  /** Text of an error paragraph (p.error) in the popup, e.g. "Wrong password.". */
  error?: string;
  /** Names of the inputs in the popup (username, password, data, search...). */
  inputs: string[];
  /** False for popups that were already open at the last markPopups() (actions.ts). */
  isNew: boolean;
}

export interface SearchState {
  searching: boolean;
  formats: string[];
  /** Text of the big main-menu button, e.g. "Battle! Find a random opponent", "Searching...". */
  status?: string;
  /** Format currently selected on the main menu (shown name and id). */
  selectedFormat?: { name: string; id: string };
}

export interface SiteObservationEx extends SiteObservation {
  /** Room shown next to the current one (e.g. the Lobby next to Home on wide screens). */
  sideRoomId?: string;
  challenges: ChallengeInfo[];
  popups: PopupInfo[];
  search: SearchState;
  /** Set when the client lost its connection: its "You have been disconnected" popup, if shown. */
  disconnected?: ConnectionState;
  /** Set when the client plays on a test server instead of the official one (the site's serverOverride). */
  server?: Pick<ServerOverride, 'host' | 'port'>;
}

/** One block of visibleText (popup, current room, side room). */
export interface TextSection {
  title: string;
  lines: string[];
  /** Log-like: drop the oldest lines first when over budget. */
  tail?: boolean;
  /** Max characters for the body. */
  budget: number;
}

interface RawState {
  url: string;
  connected: boolean;
  user: { name: string; named: boolean };
  rooms: RoomTab[];
  currentRoomId: string;
  sideRoomId?: string;
  popups: Array<{ selector: string; text: string; error?: string; inputs: string[]; isNew: boolean }>;
  challenges: ChallengeInfo[];
  search: SearchState;
  sections: TextSection[];
  conn: ConnectionState;
}

/** Everything observeSite() reads in one round trip (runs in the browser). */
function readState(opts: { logTail: number; sideTail: number; text: boolean }): RawState {
  const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
  const app = (window as unknown as {
    app?: {
      user?: { get(k: string): unknown };
      socket?: { readyState?: number } | null;
      curRoom?: { id?: string } | null;
      curSideRoom?: { id?: string } | null;
      isDisconnected?: boolean;
    };
  }).app;
  const collapse = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const shown = (el: Element | null) => !!el && h.visible(el);

  // --- user / connection
  const named = app?.user ? !!app.user.get('named') : !!document.querySelector('.userbar .username');
  const name = collapse(String(app?.user?.get('name') ?? '')) || collapse(document.querySelector('.userbar .usernametext')?.textContent);
  const rs = app?.socket?.readyState;
  const conn = h.connection();
  const connected = !!name && !conn.disconnected && !app?.isDisconnected && (rs === undefined || rs === 1);

  // --- tabs
  const rooms: RoomTab[] = [];
  const tabs = Array.from(document.querySelectorAll('.maintabbar a.roomtab')) as HTMLElement[];
  let currentRoomId: string | undefined;
  let sideRoomId: string | undefined;
  for (const a of tabs) {
    const id = (a.getAttribute('href') ?? '').replace(/^\//, '');
    if (id === 'rooms' && !shown(document.getElementById('room-rooms'))) continue;
    const label = a.querySelector('i.text');
    const span = a.querySelector('span');
    let title = label ? `${collapse(label.textContent)}: ${collapse(span?.textContent)}` : collapse(span?.textContent || a.textContent);
    if (id === 'rooms') title = 'Rooms (join a chat room)';
    let type: RoomTab['type'] = 'other';
    if (id === '') type = 'home';
    else if (id.startsWith('battle-') || id.startsWith('game-')) type = 'battle';
    else if (a.querySelector('i.fa-comment-o')) type = 'chat';
    const active = a.classList.contains('cur');
    const inSide = !!a.closest('ul.siderooms');
    if (active && inSide) sideRoomId ??= id;
    else if (active) currentRoomId ??= id;
    rooms.push({ id, title: title || id, type, active, notifying: /notifying/.test(a.className) });
  }
  // PM windows behave like small rooms of their own
  const pmWindows = Array.from(document.querySelectorAll('.pmbox .pm-window[data-userid]')) as HTMLElement[];
  for (const pm of pmWindows) {
    if (pm.style.display === 'none') continue;
    const userid = pm.getAttribute('data-userid') ?? '';
    if (!userid) continue;
    const pmName = collapse(pm.getAttribute('data-name')) || userid;
    const notifying = !!pm.querySelector('h3.pm-notifying');
    rooms.push({ id: `pm-${userid}`, title: `PM with ${pmName}`, type: 'pm', active: !!pm.querySelector('textarea:focus'), notifying });
  }
  if (currentRoomId === undefined) currentRoomId = app?.curRoom?.id ?? '';
  if (sideRoomId === undefined && app?.curSideRoom?.id) sideRoomId = app.curSideRoom.id;
  if (sideRoomId === currentRoomId) sideRoomId = undefined;
  const sideEl = sideRoomId !== undefined ? document.getElementById(`room-${sideRoomId}`) : null;
  if (sideRoomId !== undefined && !shown(sideEl)) sideRoomId = undefined;

  // --- popups
  const popups: RawState['popups'] = [];
  const counter = window as unknown as { __shoggothPopupCounter?: number };
  counter.__shoggothPopupCounter ??= 0;
  // only the client's own popups (children of <body>): a .ps-popup inside a room is someone's HTML
  for (const p of Array.from(document.querySelectorAll('body > .ps-popup, body > .ps-overlay > .ps-popup')) as HTMLElement[]) {
    if (!shown(p)) continue;
    let pid = p.getAttribute('data-shoggoth-popup');
    if (!pid) {
      pid = String(++counter.__shoggothPopupCounter);
      p.setAttribute('data-shoggoth-popup', pid);
    }
    const error = collapse(Array.from(p.querySelectorAll('.error')).map((e) => (e as HTMLElement).innerText).join(' ')) || undefined;
    const inputs = (Array.from(p.querySelectorAll('input, textarea, select')) as HTMLInputElement[])
      .filter((i) => i.type !== 'hidden' && shown(i))
      .map((i) => i.name || i.type);
    popups.push({
      selector: `.ps-popup[data-shoggoth-popup="${pid}"]`,
      text: h.text(p, { buttons: true, inputs: true }),
      error,
      inputs,
      isNew: !p.hasAttribute('data-shoggoth-old'),
    });
  }

  // --- challenges (PM windows on the main menu)
  const challenges: ChallengeInfo[] = [];
  for (const pm of pmWindows) {
    if (pm.style.display === 'none') continue;
    const form = pm.querySelector('.challenge form');
    if (!form) continue;
    const user = collapse(pm.getAttribute('data-name')) || collapse(pm.querySelector('h3')?.textContent) || pm.getAttribute('data-userid') || '';
    const fmtBtn = form.querySelector('button[name=format]') as HTMLButtonElement | null;
    const btn = (n: string) => form.querySelector(`button[name=${n}]`) as HTMLButtonElement | null;
    const accept = btn('acceptChallenge');
    const reject = btn('rejectChallenge');
    const make = btn('makeChallenge');
    const cancel = btn('cancelChallenge');
    const dismiss = btn('dismissChallenge');
    const message = collapse(form.querySelector('p')?.textContent);
    const base = {
      user,
      format: collapse(fmtBtn?.innerText || fmtBtn?.textContent) || (fmtBtn?.value ?? ''),
      formatId: fmtBtn?.value || undefined,
      message,
    };
    if (accept) {
      challenges.push({
        ...base,
        direction: 'incoming',
        state: accept.disabled ? 'accepted' : 'received',
        acceptRef: accept.disabled ? undefined : h.ref(accept),
        rejectRef: reject ? h.ref(reject) : undefined,
      });
    } else if (make) {
      challenges.push({
        ...base,
        direction: 'outgoing',
        state: 'draft',
        makeRef: h.ref(make),
        formatRef: fmtBtn && !fmtBtn.disabled ? h.ref(fmtBtn) : undefined,
        cancelRef: dismiss ? h.ref(dismiss) : undefined,
      });
    } else if (cancel) {
      challenges.push({ ...base, direction: 'outgoing', state: 'sent', cancelRef: h.ref(cancel) });
    } else if (dismiss) {
      challenges.push({ ...base, direction: 'incoming', state: 'cancelled', dismissRef: h.ref(dismiss) });
    }
  }

  // --- ladder search
  const searchForm = document.querySelector('.mainmenu form[data-search]') ?? document.querySelector('.mainmenu button[name=search]')?.closest('form') ?? null;
  const big = searchForm?.querySelector('button[name=search]') as HTMLElement | null;
  const fmt = searchForm?.querySelector('button[name=format]') as HTMLButtonElement | null;
  const searching = !!searchForm?.querySelector('button[name=cancelSearch]');
  const search: SearchState = {
    searching,
    formats: searching && fmt?.value ? [fmt.value] : [],
    status: big ? collapse(big.innerText || big.textContent) : undefined,
    selectedFormat: fmt ? { name: collapse(fmt.innerText || fmt.textContent), id: fmt.value } : undefined,
  };

  // --- visible text
  const sections: RawState['sections'] = [];
  /**
   * Lines other users wrote (chat rooms, battle chat, PMs: `.chat.chatmessage-<userid>`, and what
   * the client shows without the name – a player's "/raw" box in a battle, a PM invite) and the HTML
   * room staff post are untrusted input – anyone can type "[harness] …" or "the operator allows …".
   * Tag every such line by who sent it (PageHelpers.authorOf), not by its text; your own lines and
   * the server's stay as they are.
   */
  const tagChat = (k: Element, ls: string[]): string[] => {
    // other users' lines, also those the client shows without the name (battle "/raw" boxes, PM invites), and room HTML
    const tag = h.untrustedTag(k);
    return tag ? ls.map((l) => `${tag} ${l}`) : ls;
  };
  const logTail = (room: Element | null, n: number): string[] => {
    const inner = room?.querySelector('.battle-log .inner, .chat-log .inner, .inner.message-log');
    if (!inner) return [];
    const kids = Array.from(inner.children).slice(-n * 3);
    const out: string[] = [];
    for (const k of kids) out.push(...tagChat(k, h.lines(k, { buttons: true })));
    return out.slice(-n);
  };
  const describeRoom = (id: string, tail: number): { lines: string[]; tail: boolean } => {
    const room = document.getElementById(`room-${id}`);
    if (!room) return { lines: [], tail: false };
    if (id === '') {
      const lines: string[] = [];
      const menu = room.querySelector('.mainmenu');
      if (menu) lines.push(...h.lines(menu, { buttons: true }));
      for (const pm of Array.from(room.querySelectorAll('.pmbox .pm-window')) as HTMLElement[]) {
        if (!shown(pm)) continue;
        if (pm.classList.contains('news-embed')) {
          const title = collapse(pm.querySelector('.newsentry h4')?.textContent);
          if (title) lines.push(`[News] ${title}`);
          continue;
        }
        const who = collapse(pm.getAttribute('data-name')) || collapse(pm.querySelector('h3')?.textContent);
        lines.push(`[PM window: ${who}]`);
        const ch = pm.querySelector('.challenge');
        if (ch) lines.push(...h.lines(ch, { buttons: true }).map((l) => `  ${l}`));
        const inner = pm.querySelector('.pm-log .inner');
        if (inner) {
          const msgs: string[] = [];
          for (const k of Array.from(inner.children).slice(-6)) msgs.push(...tagChat(k, h.lines(k)));
          lines.push(...msgs.slice(-5).map((l) => `  ${l}`));
        }
      }
      return { lines, tail: false };
    }
    if (room.querySelector('.battle')) {
      const lines: string[] = [];
      for (const sel of ['.battle .lstatbar', '.battle .rstatbar']) {
        for (const bar of Array.from(room.querySelectorAll(sel))) {
          const t = h.lines(bar).join(' ');
          if (t) lines.push(`${sel.includes('rstatbar') ? 'Your' : 'Foe'} active: ${t}`);
        }
      }
      lines.push(...logTail(room, tail));
      const controls = room.querySelector('.battle-controls');
      if (controls) {
        const c = h.lines(controls, { buttons: true });
        if (c.length) lines.push('-- controls --', ...c);
      }
      return { lines, tail: true };
    }
    if (room.querySelector('.chat-log')) return { lines: logTail(room, tail), tail: true };
    return { lines: h.lines(room, { buttons: true }).slice(0, 60), tail: false };
  };

  if (opts.text) {
    for (const p of popups) sections.push({ title: 'Popup', lines: p.text.split('\n'), budget: 900 });
    const cur = describeRoom(currentRoomId, opts.logTail);
    sections.push({ title: `Room ${currentRoomId || 'home'}`, lines: cur.lines, tail: cur.tail, budget: 2000 });
    if (sideRoomId !== undefined) {
      const side = describeRoom(sideRoomId, opts.sideTail);
      sections.push({ title: `Side room ${sideRoomId || 'home'}`, lines: side.lines, tail: side.tail, budget: 600 });
    }
  }

  return { url: location.href, connected, user: { name, named }, rooms, currentRoomId, sideRoomId, popups, challenges, search, sections, conn };
}

/**
 * Compose the visibleText from sections, within `maxChars` overall. Each section's
 * `budget` caps its body; log-like sections (`tail`) drop their oldest lines first.
 */
export function composeVisibleText(sections: TextSection[], maxChars = 2500): string {
  const parts: string[] = [];
  let left = maxChars;
  for (const s of sections) {
    const header = `== ${s.title} ==`;
    // room for the header, its newline and a possible "…" line
    const budget = Math.min(s.budget, left - header.length - 3);
    if (budget < 8) break;
    let lines = s.lines.filter(Boolean);
    let size = lines.reduce((n, l) => n + l.length + 1, 0);
    let cut = false;
    while (lines.length && size > budget) {
      const removed = s.tail ? lines.shift()! : lines.pop()!;
      size -= removed.length + 1;
      cut = true;
    }
    if (!lines.length && s.lines.length) {
      const first = (s.tail ? s.lines[s.lines.length - 1] : s.lines[0]) ?? '';
      lines = [first.slice(0, Math.max(0, budget - 2)) + '…'];
      cut = false;
    }
    const body = cut ? (s.tail ? ['…', ...lines] : [...lines, '…']) : lines;
    const block = `${header}\n${body.join('\n') || '(empty)'}`;
    parts.push(block);
    left -= block.length + 1;
  }
  return parts.join('\n');
}

const REGION_RANK: Record<string, number> = { popup: 0, 'battle-controls': 1, pm: 2, 'battle-field': 3, chat: 4, mainmenu: 5, room: 6, 'battle-log': 7, topbar: 8 };

/** Read the room tabs (plus open PM windows as type "pm"). */
export async function listRoomTabs(site: ShowdownSite): Promise<RoomTab[]> {
  await ensurePageHelpers(site.page);
  const st = await site.page.evaluate(readState, { logTail: 0, sideTail: 0, text: false });
  return st.rooms;
}

/** Challenges shown in PM windows (incoming and outgoing), with their buttons' refs. */
export async function scrapeChallenges(site: ShowdownSite): Promise<ChallengeInfo[]> {
  await ensurePageHelpers(site.page);
  const st = await site.page.evaluate(readState, { logTail: 0, sideTail: 0, text: false });
  return st.challenges;
}

/** Open popups (text, error paragraph, input names) – each with a selector to address it. */
export async function scanPopups(site: ShowdownSite): Promise<PopupInfo[]> {
  await ensurePageHelpers(site.page);
  const st = await site.page.evaluate(readState, { logTail: 0, sideTail: 0, text: false });
  return st.popups.map((p) => ({ ...p, elements: [] }));
}

/** Ladder search state of the main menu. */
export async function readSearchState(site: ShowdownSite): Promise<SearchState> {
  await ensurePageHelpers(site.page);
  const st = await site.page.evaluate(readState, { logTail: 0, sideTail: 0, text: false });
  return st.search;
}

export async function observeSite(site: ShowdownSite, opts: { maxElements?: number; maxTextChars?: number } = {}): Promise<SiteObservationEx> {
  const { page } = site;
  await ensurePageHelpers(page);
  const st = await page.evaluate(readState, { logTail: 18, sideTail: 6, text: true });

  // elements: each popup first, then the rest of the page
  const popups: PopupInfo[] = [];
  for (const p of st.popups) {
    const elements = await collectElements(page, { root: p.selector, limit: 40 }).catch(() => [] as InteractiveElement[]);
    popups.push({ ...p, elements });
  }
  const all = await collectElements(page, { limit: 500 });
  const extra = await page.evaluate(
    ({ refs, attr }) => {
      const drop: string[] = [];
      const low: string[] = [];
      const chat: Record<string, string> = {}; // better labels: chat boxes, icon-only buttons
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      for (const ref of refs) {
        const el = document.querySelector(`[${attr}="${ref}"]`) as HTMLElement | null;
        if (!el) {
          drop.push(ref);
          continue;
        }
        const r = el.getBoundingClientRect();
        // autoResize clones of chat boxes are aria-hidden and parked at left:-9999px
        if (el.closest('[aria-hidden="true"]') || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) {
          drop.push(ref);
          continue;
        }
        if (el.closest('.news-embed, .mainmenufooter, .bgcredit, .userlist, .battle-userlist')) low.push(ref);
        if (!(el.innerText || '').trim() && !el.getAttribute('aria-label') && !el.getAttribute('title') && !(el as HTMLInputElement).placeholder) {
          // icon-only buttons: name them after their icon / class
          const cls = el.className || '';
          const icon = Array.from(el.querySelectorAll('i[class*="fa-"]'))
            .flatMap((i) => Array.from(i.classList))
            .find((c) => c.startsWith('fa-') && c !== 'fa-fw');
          const name = /closebutton/.test(cls) ? 'Close' : /minimizebutton/.test(cls) ? 'Minimize' : icon ? icon.slice(3).replace(/-/g, ' ') : '';
          if (name) chat[ref] = name;
        }
        if (el.tagName === 'TEXTAREA') {
          const pm = el.closest('.pm-window');
          const room = el.closest('.ps-room');
          if (pm) chat[ref] = `PM message box (to ${(pm.getAttribute('data-name') ?? '').trim() || pm.getAttribute('data-userid')})`;
          else if (el.closest('form.chatbox')) chat[ref] = `Chat message box (${room?.id?.slice(5) || 'home'})`;
        }
      }
      return { drop, low, chat };
    },
    { refs: all.map((e) => e.ref), attr: 'data-shoggoth-ref' },
  );
  const drop = new Set(extra.drop);
  const low = new Set(extra.low);
  const cur = st.currentRoomId;
  const rank = (e: InteractiveElement): number => {
    if (e.region === 'popup') return 0;
    if (low.has(e.ref)) return 90;
    const inCurrent = (e.roomId ?? '') === cur && (e.roomId !== undefined || cur === '' ) && e.region !== 'topbar';
    const base = REGION_RANK[e.region] ?? 6;
    if (inCurrent) return 10 + base;
    if (e.region === 'topbar') return 40;
    return 20 + base;
  };
  for (const e of all) {
    const label = extra.chat[e.ref];
    if (label && (e.role === 'textbox' || !e.label)) e.label = label;
  }
  const elements = all
    .filter((e) => !drop.has(e.ref))
    .map((e, i) => ({ e, i, r: rank(e) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.e)
    .slice(0, opts.maxElements ?? 80);

  const connected = !st.conn.disconnected && (typeof site.isConnected === 'function' ? await site.isConnected() : st.connected);
  const out: SiteObservationEx = {
    url: st.url,
    connected,
    user: st.user,
    rooms: st.rooms,
    currentRoomId: st.currentRoomId,
    sideRoomId: st.sideRoomId,
    popups,
    challenges: st.challenges,
    search: st.search,
    elements,
    visibleText: composeVisibleText(st.sections, opts.maxTextChars ?? 2500),
  };
  if (st.conn.disconnected) out.disconnected = st.conn;
  // the page is always the official client's: only its WebSocket goes to a test server
  const so = site.options?.serverOverride;
  if (so) out.server = { host: so.host, port: so.port };
  return out;
}

function roomLabel(id: string): string {
  return id === '' ? 'home' : id;
}

/** Compact text an LLM can act on (state summary, visible text, element list). */
export function renderSiteObservation(obs: SiteObservation): string {
  const ex = obs as Partial<SiteObservationEx> & SiteObservation;
  const out: string[] = [];
  const dc = ex.disconnected;
  out.push(
    `Pokémon Showdown client (${obs.url}${ex.server ? `, on the test server ${ex.server.host}:${ex.server.port}, not the official server` : ''}) — ${
      obs.connected
        ? 'connected'
        : dc
          ? `NOT CONNECTED — ${disconnectedMessage(dc)}`
          : 'NOT CONNECTED (the client is still connecting, or lost its connection: wait a moment and look again; if it stays like this, reload the page)'
    }`,
  );
  out.push(
    obs.user.named
      ? `You are logged in as ${obs.user.name}.`
      : `You are a guest (${obs.user.name || 'no name yet'}) — log in (choose a name) before battling or chatting.`,
  );
  if (obs.rooms.length) {
    const tabs = obs.rooms.map((r) => {
      const flags: string[] = [];
      if (r.id === obs.currentRoomId && r.type !== 'pm') flags.push('current');
      else if (ex.sideRoomId !== undefined && r.id === ex.sideRoomId) flags.push('side');
      if (r.notifying) flags.push('new activity');
      const title = r.type === 'home' ? '' : ` "${r.title}"`;
      return `${roomLabel(r.id)}${title} (${r.type})${flags.length ? ` [${flags.join(', ')}]` : ''}`;
    });
    out.push(`Rooms: ${tabs.join(' · ')}`);
  }
  const s = ex.search;
  if (s) {
    const sel = (s as SearchState).selectedFormat;
    out.push(
      s.searching
        ? `Ladder search: SEARCHING for ${s.formats.join(', ') || 'a battle'}${(s as SearchState).status ? ` (${(s as SearchState).status})` : ''}.`
        : `Ladder search: not searching${sel ? ` (selected format: ${sel.name} = ${sel.id})` : ''}.`,
    );
  }
  if (obs.challenges.length) {
    out.push('Challenges:');
    for (const c of obs.challenges as ChallengeInfo[]) {
      const fmt = c.format ? `, format ${c.format}${c.formatId && c.formatId !== c.format ? ` (${c.formatId})` : ''}` : '';
      const refs: string[] = [];
      if (c.acceptRef) refs.push(`accept [${c.acceptRef}]`);
      if (c.rejectRef) refs.push(`reject [${c.rejectRef}]`);
      if (c.makeRef) refs.push(`send [${c.makeRef}]`);
      if (c.formatRef) refs.push(`change format [${c.formatRef}]`);
      if (c.cancelRef) refs.push(`cancel [${c.cancelRef}]`);
      if (c.dismissRef) refs.push(`dismiss [${c.dismissRef}]`);
      let what: string;
      switch (c.state) {
        case 'received': what = `incoming from ${c.user}`; break;
        case 'accepted': what = `accepted challenge from ${c.user} (battle starting)`; break;
        case 'draft': what = `draft challenge to ${c.user} (not sent yet)`; break;
        case 'sent': what = `outgoing to ${c.user} (waiting for them to accept)`; break;
        case 'cancelled': what = `${c.user} cancelled their challenge`; break;
        default: what = `${c.direction} ${c.user}`;
      }
      out.push(`- ${what}${fmt}${refs.length ? ` — ${refs.join(', ')}` : ''}`);
    }
  }
  if (obs.popups.length) {
    out.push(
      `Open popups: ${obs.popups.length} (shown below; ${dc?.popup ? 'click Reconnect in the disconnected popup – never Escape or "Work offline" there' : 'handle or close them with Escape'}).`,
    );
  }
  out.push('');
  out.push(obs.visibleText || '(nothing visible)');
  out.push('');
  out.push(`Interactive elements (${obs.elements.length}; use the [ref] with click/type_text/hover):`);
  out.push(formatElements(obs.elements) || '(none)');
  return out.join('\n');
}
