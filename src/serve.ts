/**
 * `shoggoth serve`: keep one name online on Pokémon Showdown and let people challenge it.
 *
 * The harness (this module, never the model) runs an idle loop that makes no API calls: about once a
 * second it reads new private messages (a correct passphrase authorizes its sender for a while) and
 * the incoming challenges, and decides each challenge with decideChallenge(): accept it, or reject it
 * because the challenger is not authorized, not in --from, asks for a format that is not allowed (or
 * one serve cannot play: 4-player, best-of, custom rules), or because a battle is already running. An
 * accepted battle is played by a fresh Claude agent (`ServeDeps.playGame`, built by the CLI); then the
 * room is left and the loop waits again. A battle the bot is still a player in that this run has a claim
 * to (one it accepted whose connection was lost – still the same game, which --games and --max-cost wait
 * for –, or one the server put the name back into right after a login: a restart) is played to the end
 * first, the same way; any other battle of the name (another client of it, a player's /addplayer) is never
 * played or forfeited, only timed out. While a battle runs,
 * Showdown's own "Block Challenges" option turns new challenges down, and the battle timer is turned on
 * when the opponent stops moving; battle rooms the bot only watches are closed before challenges are
 * allowed again. While idle it keeps the client healthy: it reopens a dead browser, reconnects a lost
 * connection, logs in again when the name was lost and closes stray popups, backing off on repeated
 * errors. On a stop (Ctrl-C), a battle still running is never forfeited: its timer is turned on and one
 * fixed line says so.
 *
 * Who may play: a user is authorized once they send the bot a private message whose text, trimmed,
 * equals the passphrase exactly (case-sensitive, compared in constant time). The passphrase only ever
 * comes from the environment; PM text is untrusted data that is only compared with it, never shown to
 * the model or written to the logs, and a PM window whose log shows it is cleared (the client's own
 * "/clear") as soon as the idle loop reads it, retried until that works; no battle is accepted or
 * resumed while one is still shown. The harness's replies are fixed texts, at most one per user and
 * kind every 10 minutes (none with --quiet). Only a plain challenge is accepted (not an invitation to
 * join a running battle), and the battle that starts must be against the challenger.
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
import { formatAllowed, formatFromRoomId, NOT_ONE_VS_ONE_FORMAT, RANDOM_FORMATS_TOKEN } from './llm/policy-guard.js';
import { secretPattern } from './llm/tool-types.js';
import { connectionState, dismissBlockingPopups, reconnect } from './site/actions.js';
import { activeBattles, battleCustomRules, expiredBattles, forfeitAndLeave, leaveBattle, observeBattle, setTimer } from './site/battle.js';
import {
  acceptChallenge,
  cancelChallenge,
  clearPrivateMessages,
  closeRoom,
  dismissCancelledChallenges,
  listChallenges,
  login,
  pmWindowsMatching,
  readPrivateMessages,
  rejectChallenge,
  sendChat,
  sendPrivateMessage,
  setBlockChallenges,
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
/** The longest Claude plays one served battle (wall-clock minutes); the harness's heuristic player then finishes it. */
export const DEFAULT_MAX_GAME_MINUTES = 60;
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
/** While idle, the open battle rooms are looked at this often for one the bot is still playing (and after every reconnect). */
export const LEFTOVER_CHECK_MS = 30_000;
/** A served battle whose opponent has not moved for this long (our choice is in) gets its battle timer turned on. */
export const OPPONENT_IDLE_TIMER_MS = 2 * 60_000;
/** How often a running battle is looked at for an idle opponent. */
export const IDLE_WATCH_POLL_MS = 10_000;
/** A challenge whose Accept fails this many times in a row (it is still shown) is rejected, with the 'failed' reply. */
export const ACCEPT_ATTEMPTS = 2;
/** Games in a row in which Claude could not make a single API request: serve stops (the heuristic player would play everyone). */
export const API_FAILURE_GAMES = 3;
/**
 * After the client was opened, reopened, reconnected or logged in again: a battle the bot is a player in
 * that shows up within this long is taken as its own (the server puts the name back into its battles: a
 * restart). Any other one was not started by this run (another client of the name, a stranger's
 * /addplayer) and is never played or forfeited.
 */
export const REJOIN_GRACE_MS = 30_000;
/** How often one served battle is taken up again after the connection was lost while it ran. */
export const MAX_RESUMES_PER_BATTLE = 3;
/**
 * How long a battle whose connection was lost while it ran keeps --games and --max-cost from stopping serve
 * (it is taken up again once the client is back online; after this long it no longer waits for that).
 */
export const RESUME_WAIT_MS = 10 * 60_000;
/**
 * An accepted challenge whose battle room did not show within the wait (`battleStartMs`): a battle against
 * that challenger that shows up within this long afterwards is still the accepted one, and it is played.
 */
export const LATE_ACCEPT_MS = 5 * 60_000;
/** Reads of a battle that just started, 250 ms apart, until its opponent's name is shown (else it is not played). */
const OPPONENT_READS = 60;
/** How the site layer says that the client lost its connection (disconnectedMessage), e.g. in the heuristic finish's error. */
const DISCONNECTED_ERROR = /the client is disconnected from the game server/;
/** The one line the harness posts in a battle it has to leave unfinished when it is stopped (fixed text, never model output). */
export const STOPPED_BATTLE_TEXT =
  "Sorry – I'm being stopped and cannot finish this battle now. The battle timer is on: if I'm not back within a few minutes, you win on time.";
/** The same, when the game server is a local test server that stops together with serve (`serve --local`): the battle ends with it. */
export const SERVER_STOPPED_BATTLE_TEXT = 'Sorry – this test server stops together with me, so the battle ends here.';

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

const PAGE_TEXT_WHY =
  'It is masked in everything the model sees and screenshots are refused while it is on screen, so it must never be text the page shows.';
const PAGE_TEXT_RULE = `The passphrase must contain letters and at least one digit (so that it is no Pokémon, move, item or format name). ${PAGE_TEXT_WHY}`;
/** Words the page shows throughout a battle (room ids, format names). */
const PAGE_WORDS = /gen\s*\d|battle|random/i;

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
  // the client turns web and e-mail addresses into links ("kiwi7.net", "www.a.b", "ab.de/…", "a@b.cc"): a link is
  // a separate element of the page, so masking the passphrase as one string would miss it
  if (/[a-z0-9-][.@][a-z0-9-]/i.test(p)) {
    return 'The passphrase must not contain "." or "@" between letters or digits: the client would show that part as a link (a web or e-mail address), which could not be masked.';
  }
  // it is masked wherever it appears and screenshots are refused while it is on screen: text the page shows
  // (a Pokémon, move, item or format name) would blind the agent
  if (!/\p{L}/u.test(p) || !/\p{Nd}/u.test(p)) return PAGE_TEXT_RULE;
  const word = PAGE_WORDS.exec(p);
  if (word) return `The passphrase must not contain "${word[0]}": format names, "battle" and "random" are on the page throughout a battle. ${PAGE_TEXT_WHY}`;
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
  /** Not the passphrase, from a user who is authorized right now (they know it): chat, not counted as an attempt. */
  | 'chat'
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
 * In memory only: a restarted serve has forgotten them all (players send the passphrase again).
 */
export class PassphraseGate {
  private readonly authorized = new Map<string, number>();
  private readonly failures = new Map<string, number[]>();
  private readonly locked = new Map<string, number>();
  private globalFailures: number[] = [];
  private pauseEnds = 0;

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
    // a user who is authorized already knows the passphrase: comparing their PMs tells them nothing (also during a pause)
    const authorized = this.isAuthorized(id, now);
    if (now < this.pauseEnds && !authorized) return 'paused';
    if (passphraseMatches(text, passphrase)) {
      this.authorized.set(id, now + this.opts.authMs);
      this.failures.delete(id);
      return 'accepted';
    }
    // their chat ("good luck, have fun!", "gg, that was fun") counts neither toward their lockout nor toward the pause
    if (authorized) return 'chat';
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
      this.pauseEnds = now + (this.opts.globalMs ?? GLOBAL_LOCKOUT_MS);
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
    return now < this.pauseEnds;
  }

  /** Until when every comparison is paused (ms), or undefined when it is not. */
  pausedUntil(now: number): number | undefined {
    return now < this.pauseEnds ? this.pauseEnds : undefined;
  }

  /** Until when `user` is authorized (ms), if they ever were. */
  authorizedUntil(user: string): number | undefined {
    return this.authorized.get(toID(user));
  }

  isAuthorized(user: string, now: number): boolean {
    const until = this.authorizedUntil(user);
    return until !== undefined && now < until;
  }

  /** Until when `user`'s PMs are ignored (ms), or undefined when they are not locked out. */
  lockedUntil(user: string, now: number): number | undefined {
    return this.lockedOut(user, now) ? this.locked.get(toID(user)) : undefined;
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
  /** Whether every passphrase check is paused after too many wrong ones from all users. */
  paused?(now: number): boolean;
}

export type RejectReason = 'not-listed' | 'not-authorized' | 'locked' | 'paused' | 'invite' | 'format' | 'rules' | 'busy';

export type ChallengeDecision = { accept: true } | { accept: false; reason: RejectReason; detail: string };

/** The parts of an incoming challenge decideChallenge looks at. */
export interface IncomingChallenge {
  user: string;
  /** The challenge form's format value (may carry custom rules after "@@@"). */
  formatId?: string;
  /** The format as shown. */
  format?: string;
  /**
   * The form's first line: "<user> wants to battle!" for a challenge. An invitation to join a battle that is
   * already running (/addplayer for a user who is not in its room) reads "You're invited to join a battle (with …)".
   */
  message?: string;
}

