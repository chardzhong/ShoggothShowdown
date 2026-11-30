/**
 * The operator's policy (ladder, chat, opponents, forfeit) applied to page-level input.
 *
 * Shared by the tool registry's generic tools (src/llm/tools.ts: click, type_text, press_key,
 * select_option) and the browser toolset executor (src/browser/toolset.ts: clicks, key, type,
 * form_input …), so that every way of acting on the page is checked the same way:
 *
 *  - chatTextRefusal: what may be submitted from a chat or PM box, read the way the client and then
 *    the server read it (the client's own toID-matched commands such as /accept; every line; a line
 *    that does not start with "/" or "!" is plain chat; a PM box sends "/pm USER, LINE"). Plain chat
 *    needs allowChat; unknown commands are always refused (deny by default – server aliases and
 *    wrappers search, challenge, accept and forfeit); wrappers (/msgroom, /msg, /noreply, /rebroadcast,
 *    /roomsettings) are unwrapped. Exempt are single-line commands the client handles itself and never
 *    sends (/user, /ignore, /clear … in chat boxes; ROOM_BOX_LOCAL_COMMANDS, PM_BOX_LOCAL_COMMANDS) –
 *    not for "send" buttons and forms, which send their text as it is – and the argument-less page
 *    views of PAGE_COMMANDS (/friends, /smogtours: the main menu's "Friends" / "Tournaments").
 *  - clickRefusal:    activating an element (a button named "search", "forfeit", "leaveBattle",
 *    "joinBattle", "logout" … wherever it is – the client runs the room's method of that name –,
 *    Accept/Challenge in a PM window, the tournament box's Join / Ready!, a forfeit confirmation,
 *    buttons and forms that send a chat command, other named buttons inside chat logs).
 *  - keyRefusal / typeRefusal / formInputRefusal: Enter/Space on the focused element, typing into
 *    chat boxes and password fields, setting form values.
 *
 * Not operator policy but refused the same way: the "Work offline" button of the client's
 * disconnected popup (clicking it, or Enter/Space while it is focused, destroys the only reconnect
 * prompt). clickRefusal returns WORK_OFFLINE_REFUSED for it; callers that can reach the page use
 * workOfflineRefusal() for the full reconnect instructions.
 *
 * `guardProbe` runs IN THE BROWSER (passed to evaluate), so it must stay self-contained.
 */
import type { Locator, Page } from 'playwright';
import { toID } from '../config.js';
import { SiteActionError, assertNoReconnectPopup } from '../site/actions.js';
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
  'Read-only information commands still work – e.g. /dt pikachu or /weakness water typed into a chat box (only you see the output), or the chat_command tool.';
export const FORFEIT_DISABLED = 'Forfeiting is disabled by the operator. Keep playing the battle to its end.';
export const MATCHMAKING_DISABLED =
  'Tournaments and open games pair you with opponents nobody chose, which the operator\'s rules do not allow ' +
  '(laddering is off, or only certain opponents or formats are allowed). Battle via challenges instead.';
export const PASSWORD_REFUSED = 'Do not type passwords. Use the login tool – the harness supplies credentials without showing them to you.';
export const VALUE_TOO_LONG =
  'The chat box holds more text than can be checked against the operator\'s rules, so it cannot be sent or typed into. Clear it first (select all, then Delete).';
export const LOCAL_REPLAY_REFUSED = 'Replays cannot be uploaded from this (local test) server – there is no replay to share. Skip this step.';
export const RENAME_FORFEITS =
  'Changing your name or logging out (/nick, /trn, /logout, the "Log out" button) forfeits the rated battles you are playing, and forfeiting is disabled by the operator. Use the login tool to choose a name.';
export const LEAVE_FORFEITS =
  'Leaving a battle room you play in abandons the battle (the timer then ends it), and forfeiting is disabled by the operator. ' +
  'Keep playing; leave_battle closes a battle once it is over.';
export const NEW_BATTLES_DISABLED =
  'This session plays only the battle it was given: you may not challenge, accept or search for another battle ' +
  '(reject other challenges with reject_challenge or their Reject button).';
export const WORK_OFFLINE_REFUSED =
  'That is the "Work offline" button of the client\'s disconnected popup: it closes the only reconnect prompt for good. ' +
  'Call reconnect instead (it clicks the popup\'s "Reconnect" button), then take a fresh observation – the battle timer keeps running while you are disconnected.';

/** Extra facts the checks need besides the policy. */
export interface GuardOptions {
  /** The client talks to a local test server (replay uploads would go to the official replay service). */
  localServer?: boolean;
}

// ---------------------------------------------------------------------------
// Opponents
// ---------------------------------------------------------------------------

/** Whether a new battle may be started or accepted at all (ToolPolicy.allowNewBattles). */
export function newBattlesAllowed(policy: Pick<ToolPolicy, 'allowNewBattles'>): boolean {
  return policy.allowNewBattles !== false;
}

export function opponentAllowed(policy: ToolPolicy, user: string): boolean {
  if (!newBattlesAllowed(policy)) return false;
  if (!policy.allowedOpponents?.length) return true;
  const id = toID(user);
  return policy.allowedOpponents.some((u) => toID(u) === id);
}

export function opponentRefusal(policy: ToolPolicy, user: string, verb: string): string | undefined {
  if (!newBattlesAllowed(policy)) return NEW_BATTLES_DISABLED;
  if (opponentAllowed(policy, user)) return undefined;
  const next = /^accept/.test(verb)
    ? ' Reject that challenge instead (its Reject button, or reject_challenge).'
    : verb === 'challenge'
      ? ' Challenge one of them instead.'
      : '';
  return `You may only ${verb} these users: ${policy.allowedOpponents!.join(', ')}. "${user}" is not one of them.${next}`;
}

// ---------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------

/**
 * The allowedFormats token that stands for every two-player, single-game random-battle format (format ids
 * containing "random", see isOneVsOneRandomFormat).
 */
export const RANDOM_FORMATS_TOKEN = 'random';

/**
 * Format ids that are not one battle between two players: 4-player formats (Free-For-All, Multi: a
 * challenge battle in one waits for more players to be added) and built-in best-of series ("…bo5": the
 * series goes on after its first game). The "random" token leaves them out, and serve plays none of them.
 */
export const NOT_ONE_VS_ONE_FORMAT = /freeforall|multi|bo\d+$/;

/** Whether a format id is a two-player, single-game random-battle format (contains "random", not NOT_ONE_VS_ONE_FORMAT). */
export function isOneVsOneRandomFormat(id: string): boolean {
  return id.includes('random') && !NOT_ONE_VS_ONE_FORMAT.test(id);
}

/** "gen9randombattle" / "[Gen 9] Random Battle" → its id, with the client's "gen9" default for an id without a generation. */
function formatIds(format: string): string[] {
  const id = toID(format);
  if (!id) return [];
  return /^gen\d/.test(id) ? [id] : [id, `gen9${id}`];
}

