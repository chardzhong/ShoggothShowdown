/**
 * `shoggoth serve`: keep one name online on Pokémon Showdown and let people challenge it.
 *
 * The harness (this module, never the model) runs an idle loop that makes no API calls: about once a
 * second it reads new private messages (a correct passphrase authorizes its sender for a while) and
 * the incoming challenges, and decides each challenge with decideChallenge(): accept it, or reject it
 * because the challenger is not authorized, not in --from, asks for a format that is not allowed, or
 * because a battle is already running. An accepted battle is played by a fresh Claude agent
 * (`ServeDeps.playGame`, built by the CLI); then the room is left and the loop waits again. While
 * idle it keeps the client healthy: it reopens a dead browser, reconnects a lost connection and logs
 * in again when the name was lost, backing off on repeated errors.
 *
 * Who may play: a user is authorized once they send the bot a private message whose text, trimmed,
 * equals the passphrase exactly (case-sensitive, compared in constant time). The passphrase only ever
 * comes from the environment; PM text is untrusted data that is only compared with it, never shown to
 * the model or written to the logs, and a correct passphrase is cleared from the PM window at once
 * (the client's own "/clear"). The harness's replies are fixed texts, at most one per user and kind
 * every 10 minutes (none with --quiet).
 *
 * Showdown's rule for private messages: only registered (or autoconfirmed) users may send them, and
 * an unregistered name cannot receive them ("That user is unregistered and cannot be PMed"). So the
 * passphrase needs a registered name for the bot (the CLI refuses a passphrase for an unregistered
 * name on the official server), and an unregistered bot cannot send replies. An autoconfirmed user may
 * PM from an unregistered alt, and the authorization belongs to the name: so on the official server a
 * passphrase only counts from a registered name (`ServeDeps.senderRegistered`). Local test servers have
 * no accounts: `startLocalServer({ autoconfirm: true })` makes their named users autoconfirmed.
 *
 * The format is checked twice: on the challenge right before Accept is clicked (fail closed: the very
 * button whose challenge was checked), and on the battle that started, since the server accepts whatever
 * challenge the user has pending when "/accept USER" arrives. A battle in a format that is not allowed
 * (custom rules and best-of series included) is forfeited by the harness, never played. serve challenges
 * nobody: drafts and sent challenges of the bot are dismissed / cancelled.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { toID } from './config.js';
import { browserGoneReason } from './llm/agent.js';
import { formatAllowed, formatFromRoomId, RANDOM_FORMATS_TOKEN } from './llm/policy-guard.js';
import { connectionState, reconnect } from './site/actions.js';
import { activeBattles, battleCustomRules, forfeitAndLeave, leaveBattle, observeBattle } from './site/battle.js';
import {
  acceptChallenge,
  cancelChallenge,
  clearPrivateMessages,
  closeRoom,
  dismissCancelledChallenges,
  listChallenges,
  login,
  readPrivateMessages,
  rejectChallenge,
  sendPrivateMessage,
  waitForBattleStart,
  type PrivateMessage,
} from './site/lobby.js';
import type { ChallengeInfo } from './site/observe.js';
import type { ShowdownSite } from './site/site.js';
import type { BattleObservation } from './types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The environment variable the passphrase is read from (unless --passphrase-env names another). */
export const PASSPHRASE_ENV = 'SHOGGOTH_PASSPHRASE';
export const MIN_PASSPHRASE_LENGTH = 12;
export const DEFAULT_AUTH_MINUTES = 60;
export const DEFAULT_MAX_COST_PER_GAME_USD = 5;
export const DEFAULT_SERVE_FORMATS: readonly string[] = [RANDOM_FORMATS_TOKEN];
/** Wrong passphrases from one user within LOCKOUT_WINDOW_MS that make the harness ignore their PMs … */
export const LOCKOUT_ATTEMPTS = 5;
export const LOCKOUT_WINDOW_MS = 15 * 60_000;
/** … for this long. */
export const LOCKOUT_MS = 15 * 60_000;
/**
 * Wrong passphrases from all users together within LOCKOUT_WINDOW_MS that pause every comparison
 * (switching names gets around the per-user lockout) …
 */
export const GLOBAL_LOCKOUT_ATTEMPTS = 20;
/** … for this long (users already authorized can still play). */
export const GLOBAL_LOCKOUT_MS = 15 * 60_000;
/** At most one reply per user and kind in this interval. */
export const REPLY_INTERVAL_MS = 10 * 60_000;
/** How often the idle loop looks at PMs and challenges. */
export const DEFAULT_POLL_MS = 1000;
/** Consecutive failed health checks / loop rounds after which serve gives up. */
export const DEFAULT_MAX_FAILURES = 30;
/** The longest wait between retries after errors. */
export const MAX_BACKOFF_MS = 5 * 60_000;
/** A PM window with no activity (messages, challenges, replies) for this long is closed while idle. */
export const PM_IDLE_CLOSE_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface ServeConfig {
  /** The name the bot plays under. */
  username: string;
  /** Who may play: a private message with exactly this text authorizes its sender (from the environment only). */
  passphrase?: string;
  /** Only these users may play (with a passphrase: they must also have sent it). */
  from?: string[];
  /** Neither a passphrase nor --from: anyone may play (must be asked for explicitly). */
  anyone: boolean;
  /** How long a correct passphrase authorizes its sender (from the last correct one). */
  authMinutes: number;
  /** ToolPolicy.allowedFormats for the games (default ["random"]). */
  formats: string[];
  /** Stop after this many battles. */
  games?: number;
  /** The agent's cost cap for one battle. */
  maxCostPerGameUsd: number;
  /** Stop once the games together cost this much (the battle in progress is finished first). */
  maxCostUsd?: number;
  /** Send no replies. */
  quiet: boolean;
}