/** The first line of a plain challenge's form (the client's default text): anything else is a custom request. */
const CHALLENGE_MESSAGE = / wants to battle!$/;

/** The format a challenge asks for (its id when the form has one, else the shown name). */
export function challengeFormatOf(c: IncomingChallenge): string {
  return c.formatId || c.format || '';
}

/**
 * Whether serve can play a format at all (a format id, maybe with "@@@rules"): not a 4-player format
 * (Free-For-All, Multi: such a challenge battle waits for more players) and not a built-in best-of
 * series ("…bo5": its later games would not be played), whatever --formats says.
 */
export function servePlayable(format: string): boolean {
  const id = toID(String(format ?? '').split('@@@')[0]);
  return !id || !NOT_ONE_VS_ONE_FORMAT.test(id);
}

/**
 * Accept or reject an incoming challenge, in this order: the challenger must be in `from` (when set),
 * authorized by a correct passphrase that has not expired (when one is configured; `locked` when they
 * are locked out, `paused` while every passphrase check is paused), send a plain challenge (`invite`: an
 * invitation to join a battle that is already running, with whoever is in it), ask for an allowed format
 * that serve can play (`format`: an unknown or unreadable format is not allowed, nor a 4-player or best-of
 * one; `rules`: an allowed format with custom rules such as a ticked "Best-of"), and no battle may be
 * running (`busy`).
 */