/**
 * Whether `format` (a format id or shown name, e.g. "gen9randombattle" or "[Gen 9] Random Battle") may be
 * played under the policy's allowedFormats: always without a restriction; with one, the format must be
 * named there (compared by toID; the client reads an id without a generation as gen 9) or be a
 * two-player, single-game random-battle format (id containing "random"; not Free-For-All, Multi or a built-in
 * best-of "…boN", see isOneVsOneRandomFormat) when the list has the token "random". A format with
 * custom rules ("FORMAT@@@rules") and an empty or unreadable format are never allowed under a restriction.
 */
export function formatAllowed(policy: Pick<ToolPolicy, 'allowedFormats'>, format: string | null | undefined): boolean {
  const allowed = policy.allowedFormats;
  if (!allowed?.length) return true;
  const raw = String(format ?? '').trim();
  if (!raw || raw.includes('@@@')) return false;
  const ids = formatIds(raw);
  if (!ids.length) return false;
  return allowed.some((a) => {
    const t = toID(a);
    if (!t) return false;
    if (t === RANDOM_FORMATS_TOKEN) return ids.some(isOneVsOneRandomFormat);
    return formatIds(t).some((x) => ids.includes(x));
  });
}

/** What the "random" token allows, in words. */
export const RANDOM_FORMATS_WORDS =
  'any two-player Random Battle format (format ids containing "random", e.g. gen9randombattle or gen9randomdoublesbattle; not Free-For-All, Multi or best-of "boN" formats)';

/** The allowed formats in words (RANDOM_FORMATS_WORDS for "random", "gen9ou"). */
export function describeAllowedFormats(allowed: readonly string[]): string {
  const parts = allowed.map((a) => (toID(a) === RANDOM_FORMATS_TOKEN ? RANDOM_FORMATS_WORDS : toID(a))).filter(Boolean);
  return [...new Set(parts)].join(', ');
}

/**
 * Why `format` is refused under the policy's allowedFormats (undefined when it is allowed). `verb` says
 * what was attempted ("challenge", "accept challenges", "search the ladder"); the message says which
 * formats are allowed and what to do instead.
 */
export function formatRefusal(policy: Pick<ToolPolicy, 'allowedFormats'>, format: string | null | undefined, verb: string): string | undefined {
  if (formatAllowed(policy, format)) return undefined;
  const allowed = describeAllowedFormats(policy.allowedFormats!);
  const raw = String(format ?? '').trim();
  const what = !raw
    ? 'The format could not be read, so it cannot be checked.'
    : raw.includes('@@@')
      ? `"${raw}" has custom rules (after "@@@"), which are not allowed.`
      : `"${raw}" is not one of them.`;
  const next = /^accept/.test(verb)
    ? ' Reject that challenge instead (its Reject button, or reject_challenge).'
    : /^challenge/.test(verb)
      ? ' Challenge in one of those formats instead (pass format, e.g. "gen9randombattle").'
      : /ladder/.test(verb)
        ? ' Choose one of those formats first (find_battle with format, or the main menu\'s format button).'
        : '';
  return `The operator only allows these formats: ${allowed}. You may only ${verb} in them. ${what}${next}`;
}

/**
 * Format id from a battle room id ("battle-gen9randombattle-123" → "gen9randombattle"); undefined for
 * anything else (a best-of series' room "game-bestof3-…" included).
 */
export function formatFromRoomId(roomId: string): string | undefined {
  return /^battle-([a-z0-9]+)-\d+/.exec(roomId)?.[1];
}