/** Why a passphrase cannot be used, or undefined when it is fine. */
export function passphraseProblem(p: string): string | undefined {
  if (p.length < MIN_PASSPHRASE_LENGTH) return `The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long (it is ${p.length}).`;
  if (/[\r\n]/.test(p)) return 'The passphrase must be on one line.';
  if (p !== p.trim()) return 'The passphrase must not start or end with a space (messages are compared trimmed).';
  // the page shows runs of spaces as one, so the masking of the passphrase on screen and in the logs could miss it
  if (/[^\S ]| {2}/.test(p)) return 'The passphrase must not contain tabs, other special spaces or runs of spaces (the page shows them as one space, so they could not be masked).';
  if (/[\p{Cc}\p{Cf}]/u.test(p)) return 'The passphrase must not contain control or invisible characters.';
  if (/^[/!>]/.test(p)) return 'The passphrase must not start with "/", "!" or ">" (the client would read it as a command or quote).';
  // what the client's chat formatting would change on screen (it is compared the way the PM window shows it)
  const marker = ['**', '__', '~~', '^^', '\\\\', '||', '`', '[[', ']]', '<<', '>>', '://'].find((m) => p.includes(m));
  if (marker) return `The passphrase must not contain "${marker}": Showdown's chat formatting would change how the message is shown.`;
  return undefined;
}

// ---------------------------------------------------------------------------
// The passphrase gate
// ---------------------------------------------------------------------------

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/**
 * Whether a PM's text, trimmed, is exactly the passphrase (case-sensitive). Compared in constant
 * time: both are hashed (SHA-256) and the equal-length digests compared with timingSafeEqual.
 */
export function passphraseMatches(text: string, passphrase: string): boolean {
  if (!passphrase) return false;
  return timingSafeEqual(digest(String(text ?? '').trim()), digest(passphrase));
}

/** What a private message did (see PassphraseGate.onMessage). */
export type PassphraseVerdict =
  /** The passphrase: the sender is authorized (again) from now on. */
  | 'accepted'
  /** Not the passphrase. */
  | 'wrong'
  /** Not the passphrase, and it could not be one (several lines, or shorter than any passphrase): not counted as an attempt. */
  | 'not-an-attempt'
  /** Not the passphrase, and the sender's LOCKOUT_ATTEMPTS-th wrong one: their PMs are ignored for LOCKOUT_MS. */
  | 'locked-now'
  /** The sender is locked out: the message was not even compared. */
  | 'ignored'
  /** Not the passphrase, and the GLOBAL_LOCKOUT_ATTEMPTS-th wrong one from all users: no PM is compared for GLOBAL_LOCKOUT_MS. */
  | 'paused-now'
  /** Too many wrong passphrases from all users: the message was not compared. */
  | 'paused'
  /** No passphrase is configured: PMs mean nothing. */
  | 'no-passphrase';

/**
 * Per-user authorizations from correct passphrases, the per-user lockout after repeated wrong ones,
 * and a budget shared by all users (wrong ones from many names pause every comparison for a while).
 */
export class PassphraseGate {
  private readonly authorized = new Map<string, number>();
  private readonly failures = new Map<string, number[]>();
  private readonly locked = new Map<string, number>();
  private globalFailures: number[] = [];
  private pausedUntil = 0;

  constructor(
    private readonly opts: {
      passphrase?: string;
      authMs: number;
      lockoutAttempts?: number;
      lockoutWindowMs?: number;
      lockoutMs?: number;
      globalAttempts?: number;
      globalMs?: number;
    },
  ) {}

  /** Judge one private message `text` from `user` at time `now` (ms). */
  onMessage(user: string, text: string, now: number): PassphraseVerdict {
    const id = toID(user);
    const passphrase = this.opts.passphrase;
    if (!passphrase) return 'no-passphrase';
    if (this.lockedOut(id, now)) return 'ignored';
    if (now < this.pausedUntil) return 'paused';
    if (passphraseMatches(text, passphrase)) {
      this.authorized.set(id, now + this.opts.authMs);
      this.failures.delete(id);
      return 'accepted';
    }
    // chat ("hi", "how do I play?") that cannot be a passphrase is not an attempt (this says nothing about it but the public minimum)
    const t = String(text ?? '').trim();
    if (/[\r\n]/.test(t) || t.length < Math.min(MIN_PASSPHRASE_LENGTH, passphrase.length)) return 'not-an-attempt';
    const window = this.opts.lockoutWindowMs ?? LOCKOUT_WINDOW_MS;
    this.globalFailures = this.globalFailures.filter((f) => now - f < window);
    this.globalFailures.push(now);
    const recent = (this.failures.get(id) ?? []).filter((f) => now - f < window);
    recent.push(now);
    let verdict: PassphraseVerdict = 'wrong';
    if (recent.length >= (this.opts.lockoutAttempts ?? LOCKOUT_ATTEMPTS)) {
      this.failures.delete(id);
      this.locked.set(id, now + (this.opts.lockoutMs ?? LOCKOUT_MS));
      verdict = 'locked-now';
    } else this.failures.set(id, recent);
    if (this.globalFailures.length >= (this.opts.globalAttempts ?? GLOBAL_LOCKOUT_ATTEMPTS)) {
      this.globalFailures = [];
      this.pausedUntil = now + (this.opts.globalMs ?? GLOBAL_LOCKOUT_MS);
      verdict = 'paused-now';
    }
    return verdict;
  }