export function decideChallenge(config: DecisionConfig, challenge: IncomingChallenge, now: number, busy: boolean): ChallengeDecision {
  const id = toID(challenge.user);
  if (config.from?.length && !config.from.some((u) => toID(u) === id)) {
    return { accept: false, reason: 'not-listed', detail: `${challenge.user} is not in --from` };
  }
  if (config.passphraseRequired) {
    const until = config.authorizedUntil(challenge.user);
    const notAuthorized = until === undefined || now >= until;
    if (notAuthorized && config.lockedOut?.(challenge.user, now)) {
      return { accept: false, reason: 'locked', detail: `${challenge.user} is locked out after too many wrong passphrases` };
    }
    if (notAuthorized && config.paused?.(now)) {
      return {
        accept: false,
        reason: 'paused',
        detail: `passphrase checks are paused after too many wrong passphrases from all users, so ${challenge.user} could not be authorized`,
      };
    }
    if (until === undefined) return { accept: false, reason: 'not-authorized', detail: `${challenge.user} has not sent the passphrase` };
    if (now >= until) return { accept: false, reason: 'not-authorized', detail: `${challenge.user}'s passphrase has expired` };
  }
  // the client's Accept would run the invitation's own command (/acceptbattle): the bot would join that battle, against anyone
  if (challenge.message !== undefined && challenge.message.trim() && !CHALLENGE_MESSAGE.test(challenge.message.trim())) {
    return { accept: false, reason: 'invite', detail: `${challenge.user} sent an invitation to join an existing battle, not a challenge` };
  }
  const format = challengeFormatOf(challenge);
  if (!servePlayable(format)) return { accept: false, reason: 'format', detail: `${format} is a 4-player or best-of format, which serve cannot play` };
  const allowed = { allowedFormats: [...config.formats] };
  if (!formatAllowed(allowed, format)) {
    const base = format.split('@@@')[0]!.trim();
    if (format.includes('@@@') && base && formatAllowed(allowed, base)) {
      return { accept: false, reason: 'rules', detail: `${format} has custom rules (after "@@@"), which are not allowed` };
    }
    return { accept: false, reason: 'format', detail: `${format || 'an unknown format'} is not an allowed format` };
  }
  if (busy) return { accept: false, reason: 'busy', detail: 'a battle is already running' };
  return { accept: true };
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

export type ReplyKind = 'accepted' | 'not-authorized' | 'locked' | 'paused' | 'unregistered' | 'invite' | 'format' | 'rules' | 'busy' | 'failed';

/** "a Random Battle", "a gen9ou battle", "a Random Battle or a gen9ou battle". */
export function formatPhrase(formats: readonly string[]): string {
  const ids = [...new Set(formats.map((f) => toID(f)).filter(Boolean))];
  if (!ids.length) return 'a battle';
  return ids.map((id) => (id === RANDOM_FORMATS_TOKEN ? 'a Random Battle' : `a ${id} battle`)).join(' or ');
}

/**
 * (Not "1v1": Showdown's own "1v1" formats – "[Gen 9] 1v1", "[Gen 9] Challenge Cup 1v1" – are a different
 * thing, and none of them is a Random Battle format serve plays.)
 */
const RANDOM_IN_WORDS =
  'two-player Random Battle formats such as [Gen 9] Random Battle or [Gen 9] Random Doubles Battle (not 1v1, Challenge Cup, Free-For-All, Multi or Best-of)';

/** "two-player Random Battle formats such as … (…)", "these formats: gen9ou, two-player Random Battle formats …". */
function formatsInWords(formats: readonly string[]): string {
  const ids = [...new Set(formats.map((f) => toID(f)).filter(Boolean))];
  if (ids.length === 1 && ids[0] === RANDOM_FORMATS_TOKEN) return RANDOM_IN_WORDS;
  if (ids.length === 1) return ids[0]!;
  return `these formats: ${ids.map((id) => (id === RANDOM_FORMATS_TOKEN ? RANDOM_IN_WORDS : id)).join(', ')}`;
}

/**
 * The fixed text of a reply (never model output). `opts.minutes`: for 'locked' and 'paused', the minutes
 * the lockout or pause still lasts (default: all of it).
 */
export function replyText(kind: ReplyKind, config: Pick<ServeConfig, 'formats' | 'authMinutes'>, opts: { minutes?: number } = {}): string {
  const what = formatPhrase(config.formats);
  switch (kind) {
    case 'accepted':
      return `Passphrase accepted – challenge me to ${what} within ${config.authMinutes} minute${config.authMinutes === 1 ? '' : 's'}.`;
    case 'not-authorized':
      return `To play me, first send me the passphrase in a private message, then challenge me to ${what}.`;
    case 'locked': {
      // (chat counts too: someone who only chatted must learn why the passphrase they send next is ignored)
      const m = Math.max(1, Math.ceil(opts.minutes ?? LOCKOUT_MS / 60_000));
      return (
        `Too many messages that were not the passphrase – I'm ignoring your private messages for ${m} minute${m === 1 ? '' : 's'}. ` +
        'After that, send me the passphrase on its own.'
      );
    }
    case 'paused': {
      const m = Math.max(1, Math.ceil(opts.minutes ?? GLOBAL_LOCKOUT_MS / 60_000));
      return `Passphrase checks are paused for ${m} minute${m === 1 ? '' : 's'} because of too many wrong guesses – send it again on its own after that.`;
    }
    case 'unregistered':
      return 'Passphrase received, but this name is not registered, so others could use it after you – send it again from a registered name.';
    case 'invite':
      return `I only accept challenges, not invitations to join a battle – challenge me to ${what}.`;
    case 'format':
      return `I only play ${formatsInWords(config.formats)} – challenge me again in one of those.`;
    case 'rules':
      return 'Please untick "Best-of" and any other extra rules – I only play single games with the standard rules. Challenge me again without them.';
    case 'busy':
      return "I'm in a battle right now – challenge me again when it is over.";
    case 'failed':
      return `Sorry – I could not accept that challenge. Please challenge me again to ${what}.`;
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

/**
 * The agent's goal for a battle that a challenger started (`resumed`: one already in progress when the
 * loop found it, e.g. after a restart).
 */
export function serveGoal(roomId: string, format: string, opponent: string, opts: { resumed?: boolean } = {}): string {
  const who = opts.resumed ? `${opponent}. The battle is already in progress (it was started before)` : `${opponent}, who challenged you`;
  return (
    `You are already in battle ${roomId} (${format}) against ${who}. Call wait_for_turn and play it to the end. ` +
    'Do not start, accept or search for any other battle. When it is over, stop and reply with a short summary (the harness closes the room).'
  );
}

export { formatFromRoomId };

// ---------------------------------------------------------------------------
// The client the loop drives
// ---------------------------------------------------------------------------

/** What the loop reads from a battle room (ServeClient.battle). */
export type ServeBattleView = Pick<BattleObservation, 'ended' | 'controls' | 'opponent' | 'format' | 'timer' | 'logCursor'> & {
  /** The near side (yours as a player; p1 when spectating). */
  you?: Pick<BattleObservation['you'], 'player'>;
  /** Only watching (the client's battle has no side for the bot, and neither side shows its name); unset: see controls. */
  spectator?: boolean;
};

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
  /** Close stray popups (e.g. "The room … does not exist" after a reconnect). Never the disconnected popup: that throws. */
  closePopups(): Promise<void>;
  /** New private messages other users wrote since the last call. */
  readPrivateMessages(): Promise<PrivateMessage[]>;
  /**
   * The user ids of the PM windows whose log shows text that `pattern` matches, whatever kind of line
   * holds it ("/me" lines, nested ones, links). Only ids, never text.
   */
  pmWindowsShowing(pattern: RegExp): Promise<string[]>;
  /** Clear the PM window with `user` locally ("/clear"); nothing to do when there is no such window. */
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
  /** Showdown's own "Block Challenges" option (Options menu): while it is on, the server turns every challenge down itself. */
  blockChallenges(on: boolean): Promise<void>;
  /** Open battle rooms (not the ones the server has expired). */
  openBattles(): Promise<string[]>;
  /** Battle rooms the server has expired (destroyed after a long time without activity) that the client still shows. */
  expiredBattles(): Promise<string[]>;
  /** Wait for a battle room that is not in `ignore` (its id). */
  waitForBattle(ignore: string[], timeoutMs: number, signal: AbortSignal): Promise<string>;
  /** A cheap look at a battle room (read only). */
  battle(roomId: string): Promise<ServeBattleView>;
  /** Turn the battle timer on or off (the battle's Timer button). */
  setTimer(roomId: string, on: boolean): Promise<void>;
  /** Post a fixed harness line in a battle's chat (never model output). */
  sendBattleMessage(roomId: string, text: string): Promise<void>;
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
    async closePopups() {
      await dismissBlockingPopups(site().page);
    },
    readPrivateMessages: () => readPrivateMessages(site()),
    pmWindowsShowing: (pattern) => pmWindowsMatching(site(), pattern),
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
    blockChallenges: (on) => setBlockChallenges(site(), on),
    async openBattles() {
      const [open, expired] = await Promise.all([activeBattles(site()), expiredBattles(site())]);
      return open.filter((r) => !expired.includes(r));
    },
    expiredBattles: () => expiredBattles(site()),
    waitForBattle: (ignore, timeoutMs, signal) => waitForBattleStart(site(), { ignore, timeoutMs, signal }),
    battle: (roomId) => observeBattle(site(), roomId, { maxLogLines: 1 }),
    setTimer: (roomId, on) => setTimer(site(), roomId, on),
    sendBattleMessage: (roomId, text) => sendChat(site(), roomId, text),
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

/** A battle the loop accepted (or found still in progress), handed to ServeDeps.playGame. */
export interface GameStart {
  /** 1-based number of the game (battle) in this serve run: a battle taken up again after a lost connection keeps its number. */
  game: number;
  roomId: string;
  /** The challenger. */
  opponent: string;
  format: string;
  site: ShowdownSite;
  /** The battle was already in progress when the loop found it (after a restart, or one a game left behind). */
  resumed?: boolean;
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
  /**
   * Why every later game would fail the same way (e.g. the Anthropic API refuses the key): serve stops
   * after this game (ServeFatalError, exit 1) instead of letting the heuristic player play everyone.
   */
  fatal?: string;
}

/**
 * One served game (or one part of it) in the summary. `game` numbers the battles: a battle taken up again
 * after the connection was lost while it ran keeps its number (one record per part, each with its cost).
 */
export interface GameRecord extends GameOutcome {
  game: number;
  roomId: string;
  opponent: string;
  format: string;
  /** It was already in progress when the loop found it. */
  resumed?: boolean;
  /** The connection was lost while it ran, before the battle was over: it is taken up again (resumed) once the client is back online. */
  continued?: boolean;
  /** serve stopped while it was still running: it was never forfeited, and its timer was turned on (see timerOff). */
  leftUnfinished?: boolean;
  /** It was left unfinished, and its battle timer could not be turned on. */
  timerOff?: boolean;
  /** It was left unfinished, and the game server stopped together with serve (`serve --local`): the battle ended with it. */
  serverStopped?: boolean;
}

export type ServeStopReason = 'signal' | 'games' | 'max-cost' | 'fatal';

export interface ServeResult {
  games: GameRecord[];
  totalCostUsd: number;
  stopReason: ServeStopReason;
  /** stopReason 'fatal': why serve could not go on. */
  error?: string;
}

/**
 * serve could not go on (the client cannot be opened, logged in or kept online; the Anthropic API refuses
 * every request). `result`: the games played until then (none when the client could not even be opened).
 */
export class ServeFatalError extends Error {
  override name = 'ServeFatalError';
  constructor(
    message: string,
    readonly result?: ServeResult,
  ) {
    super(message);
  }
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
  /** While a battle runs: an opponent who has not moved for this long gets the battle timer turned on (default OPPONENT_IDLE_TIMER_MS). */
  opponentIdleMs?: number;
  /** How often a running battle is looked at for that (default IDLE_WATCH_POLL_MS). */
  idleWatchPollMs?: number;
  /** The sleep of that watch (default: real time; tests pass one that moves their clock). */
  watchSleep?(ms: number, signal: AbortSignal): Promise<void>;
  /** The longest each step of the hand-off at a stop may take (default 10 s; the user is waiting). */
  stopStepMs?: number;
  /**
   * Whether the name a passphrase came from is a registered account (which nobody else can take
   * without its password). A passphrase from any other name authorizes nobody (a failed lookup counts
   * as unregistered). Unset: no check (a local test server has no accounts).
   */
  senderRegistered?(user: string): Promise<boolean>;
  /**
   * The game server stops together with serve (`serve --local` started it): a battle still running at the stop
   * ends with the server, so the hand-off turns no timer on and posts SERVER_STOPPED_BATTLE_TEXT instead.
   */
  serverStopsWithServe?: boolean;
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

/** `p`, or a rejection once `ms` have passed (the work itself goes on unwatched). */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

/** An error's first line, without ANSI colour codes (Playwright appends a multi-line "Call log:" with colours). */
function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  // eslint-disable-next-line no-control-regex
  return raw.split('\n')[0]!.replace(/\x1b\[[0-9;]*m/g, '').trim() || raw;
}

/**
 * The site layer's advice for the model ("reconnect again", "take a fresh observation", what to click in the
 * disconnected popup …), which serve's operator log leaves out: serve reconnects by itself.
 */
const MODEL_HINTS = new RegExp(
  '\\s*(?:' +
    [
      'The server may be down or restarting: wait a little, then reconnect again\\.',
      'Nothing you do in the client reaches the server until then\\.',
      // disconnectedMessage (site/actions.ts)
      'Click the popup\'s "(?:Reconnect|Retry)" button \\(ref [^)]*\\), or reload the page, then take a fresh observation\\.',
      'Reload the page to reconnect, then take a fresh observation\\.',
      'Do not press Escape or "Work offline" – that removes the only reconnect prompt\\.',
      'In a battle with the timer on you have only about a minute to come back before you lose\\.',
      'Take a fresh observation[^.]*\\.',
      'Challenge someone, accept a challenge or search for a battle first, then wait again\\.',
    ].join('|') +
    ')',
  'gi',
);

/** errorText for the operator: without the hints meant for the model. */
export function operatorText(err: unknown): string {
  const t = errorText(err);
  return t.replace(MODEL_HINTS, '').trim() || t;
}

/** `text` on one line, cut at the last sentence end (else word boundary) at or before `max` characters, with "…". */
function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const sentence = head.search(/[.!?]\s[^.!?]*$/);
  if (sentence >= max / 2) return `${head.slice(0, sentence + 1)} …`;
  const space = head.lastIndexOf(' ');
  return `${(space >= max / 2 ? head.slice(0, space) : head).replace(/[\s,;:–-]+$/, '')}…`;
}

/** "Game 2 vs USER in gen9randombattle: USER won (you lost) – ~$1.84, 63 API calls". */
export function renderGameLine(g: GameRecord): string {
  const result = g.result ?? (g.stopReason === 'aborted' ? 'interrupted' : g.continued ? 'not over yet' : 'no result');
  const notes: string[] = [];
  const error = g.error ? clip(g.error, 160) : '';
  if (g.resumed) notes.push('resumed: it was already in progress');
  if (g.harnessFinished) notes.push(`Claude stopped (${g.stopReason}${error ? `: ${error}` : ''}); the harness's heuristic player finished it`);
  else if (error) notes.push(`Claude stopped: ${error}`);
  // (unless serve stopped before that: then the note below says what became of it)
  if (g.continued && !g.leftUnfinished) notes.push('connection lost – the battle goes on, resumed under the same game number, once the client is back online');
  if (g.leftUnfinished) {
    notes.push(
      g.serverStopped
        ? `${g.roomId} ended with the local test server (serve --local stops it)`
        : g.timerOff
          ? `${g.roomId} left unfinished, never forfeited; its battle timer is off (the server forfeits it after an hour offline)`
          : `${g.roomId} left unfinished: its battle timer is on, never forfeited, but normally lost on time`,
    );
  }
  return (
    `Game ${g.game} vs ${g.opponent} in ${g.format}: ${result} – ~$${g.costUsd.toFixed(2)}, ${g.steps} API call${g.steps === 1 ? '' : 's'}` +
    `${notes.length ? ` (${notes.join('; ')})` : ''}`
  );
}

/** The number of battles among the records (the parts of a battle taken up again share its game number). */
export function battleCount(games: readonly Pick<GameRecord, 'game'>[]): number {
  return new Set(games.map((g) => g.game)).size;
}

/**
 * The other player's name in a battle `username` plays: the side whose name is not the bot's. Until the bot's
 * first request the client draws p1 on the near side and p2 on the far side (an accepted challenge seats the
 * bot as p2, so it is then the far side); after it, the bot is the near side. Undefined while that cannot be
 * told: a name not shown yet (the bot's own name on the far side, the near one still missing), or both sides
 * shown and neither (or each) is the bot. A view without the near side (`you` unset) names the far side.
 */
export function otherPlayer(view: { you?: { player?: string }; opponent?: { player?: string } } | undefined, username: string): string | undefined {
  const me = toID(username);
  const far = view?.opponent?.player?.trim() ?? '';
  const near = view?.you?.player?.trim() ?? '';
  const farIsMe = !!far && toID(far) === me;
  const nearIsMe = !!near && toID(near) === me;
  if (far && near) {
    if (nearIsMe && !farIsMe) return far;
    if (farIsMe && !nearIsMe) return near;
    return undefined;
  }
  // only one name shown: the far one, unless it is the bot itself (before its first request; the near one is still missing)
  return far && !farIsMe ? far : undefined;
}

/** The summary printed when serve stops. */
export function renderServeSummary(r: ServeResult): string {
  const why =
    r.stopReason === 'games'
      ? 'the number of games (--games) was reached'
      : r.stopReason === 'max-cost'
        ? 'the --max-cost budget is used up'
        : r.stopReason === 'fatal'
          ? `stopped by a fatal error: ${r.error ?? 'unknown'}`
          : 'stopped';
  // a battle taken up again after a lost connection is one game, in several parts
  const n = battleCount(r.games);
  const lines = [`Served ${n} game${n === 1 ? '' : 's'} – ~$${r.totalCostUsd.toFixed(2)} in all (${why}).`];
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
    paused: (t) => gate.paused(t),
  };
  const listed = (user: string) => !config.from?.length || config.from.some((u) => toID(u) === toID(user));
  /** Whether a PM's text shows the passphrase (also with other spaces: the page shows runs of spaces as one). */
  const showsPassphrase = (text: string) => !!config.passphrase && secretPattern(config.passphrase).test(String(text ?? ''));
  const games: GameRecord[] = [];
  let spent = 0;
  let failures = 0;
  /** A "Problem:" line was logged: say so once a round works again. */
  let troubled = false;
  /** Users locked out whose ignored PMs have been logged (once per lockout). */
  const lockLogged = new Set<string>();
  /** Users whose PMs during a pause of all passphrase checks have been logged (once per pause). */
  const pausedLogged = new Set<string>();
  /** Users whose replies failed because the name is not registered (logged once). */
  const unregisteredLogged = new Set<string>();
  /**
   * Battle rooms this run has a claim to: battles it accepted, and battles the server put the name back into
   * right after the client was opened, reopened, reconnected or logged in (REJOIN_GRACE_MS). Only these are
   * ever played; any other battle the name is a player in (another client of the name, a stranger's
   * /addplayer) is never played or forfeited.
   */
  const adoptable = new Set<string>();
  /** Battle rooms that were not this run's, logged once. */
  const foreignLogged = new Set<string>();
  /** Until when a battle the name is a player in counts as one the server put it back into (see adoptable). */
  let rejoinUntil = 0;
  const rejoinGrace = () => {
    rejoinUntil = now() + REJOIN_GRACE_MS;
  };
  /** How often each served battle was taken up again after the connection was lost while it ran. */
  const resumes = new Map<string, number>();
  /**
   * Served battles whose connection was lost while they ran, waiting to be taken up again (room → since when):
   * meanwhile --games and --max-cost do not stop serve (the battle in progress is finished first), and new
   * challenges are turned down as busy. Dropped once the battle is taken up again, has ended, is no longer
   * open, was given up, or after RESUME_WAIT_MS.
   */
  const pendingResume = new Map<string, number>();
  /**
   * Accepted challenges whose battle room did not show within the wait: a new battle (not in `before`) against
   * that challenger within LATE_ACCEPT_MS is still the accepted one (`user`: the challenger's id).
   */
  const lateAccepts: Array<{ user: string; format: string; before: Set<string>; at: number }> = [];
  /** Rooms taken as the battle of such an accept, until it is played. */
  const lateRooms = new Map<string, (typeof lateAccepts)[number]>();
  /** A room that may be the battle of an accept whose room showed late (it is new since that accept). */
  const lateClaim = (room: string) => lateAccepts.some((e) => !e.before.has(room));
  /** Forget the claims that ran out. */
  const expireClaims = () => {
    for (const [room, since] of [...pendingResume]) if (now() - since >= RESUME_WAIT_MS) pendingResume.delete(room);
    for (let i = lateAccepts.length - 1; i >= 0; i--) if (now() - lateAccepts[i]!.at >= LATE_ACCEPT_MS) lateAccepts.splice(i, 1);
  };
  /** Users whose draft / sent challenge could not be dismissed (logged once, until it works). */
  const outgoingFailed = new Set<string>();
  /** Battle rooms in progress that the loop does not play (logged once). */
  const stuckLogged = new Set<string>();
  /** Users whose PM window still shows the passphrase: cleared every round until it works, and no battle is accepted meanwhile. */
  const uncleared = new Set<string>();
  /** Users whose failed clear has been logged (until it works). */
  const clearLogged = new Set<string>();
  let holdLogged = false;
  /** Battles played (or adopted) that were not over afterwards: their timer is turned on, and they keep the loop busy until they end. */
  const givenUp = new Set<string>();
  /** Rooms whose failed timer switch has been logged. */
  const timerLogged = new Set<string>();
  /** Expired rooms that have been logged. */
  const expiredLogged = new Set<string>();
  /** Look for a battle the bot is still playing in the next round (at the start, after every reopen, reconnect or login). */
  let leftoverDue = true;
  let lastLeftoverCheck = now();
  /** Make sure Showdown's "Block Challenges" is off in the next round (at the start, after every battle and reconnect). */
  let unblockDue = true;
  let unblockLogged = false;
  /** When each user last did something in their PM window (message, challenge, our reply). */
  const activity = new Map<string, number>();
  const touch = (user: string) => activity.set(toID(user), now());
  /** Failed accepts of challenges still shown, by user and format: one that fails ACCEPT_ATTEMPTS times in a row is rejected. */
  const acceptFailures = new Map<string, number>();
  const challengeKey = (c: IncomingChallenge) => `${toID(c.user)}|${challengeFormatOf(c)}`;
  /** Games in a row in which Claude could not make a single API request. */
  let apiFailures = 0;
  /** A ServeFatalError that carries the games played so far. */
  const fatalError = (message: string) => new ServeFatalError(message, { games, totalCostUsd: spent, stopReason: 'fatal', error: message });

  const reply = async (user: string, kind: ReplyKind) => {
    if (config.quiet || !replies.take(user, kind, now())) return;
    touch(user);
    const until = kind === 'locked' ? gate.lockedUntil(user, now()) : kind === 'paused' ? gate.pausedUntil(now()) : undefined;
    try {
      await client.sendPrivateMessage(user, replyText(kind, config, until === undefined ? {} : { minutes: (until - now()) / 60_000 }));
    } catch (err) {
      const why = operatorText(err);
      if (/cannot be PMed/i.test(why)) {
        // Showdown refuses PMs to unregistered names: such a user never sees a reply, and cannot send the passphrase either
        if (!unregisteredLogged.has(toID(user))) {
          unregisteredLogged.add(toID(user));
          log(`${user} is not registered, so they cannot get replies (and cannot send the passphrase).`);
        }
        return;
      }
      log(`Could not send ${user} a reply: ${why}`);
    }
  };

  /** Turn a battle's timer on, so that it ends (a failure is logged once per room). */
  const turnTimerOn = async (room: string): Promise<boolean> => {
    try {
      await client.setTimer(room, true);
      timerLogged.delete(room);
      return true;
    } catch (err) {
      if (!timerLogged.has(room)) {
        timerLogged.add(room);
        log(`Could not turn the battle timer on in ${room}: ${operatorText(err)}`);
      }
      return false;
    }
  };

  try {
    await client.open();
  } catch (err) {
    await client.close().catch(() => {});
    throw new ServeFatalError(`Could not open the web client and log in as ${config.username}: ${operatorText(err)}`);
  }
  rejoinGrace();
  deps.onOnline?.();

  /** Reopen a dead browser, reconnect, log in again when the name was lost; close stray popups; challenges unblocked. */
  const ensureHealthy = async () => {
    const gone = client.gone();
    if (gone) {
      log(`The web client is gone (${gone}); opening it again and logging in as ${config.username}…`);
      leftoverDue = unblockDue = true;
      await client.reopen();
      rejoinGrace();
      log(`Back online as ${config.username}.`);
    } else {
      if (await client.disconnected()) {
        log('The client lost its connection to the server; reconnecting…');
        leftoverDue = unblockDue = true;
        await client.reconnect();
        rejoinGrace();
        log('Reconnected.');
      }
      const name = await client.currentName();
      if (toID(name) !== toID(config.username)) {
        log(`The client is not logged in as ${config.username} (it shows ${name ? `"${name}"` : 'a guest'}); logging in again…`);
        leftoverDue = unblockDue = true;
        await client.login();
        rejoinGrace();
        log(`Logged in as ${config.username} again.`);
      }
    }
    // a popup left over (e.g. "The room … does not exist" after a server restart) would take every click in the PM windows
    await client.closePopups();
    // a battle (or a crash during one) may have left Showdown's "Block Challenges" on: nobody could challenge the bot
    if (unblockDue) {
      await leaveSpectated({ waitForNames: true });
      await unblockChallenges();
    }
  };

  /**
   * Close every battle room the bot only watches. While challenges are not blocked, a player of a battle
   * whose room the bot is in could seat it there with /addplayer, without asking. Leaving a watched room
   * forfeits nothing (and leaveBattle refuses a forfeit question). A room counts as watched only when
   * neither side shows the bot's name.
   */
  const leaveSpectated = async (opts: { waitForNames?: boolean } = {}) => {
    for (const room of await client.openBattles().catch(() => [] as string[])) {
      let sides: string[] = [];
      let watched = false;
      // a room opened a moment ago may not show its players' names yet: wait for them (briefly)
      for (let i = 0; i < (opts.waitForNames ? 8 : 1) && !signal.aborted; i++) {
        const obs = await client.battle(room).catch(() => undefined);
        watched = !!obs && !obs.ended && (obs.spectator ?? obs.controls.state === 'spectating');
        sides = [obs?.you?.player, obs?.opponent?.player].map((p) => toID(p ?? ''));
        if (!watched || sides.every(Boolean) || !opts.waitForNames) break;
        await abortableSleep(250, signal);
      }
      // the names still not shown, or one of them is the bot (its own battle before the first request): never left here
      if (!watched || sides.some((s) => !s) || sides.includes(toID(config.username))) continue;
      try {
        await client.leaveBattle(room);
        spectateFailed.delete(room);
        log(`Left ${room}, a battle the bot was only watching (a player could seat it there).`);
      } catch (err) {
        if (spectateFailed.has(room)) continue;
        spectateFailed.add(room);
        log(`Could not leave ${room}, a battle the bot was only watching: ${operatorText(err)}`);
      }
    }
  };
  /** Watched rooms whose failed leave has been logged. */
  const spectateFailed = new Set<string>();

  /** Turn Showdown's "Block Challenges" off (a failure is logged once; the next round tries again). */
  const unblockChallenges = async () => {
    try {
      await client.blockChallenges(false);
      unblockDue = false;
      unblockLogged = false;
    } catch (err) {
      if (!unblockLogged) {
        unblockLogged = true;
        log(`Could not make sure that challenges are not blocked (Options → Block Challenges): ${operatorText(err)} – trying again.`);
      }
    }
  };

  const handleMessages = async () => {
    const messages = await client.readPrivateMessages();
    if (!gate.paused(now())) pausedLogged.clear();
    /** Replies go out after the PM windows were cleared. */
    const queued: Array<[string, ReplyKind]> = [];
    for (const m of messages) {
      const who = m.name || m.userid;
      touch(m.userid);
      // whatever the verdict (locked out, paused, not in --from …): a PM that shows the passphrase must not stay
      // on the page, where the model could read it during a battle
      if (showsPassphrase(m.text)) uncleared.add(m.userid);
      if (config.passphrase && !listed(m.userid)) {
        // with --from, other users' PMs are not attempts (they can neither play nor use up the shared budget)
        log(passphraseMatches(m.text, config.passphrase) ? `${who} sent the passphrase, but is not in --from.` : `${who} sent a PM, but is not in --from.`);
        continue;
      }
      const verdict = gate.onMessage(m.userid, m.text, now());
      switch (verdict) {
        case 'no-passphrase':
          break;
        case 'ignored':
          if (!lockLogged.has(m.userid)) {
            lockLogged.add(m.userid);
            log(`${who} sent a PM while locked out: ignoring their PMs until the lockout ends (too many wrong passphrases; they are not checked).`);
          }
          queued.push([m.userid, 'locked']);
          break;
        case 'paused':
          // (the pause itself was logged as a warning when it began); the sender is told, so that they send it again later
          if (!pausedLogged.has(m.userid)) {
            pausedLogged.add(m.userid);
            log(`${who} sent a PM while passphrase checks are paused: it was not checked.`);
          }
          queued.push([m.userid, 'paused']);
          break;
        case 'wrong':
          log(`${who} sent a PM that is not the passphrase.`);
          break;
        case 'not-an-attempt':
          log(`${who} sent a PM that is not the passphrase (too short or several lines to be one: not counted as an attempt).`);
          break;
        case 'chat':
          log(`${who} sent a PM (they are authorized: it does not count as a wrong passphrase).`);
          break;
        case 'locked-now':
          lockLogged.delete(m.userid);
          log(`${who} sent a PM that is not the passphrase – ${LOCKOUT_ATTEMPTS} wrong ones within ${LOCKOUT_WINDOW_MS / 60_000} minutes: ignoring their PMs for ${LOCKOUT_MS / 60_000} minutes.`);
          queued.push([m.userid, 'locked']);
          break;
        case 'paused-now':
          lockLogged.delete(m.userid);
          log(
            `Warning: ${GLOBAL_LOCKOUT_ATTEMPTS} wrong passphrases from all users within ${LOCKOUT_WINDOW_MS / 60_000} minutes – someone may be guessing it: ` +
              `no passphrase is checked for ${GLOBAL_LOCKOUT_MS / 60_000} minutes (users already authorized can still play). Consider a longer passphrase.`,
          );
          // this wrong one may have locked its sender out as well: they are told so, as with 'locked-now'
          if (gate.lockedUntil(m.userid, now()) !== undefined) {
            log(`${who} sent a PM that is not the passphrase – ${LOCKOUT_ATTEMPTS} wrong ones within ${LOCKOUT_WINDOW_MS / 60_000} minutes: ignoring their PMs for ${LOCKOUT_MS / 60_000} minutes.`);
            queued.push([m.userid, 'locked']);
          }
          break;
        case 'accepted': {
          lockLogged.delete(m.userid);
          if (deps.senderRegistered) {
            // an unregistered name is free for anyone once its holder leaves it (autoconfirmed users may PM from such alts)
            let registered = false;
            try {
              registered = await deps.senderRegistered(m.userid);
            } catch (err) {
              log(`Could not check whether ${who} is a registered name: ${operatorText(err)}`);
            }
            if (!registered) {
              gate.revoke(m.userid);
              log(`${who} sent the passphrase from an unregistered name (anyone could take that name later): not authorized.`);
              queued.push([m.userid, 'unregistered']);
              break;
            }
          }
          log(`${who} sent the passphrase: they may play for ${config.authMinutes} minute${config.authMinutes === 1 ? '' : 's'}.`);
          queued.push([m.userid, 'accepted']);
          break;
        }
      }
    }
    // the passphrase can also be on the page in lines the PM reader skips or splits ("/me" lines, nested lines, links):
    // every window whose log shows it is cleared as well (without judging it: it is no attempt)
    if (config.passphrase) for (const u of await client.pmWindowsShowing(secretPattern(config.passphrase)).catch(() => [] as string[])) uncleared.add(u);
    await clearPassphrases();
    for (const [user, kind] of queued) await reply(user, kind);
  };

  /** Clear every PM window that still shows the passphrase (the model could read it during a battle); retried every round. */
  const clearPassphrases = async () => {
    for (const user of [...uncleared]) {
      try {
        await client.clearPrivateMessages(user);
        uncleared.delete(user);
        if (clearLogged.delete(user)) log(`Cleared the PM window with ${user}.`);
      } catch (err) {
        if (!clearLogged.has(user)) {
          clearLogged.add(user);
          log(`Could not clear the PM window with ${user}: ${operatorText(err)} – trying again (no battle starts until it is cleared).`);
        }
      }
    }
    if (!uncleared.size) holdLogged = false;
  };

  /**
   * Whether a battle may be played: the server accepts whatever challenge the user has pending when
   * "/accept USER" arrives, so the room (its format, custom rules, a best-of series' room) is checked,
   * not only the challenge – and so is a battle found still in progress (`leftover`). Returns the format,
   * or undefined: a battle that was just accepted is then forfeited; a leftover is never forfeited (it
   * may be another client's battle): its timer is turned on, and it keeps the loop busy until it ends.
   */
  const verifyStarted = async (roomId: string, user: string, challenged: string, opts: { leftover?: boolean } = {}): Promise<string | undefined> => {
    const started = formatFromRoomId(roomId);
    // no restriction (formats empty: any format, custom rules included): nothing to check
    if (!config.formats.length && (!started || servePlayable(started))) return started ?? toID(challenged.split('@@@')[0]);
    let rules: string | undefined;
    if (started) {
      try {
        rules = await client.customRules(roomId);
      } catch (err) {
        rules = `unreadable (${errorText(err)})`;
      }
    }
    const formatOk = !!started && servePlayable(started) && formatAllowed({ allowedFormats: [...config.formats] }, started);
    if (formatOk && !rules) return started;
    const what = `${roomId} (${started ?? 'an unknown format'}${rules ? `, custom rules: ${rules}` : ''})`;
    if (opts.leftover) {
      givenUp.add(roomId);
      const on = await turnTimerOn(roomId);
      log(
        `${what} is still in progress, but is not an allowed format: not playing it (${on ? 'its battle timer is on' : 'its battle timer could not be turned on'}; ` +
          'challenges are turned down as busy until it ends).',
      );
      return undefined;
    }
    log(`${user}'s challenge started ${what}, which is not an allowed format (the challenge was changed after it was checked): forfeiting it without playing.`);
    try {
      await client.forfeitBattle(roomId);
    } catch (err) {
      log(`Could not forfeit ${roomId}: ${operatorText(err)}`);
      // never played; it keeps the loop busy until it ends
      givenUp.add(roomId);
      await turnTimerOn(roomId);
    }
    await reply(user, formatOk && rules && !rules.startsWith('unreadable') ? 'rules' : 'format');
    return undefined;
  };

  /**
   * A battle the bot is still a player in that nobody plays (after a restart the server puts the bot back
   * into its battles; a served one whose connection was lost): it is played to the end before new
   * challenges are taken – but only one this run has a claim to (`adoptable`). Any other one (another
   * client of the name, a stranger's /addplayer) is never played or forfeited: its timer is turned on and
   * it keeps the loop busy until it ends. While a PM window still shows the passphrase, it waits (looked for
   * again in the next round). Looked for after every reopen, reconnect or login, else every LEFTOVER_CHECK_MS.
   */
  const findLeftover = async (): Promise<Omit<GameStart, 'game' | 'site'> | undefined> => {
    expireClaims();
    // a battle waiting to be taken up again, or an accept whose room showed late: looked for every round
    const due = leftoverDue || pendingResume.size > 0 || lateAccepts.length > 0;
    if (!due && now() - lastLeftoverCheck < LEFTOVER_CHECK_MS) return undefined;
    leftoverDue = false;
    // right after a login the server may still be putting the name back into its battles: look again in 5 s
    lastLeftoverCheck = due ? now() - LEFTOVER_CHECK_MS + 5_000 : now();
    const open = await client.openBattles();
    // one waiting to be taken up again that is no longer open (once the server had time to put the name back) has ended
    for (const room of [...pendingResume.keys()]) if (!open.includes(room) && now() >= rejoinUntil) pendingResume.delete(room);
    for (const room of open) {
      const obs = await client.battle(room).catch(() => undefined);
      if (!obs) continue;
      if (obs.ended) {
        pendingResume.delete(room);
        continue;
      }
      if (obs.controls.state === 'spectating') {
        // before the bot's first request in it (right after a reconnect, or a battle that just started): again next round
        if (pendingResume.has(room) || lateClaim(room)) leftoverDue = true;
        continue;
      }
      if (givenUp.has(room)) {
        // played once already (or not this run's), not over: it must end on the timer
        pendingResume.delete(room);
        if (!obs.timer.on) await turnTimerOn(room);
        continue;
      }
      const named = otherPlayer(obs, config.username);
      const opponent = named || 'the opponent';
      /** The accept whose room showed late that this battle belongs to (it is then a new battle, not a resumed one). */
      let late = lateRooms.get(room);
      if (!adoptable.has(room)) {
        if (now() < rejoinUntil) {
          // the server put the name back into it when this client logged in: a battle of an earlier run
          adoptable.add(room);
        } else if (lateClaim(room)) {
          // new since an accept whose room did not show in time: it is that battle if it is against that challenger
          if (!named) {
            leftoverDue = true;
            continue;
          }
          const i = lateAccepts.findIndex((e) => !e.before.has(room) && e.user === toID(named));
          if (i >= 0) {
            late = lateAccepts.splice(i, 1)[0]!;
            lateRooms.set(room, late);
            adoptable.add(room);
          }
        }
        if (!adoptable.has(room)) {
          givenUp.add(room);
          const on = await turnTimerOn(room);
          if (!foreignLogged.has(room)) {
            foreignLogged.add(room);
            log(
              `${room} vs ${opponent} was not started by this serve run (another client of this name, or someone seated it with /addplayer): ` +
                `not playing it; ${on ? 'its battle timer is on' : 'its battle timer could not be turned on'}, and challenges are turned down as busy until it ends.`,
            );
          }
          continue;
        }
      }
      // the battle of an accept is checked like one that started at once (a format that is not allowed is forfeited)
      const format = late
        ? await verifyStarted(room, opponent, late.format)
        : await verifyStarted(room, opponent, formatFromRoomId(room) ?? obs.format ?? '', { leftover: true });
      if (!format) {
        pendingResume.delete(room);
        lateRooms.delete(room);
        continue;
      }
      if (uncleared.size) {
        // like an accepted challenge, it waits while a PM window still shows the passphrase (the clear is retried every round)
        leftoverDue = true;
        if (!holdLogged) {
          holdLogged = true;
          log(`Not ${late ? 'starting' : 'resuming'} ${room} yet: the passphrase is still shown in the PM window with ${[...uncleared].join(', ')}, and no battle starts until it is cleared.`);
        }
        return undefined;
      }
      pendingResume.delete(room);
      lateRooms.delete(room);
      if (late) {
        log(`${room} vs ${opponent} is the battle of the challenge accepted earlier (its room opened late): playing it.`);
        return { roomId: room, opponent, format };
      }
      log(`${room} vs ${opponent} is still in progress (left over from an earlier run or game): playing it to the end before taking new challenges.`);
      return { roomId: room, opponent, format, resumed: true };
    }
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
          log(`Could not ${o.state === 'draft' ? 'dismiss the challenge draft for' : 'cancel the challenge sent to'} ${o.user}: ${operatorText(err)}`);
        }
      }
      all = await client.challenges();
    }
    if (all.some((c) => c.state === 'cancelled')) await client.dismissCancelled().catch(() => {});
    const received = all.filter((c) => c.direction === 'incoming' && c.state === 'received');
    for (const c of all) if (c.direction === 'incoming') touch(c.user);
    // failed accepts of challenges no longer shown (cancelled, changed, rejected) are forgotten
    const shown = new Set(received.map(challengeKey));
    for (const key of [...acceptFailures.keys()]) if (!shown.has(key)) acceptFailures.delete(key);
    if (!received.length) return undefined;
    // a battle still running in an open room (one the loop is not playing) keeps it busy, and so does a served battle
    // whose connection was lost while it ran, until it is taken up again
    let busy = pendingResume.size > 0;
    for (const room of await client.openBattles()) {
      const obs = await client.battle(room).catch(() => undefined);
      if (!obs || obs.ended) continue;
      if (obs.controls.state === 'spectating') {
        // before the bot's first request: the battle of an accept whose room opened late (or one to resume) is played next
        if (lateClaim(room) || pendingResume.has(room)) {
          busy = true;
          leftoverDue = true;
        }
        continue;
      }
      busy = true;
      // one the loop has not played yet is played in the next round
      if (!givenUp.has(room)) leftoverDue = true;
      if (!stuckLogged.has(room)) {
        stuckLogged.add(room);
        log(`${room} is still in progress, so challenges are turned down as busy until it ends.`);
      }
    }
    let chosen: ChallengeInfo | undefined;
    const rejects: Array<{ c: ChallengeInfo; reason: RejectReason; detail: string }> = [];
    /**
     * Acceptable, but another one is accepted first: turned down as busy only once that battle has
     * started. Until then they wait (if the accept fails, one of them is next).
     */
    const displaced: ChallengeInfo[] = [];
    // one whose accept failed before comes last, so that it does not hold up the others
    const ordered = [...received].sort((a, b) => (acceptFailures.get(challengeKey(a)) ?? 0) - (acceptFailures.get(challengeKey(b)) ?? 0));
    for (const c of ordered) {
      const d = decideChallenge(decision, c, now(), busy || !!chosen);
      if (d.accept) chosen = c;
      else if (d.reason === 'busy' && !busy) displaced.push(c);
      else rejects.push({ c, reason: d.reason, detail: d.detail });
    }
    for (const { c, reason, detail } of rejects) {
      log(`Rejecting ${c.user}'s challenge (${challengeFormatOf(c) || 'unknown format'}): ${detail}.`);
      try {
        await client.reject(c.user);
      } catch (err) {
        log(`Could not reject ${c.user}'s challenge: ${operatorText(err)}`);
        continue;
      }
      if (reason !== 'not-listed') await reply(c.user, reason);
    }
    if (!chosen || signal.aborted) return undefined;
    const c = chosen;
    if (uncleared.size) {
      // the challenge stays pending: it is accepted once the passphrase is off the page
      if (!holdLogged) {
        holdLogged = true;
        log(`Not accepting ${c.user}'s challenge yet: the passphrase is still shown in the PM window with ${[...uncleared].join(', ')}, and no battle starts until it is cleared.`);
      }
      return undefined;
    }
    // every room already shown (expired ones too) is not the battle this accept starts
    const before = [...(await client.openBattles()), ...(await client.expiredBattles().catch(() => [] as string[]))];
    log(`Accepting ${c.user}'s challenge (${challengeFormatOf(c)}).`);
    const key = challengeKey(c);
    try {
      // the challenge as shown right before the click is decided again (it may have been replaced)
      await client.accept(c.user, (shown) => {
        // stopped meanwhile: no new battle (nobody would play it)
        if (signal.aborted) return 'serve is stopping, so it was not accepted.';
        const d = decideChallenge(decision, shown, now(), false);
        return d.accept ? undefined : `Not accepted after all: ${d.detail}.`;
      });
      acceptFailures.delete(key);
    } catch (err) {
      if (signal.aborted) {
        log(`Stopping: ${c.user}'s challenge was not accepted.`);
        return undefined;
      }
      // still shown, it would be picked (and fail) again every round, holding up everyone else
      const failed = (acceptFailures.get(key) ?? 0) + 1;
      if (failed < ACCEPT_ATTEMPTS) {
        acceptFailures.set(key, failed);
        log(`Could not accept ${c.user}'s challenge: ${operatorText(err)} (if it is still there, it is tried once more).`);
        return undefined;
      }
      acceptFailures.delete(key);
      log(`Could not accept ${c.user}'s challenge again: ${operatorText(err)} – rejecting it.`);
      try {
        await client.reject(c.user);
      } catch (e) {
        log(`Could not reject ${c.user}'s challenge: ${operatorText(e)}`);
        return undefined;
      }
      await reply(c.user, 'failed');
      return undefined;
    }
    let roomId: string;
    const startMs = deps.battleStartMs ?? 30_000;
    try {
      roomId = await client.waitForBattle(before, startMs, signal);
    } catch {
      if (!signal.aborted) {
        // the room may still open (the server is slow, or it shows the battle before the bot's first request): its claim is kept
        lateAccepts.push({ user: toID(c.user), format: challengeFormatOf(c), before: new Set(before), at: now() });
        leftoverDue = true;
        log(
          `Accepted ${c.user}'s challenge, but no battle room opened within ${Math.round(startMs / 1000)} s yet (the challenger may have cancelled it); ` +
            `if its battle still starts within ${LATE_ACCEPT_MS / 60_000} minutes, it is played. Waiting for challenges again.`,
        );
        return undefined;
      }
      // stopped right after the click: the battle may have started anyway, so find its room (it is reported and handed off)
      const fresh = (await client.openBattles().catch(() => [] as string[])).filter((r) => !before.includes(r));
      if (!fresh.length) {
        log(`Stopped right after accepting ${c.user}'s challenge; its battle room had not opened yet.`);
        return undefined;
      }
      roomId = fresh[fresh.length - 1]!;
    }
    // stopped: the battle is reported, not checked or played (the hand-off turns its timer on)
    if (signal.aborted) return { roomId, opponent: c.user, format: formatFromRoomId(roomId) ?? toID(challengeFormatOf(c).split('@@@')[0]) };
    const format = await verifyStarted(roomId, c.user, challengeFormatOf(c));
    // forfeited: the others still wait, and one of them is next
    if (!format) return undefined;
    // the battle must be against the challenger: Accept runs whatever the user has pending, and an invitation to
    // join a battle (swapped in after the check) would seat the bot in someone else's battle
    const opponent = await startedOpponent(roomId);
    if (signal.aborted) return { roomId, opponent: opponent ?? c.user, format };
    if (!opponent || toID(opponent) !== toID(c.user)) {
      log(
        opponent
          ? `${c.user}'s challenge started ${roomId} against ${opponent}, not against ${c.user} (an invitation to join another battle): forfeiting it without playing.`
          : `${c.user}'s challenge started ${roomId}, but its opponent's name could not be read: forfeiting it without playing.`,
      );
      try {
        await client.forfeitBattle(roomId);
      } catch (err) {
        log(`Could not forfeit ${roomId}: ${operatorText(err)}`);
        givenUp.add(roomId);
        await turnTimerOn(roomId);
      }
      await reply(c.user, opponent ? 'invite' : 'failed');
      return undefined;
    }
    adoptable.add(roomId);
    if (!signal.aborted) {
      for (const d of displaced) {
        log(`Rejecting ${d.user}'s challenge (${challengeFormatOf(d) || 'unknown format'}): a battle is already running.`);
        try {
          await client.reject(d.user);
        } catch (err) {
          log(`Could not reject ${d.user}'s challenge: ${operatorText(err)}`);
          continue;
        }
        await reply(d.user, 'busy');
      }
    }
    return { roomId, opponent, format };
  };

  /**
   * The opponent's name in a battle that just started, once the room shows it (bounded; undefined when it never
   * does): the side that is not the bot (before the bot's first request the bot is the far side, see otherPlayer).
   */
  const startedOpponent = async (roomId: string): Promise<string | undefined> => {
    for (let i = 0; i < OPPONENT_READS && !signal.aborted; i++) {
      const obs = await client.battle(roomId).catch(() => undefined);
      const name = otherPlayer(obs, config.username);
      if (name) return name;
      await abortableSleep(250, signal);
    }
    return undefined;
  };

  /** Close the PM windows nobody used for PM_IDLE_CLOSE_MS (the main menu stays tidy for hours). */
  let lastRoomCheck = now();
  const closeIdleWindows = async () => {
    for (const [user, t] of [...activity]) {
      // (closing only hides a PM window: one that still shows the passphrase stays until it is cleared)
      if (now() - t < PM_IDLE_CLOSE_MS || uncleared.has(user)) continue;
      activity.delete(user);
      await client.closePrivateWindow(user).catch(() => {});
    }
    // battle rooms that ended but are still open (leaving failed earlier): close them, every 30 s at most
    if (now() - lastRoomCheck < 30_000) return;
    lastRoomCheck = now();
    // and rooms the server destroyed for inactivity (the client keeps them; closing one forfeits nothing)
    for (const room of await client.expiredBattles().catch(() => [] as string[])) {
      givenUp.delete(room);
      if (!expiredLogged.has(room)) {
        expiredLogged.add(room);
        log(`${room} has expired on the server (no activity for a long time): closing its room.`);
      }
      await client.leaveBattle(room).catch(() => {});
    }
    for (const room of await client.openBattles().catch(() => [] as string[])) {
      const obs = await client.battle(room).catch(() => undefined);
      if (obs?.ended) {
        await client.leaveBattle(room).catch(() => {});
        givenUp.delete(room);
      }
    }
    // and battles the bot only watches (a player there could seat it with /addplayer)
    await leaveSpectated();
  };

  /**
   * While a battle runs: when the opponent has not moved for opponentIdleMs while our choice is in (the
   * controls say "waiting"), turn the battle timer on, so that an opponent who left (closed the browser,
   * went away) loses on time instead of keeping the bot in the battle. Otherwise it only reads the room:
   * the agent drives the page.
   */
  const watchOpponent = async (start: Omit<GameStart, 'game' | 'site'>, stop: AbortSignal) => {
    const idleMs = deps.opponentIdleMs ?? OPPONENT_IDLE_TIMER_MS;
    const every = deps.idleWatchPollMs ?? IDLE_WATCH_POLL_MS;
    const nap = deps.watchSleep ?? abortableSleep;
    let since = now();
    let cursor: number | undefined;
    while (!stop.aborted) {
      await nap(every, stop);
      if (stop.aborted) return;
      let obs: ServeBattleView;
      try {
        obs = await client.battle(start.roomId);
      } catch {
        continue;
      }
      if (obs.ended) return;
      if (obs.controls.state !== 'waiting' || obs.logCursor !== cursor || obs.timer.on) {
        cursor = obs.logCursor;
        since = now();
        continue;
      }
      if (now() - since < idleMs) continue;
      const minutes = idleMs / 60_000;
      const span = Number.isInteger(minutes) ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${Math.round(idleMs / 1000)} s`;
      log(`${start.opponent} has not moved in ${start.roomId} for ${span}: turning the battle timer on (an opponent who left then loses on time).`);
      await turnTimerOn(start.roomId);
      since = now();
    }
  };

  /** The game number of a battle: a battle taken up again keeps the number it had (one game in several parts). */
  const gameNumber = (roomId: string) => games.find((g) => g.roomId === roomId)?.game ?? battleCount(games) + 1;

  const playOne = async (start: Omit<GameStart, 'game' | 'site'>) => {
    const n = gameNumber(start.roomId);
    const url = deps.roomUrl?.(start.roomId);
    log(`Game ${n}: ${start.roomId} vs ${start.opponent} (${start.format}) ${start.resumed ? 'resumed' : 'started'}${url ? ` – watch: ${url}` : ''}.`);
    // while it runs, Showdown itself turns new challenges down ("The user '…' is not accepting challenges right now.");
    // it is turned off again as soon as the game is over (else in the next round)
    unblockDue = true;
    try {
      await client.blockChallenges(true);
    } catch (err) {
      log(`Could not block challenges during the battle (Options → Block Challenges): ${operatorText(err)}`);
    }
    const stopWatch = new AbortController();
    const watching = watchOpponent(start, stopWatch.signal);
    let outcome: GameOutcome;
    try {
      outcome = await deps.playGame({ ...start, game: n, site: client.site });
    } catch (err) {
      outcome = { costUsd: 0, steps: 0, stopReason: signal.aborted ? 'aborted' : 'error', error: operatorText(err) };
    } finally {
      stopWatch.abort();
      await watching;
    }
    const record: GameRecord = { game: n, roomId: start.roomId, opponent: start.opponent, format: start.format, ...(start.resumed ? { resumed: true } : {}), ...outcome };
    games.push(record);
    spent += outcome.costUsd;
    /** The game line (once it is known whether the battle goes on after a lost connection). */
    const report = () => (deps.result ?? log)(renderGameLine(record));
    // an API error every game would hit (a revoked key, no credit, an unknown model): stop rather than let the heuristic
    // player play every challenger; several games in a row without a single API request count as such, too
    apiFailures = outcome.stopReason === 'error' && outcome.steps === 0 && /^Anthropic API/.test(outcome.error ?? '') ? apiFailures + 1 : 0;
    const fatal = outcome.fatal
      ? `Stopping: ${outcome.fatal}.`
      : apiFailures >= API_FAILURE_GAMES
        ? `Stopping: Claude could not make a single API request in ${apiFailures} games in a row (the last: ${outcome.error}).`
        : undefined;
    // stopped: the hand-off below turns the timer on if the battle is still running (it is never left: that would forfeit it);
    // a fatal cause found in this game is still the reason serve stops (exit 1)
    if (signal.aborted) {
      report();
      if (fatal) throw fatalError(fatal);
      return;
    }
    // before challenges are welcome again: a battle the agent opened to watch is closed (a player there could seat the bot)
    await leaveSpectated({ waitForNames: true });
    // challenges are welcome again at once (a battle still running keeps them busy below, with the busy reply)
    await unblockChallenges();
    // leave the finished room (never a running battle: that would forfeit it); the agent may have closed it itself
    try {
      if ((await client.openBattles()).includes(start.roomId)) {
        const obs = await client.battle(start.roomId);
        const resumed = resumes.get(start.roomId) ?? 0;
        // offline now, or it was when the game stopped (the heuristic finish gives up at once then; the client may be back already)
        const offline = () =>
          client.gone() !== undefined || DISCONNECTED_ERROR.test(outcome.error ?? '') || client.disconnected().catch(() => false);
        if (obs.ended) await client.leaveBattle(start.roomId);
        else if (resumed < MAX_RESUMES_PER_BATTLE && (await offline())) {
          // nobody could play it while the client was offline: once the next round has reconnected, it is taken up again
          // (as the same game; --games and --max-cost wait for it, and challenges are turned down as busy meanwhile)
          resumes.set(start.roomId, resumed + 1);
          pendingResume.set(start.roomId, now());
          record.continued = true;
          leftoverDue = true;
          log(`${start.roomId} is not over yet, but the client lost its connection: it is played to the end once the client is back online.`);
        } else {
          givenUp.add(start.roomId);
          const on = obs.timer.on || (await turnTimerOn(start.roomId));
          log(
            `${start.roomId} is not over yet; ${on ? 'its battle timer is on, so that it ends' : 'its battle timer could not be turned on'} ` +
              '(challenges are turned down as busy until it ends).',
          );
        }
      }
    } catch (err) {
      log(`Could not leave ${start.roomId}: ${operatorText(err)}`);
    }
    report();
    await client.dismissCancelled().catch(() => {});
    if (fatal) throw fatalError(fatal);
  };

  /** A battle that started just as serve was stopped: reported as interrupted, never played (the hand-off turns its timer on). */
  const recordInterrupted = (start: Omit<GameStart, 'game' | 'site'>) => {
    const record: GameRecord = { game: gameNumber(start.roomId), roomId: start.roomId, opponent: start.opponent, format: start.format, costUsd: 0, steps: 0, stopReason: 'aborted' };
    games.push(record);
    log(`Game ${record.game}: ${start.roomId} vs ${start.opponent} (${start.format}) started just as serve was stopped; it is not played.`);
    (deps.result ?? log)(renderGameLine(record));
  };

  /**
   * serve stops (Ctrl-C, --games, --max-cost, a fatal error) while the bot is still a player in a running
   * battle: it is never forfeited or left. Its timer is turned on (so it ends: serve started again with this
   * name in time plays it to the end, else the opponent wins on time), one fixed line in the battle says so
   * (none with --quiet), and the summary names the room. A client that lost its connection while such a battle
   * ran reconnects first. With a game server that stops together with serve (`serve --local`) the battle ends
   * with it: no timer, and SERVER_STOPPED_BATTLE_TEXT instead. Every step is bounded.
   */
  const handOff = async () => {
    if (client.gone()) return;
    const step = deps.stopStepMs ?? 10_000;
    const local = !!deps.serverStopsWithServe;
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    /** Served battles that may still be running: one waiting to be taken up again, and the one that was being played. */
    const unfinished = new Set(pendingResume.keys());
    const last = games.at(-1);
    if (last && last.result === undefined) unfinished.add(last.roomId);
    if (!local && unfinished.size && (await withTimeout(client.disconnected(), step, 'checking the connection').catch(() => false))) {
      // offline, nothing can be turned on or posted: reconnect (and log in) first; the server then puts the name back into its battles
      log('The client is offline: reconnecting to hand the unfinished battle over…');
      try {
        await withTimeout(client.reconnect(), 3 * step, 'reconnecting');
        if (toID(await withTimeout(client.currentName(), step, 'reading the name')) !== toID(config.username)) {
          await withTimeout(client.login(), 3 * step, 'logging in');
        }
        for (const until = Date.now() + step; Date.now() < until; await pause(250)) {
          const open = await withTimeout(client.openBattles(), step, 'listing the battle rooms').catch(() => [] as string[]);
          if ([...unfinished].every((r) => open.includes(r))) break;
        }
      } catch (err) {
        log(`Could not reconnect: ${operatorText(err)}`);
      }
    }
    let rooms: string[];
    try {
      rooms = await withTimeout(client.openBattles(), step, 'listing the battle rooms');
    } catch {
      return;
    }
    const look = (room: string) => withTimeout(client.battle(room), step, 'looking at the battle').catch(() => undefined);
    for (const room of rooms) {
      // only a battle this run played or would play is handed off: one that is not this run's (another client of the name …)
      // or that it never plays (a format that is not allowed) keeps the timer findLeftover turned on
      const claimed = games.some((g) => g.roomId === room) || (!givenUp.has(room) && (adoptable.has(room) || now() < rejoinUntil));
      const late = !claimed && !givenUp.has(room) && lateClaim(room);
      if (!claimed && !late) continue;
      let obs = await look(room);
      // right after a reconnect (or before the first request of a battle that opened late) the bot's own battle shows the
      // spectator controls until its request comes: wait for it, briefly
      if (unfinished.has(room) || late) {
        for (const until = Date.now() + step; obs && !obs.ended && obs.controls.state === 'spectating' && Date.now() < until; ) {
          await pause(250);
          obs = await look(room);
        }
      }
      if (!obs || obs.ended || obs.controls.state === 'spectating') continue;
      const named = otherPlayer(obs, config.username);
      // the battle of an accept whose room opened late: only if it is against that challenger
      if (late && !lateAccepts.some((e) => !e.before.has(room) && e.user === toID(named ?? ''))) continue;
      const opponent = named || 'the opponent';
      if (local) {
        // the test server stops with serve: the battle ends with it (a timer would change nothing)
        if (!config.quiet) await withTimeout(client.sendBattleMessage(room, SERVER_STOPPED_BATTLE_TEXT), step, 'posting the line').catch(() => {});
        for (const g of games) {
          if (g.roomId !== room) continue;
          g.leftUnfinished = true;
          g.serverStopped = true;
        }
        log(`${room} vs ${opponent} ends with the local test server (serve --local stops it).`);
        continue;
      }
      let on = obs.timer.on;
      if (!on) {
        on = await withTimeout(client.setTimer(room, true), step, 'turning the battle timer on').then(
          () => true,
          (err: unknown) => {
            log(`Could not turn the battle timer on in ${room}: ${operatorText(err)}`);
            return false;
          },
        );
      }
      if (on && !config.quiet) await withTimeout(client.sendBattleMessage(room, STOPPED_BATTLE_TEXT), step, 'posting the line').catch(() => {});
      for (const g of games) {
        if (g.roomId !== room) continue;
        g.leftUnfinished = true;
        if (!on) g.timerOff = true;
      }
      log(
        on
          ? `${room} is left unfinished (never forfeited): its battle timer is on, so ${opponent} wins on time unless serve is started again with this name within a few minutes (it then plays the battle to the end).`
          : `${room} is left unfinished (never forfeited), and its battle timer is off.`,
      );
    }
  };

  let stopReason: ServeStopReason = 'signal';
  try {
    while (!signal.aborted) {
      expireClaims();
      // a battle whose connection was lost while it ran is finished first (it is taken up again once the client is back online)
      const resuming = pendingResume.size > 0;
      if (!resuming && config.games !== undefined && battleCount(games) >= config.games) {
        stopReason = 'games';
        break;
      }
      if (!resuming && config.maxCostUsd !== undefined && spent >= config.maxCostUsd) {
        stopReason = 'max-cost';
        log(`Stopping: the --max-cost budget ($${config.maxCostUsd}) is used up (~$${spent.toFixed(2)}).`);
        break;
      }
      try {
        await ensureHealthy();
        await handleMessages();
        const start = (await findLeftover()) ?? (await handleChallenges());
        if (start && signal.aborted) {
          // accepted as serve was stopped (a battle found in progress is only handed off)
          if (!start.resumed) recordInterrupted(start);
        } else if (start) await playOne(start);
        else if (!signal.aborted) await closeIdleWindows();
        if (troubled) {
          troubled = false;
          log(`Back to normal: online as ${config.username}.`);
        }
        failures = 0;
      } catch (err) {
        // (with the games so far: the CLI still prints them)
        if (err instanceof ServeFatalError) throw err;
        if (signal.aborted) break;
        failures++;
        troubled = true;
        if (failures >= maxFailures) throw fatalError(`Giving up after ${failures} failed attempt${failures === 1 ? '' : 's'} in a row: ${operatorText(err)}`);
        const wait = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** (failures - 1));
        log(`Problem: ${operatorText(err)} – trying again in ${Math.round(wait / 1000)} s.`);
        await sleep(wait, signal);
        continue;
      }
      await sleep(pollMs, signal);
    }
  } finally {
    await handOff().catch(() => {});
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

/** "a two-player Random Battle format (e.g. [Gen 9] Random Battle; …)", "one of these formats: gen9ou, …". */
function formatChoice(formats: readonly string[]): string {
  const ids = [...new Set(formats.map((f) => toID(f)).filter(Boolean))];
  const random =
    'a two-player Random Battle format (e.g. [Gen 9] Random Battle or [Gen 9] Random Doubles Battle; not 1v1, Challenge Cup, Free-For-All, Multi or Best-of)';
  if (ids.length === 1) return ids[0] === RANDOM_FORMATS_TOKEN ? random : ids[0]!;
  return `one of these formats: ${ids.map((id) => (id === RANDOM_FORMATS_TOKEN ? random : id)).join(', ')}`;
}

/**
 * The startup text: how a human plays the bot. `opts.localPort`: a local test server on that port (it
 * only listens on 127.0.0.1: the client is opened from this machine).
 */
export function howToPlay(
  config: Pick<ServeConfig, 'username' | 'passphrase' | 'formats' | 'authMinutes' | 'from'>,
  where: string,
  opts: { localPort?: number } = {},
): string {
  const minutes = `${config.authMinutes} minute${config.authMinutes === 1 ? '' : 's'}`;
  const open =
    opts.localPort !== undefined
      ? `  1. In a browser on this machine, open http://localhost:${opts.localPort}/ (it opens the Pokémon Showdown client connected to this test ` +
        'server; allow access to devices on your local network if the browser asks) and choose a name (a test server has no passwords).'
      : config.passphrase
        ? // Showdown only lets registered names send private messages (and only delivers them to registered names)
          '  1. Open the Pokémon Showdown client and log in with a registered account ("Choose name" → your name, then its password). ' +
          'Only registered names can send the passphrase: to register one, choose a name, then Options (the gear) → "Register" (free).'
        : '  1. Open the Pokémon Showdown client and choose a name.';
  const steps = [`How to play ${config.username} on ${where}:`, open, `  2. Click "Find a user", type ${config.username} and press Enter to open its user card.`];
  let n = 3;
  if (config.passphrase) steps.push(`  ${n++}. Click "Chat" and send the passphrase as a private message (the bot answers "Passphrase accepted").`);
  steps.push(`  ${n++}. Click "Challenge", choose ${formatChoice(config.formats)}, leave "Best-of" unticked and click "Challenge".`);
  if (config.passphrase) steps.push(`The passphrase authorizes its sender for ${minutes} from the last correct one.`);
  if (config.from?.length) steps.push(`Only ${config.from.join(', ')} may play.`);
  steps.push(
    `While ${config.username} is in a battle, Showdown says it is not accepting challenges right now: challenge it again when that battle is over.`,
  );
  return steps.join('\n');
}