/** /accept cannot tell which format it accepts: refused under a format restriction. */
export function acceptCommandFormatRefusal(policy: Pick<ToolPolicy, 'allowedFormats'>, cmd: string): string | undefined {
  if (!policy.allowedFormats?.length) return undefined;
  return (
    `${cmd} cannot tell which format it accepts, and the operator only allows these formats: ${describeAllowedFormats(policy.allowedFormats)}. ` +
    'Use accept_challenge or the challenge\'s Accept button instead (both check the format).'
  );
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
 * Commands that only open a read-only page when given no argument (the main menu's "Friends" and
 * "Tournaments" buttons send them so): when the server's toID(target) is empty, "/friends" (aliases
 * /friend, /friendslist) runs "/friends list" → "/join view-friends-all", and "/smogtours" runs
 * "/j view-tournaments-all". With any argument they do something else ("/friends NAME" sends a friend
 * request, and the server's subcommand split on single spaces makes "/friends  list" one too), so
 * every other form stays unknown ("other").
 */
export const PAGE_COMMANDS: ReadonlySet<string> = new Set(['friends', 'friend', 'friendslist', 'smogtours']);

function pageCommand(id: string, args: string): boolean {
  return PAGE_COMMANDS.has(id) && toID(args) === '';
}

/**
 * - readonly:    shows information to you only
 * - chat:        sends a message or sets your status (needs allowChat); msg/pm/… run their text as a command when it is one
 * - wrapper:     runs its text as a command: /msgroom ROOM, TEXT (in ROOM), /noreply TEXT, /rebroadcast TEXT,
 *                /roomsettings TEXT (runs "/TEXT") – checked like that command
 * - ladder:      /search, /battle! (needs allowLadder)
 * - matchmaking: tournaments / joining open games (needs allowLadder and no opponent restriction)
 * - forfeit:     ends or abandons a battle (/forfeit, /leavebattle, tie offers)
 * - rename:      /nick, /trn, /logout: a new name forfeits rated battles (needs allowForfeit)
 * - leave:       /part, /leave: leaving a battle room you play in abandons the battle (needs allowForfeit then)
 * - battle:      battle-room commands (/timer, /undo, /choose …): outside battle rooms they play room games
 *                (hangman …) and post to everyone, which counts as chatting
 * - challenge / accept: subject to allowedOpponents
 * - replay:      /savereplay (refused on a local test server)
 * - reject, game: allowed (cancel search/challenge, joining rooms …)
 * - other:       anything unknown – always refused (deny by default, also when chatting is allowed:
 *                server aliases and wrappers can search, challenge, accept or forfeit)
 */
export type CommandKind =
  | 'readonly'
  | 'chat'
  | 'wrapper'
  | 'ladder'
  | 'matchmaking'
  | 'forfeit'
  | 'rename'
  | 'leave'
  | 'battle'
  | 'challenge'
  | 'accept'
  | 'reject'
  | 'replay'
  | 'game'
  | 'other';

export const COMMAND_KINDS: Readonly<Record<string, CommandKind>> = {
  me: 'chat', mee: 'chat', msg: 'chat', pm: 'chat', w: 'chat', whisper: 'chat', r: 'chat', reply: 'chat', dm: 'chat',
  offlinemsg: 'chat', offlinepm: 'chat', opm: 'chat', offlinewhisper: 'chat', ofw: 'chat', botmsg: 'chat',
  invite: 'chat', inv: 'chat', shrug: 'chat', tableflip: 'chat', tableunflip: 'chat',
  announce: 'chat', wall: 'chat', declare: 'chat', status: 'chat', away: 'chat', busy: 'chat', show: 'chat', requestshow: 'chat',
  idle: 'chat', afk: 'chat', donotdisturb: 'chat', dnd: 'chat', back: 'chat', unaway: 'chat', unafk: 'chat', clearstatus: 'chat',
  ignore: 'chat', unignore: 'chat',
  msgroom: 'wrapper', noreply: 'wrapper', rebroadcast: 'wrapper', roomsettings: 'wrapper',
  search: 'ladder', battle: 'ladder', 'battle!': 'ladder',
  tour: 'matchmaking', tours: 'matchmaking', tournament: 'matchmaking', tournaments: 'matchmaking', joingame: 'matchmaking', joinbattle: 'matchmaking',
  forfeit: 'forfeit', ff: 'forfeit', leavegame: 'forfeit', leavebattle: 'forfeit', partbattle: 'forfeit', offertie: 'forfeit',
  offerdraw: 'forfeit', requesttie: 'forfeit', accepttie: 'forfeit', acceptdraw: 'forfeit',
  nick: 'rename', trn: 'rename', logout: 'rename', signout: 'rename',
  part: 'leave', leave: 'leave',
  challenge: 'challenge', chall: 'challenge', chal: 'challenge', makecustomchallenge: 'challenge', invitebattle: 'challenge', addplayer: 'challenge',
  accept: 'accept', acceptbattle: 'accept',
  reject: 'reject',
  savereplay: 'replay', uploadreplay: 'replay',
  timer: 'battle', undo: 'battle', choose: 'battle', move: 'battle', mv: 'battle', switch: 'battle', sw: 'battle', team: 'battle',
  rejecttie: 'battle', confirmready: 'battle', acceptopenteamsheets: 'battle', rejectopenteamsheets: 'battle',
  cancelsearch: 'game', cancelchallenge: 'game', cchall: 'game', join: 'game', j: 'game',
};

/** PM-style chat commands whose text the server runs as a command when it is one ("/msg bob, /search …"). */
const PM_WRAPPERS = new Set(['msg', 'pm', 'w', 'whisper', 'dm', 'offlinemsg', 'offlinepm', 'opm', 'offlinewhisper', 'ofw', 'botmsg']);
const REPLY_WRAPPERS = new Set(['r', 'reply']);
const MAX_NESTING = 4;
/** The PM partner of /reply (the user you last messaged): not known to the guard. */
const UNKNOWN_USER = '\u0000someone';

export interface ParsedCommand {
  /** Lower-case command name as the server reads it (the text up to the first space, a trailing comma dropped). */
  id: string;
  args: string;
  /** "!cmd" shows the output to everyone in the room. */
  broadcast: boolean;
  kind: CommandKind;
}

/**
 * The kind of a command name (exact server spelling, e.g. "battle!", then the table and the read-only
 * list). With `args`, the page views of PAGE_COMMANDS ("/friends", "/smogtours" without an argument)
 * are read-only too.
 */
export function commandKind(id: string, args?: string): CommandKind {
  const known = Object.prototype.hasOwnProperty.call(COMMAND_KINDS, id) ? COMMAND_KINDS[id] : undefined;
  if (known) return known;
  if (!/^[a-z0-9]+$/.test(id)) return 'other';
  if (READ_ONLY_COMMANDS.has(id) || READ_ONLY_PATTERNS.some((re) => re.test(id))) return 'readonly';
  if (args !== undefined && pageCommand(id, args)) return 'readonly';
  return 'other';
}

/**
 * Parse one line the way the server does: a command starts with "/" or "!" as its FIRST character
 * (" /dt x" – leading whitespace – is a plain message, which the server posts as "//dt x"); the
 * command name is the text up to the first space, lower-cased, a trailing comma dropped. Undefined
 * for plain messages (incl. "//escaped" and "!!"). A command name that is not plain letters/digits
 * ("/d-t", "/dt,x") and not a known spelling ("/battle!") is kind "other".
 */
export function parseCommand(text: string): ParsedCommand | undefined {
  const t = String(text ?? '');
  if (!/^[/!]/.test(t) || t.startsWith('//') || t.startsWith('!!')) return undefined;
  // the server reads "!" + punctuation as a plain message
  if (t.startsWith('!') && /^[^A-Za-z0-9]/.test(t.charAt(1))) return undefined;
  const space = t.indexOf(' ');
  let id = (space < 0 ? t.slice(1) : t.slice(1, space)).toLowerCase();
  if (id.endsWith(',')) id = id.slice(0, -1);
  const args = space < 0 ? '' : t.slice(space + 1).trim();
  return { id, args, broadcast: t.charAt(0) === '!', kind: commandKind(id, args) };
}

/** The text after the first comma ("/msgroom lobby, hi" → "hi"), or '' without a comma. */
function afterComma(args: string): string {
  const i = args.indexOf(',');
  return i < 0 ? '' : args.slice(i + 1).trim();
}

/** The text before the first comma (the server's splitUser / splitFirst). */
function beforeComma(args: string): string {
  const i = args.indexOf(',');
  return (i < 0 ? args : args.slice(0, i)).trim();
}

/** The text after the first comma, untrimmed inside ('' without a comma). */
function afterCommaRaw(args: string): string {
  const i = args.indexOf(',');
  return i < 0 ? '' : args.slice(i + 1);
}

/** A challenge's format argument checked against allowedFormats (none given: nothing to check here). */
function challengeFormatRefusal(policy: ToolPolicy, format: string): string | undefined {
  if (!policy.allowedFormats?.length || !format.trim()) return undefined;
  return formatRefusal(policy, format.trim(), 'challenge');
}

/** /makecustomchallenge's " | "-separated "key=value" arguments (lower-case keys). */
function customChallengeArgs(args: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of args.split('|')) {
    const eq = part.indexOf('=');
    const key = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (key) out.set(key, eq < 0 ? '' : part.slice(eq + 1).trim());
  }
  return out;
}

/** Room ids that are battles (or best-of series): leaving one you play in abandons it. */
function isBattleRoom(room: string): boolean {
  const r = room.trim().toLowerCase();
  return /^(battle|game)-/.test(r) || /^battle/.test(toID(r));
}

/** Where a chat or PM box is (ElementContext has these fields). */
export interface ChatBox {
  /** The box is a PM window's, with this user: the client sends each line as "/pm USER, LINE". */
  pmUser?: string | null;
  /** Id of the room the box (or button) belongs to: '' for the main menu, 'lobby', 'battle-…'; null/undefined when unknown. */
  room?: string | null;
  /**
   * The text goes to the server as it is (a "send" button, a data-submitsend form) instead of being
   * submitted from the box: the client's own command handling does not run, so the commands it would
   * handle locally (ROOM_BOX_LOCAL_COMMANDS, PM_BOX_LOCAL_COMMANDS) are not exempt.
   */
  direct?: boolean;
}

/** Where a command line runs. */
interface LineContext {
  depth: number;
  /** The room it runs in ('' = none, e.g. inside a PM); null when unknown. */
  room: string | null;
  /** The PM partner the server falls back to for /accept, /acceptbattle (a name, UNKNOWN_USER, or null). */
  pmTarget: string | null;
}

/**
 * Whether submitting `text` from a chat or PM box is allowed by the policy. Returns the refusal
 * reason, or undefined when allowed. The text is checked the way the client and then the server
 * read it: the client's own commands first (it matches them by toID – "/acc-ept bob" accepts, and
 * reads the whole rest of the text as the user), then every line the server runs (each line of a
 * room box separately; a PM box sends each line as "/pm USER, LINE", so /accept and /acceptbattle
 * there also fall back to that user). `box` says where the box is (pmUser, room); an ElementContext
 * can be passed as it is.
 */