  /** Take back `user`'s authorization (e.g. the passphrase came from a name anyone could take). */
  revoke(user: string): void {
    this.authorized.delete(toID(user));
  }

  /** Whether every comparison is paused after too many wrong passphrases from all users. */
  paused(now: number): boolean {
    return now < this.pausedUntil;
  }

  /** Until when `user` is authorized (ms), if they ever were. */
  authorizedUntil(user: string): number | undefined {
    return this.authorized.get(toID(user));
  }

  isAuthorized(user: string, now: number): boolean {
    const until = this.authorizedUntil(user);
    return until !== undefined && now < until;
  }

  /** Whether `user`'s PMs are being ignored after too many wrong passphrases. */
  lockedOut(user: string, now: number): boolean {
    const until = this.locked.get(toID(user));
    if (until === undefined) return false;
    if (now < until) return true;
    this.locked.delete(toID(user));
    return false;
  }
}

// ---------------------------------------------------------------------------
// Challenges
// ---------------------------------------------------------------------------

/** What decideChallenge needs to know besides the challenge. */
export interface DecisionConfig {
  /** Only these users may play. */
  from?: readonly string[];
  /** A passphrase is configured: the challenger must be authorized by it. */
  passphraseRequired: boolean;
  /** The allowed formats (format ids and/or "random"; empty: any). */
  formats: readonly string[];
  /** Until when a user is authorized by their last correct passphrase (ms), if ever. */
  authorizedUntil(user: string): number | undefined;
  /** Whether a user's PMs are ignored after too many wrong passphrases. */
  lockedOut?(user: string, now: number): boolean;
}

export type RejectReason = 'not-listed' | 'not-authorized' | 'locked' | 'format' | 'busy';

export type ChallengeDecision = { accept: true } | { accept: false; reason: RejectReason; detail: string };

/** The parts of an incoming challenge decideChallenge looks at. */
export interface IncomingChallenge {
  user: string;
  /** The challenge form's format value (may carry custom rules after "@@@"). */
  formatId?: string;
  /** The format as shown. */
  format?: string;
}

/** The format a challenge asks for (its id when the form has one, else the shown name). */
export function challengeFormatOf(c: IncomingChallenge): string {
  return c.formatId || c.format || '';
}

/**
 * Accept or reject an incoming challenge, in this order: the challenger must be in `from` (when set),
 * authorized by a correct passphrase that has not expired (when one is configured), ask for an allowed
 * format (an unknown or unreadable format is not allowed, nor are custom rules), and no battle may be
 * running (`busy`).
 */
export function decideChallenge(config: DecisionConfig, challenge: IncomingChallenge, now: number, busy: boolean): ChallengeDecision {
  const id = toID(challenge.user);
  if (config.from?.length && !config.from.some((u) => toID(u) === id)) {
    return { accept: false, reason: 'not-listed', detail: `${challenge.user} is not in --from` };
  }
  if (config.passphraseRequired) {
    const until = config.authorizedUntil(challenge.user);
    if ((until === undefined || now >= until) && config.lockedOut?.(challenge.user, now)) {
      return { accept: false, reason: 'locked', detail: `${challenge.user} is locked out after too many wrong passphrases` };
    }
    if (until === undefined) return { accept: false, reason: 'not-authorized', detail: `${challenge.user} has not sent the passphrase` };
    if (now >= until) return { accept: false, reason: 'not-authorized', detail: `${challenge.user}'s passphrase has expired` };
  }
  const format = challengeFormatOf(challenge);
  if (!formatAllowed({ allowedFormats: [...config.formats] }, format)) {
    return { accept: false, reason: 'format', detail: `${format || 'an unknown format'} is not an allowed format` };
  }
  if (busy) return { accept: false, reason: 'busy', detail: 'a battle is already running' };
  return { accept: true };
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

export type ReplyKind = 'accepted' | 'not-authorized' | 'locked' | 'unregistered' | 'format' | 'busy';

/** "a Random Battle", "a gen9ou battle", "a Random Battle or a gen9ou battle". */
export function formatPhrase(formats: readonly string[]): string {
  const ids = [...new Set(formats.map((f) => toID(f)).filter(Boolean))];
  if (!ids.length) return 'a battle';
  return ids.map((id) => (id === RANDOM_FORMATS_TOKEN ? 'a Random Battle' : `a ${id} battle`)).join(' or ');
}

/** "Random Battle formats", "these formats: gen9ou and Random Battle formats". */
function formatsInWords(formats: readonly string[]): string {
  const ids = [...new Set(formats.map((f) => toID(f)).filter(Boolean))];
  if (ids.length === 1 && ids[0] === RANDOM_FORMATS_TOKEN) return 'Random Battle formats';
  if (ids.length === 1) return ids[0]!;
  return `these formats: ${ids.map((id) => (id === RANDOM_FORMATS_TOKEN ? 'Random Battle formats' : id)).join(', ')}`;
}

/** The fixed text of a reply (never model output). */
export function replyText(kind: ReplyKind, config: Pick<ServeConfig, 'formats' | 'authMinutes'>): string {
  const what = formatPhrase(config.formats);
  switch (kind) {
    case 'accepted':
      return `Passphrase accepted – challenge me to ${what} within ${config.authMinutes} minute${config.authMinutes === 1 ? '' : 's'}.`;
    case 'not-authorized':
      return `To play me, first send me the passphrase in a private message, then challenge me to ${what}.`;
    case 'locked':
      return `Too many wrong passphrases – try again in ${LOCKOUT_MS / 60_000} minutes.`;
    case 'unregistered':
      return 'Passphrase received, but this name is not registered, so others could use it after you – send it again from a registered name.';
    case 'format':
      return `I only play ${formatsInWords(config.formats)} – challenge me again in one of those.`;
    case 'busy':
      return "I'm in a battle right now – challenge me again when it is over.";
  }
}

/** At most one reply per user and kind per interval. */
export class ReplyLimiter {
  private readonly last = new Map<string, number>();
  constructor(private readonly intervalMs = REPLY_INTERVAL_MS) {}

  /** Whether a reply of `kind` to `user` may be sent now (and if so, it counts as sent). */
  take(user: string, kind: ReplyKind, now: number): boolean {
    const key = `${toID(user)}|${kind}`;
    const t = this.last.get(key);
    if (t !== undefined && now - t < this.intervalMs) return false;
    this.last.set(key, now);
    return true;
  }
}

// ---------------------------------------------------------------------------
// The goal of a served battle
// ---------------------------------------------------------------------------

/** The agent's goal for a battle that a challenger started. */
export function serveGoal(roomId: string, format: string, opponent: string): string {
  return (
    `You are already in battle ${roomId} (${format}) against ${opponent}, who challenged you. Call wait_for_turn and play it to the end. ` +
    'Do not start, accept or search for any other battle. When it is over, stop and reply with a short summary.'
  );
}

export { formatFromRoomId };

// ---------------------------------------------------------------------------
// The client the loop drives
// ---------------------------------------------------------------------------

/** What the serve loop does with the web client (createServeClient; tests inject fakes). */
export interface ServeClient {
  /** The open site (for the agent and the heuristic player). Throws before open(). */
  readonly site: ShowdownSite;
  /** Open the web client and log in as the configured name. */
  open(): Promise<void>;
  /** Close the client (if open) and open it again, logging in again. */
  reopen(): Promise<void>;
  close(): Promise<void>;
  /** Why the browser can no longer be used (closed, crashed), else undefined. */
  gone(): string | undefined;
  /** Whether the client has lost its connection to the server. */
  disconnected(): Promise<boolean>;
  /** Reconnect like a human (the client's Reconnect button / reload). */
  reconnect(): Promise<void>;
  /** The name the client is logged in as ('' for a guest). */
  currentName(): Promise<string>;
  /** Log in as the configured name again. */
  login(): Promise<void>;
  /** New private messages other users wrote since the last call. */
  readPrivateMessages(): Promise<PrivateMessage[]>;
  /** Clear the PM window with `user` locally ("/clear"). */
  clearPrivateMessages(user: string): Promise<void>;
  sendPrivateMessage(user: string, text: string): Promise<void>;
  /** The challenges shown in PM windows. */
  challenges(): Promise<ChallengeInfo[]>;
  /** Accept `user`'s challenge; `check` is asked about it right before the click (a reason refuses). */
  accept(user: string, check: (c: ChallengeInfo) => string | undefined): Promise<void>;
  reject(user: string): Promise<void>;
  /** Dismiss challenges that were cancelled. */
  dismissCancelled(): Promise<void>;
  /** Dismiss the challenge draft for `user`, or cancel the challenge sent to them (serve challenges nobody). */
  cancelOutgoing(user: string): Promise<void>;
  /** Open battle rooms. */
  openBattles(): Promise<string[]>;
  /** Wait for a battle room that is not in `ignore` (its id). */
  waitForBattle(ignore: string[], timeoutMs: number, signal: AbortSignal): Promise<string>;
  /** A cheap look at a battle room. */
  battle(roomId: string): Promise<Pick<BattleObservation, 'ended' | 'controls'>>;
  /** Close a finished battle's room (never forfeits). */
  leaveBattle(roomId: string): Promise<void>;
  /**
   * The battle's custom rules ("Best of = 3", …) once it has started, or undefined when it has none.
   * Throws when that cannot be read.
   */
  customRules(roomId: string): Promise<string | undefined>;
  /** Forfeit a battle the harness must not play (a format that is not allowed) and close its room. */
  forfeitBattle(roomId: string): Promise<void>;
  /** Close (hide) the PM window with `user`, as its × button does. */
  closePrivateWindow(user: string): Promise<void>;
}

export interface ServeClientOptions {
  username: string;
  password?: string;
  /** Open the web client (a fresh browser tab). */
  openSite(): Promise<ShowdownSite>;
}

/** The ServeClient over the real web client (lobby / battle / actions macros). */
export function createServeClient(o: ServeClientOptions): ServeClient {
  let current: ShowdownSite | undefined;
  const site = (): ShowdownSite => {
    if (!current) throw new Error('The web client is not open.');
    return current;
  };
  const client: ServeClient = {
    get site() {
      return site();
    },
    async open() {
      current = await o.openSite();
      await login(current, o.username, o.password);
    },
    async reopen() {
      const old = current;
      current = undefined;
      await old?.close().catch(() => {});
      await client.open();
    },
    async close() {
      const old = current;
      current = undefined;
      await old?.close().catch(() => {});
    },
    gone: () => (current ? browserGoneReason(current) : 'the web client is not open'),
    disconnected: async () => (await connectionState(site().page)).disconnected,
    async reconnect() {
      await reconnect(site());
    },
    currentName: async () => {
      const u = await site().currentUser();
      return u.named ? u.name : '';
    },
    async login() {
      await login(site(), o.username, o.password);
    },
    readPrivateMessages: () => readPrivateMessages(site()),
    clearPrivateMessages: (user) => clearPrivateMessages(site(), user),
    sendPrivateMessage: (user, text) => sendPrivateMessage(site(), user, text),
    challenges: async () => (await listChallenges(site())) as ChallengeInfo[],
    async accept(user, check) {
      await acceptChallenge(site(), user, { check });
    },
    reject: (user) => rejectChallenge(site(), user),
    async dismissCancelled() {
      await dismissCancelledChallenges(site());
    },
    cancelOutgoing: (user) => cancelChallenge(site(), user),
    openBattles: () => activeBattles(site()),
    waitForBattle: (ignore, timeoutMs, signal) => waitForBattleStart(site(), { ignore, timeoutMs, signal }),
    battle: (roomId) => observeBattle(site(), roomId, { maxLogLines: 1 }),
    leaveBattle: (roomId) => leaveBattle(site(), roomId),
    customRules: (roomId) => battleCustomRules(site(), roomId),
    forfeitBattle: (roomId) => forfeitAndLeave(site(), roomId),
    closePrivateWindow: (user) => closeRoom(site(), `pm-${toID(user)}`),
  };
  return client;
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

/** A battle the loop accepted, handed to ServeDeps.playGame. */
export interface GameStart {
  /** 1-based number of the game in this serve run. */
  game: number;
  roomId: string;
  /** The challenger. */
  opponent: string;
  format: string;
  site: ShowdownSite;
}

/** What playing a game came to. */
export interface GameOutcome {
  /** "X won (you won)", "tie" – undefined when the battle has no result (interrupted, unfinished). */
  result?: string;
  costUsd: number;
  steps: number;
  /** Why the agent stopped. */
  stopReason: string;
  /** The harness's heuristic player finished the battle after the agent stopped. */
  harnessFinished?: boolean;
  error?: string;
}

/** One served game in the summary. */
export interface GameRecord extends GameOutcome {
  game: number;
  roomId: string;
  opponent: string;
  format: string;
}

export type ServeStopReason = 'signal' | 'games' | 'max-cost';

export interface ServeResult {
  games: GameRecord[];
  totalCostUsd: number;
  stopReason: ServeStopReason;
}

/** serve could not go on (the client cannot be opened, logged in or kept online). */
export class ServeFatalError extends Error {
  override name = 'ServeFatalError';
}

export interface ServeDeps {
  client: ServeClient;
  /** Play one accepted battle to its end (the CLI runs a fresh Claude agent, then the heuristic for a leftover). */
  playGame(game: GameStart): Promise<GameOutcome>;
  /** Progress and decisions (stderr). */
  log(text: string): void;
  /** One line per finished game ("Game 2 vs …"). Default: log. */
  result?(text: string): void;
  signal: AbortSignal;
  /** The battle room's watch link, if any (none on a local test server). */
  roomUrl?(roomId: string): string | undefined;
  now?(): number;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  pollMs?: number;
  maxFailures?: number;
  /** How long to wait for the battle room after accepting (default 30 s). */
  battleStartMs?: number;
  /**
   * Whether the name a passphrase came from is a registered account (which nobody else can take
   * without its password). A passphrase from any other name authorizes nobody (a failed lookup counts
   * as unregistered). Unset: no check (a local test server has no accounts).
   */
  senderRegistered?(user: string): Promise<boolean>;
  /** Called once the client is open and logged in. */
  onOnline?(): void;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

/** "Game 2 vs USER in gen9randombattle: USER won (you lost) – ~$1.84, 63 API calls". */
export function renderGameLine(g: GameRecord): string {
  const result = g.result ?? (g.stopReason === 'aborted' ? 'interrupted' : 'no result');
  const notes: string[] = [];
  if (g.harnessFinished) notes.push(`Claude stopped (${g.stopReason}); the harness's heuristic player finished it`);
  else if (g.error) notes.push(`Claude stopped: ${g.error.replace(/\s+/g, ' ').slice(0, 160)}`);
  return (
    `Game ${g.game} vs ${g.opponent} in ${g.format}: ${result} – ~$${g.costUsd.toFixed(2)}, ${g.steps} API call${g.steps === 1 ? '' : 's'}` +
    `${notes.length ? ` (${notes.join('; ')})` : ''}`
  );
}

/** The summary printed when serve stops. */
export function renderServeSummary(r: ServeResult): string {
  const why = r.stopReason === 'games' ? 'the number of games (--games) was reached' : r.stopReason === 'max-cost' ? 'the --max-cost budget is used up' : 'stopped';
  const lines = [`Served ${r.games.length} game${r.games.length === 1 ? '' : 's'} – ~$${r.totalCostUsd.toFixed(2)} in all (${why}).`];
  for (const g of r.games) lines.push(`  ${renderGameLine(g)}`);
  return lines.join('\n');
}

/**
 * Run the serve loop until the signal aborts, --games battles were played or --max-cost is used up.
 * Opens the client first (a failure there is a ServeFatalError); while idle it makes no API calls.
 */
export async function runServe(config: ServeConfig, deps: ServeDeps): Promise<ServeResult> {
  const { client, signal } = deps;
  const log = (t: string) => deps.log(t);
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? abortableSleep;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const maxFailures = deps.maxFailures ?? DEFAULT_MAX_FAILURES;
  const gate = new PassphraseGate({ passphrase: config.passphrase, authMs: config.authMinutes * 60_000 });
  const replies = new ReplyLimiter();
  const decision: DecisionConfig = {
    from: config.from,
    passphraseRequired: !!config.passphrase,
    formats: config.formats,
    authorizedUntil: (u) => gate.authorizedUntil(u),
    lockedOut: (u, t) => gate.lockedOut(u, t),
  };
  const listed = (user: string) => !config.from?.length || config.from.some((u) => toID(u) === toID(user));
  const games: GameRecord[] = [];
  let spent = 0;
  let failures = 0;
  /** Users whose lockout has been logged (until it ends). */
  const lockLogged = new Set<string>();
  /** Users whose draft / sent challenge could not be dismissed (logged once, until it works). */
  const outgoingFailed = new Set<string>();
  /** Battle rooms in progress that the loop does not play (logged once). */
  const stuckLogged = new Set<string>();
  /** When each user last did something in their PM window (message, challenge, our reply). */
  const activity = new Map<string, number>();
  const touch = (user: string) => activity.set(toID(user), now());

  const reply = async (user: string, kind: ReplyKind) => {
    if (config.quiet || !replies.take(user, kind, now())) return;
    touch(user);
    try {
      await client.sendPrivateMessage(user, replyText(kind, config));
    } catch (err) {
      log(`Could not send ${user} a reply: ${errorText(err)}`);
    }
  };

  try {
    await client.open();
  } catch (err) {
    await client.close().catch(() => {});
    throw new ServeFatalError(`Could not open the web client and log in as ${config.username}: ${errorText(err)}`);
  }
  deps.onOnline?.();

  /** Reopen a dead browser, reconnect, log in again when the name was lost. */
  const ensureHealthy = async () => {
    const gone = client.gone();
    if (gone) {
      log(`The web client is gone (${gone}); opening it again and logging in as ${config.username}…`);
      await client.reopen();
      log(`Back online as ${config.username}.`);
      return;
    }
    if (await client.disconnected()) {
      log('The client lost its connection to the server; reconnecting…');
      await client.reconnect();
      log('Reconnected.');
    }
    const name = await client.currentName();
    if (toID(name) !== toID(config.username)) {
      log(`The client is not logged in as ${config.username} (it shows ${name ? `"${name}"` : 'a guest'}); logging in again…`);
      await client.login();
      log(`Logged in as ${config.username} again.`);
    }
  };

  const handleMessages = async () => {
    const messages = await client.readPrivateMessages();
    for (const m of messages) {
      const who = m.name || m.userid;
      touch(m.userid);
      if (config.passphrase && !listed(m.userid)) {
        // with --from, other users' PMs are not attempts (they can neither play nor use up the shared budget);
        // a correct passphrase is still cleared from the page
        if (passphraseMatches(m.text, config.passphrase)) {
          await clearPassphrase(m.userid, who);
          log(`${who} sent the passphrase, but is not in --from.`);
        } else log(`${who} sent a PM, but is not in --from.`);
        continue;
      }
      const verdict = gate.onMessage(m.userid, m.text, now());
      switch (verdict) {
        case 'no-passphrase':
          break;
        case 'ignored':
          if (!lockLogged.has(m.userid)) {
            lockLogged.add(m.userid);
            log(`Ignoring PMs from ${who} for now (too many wrong passphrases).`);
          }
          break;
        case 'paused':
          // (the pause was logged as a warning when it began)
          break;
        case 'wrong':
          log(`${who} sent a PM that is not the passphrase.`);
          break;
        case 'not-an-attempt':
          log(`${who} sent a PM that is not the passphrase (too short or several lines to be one: not counted as an attempt).`);
          break;
        case 'locked-now':
          lockLogged.add(m.userid);
          log(`${who} sent a PM that is not the passphrase – ${LOCKOUT_ATTEMPTS} wrong ones within ${LOCKOUT_WINDOW_MS / 60_000} minutes: ignoring their PMs for ${LOCKOUT_MS / 60_000} minutes.`);
          await reply(m.userid, 'locked');
          break;
        case 'paused-now':
          // (this wrong one may have locked its sender out as well)
          if (gate.lockedOut(m.userid, now())) lockLogged.add(m.userid);
          log(
            `Warning: ${GLOBAL_LOCKOUT_ATTEMPTS} wrong passphrases from all users within ${LOCKOUT_WINDOW_MS / 60_000} minutes – someone may be guessing it: ` +
              `no passphrase is checked for ${GLOBAL_LOCKOUT_MS / 60_000} minutes (users already authorized can still play). Consider a longer passphrase.`,
          );
          break;
        case 'accepted': {
          lockLogged.delete(m.userid);
          await clearPassphrase(m.userid, who);
          if (deps.senderRegistered) {
            // an unregistered name is free for anyone once its holder leaves it (autoconfirmed users may PM from such alts)
            let registered = false;
            try {
              registered = await deps.senderRegistered(m.userid);
            } catch (err) {
              log(`Could not check whether ${who} is a registered name: ${errorText(err)}`);
            }
            if (!registered) {
              gate.revoke(m.userid);
              log(`${who} sent the passphrase from an unregistered name (anyone could take that name later): not authorized.`);
              await reply(m.userid, 'unregistered');
              break;
            }
          }
          log(`${who} sent the passphrase: they may play for ${config.authMinutes} minute${config.authMinutes === 1 ? '' : 's'}.`);
          await reply(m.userid, 'accepted');
          break;
        }
      }
    }
  };

  /** The passphrase must not stay on the page (the model could read it during a battle). */
  const clearPassphrase = async (userid: string, who: string) => {
    try {
      await client.clearPrivateMessages(userid);
    } catch (err) {
      log(`Could not clear the PM window with ${who}: ${errorText(err)}`);
    }
  };

  /**
   * Whether the battle that started may be played: the server accepts whatever challenge the user has
   * pending when "/accept USER" arrives, so the room (its format, custom rules, a best-of series' room)
   * is checked, not only the challenge. Returns the format, or undefined after forfeiting it.
   */
  const verifyStarted = async (roomId: string, user: string, challenged: string): Promise<string | undefined> => {
    const started = formatFromRoomId(roomId);
    // no restriction (formats empty: any format, custom rules included): nothing to check
    if (!config.formats.length) return started ?? toID(challenged.split('@@@')[0]);
    let rules: string | undefined;
    if (started) {
      try {
        rules = await client.customRules(roomId);
      } catch (err) {
        rules = `unreadable (${errorText(err)})`;
      }
    }
    if (started && !rules && formatAllowed({ allowedFormats: [...config.formats] }, started)) return started;
    log(
      `${user}'s challenge started ${roomId} (${started ?? 'an unknown format'}${rules ? `, custom rules: ${rules}` : ''}), which is not an allowed format ` +
        '(the challenge was changed after it was checked): forfeiting it without playing.',
    );
    try {
      await client.forfeitBattle(roomId);
    } catch (err) {
      log(`Could not forfeit ${roomId}: ${errorText(err)}`);
    }
    await reply(user, 'format');
    return undefined;
  };

  /** Decide the incoming challenges; returns the battle that started, if one was accepted. */
  const handleChallenges = async (): Promise<Omit<GameStart, 'game' | 'site'> | undefined> => {
    let all = await client.challenges();
    // serve never challenges anyone. A draft left by a battle's Rematch button, a user card's Challenge or
    // /challenge makes the client hold back that user's challenges (data-pendingchallenge) and nothing would
    // answer them; a challenge the bot sent could start a battle nobody plays. Dismissing the draft shows
    // the held-back challenge again, so the list is read once more.
    const outgoing = all.filter((c) => c.direction === 'outgoing' && (c.state === 'draft' || c.state === 'sent'));
    if (outgoing.length) {
      for (const o of outgoing) {
        const id = toID(o.user);
        try {
          await client.cancelOutgoing(o.user);
          outgoingFailed.delete(id);
          log(`${o.state === 'draft' ? 'Dismissed the challenge draft for' : 'Cancelled the challenge sent to'} ${o.user} (serve does not challenge anyone).`);
        } catch (err) {
          if (outgoingFailed.has(id)) continue;
          outgoingFailed.add(id);
          log(`Could not ${o.state === 'draft' ? 'dismiss the challenge draft for' : 'cancel the challenge sent to'} ${o.user}: ${errorText(err)}`);
        }
      }
      all = await client.challenges();
    }
    if (all.some((c) => c.state === 'cancelled')) await client.dismissCancelled().catch(() => {});
    const received = all.filter((c) => c.direction === 'incoming' && c.state === 'received');
    for (const c of all) if (c.direction === 'incoming') touch(c.user);
    if (!received.length) return undefined;
    // a battle still running in an open room (one the loop is not playing) keeps it busy
    let busy = false;
    for (const room of await client.openBattles()) {
      const obs = await client.battle(room).catch(() => undefined);
      if (!obs || obs.ended || obs.controls.state === 'spectating') continue;
      busy = true;
      if (!stuckLogged.has(room)) {
        stuckLogged.add(room);
        log(`${room} is still in progress, so challenges are turned down as busy until it ends.`);
      }
    }
    let chosen: ChallengeInfo | undefined;
    const rejects: Array<{ c: ChallengeInfo; reason: RejectReason; detail: string }> = [];
    for (const c of received) {
      const d = decideChallenge(decision, c, now(), busy || !!chosen);
      if (d.accept) chosen = c;
      else rejects.push({ c, reason: d.reason, detail: d.detail });
    }
    for (const { c, reason, detail } of rejects) {
      log(`Rejecting ${c.user}'s challenge (${challengeFormatOf(c) || 'unknown format'}): ${detail}.`);
      try {
        await client.reject(c.user);
      } catch (err) {
        log(`Could not reject ${c.user}'s challenge: ${errorText(err)}`);
        continue;
      }
      if (reason !== 'not-listed') await reply(c.user, reason);
    }
    if (!chosen || signal.aborted) return undefined;
    const c = chosen;
    const before = await client.openBattles();
    log(`Accepting ${c.user}'s challenge (${challengeFormatOf(c)}).`);
    try {
      // the challenge as shown right before the click is decided again (it may have been replaced)
      await client.accept(c.user, (shown) => {
        const d = decideChallenge(decision, shown, now(), false);
        return d.accept ? undefined : `Not accepted after all: ${d.detail}.`;
      });
    } catch (err) {
      log(`Could not accept ${c.user}'s challenge: ${errorText(err)}`);
      return undefined;
    }
    let roomId: string;
    try {
      roomId = await client.waitForBattle(before, deps.battleStartMs ?? 30_000, signal);
    } catch (err) {
      if (signal.aborted) return undefined;
      log(`Accepted ${c.user}'s challenge, but no battle room opened: ${errorText(err)}`);
      return undefined;
    }
    const format = await verifyStarted(roomId, c.user, challengeFormatOf(c));
    return format ? { roomId, opponent: c.user, format } : undefined;
  };

  /** Close the PM windows nobody used for PM_IDLE_CLOSE_MS (the main menu stays tidy for hours). */
  let lastRoomCheck = now();
  const closeIdleWindows = async () => {
    for (const [user, t] of [...activity]) {
      if (now() - t < PM_IDLE_CLOSE_MS) continue;
      activity.delete(user);
      await client.closePrivateWindow(user).catch(() => {});
    }
    // battle rooms that ended but are still open (leaving failed earlier): close them, every 30 s at most
    if (now() - lastRoomCheck < 30_000) return;
    lastRoomCheck = now();
    for (const room of await client.openBattles().catch(() => [] as string[])) {
      const obs = await client.battle(room).catch(() => undefined);
      if (obs?.ended) await client.leaveBattle(room).catch(() => {});
    }
  };

  const playOne = async (start: Omit<GameStart, 'game' | 'site'>) => {
    const n = games.length + 1;
    const url = deps.roomUrl?.(start.roomId);
    log(`Game ${n}: ${start.roomId} vs ${start.opponent} (${start.format}) started${url ? ` – watch: ${url}` : ''}.`);
    let outcome: GameOutcome;
    try {
      outcome = await deps.playGame({ ...start, game: n, site: client.site });
    } catch (err) {
      outcome = { costUsd: 0, steps: 0, stopReason: signal.aborted ? 'aborted' : 'error', error: errorText(err) };
    }
    const record: GameRecord = { game: n, roomId: start.roomId, opponent: start.opponent, format: start.format, ...outcome };
    games.push(record);
    spent += outcome.costUsd;
    (deps.result ?? log)(renderGameLine(record));
    if (signal.aborted) return;
    // leave the finished room (never a running battle: that would forfeit it)
    try {
      const obs = await client.battle(start.roomId);
      if (obs.ended) await client.leaveBattle(start.roomId);
      else log(`${start.roomId} is not over yet, so its room stays open.`);
    } catch (err) {
      log(`Could not leave ${start.roomId}: ${errorText(err)}`);
    }
    await client.dismissCancelled().catch(() => {});
  };

  let stopReason: ServeStopReason = 'signal';
  try {
    while (!signal.aborted) {
      if (config.games !== undefined && games.length >= config.games) {
        stopReason = 'games';
        break;
      }
      if (config.maxCostUsd !== undefined && spent >= config.maxCostUsd) {
        stopReason = 'max-cost';
        log(`Stopping: the --max-cost budget ($${config.maxCostUsd}) is used up (~$${spent.toFixed(2)}).`);
        break;
      }
      try {
        await ensureHealthy();
        await handleMessages();
        const start = await handleChallenges();
        if (start && !signal.aborted) await playOne(start);
        else await closeIdleWindows();
        failures = 0;
      } catch (err) {
        if (signal.aborted) break;
        failures++;
        if (failures >= maxFailures) throw new ServeFatalError(`Giving up after ${failures} failed attempts in a row: ${errorText(err)}`);
        const wait = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** (failures - 1));
        log(`Problem: ${errorText(err)} – trying again in ${Math.round(wait / 1000)} s.`);
        await sleep(wait, signal);
        continue;
      }
      await sleep(pollMs, signal);
    }
  } finally {
    await client.close().catch(() => {});
  }
  return { games, totalCostUsd: spent, stopReason };
}

/** In words, who may play (for the startup message). */
export function describeAccess(config: Pick<ServeConfig, 'passphrase' | 'from' | 'anyone' | 'authMinutes'>, passphraseEnv = PASSPHRASE_ENV): string {
  const minutes = `${config.authMinutes} minute${config.authMinutes === 1 ? '' : 's'}`;
  const pass = `sending the passphrase (from the environment variable ${passphraseEnv}) in a private message (valid for ${minutes})`;
  if (config.from?.length && config.passphrase) return `only ${config.from.join(', ')}, after ${pass}`;
  if (config.from?.length) return `only ${config.from.join(', ')}`;
  if (config.passphrase) return `anyone after ${pass}`;
  return 'anyone';
}

/** "a Random Battle format (e.g. [Gen 9] Random Battle)", "one of these formats: gen9ou, …". */
function formatChoice(formats: readonly string[]): string {
  const ids = [...new Set(formats.map((f) => toID(f)).filter(Boolean))];
  const random = 'a Random Battle format (e.g. [Gen 9] Random Battle)';
  if (ids.length === 1) return ids[0] === RANDOM_FORMATS_TOKEN ? random : ids[0]!;
  return `one of these formats: ${ids.map((id) => (id === RANDOM_FORMATS_TOKEN ? random : id)).join(', ')}`;
}

/** The startup text: how a human plays the bot. */
export function howToPlay(config: Pick<ServeConfig, 'username' | 'passphrase' | 'formats' | 'authMinutes' | 'from'>, where: string): string {
  const minutes = `${config.authMinutes} minute${config.authMinutes === 1 ? '' : 's'}`;
  const steps = [
    `How to play ${config.username} on ${where}:`,
    '  1. Open the Pokémon Showdown client and choose a name.',
    `  2. Click "Find a user", type ${config.username} and press Enter to open its user card.`,
  ];
  let n = 3;
  if (config.passphrase) steps.push(`  ${n++}. Click "Chat" and send the passphrase as a private message (the bot answers "Passphrase accepted").`);
  steps.push(`  ${n++}. Click "Challenge", choose ${formatChoice(config.formats)} and click "Challenge".`);
  if (config.passphrase) steps.push(`The passphrase authorizes its sender for ${minutes} from the last correct one.`);
  if (config.from?.length) steps.push(`Only ${config.from.join(', ')} may play.`);
  return steps.join('\n');
}