export function chatTextRefusal(policy: ToolPolicy, text: string, opts: GuardOptions = {}, box: ChatBox = {}): string | undefined {
  const t = String(text ?? '');
  if (!t.trim()) return undefined;
  if (box.pmUser) return pmBoxRefusal(policy, t, opts, box.pmUser, !box.direct);
  const room = box.room ?? null;
  if (!box.direct && roomBoxLocalCommand(t)) return undefined;
  const client = clientCommandRefusal(policy, t);
  if (client) return client;
  return linesRefusal(policy, t, opts, { depth: 0, room, pmTarget: null });
}

/**
 * Commands the classic client handles itself and never sends to the server, in a room's chat box
 * (ChatRoom.parseCommand, matched by toID): "/user NAME" and "/open NAME" open a user popup, "/ignore",
 * "/unignore" and "/ignorelist" edit or show your local ignore list, "/clear" clears the log.
 */
export const ROOM_BOX_LOCAL_COMMANDS: ReadonlySet<string> = new Set(['user', 'open', 'ignore', 'unignore', 'ignorelist', 'clear']);
/** PM-style commands that, with nothing after the comma, only open (focus) that user's PM window ("/pm NAME,"). */
const FOCUS_PM_COMMANDS = new Set(['pm', 'whisper', 'w', 'msg']);
/**
 * Commands a PM box (MainMenuRoom.submitPM, matched by the lower-cased name) handles itself and never
 * sends: "/ignore" / "/unignore" the PM partner, "/clear" the PM log; the rest only answer "Use this
 * command in a proper chat room."
 */
export const PM_BOX_LOCAL_COMMANDS: ReadonlySet<string> = new Set([
  'ignore', 'unignore', 'clear', 'rank', 'ranking', 'rating', 'ladder', 'user', 'open', 'debug', 'news', 'ignorelist', 'clearpms',
  'showdebug', 'hidedebug', 'showjoins', 'hidejoins', 'showbattles', 'hidebattles', 'packhidden', 'unpackhidden', 'timestamps', 'hl',
  'highlight', 'buttonban', 'buttonmute', 'buttonunmute', 'buttonkick', 'buttonwarn', 'part', 'leave', 'afd',
]);

/** "/cmd rest" as the client splits it: the command up to the first space (it may span lines), the rest. */
function clientSplit(text: string): { cmd: string; target: string } {
  const space = text.indexOf(' ');
  return space > 0 ? { cmd: text.slice(1, space), target: text.slice(space + 1) } : { cmd: text.slice(1), target: '' };
}

/**
 * A single-line "/command" in a room's chat box that the client handles itself (nothing reaches the
 * server). Only one line and "/" (not "!") is accepted, so nothing else can ride along with it.
 */
function roomBoxLocalCommand(text: string): boolean {
  if (/[\r\n]/.test(text) || text.charAt(0) !== '/' || text.startsWith('//')) return false;
  const { cmd, target } = clientSplit(text);
  const id = toID(cmd);
  if (ROOM_BOX_LOCAL_COMMANDS.has(id)) return true;
  // "/pm NAME," with nothing after the comma focuses the PM window (ChatRoom.parseCommand)
  if (FOCUS_PM_COMMANDS.has(id)) {
    const comma = target.indexOf(',');
    return comma >= 0 && !target.slice(comma + 1).trim();
  }
  return false;
}

/** The same for a PM box (its text is trimmed first, as submitPM does). */
function pmBoxLocalCommand(text: string): boolean {
  if (/[\r\n]/.test(text) || text.charAt(0) !== '/' || text.startsWith('//')) return false;
  return PM_BOX_LOCAL_COMMANDS.has(clientSplit(text).cmd.toLowerCase());
}

/** Every line the server runs ("\n"-separated; blank lines do nothing). */
function linesRefusal(policy: ToolPolicy, text: string, opts: GuardOptions, lc: LineContext): string | undefined {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const r = lineRefusal(policy, line, opts, lc);
    if (r) return r;
  }
  return undefined;
}

/**
 * The classic client's own handling of a room chat box's text (ChatRoom.parseCommand): the command
 * is the text up to the first space (it may span lines), matched by toID; the target is the whole
 * rest. /accept clicks the PM window's Accept button itself, /nick and /logout rename.
 */
function clientCommandRefusal(policy: ToolPolicy, text: string): string | undefined {
  if (!((text.slice(0, 2) !== '//' && text.charAt(0) === '/') || text.charAt(0) === '!')) return undefined;
  const space = text.indexOf(' ');
  const cmd = space > 0 ? text.slice(1, space) : text.slice(1);
  const target = space > 0 ? text.slice(space + 1).trim() : '';
  const id = toID(cmd);
  switch (id) {
    case 'accept': {
      if (!newBattlesAllowed(policy)) return NEW_BATTLES_DISABLED;
      const user = toID(target);
      if (!user) return policy.allowedOpponents?.length ? needsUser(`/${cmd.trim()}`, policy) : acceptCommandFormatRefusal(policy, `/${cmd.trim()}`);
      return opponentRefusal(policy, user, 'accept challenges from') ?? acceptCommandFormatRefusal(policy, `/${cmd.trim()}`);
    }
    case 'chal':
    case 'chall':
    case 'challenge': {
      // "/challenge USER" opens the draft form (sending it is a guarded makeChallenge click); a format given here is checked
      if (!newBattlesAllowed(policy)) return NEW_BATTLES_DISABLED;
      const user = beforeComma(target);
      if (!user) return undefined;
      return opponentRefusal(policy, user, 'challenge') ?? challengeFormatRefusal(policy, afterCommaRaw(target));
    }
    case 'nick':
      return target ? renameRefusal(policy) : undefined;
    case 'logout':
      return renameRefusal(policy);
    default:
      return undefined;
  }
}

/**
 * A PM window's box (MainMenuRoom.submitPM): the text is trimmed; a few commands are the client's
 * own (/nick renames, /challenge challenges the PM partner); everything else is sent line by line
 * as "/pm USER, LINE", which the server runs like the line itself with USER as the PM partner.
 */
function pmBoxRefusal(policy: ToolPolicy, text: string, opts: GuardOptions, pmUser: string, clientRuns = true): string | undefined {
  const t = text.trim();
  if (!t) return undefined;
  if (clientRuns && pmBoxLocalCommand(t)) return undefined;
  if ((t.slice(0, 2) !== '//' && t.charAt(0) === '/') || t.charAt(0) === '!') {
    const space = t.indexOf(' ');
    const cmd = (space > 0 ? t.slice(1, space) : t.slice(1)).toLowerCase();
    const data = space > 0 ? t.slice(space + 1) : '';
    if (cmd === 'nick') return data.trim() ? renameRefusal(policy) : undefined;
    if (cmd === 'chal' || cmd === 'chall' || cmd === 'challenge') return opponentRefusal(policy, pmUser, 'challenge') ?? challengeFormatRefusal(policy, data);
  }
  for (const line of t.split('\n')) {
    const l = line.trim();
    if (!l) continue;
    const r = lineRefusal(policy, l, opts, { depth: 0, room: '', pmTarget: pmUser });
    if (r) return r;
  }
  return undefined;
}

function needsUser(cmd: string, policy: ToolPolicy): string {
  const users = policy.allowedOpponents!;
  const example = /^\/acc/i.test(cmd) ? ` (e.g. "${cmd} ${users[0]}")` : '';
  return `${cmd} needs a user name here: you may only battle ${users.join(', ')}, so name one of them${example}.`;
}

/** Tournaments and open games pair you with opponents (and formats) nobody chose: only without either restriction. */
function matchmakingAllowed(policy: ToolPolicy): boolean {
  return policy.allowLadder && newBattlesAllowed(policy) && !policy.allowedOpponents?.length && !policy.allowedFormats?.length;
}

function renameRefusal(policy: ToolPolicy): string | undefined {
  return policy.allowForfeit ? undefined : RENAME_FORFEITS;
}

function lineRefusal(policy: ToolPolicy, line: string, opts: GuardOptions, lc: LineContext): string | undefined {
  const c = parseCommand(line);
  if (!c) return policy.allowChat ? undefined : CHAT_DISABLED;
  if (c.broadcast && !policy.allowChat) {
    return `"!${c.id}" would post its output to everyone in the room, which counts as chatting (disabled). Use "/${c.id}" to see the result privately.`;
  }
  const r = commandRefusal(policy, c, opts, lc);
  if (r) return r;
  // the same command spelled with punctuation ("/acc-ept") is what the client's toID matching sees
  const alt = toID(c.id);
  if (alt && alt !== c.id) return commandRefusal(policy, { ...c, id: alt, kind: commandKind(alt, c.args) }, opts, lc);
  return undefined;
}

function commandRefusal(policy: ToolPolicy, c: ParsedCommand, opts: GuardOptions, lc: LineContext): string | undefined {
  const nested = (inner: string, ctx: Partial<LineContext> = {}): string | undefined => {
    if (lc.depth >= MAX_NESTING) return `/${c.id}: commands nested this deeply are not allowed.`;
    return linesRefusal(policy, inner, opts, { ...lc, ...ctx, depth: lc.depth + 1 });
  };
  switch (c.kind) {
    case 'readonly':
    case 'reject':
    case 'game':
      return undefined;
    case 'chat': {
      if (!policy.allowChat) return CHAT_DISABLED;
      // "/msg bob, /search gen9ou" runs /search, with bob as the PM partner
      if (REPLY_WRAPPERS.has(c.id)) return parseCommand(c.args) ? nested(c.args, { room: '', pmTarget: UNKNOWN_USER }) : undefined;
      if (PM_WRAPPERS.has(c.id)) {
        const inner = afterComma(c.args);
        const to = beforeComma(c.args);
        return inner && parseCommand(inner) ? nested(inner, { room: '', pmTarget: to === '~' ? null : to || UNKNOWN_USER }) : undefined;
      }
      return undefined;
    }
    case 'wrapper': {
      if (c.id === 'msgroom') {
        // "/msgroom ROOM, TEXT" runs TEXT in ROOM exactly as if it had been typed there
        const inner = afterComma(c.args);
        return inner ? nested(inner, { room: beforeComma(c.args).toLowerCase(), pmTarget: null }) : undefined;
      }
      // "/noreply /search x", "!rebroadcast !cmd" run their text; "/roomsettings search x" runs "/search x"
      if (c.id === 'roomsettings') return c.args ? nested(`/${c.args}`) : undefined;
      return c.args ? nested(c.args) : undefined;
    }
    case 'ladder':
      if (!policy.allowLadder) return LADDER_DISABLED;
      // "/search FORMAT" searches; "/search" alone only cancels the searches
      if (!newBattlesAllowed(policy) && c.args.trim()) return NEW_BATTLES_DISABLED;
      // "/search FORMAT" searches that format ("/search" alone cancels the searches)
      return policy.allowedFormats?.length && c.args.trim() ? formatRefusal(policy, c.args.trim(), 'search the ladder') : undefined;
    case 'matchmaking':
      return matchmakingAllowed(policy) ? undefined : MATCHMAKING_DISABLED;
    case 'forfeit':
      return policy.allowForfeit ? undefined : FORFEIT_DISABLED;
    case 'rename':
      return renameRefusal(policy);
    case 'leave': {
      if (policy.allowForfeit) return undefined;
      const target = c.args.trim();
      const room = target || lc.room;
      // unknown room without a target: the room the box is in (the client asks to confirm in a battle room only for the first command)
      if (room === null || isBattleRoom(room)) return LEAVE_FORFEITS;
      return undefined;
    }
    case 'battle':
      // in a battle (or where the room is not known) these are game commands; elsewhere they play room games and post to everyone
      if (lc.room === null || isBattleRoom(lc.room) || policy.allowChat) return undefined;
      return (
        `"/${c.id}" is a battle command; outside a battle room it plays the room's game (hangman …) and posts what you send to everyone, ` +
        'which counts as chatting (disabled). Type it into the battle\'s own chat box, or use the battle tools (timer, choose_move, undo_choice …).'
      );
    case 'challenge': {
      if (!newBattlesAllowed(policy)) return NEW_BATTLES_DISABLED;
      const user = c.id === 'makecustomchallenge' ? (/(?:^|\|)\s*user\s*=\s*([^|]*)/i.exec(c.args)?.[1] ?? '').trim() : beforeComma(c.args);
      const who = user ? opponentRefusal(policy, user, 'challenge') : policy.allowedOpponents?.length ? needsUser(`/${c.id}`, policy) : undefined;
      if (who) return who;
      if (!policy.allowedFormats?.length) return undefined;
      if (c.id === 'makecustomchallenge') {
        // its rules (every argument but user and format) make a custom-rules challenge
        const args = customChallengeArgs(c.args);
        const rules = [...args.keys()].filter((k) => k !== 'user' && k !== 'format');
        return formatRefusal(policy, rules.length ? `${args.get('format') ?? ''}@@@${rules.join(', ')}` : (args.get('format') ?? ''), 'challenge');
      }
      if (c.id === 'challenge' || c.id === 'chall' || c.id === 'chal') return challengeFormatRefusal(policy, afterCommaRaw(c.args));
      return undefined;
    }
    case 'accept': {
      // the server accepts the named user's challenge – or, when that user is not online, the PM partner's
      if (!newBattlesAllowed(policy)) return NEW_BATTLES_DISABLED;
      const named = beforeComma(c.args);
      const fmt = acceptCommandFormatRefusal(policy, `/${c.id}`);
      if (fmt) return fmt;
      if (!policy.allowedOpponents?.length) return undefined;
      if (!named && !lc.pmTarget) return needsUser(`/${c.id}`, policy);
      for (const u of [named, lc.pmTarget]) {
        if (!u) continue;
        if (u === UNKNOWN_USER) return `/${c.id} inside /reply would accept the challenge of whoever you last messaged; use accept_challenge instead.`;
        const r = opponentRefusal(policy, u, 'accept challenges from');
        if (r) return r;
      }
      return undefined;
    }
    case 'replay':
      return opts.localServer ? LOCAL_REPLAY_REFUSED : undefined;
    case 'other':
    default:
      if (!policy.allowChat) {
        return (
          `"/${c.id}" is not a command you may send while chatting is disabled by the operator. Allowed are read-only information ` +
          'commands (/dt, /weakness, /learn, /ds, /randbats, /calc …) and game commands (/timer, /undo, /choose …); the dedicated tools ' +
          'cover everything else.'
        );
      }
      return (
        `"/${c.id}" is not a command this harness sends (unknown commands are refused even with chatting allowed: aliases and wrappers ` +
        'can search, challenge, accept or forfeit). Use plain messages, /msg, read-only commands (/dt, /weakness …) or the dedicated tools.'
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
  /** Id of the enclosing room ('' = the main menu, 'lobby', 'battle-…'), null outside rooms. */
  room: string | null;
  /** Text of the enclosing Showdown popup (≤ 300 characters). */
  popupText: string | null;
  /** A chat or PM text box (not inside a popup). */
  chatBox: boolean;
  inMainMenu: boolean;
  /**
   * Inside a chat, PM or battle log: content the server relays from users (messages, HTML boxes,
   * bot pages), where a named button runs the room's method of that name.
   */
  inLog: boolean;
  /** A tournament box button that joins or readies up (tournament-join, -challenge-challenge, -challenge-accept). */
  tournament: string | null;
  /** Keys typed here are inserted as text (text inputs, textareas, contenteditable). */
  textEntry: boolean;
  password: boolean;
  /** Current value of a (non-password) text field. */
  value: string | null;
  /** The value was too long to read in full (it is not checked: Enter and typing are refused). */
  valueTruncated: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  /** The command a Showdown "send" / "parseCommand" button sends when clicked (its value). */
  sendText: string | null;
  /**
   * The command the enclosing form's data-submitsend sends: with the form's field values filled in
   * as the client does ("{name}"; password fields as "•••").
   */
  formSendText: string | null;
  /** Can submit its form when activated (submit button, submit/image input). */
  submits: boolean;
  /**
   * For an input in a form: every submit button of the form (incl. form= owners). Enter (implicit
   * submission) activates one of them – Chrome skips disabled ones – so all are checked.
   */
  implicitSubmits: ElementContext[];
  /** The "Work offline" button of a popup (the client's disconnected popup): activating it destroys the reconnect prompt. */
  workOffline: boolean;
  /**
   * The format a challenge or search button would use, read as the client does: in a PM window the
   * first `button[name=format]` of the window (its challenge form; for a draft, with the custom rules
   * its Best-of / Tera Type Preview / Item Clause checkboxes add as "@@@…"), for a "search" button
   * the format button of its form (the main menu's format), else the enclosing challenge / battleform
   * form's format button. Null when there is none (refused under a format restriction).
   */
  challengeFormat: string | null;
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
  const MAX_VALUE = 200_000;
  const NON_TEXT_INPUTS = ['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'hidden', 'file', 'range', 'color'];
  const ACTIVATABLE =
    'button, input, select, textarea, summary, a[href], label, [role=button], [role=link], [role=menuitem], [role=option], [role=tab], [role=checkbox], [contenteditable=""], [contenteditable=true]';

  /** The control a click on `el` activates: the closest interactive ancestor; a label's control. */
  const activation = (el: Element): Element => {
    let t: Element = el.closest(ACTIVATABLE) ?? el;
    if (t.tagName === 'LABEL') t = (t as HTMLLabelElement).control ?? t;
    return t;
  };

  /** The command a data-submitsend form sends (App.submitSend: "{name}" → the field's value). */
  const formSend = (form: HTMLFormElement): string | null => {
    let toSend = form.getAttribute('data-submitsend');
    if (toSend === null) return null;
    for (const f of Array.from(form.querySelectorAll('input[name], select[name], textarea[name], button[value]'))) {
      const fe = f as HTMLInputElement;
      const ftype = (fe.getAttribute('type') ?? '').toLowerCase();
      if (ftype === 'submit') continue;
      let v: string;
      if (fe.type === 'checkbox' && !fe.value) v = fe.checked ? 'on' : 'off';
      else if (fe.type === 'checkbox' || fe.type === 'radio') {
        if (!fe.checked) continue;
        v = String(fe.value ?? '');
      } else v = fe.type === 'password' ? '•••' : String(fe.value ?? '');
      toSend = toSend.replace(`{${fe.name}}`, v);
    }
    return toSend.replace(/\{[a-z]+\}/g, '');
  };

  const context = (el: Element, withImplicit: boolean): ElementContext => {
    const he = el as HTMLElement;
    const input = el as HTMLInputElement;
    const tag = el.tagName.toLowerCase();
    const rawType = (input as unknown as { type?: unknown }).type;
    const type = typeof rawType === 'string' ? rawType.toLowerCase() : '';
    const popup = el.closest('.ps-popup') as HTMLElement | null;
    const pm = el.closest('.pm-window');
    const roomEl = el.closest('.ps-room');
    const textEntry = tag === 'textarea' || (tag === 'input' && !NON_TEXT_INPUTS.includes(type || 'text')) || (!!he.isContentEditable && tag !== 'body' && tag !== 'html');
    const password = tag === 'input' && type === 'password';
    let value: string | null = null;
    let valueTruncated = false;
    let selectionStart: number | null = null;
    let selectionEnd: number | null = null;
    if (textEntry && !password) {
      value = tag === 'input' || tag === 'textarea' ? String(input.value ?? '') : he.innerText ?? '';
      // the full value is checked (the client sends up to 80,000 characters); beyond this, nothing is allowed
      if (value.length > MAX_VALUE) {
        value = value.slice(0, MAX_VALUE);
        valueTruncated = true;
      }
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
    const implicitSubmits: ElementContext[] = [];
    if (withImplicit && form && tag === 'input' && type !== 'submit' && type !== 'image' && type !== 'button') {
      for (const f of Array.from(form.elements)) {
        const ft = String((f as HTMLInputElement).type ?? '').toLowerCase();
        const ftag = f.tagName.toLowerCase();
        if ((ftag === 'button' && ft === 'submit') || (ftag === 'input' && (ft === 'submit' || ft === 'image'))) implicitSubmits.push(context(f, false));
        if (implicitSubmits.length >= 20) break;
      }
    }
    const tour = el.closest('.tournament-join, .tournament-challenge-challenge, .tournament-challenge-accept');
    // the format the client would use for this button (MainMenuRoom.search / acceptChallenge / makeChallenge)
    const fmtValue = (b: Element | null | undefined): string | null => {
      if (!b) return null;
      const v = (b as HTMLButtonElement).value;
      return typeof v === 'string' && v ? v : null;
    };
    let challengeFormat: string | null = null;
    if (name === 'search') challengeFormat = fmtValue(form?.querySelector('button[name=format]'));
    else if (pm) {
      // $pmWindow.find('button[name=format]').val(): the first one – normally the challenge form's
      const b = pm.querySelector('button[name=format]');
      challengeFormat = b && b.closest('.challenge') ? fmtValue(b) : null;
      if (challengeFormat && name === 'makeChallenge') {
        // a draft adds these as custom rules when they are ticked (MainMenuRoom.makeChallenge)
        const checked = (n: string) => !!(pm.querySelector(`input[name=${n}]`) as HTMLInputElement | null)?.checked;
        const rules: string[] = [];
        const bestOf = (pm.querySelector('input[name=bestofvalue]') as HTMLInputElement | null)?.value;
        if (checked('bestof') && bestOf) rules.push(`Best of = ${bestOf}`);
        if (checked('terapreview')) rules.push('Tera Type Preview');
        if (checked('itemclause')) rules.push('Item Clause = 1');
        if (rules.length) challengeFormat += `${challengeFormat.includes('@@@') ? ', ' : '@@@'}${rules.join(', ')}`;
      }
    } else challengeFormat = fmtValue(el.closest('.challenge form, form.battleform')?.querySelector('button[name=format]'));
    return {
      tag,
      name,
      type,
      label: (he.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || input.placeholder || (submits ? input.value : '') || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80),
      pmUser: pm?.getAttribute('data-userid') ?? null,
      room: roomEl && roomEl.id.startsWith('room-') ? roomEl.id.slice(5) : null,
      popupText: popup ? collapse(popup.innerText).slice(0, 300) : null,
      chatBox: textEntry && !popup && !!el.closest('form.chatbox, .pm-log-add, .chat-log-add, .battle-log-add'),
      inMainMenu: !!el.closest('.mainmenu'),
      inLog: !!el.closest('.chat-log .inner, .pm-log .inner, .battle-log .inner, .message-log'),
      tournament: tour ? (tour.className.match(/tournament-(join|challenge-challenge|challenge-accept)/)?.[1] ?? 'join') : null,
      textEntry,
      password,
      value,
      valueTruncated,
      selectionStart,
      selectionEnd,
      sendText: (tag === 'button' || tag === 'input') && (name === 'send' || name === 'parseCommand') ? (el.getAttribute('value') ?? '') : null,
      formSendText: form ? formSend(form) : null,
      submits,
      implicitSubmits,
      // the client's ReconnectPopup: `<button name="close">Work offline</button>` (type button, or submit by default)
      workOffline:
        !!popup &&
        (tag === 'button' || (tag === 'input' && ['button', 'submit'].includes(type))) &&
        /^work offline$/i.test(collapse(he.innerText || el.textContent || (tag === 'input' ? input.value : ''))),
      challengeFormat,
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

export const SECRET_ON_SCREEN =
  'The configured password is shown on the page right now, or another secret the operator configured is (as the value of a text field, ' +
  'or as text), so no screenshot is taken. Clear or close that field first; never type or paste a password yourself.';

/**
 * Whether a secret (the configured password, or another secret such as `serve`'s passphrase) is visible
 * on the page: the value of a field that is not a password field, or text. Screenshots would show it
 * (text results are redacted, images cannot be). Secrets shorter than 4 characters are not looked for.
 */
export async function secretOnScreen(page: Page, secret: string | readonly (string | undefined)[] | undefined): Promise<boolean> {
  // compared with whitespace runs collapsed on both sides (innerText shows "a  b" as "a b")
  const list = (Array.isArray(secret) ? secret : [secret])
    .filter((s): s is string => typeof s === 'string' && s.trim().length >= 4)
    .map((s) => s.replace(/\s+/g, ' ').trim());
  if (!list.length) return false;
  return page
    .evaluate((secrets) => {
      const fields = Array.from(document.querySelectorAll('input, textarea')) as HTMLInputElement[];
      const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ');
      return secrets.some(
        (s) => text.includes(s) || fields.some((f) => f.type !== 'password' && typeof f.value === 'string' && f.value.replace(/\s+/g, ' ').includes(s)),
      );
    }, list)
    .catch(() => false);
}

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

function sendRefusal(policy: ToolPolicy, text: string, opts: GuardOptions, box: ChatBox): string | undefined {
  if (!text.trim()) return undefined;
  // a button in a PM window may send to the PM partner: check both readings. Either way the text goes to
  // the server as it is (no client-side command handling), so nothing counts as handled locally.
  const r =
    chatTextRefusal(policy, text, opts, { room: box.room, direct: true }) ??
    (box.pmUser ? chatTextRefusal(policy, text, opts, { pmUser: box.pmUser, room: box.room, direct: true }) : undefined);
  if (!r) return undefined;
  const shown = text.length > 80 ? `${text.slice(0, 79)}…` : text;
  return `That control sends ${JSON.stringify(shown)} to the server. ${r}`;
}

/**
 * Named buttons inside chat/PM/battle logs (messages and HTML boxes written by users, bots and room
 * staff) that are fine to click: the client runs the room's method of the button's name, so any
 * other name could search, accept, forfeit … ("send"/"parseCommand" are checked by what they send).
 */
const LOG_SAFE_BUTTONS = new Set(['send', 'parseCommand', 'joinRoom', 'toggleMessages', 'showOtherFormats', 'openUser', 'clickUsername']);

/**
 * In a popup that mentions forfeiting (the client's ForfeitPopup: "Forfeiting makes you lose the
 * battle. Are you sure?"): whether activating the control may confirm it – it is labelled or named
 * like forfeiting, or it submits the popup's form (an unnamed submit button: the form's submit is
 * the forfeit). A named <button> runs the popup's method of that name instead and the client
 * prevents the form submission (Popup.dispatchClickButton), so the "Challenge" / "Chat" buttons of
 * the user popup of a user called "IForfeit" are not a forfeit; a button named "submit" would run
 * the submit handler and still counts.
 */
function forfeitConfirm(e: ElementContext): boolean {
  if (!e.popupText || !/forfeit/i.test(e.popupText)) return false;
  if (/forfeit/i.test(e.label) || /forfeit/i.test(e.name)) return true;
  if (e.type !== 'submit') return false;
  return !(e.tag === 'button' && e.name !== '' && e.name.toLowerCase() !== 'submit');
}

/** Whether activating (clicking) the element is allowed. Returns the refusal reason, or undefined. */
export function clickRefusal(policy: ToolPolicy, e: ElementContext | null | undefined, opts: GuardOptions = {}): string | undefined {
  if (!e) return undefined;
  if (e.workOffline) return WORK_OFFLINE_REFUSED;
  const button = e.tag === 'button';
  // the client calls the room's method named like the button, wherever the button is (a bot's PM included)
  if (button && e.name === 'search') {
    if (!policy.allowLadder) return LADDER_DISABLED;
    if (!newBattlesAllowed(policy)) return NEW_BATTLES_DISABLED;
    const f = policy.allowedFormats?.length ? formatRefusal(policy, e.challengeFormat, 'search the ladder') : undefined;
    if (f) return f;
  }
  if (button && (e.name === 'forfeit' || e.name === 'leaveBattle' || e.name === 'replacePlayer') && !policy.allowForfeit) return FORFEIT_DISABLED;
  if (button && e.name === 'logout' && !policy.allowForfeit) return RENAME_FORFEITS;
  if (button && e.name === 'joinBattle' && !matchmakingAllowed(policy)) return MATCHMAKING_DISABLED;
  if (button && e.name === 'saveReplay' && opts.localServer) return LOCAL_REPLAY_REFUSED;
  // the battle's "Rematch" opens a challenge draft for the opponent (sending it is a makeChallenge click)
  if (button && e.name === 'closeAndRematch' && !newBattlesAllowed(policy)) return NEW_BATTLES_DISABLED;
  if (e.name === 'acceptChallenge' || e.name === 'makeChallenge') {
    if (!newBattlesAllowed(policy)) return NEW_BATTLES_DISABLED;
    const verb = e.name === 'acceptChallenge' ? 'accept challenges from' : 'challenge';
    if (e.pmUser) {
      const r = opponentRefusal(policy, e.pmUser, verb);
      if (r) return r;
    } else if (policy.allowedOpponents?.length) {
      return `That button is not in a PM window, so it is not clear whom it would ${verb === 'challenge' ? 'challenge' : 'accept'}; you may only battle ${policy.allowedOpponents.join(', ')}.`;
    }
    if (policy.allowedFormats?.length) {
      const r = formatRefusal(policy, e.challengeFormat, e.name === 'acceptChallenge' ? 'accept challenges' : 'challenge');
      if (r) return r;
    }
  }
  // the tournament box's Join / Ready! buttons send /tournament join | challenge | acceptchallenge
  if (e.tournament && !matchmakingAllowed(policy)) return MATCHMAKING_DISABLED;
  if (!policy.allowForfeit && forfeitConfirm(e)) return FORFEIT_DISABLED;
  if (e.sendText !== null) {
    const r = sendRefusal(policy, e.sendText, opts, e);
    if (r) return r;
  }
  if (e.submits && e.formSendText) {
    // App.submitSend sends it without a room
    const r = sendRefusal(policy, e.formSendText, opts, { room: '' });
    if (r) return r;
  }
  if (button && e.inLog && e.name && !LOG_SAFE_BUTTONS.has(e.name)) {
    if (e.name === 'register') {
      // the client's own "[Register]" notice in a battle log (from |askreg|)
      return 'That is the client\'s "Register" prompt: registering needs a password, which this harness never types. Play under the configured account (login) instead.';
    }
    return (
      `That button is part of a message or HTML box in a chat log (written by another user, a bot or room staff): clicking it would run ` +
      `the client's "${e.name}" action, which this harness does not allow from page content. Use the dedicated tools instead.`
    );
  }
  return undefined;
}

/** Whether any of the elements is the "Work offline" button of the client's disconnected popup. */
export function isWorkOffline(...els: Array<ElementContext | null | undefined>): boolean {
  return els.some((e) => !!e?.workOffline);
}

/**
 * Why activating "Work offline" is refused, with the reconnect instructions of the page's
 * disconnected popup (assertNoReconnectPopup's message), or WORK_OFFLINE_REFUSED when the page
 * cannot be read or does not show the client's reconnect popup.
 */
export async function workOfflineRefusal(page: Page, what = 'Not clicking "Work offline"'): Promise<string> {
  try {
    await assertNoReconnectPopup(page, what);
  } catch (err) {
    if (err instanceof SiteActionError) return err.message;
  }
  return WORK_OFFLINE_REFUSED;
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
  if (e.chatBox) return e.valueTruncated ? VALUE_TOO_LONG : chatTextRefusal(policy, e.value ?? '', opts, e);
  // in a forfeit confirmation, Enter on a field submits the form (the forfeit); Enter on a button clicks it
  if (!policy.allowForfeit && e.popupText && /forfeit/i.test(e.popupText) && (e.tag === 'button' ? forfeitConfirm(e) : true)) {
    return FORFEIT_DISABLED;
  }
  if (e.tag === 'textarea' || (e.textEntry && e.tag !== 'input')) return undefined; // a new line
  const own = clickRefusal(policy, e, opts);
  if (own) return own;
  if (e.tag === 'input') {
    // implicit submission: the form's data-submitsend, and whichever of its submit buttons Enter activates
    if (e.formSendText) {
      const r = sendRefusal(policy, e.formSendText, opts, { room: '' });
      if (r) return r;
    }
    for (const b of e.implicitSubmits ?? []) {
      const r = clickRefusal(policy, b, opts);
      if (r) return r;
    }
  }
  return undefined;
}

/**
 * Whether a key press (a Playwright key name plus modifiers) inserts text into a focused field: a
 * printable key, or a paste shortcut (Ctrl/Meta+V, Shift+Insert).
 */
export function keyInsertsText(key: string, modifiers: readonly string[] = []): boolean {
  const mods = new Set(modifiers.map((m) => m.toLowerCase()));
  const shortcut = mods.has('control') || mods.has('meta') || mods.has('controlormeta');
  if (shortcut && /^(v|keyv)$/i.test(key)) return true;
  if (mods.has('shift') && /^insert$/i.test(key)) return true;
  if (shortcut || mods.has('alt')) return false;
  return [...key].length === 1 || /^(space|key[a-z]|digit\d|numpad\d|numpad(add|subtract|multiply|divide|decimal))$/i.test(key);
}

/** Whether pressing a key with `focus` focused is refused because it would type into a password field. */
export function keyTextRefusal(focus: ElementContext | null | undefined, key: string, modifiers: readonly string[] = []): string | undefined {
  return focus?.password && keyInsertsText(key, modifiers) ? PASSWORD_REFUSED : undefined;
}

/** The value a text field will have after typing `text` at its caret (replacing the selection). */
export function valueAfterTyping(e: ElementContext, text: string): string {
  const v = e.value ?? '';
  const start = Math.max(0, Math.min(e.selectionStart ?? v.length, v.length));
  const end = Math.max(start, Math.min(e.selectionEnd ?? start, v.length));
  return v.slice(0, start) + text + v.slice(end);
}

/**
 * Whether typing `text` key by key into the focused element is allowed (chat/PM boxes and password
 * fields). A line break typed into a chat box is Enter: the client sends what the box holds at that
 * moment and empties the box, so the text is judged piece by piece – the box's value with the first
 * piece typed at the caret, then every later piece on its own (the last one stays in the box, and
 * typing counts as chatting too). Callers check the box's real value again at every Enter.
 */
export function typeRefusal(policy: ToolPolicy, text: string, focus: ElementContext | null | undefined, opts: GuardOptions = {}): string | undefined {
  if (!focus) return undefined;
  if (focus.password) return PASSWORD_REFUSED;
  if (!focus.chatBox) return undefined;
  if (focus.valueTruncated) return VALUE_TOO_LONG;
  const [first = '', ...later] = text.split(/[\r\n]/);
  return chatTextRefusal(policy, valueAfterTyping(focus, first), opts, focus) ?? later.map((piece) => chatTextRefusal(policy, piece, opts, focus)).find(Boolean);
}

/** Whether setting a form control to `value` is allowed (chat boxes, password fields, guarded checkboxes/selects). */
export function formInputRefusal(policy: ToolPolicy, e: ElementContext | null | undefined, value: string, opts: GuardOptions = {}): string | undefined {
  if (!e) return undefined;
  if (e.password) return PASSWORD_REFUSED;
  if (e.chatBox) return chatTextRefusal(policy, value, opts, e);
  if (e.textEntry) return undefined;
  return clickRefusal(policy, e, opts);
}
