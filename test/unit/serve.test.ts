/**
 * `shoggoth serve`: the passphrase check (constant-time compare, trimming, case, expiry, lockout),
 * decideChallenge, the fixed replies and their rate limit, the PM reader and /clear on fixture DOMs,
 * redaction of the passphrase (tool output, the browser toolset, screenshots, the agent, the event
 * printer), option parsing, and the serve loop with injected fakes (no browser, no API).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { z } from 'zod';
import { BrowserToolsetExecutor } from '../../src/browser/toolset.js';
import {
  ANYONE_NOTICE,
  CliError,
  HELP,
  PASSPHRASE_FLAG_REFUSED,
  SERVE_BOT_NOTICE,
  SERVE_NEEDS_ACCESS,
  agentEventPrinter,
  main,
  parseCli,
  redactor,
  unregisteredPassphraseError,
  type CliDeps,
} from '../../src/cli.js';
import type { SiteData } from '../../src/data/site-data.js';
import { ClaudeAgent, type ClaudeAgentOptions, type RunExtra } from '../../src/llm/agent.js';
import { SECRET_ON_SCREEN } from '../../src/llm/policy-guard.js';
import { defineTool, redactSecrets, runTool, secretPattern, secretsOf, type AgentEvent, type AgentRunResult } from '../../src/llm/tool-types.js';
import { createToolContext, createTools, toolByName } from '../../src/llm/tools.js';
import {
  DEFAULT_AUTH_MINUTES,
  DEFAULT_MAX_COST_PER_GAME_USD,
  GLOBAL_LOCKOUT_ATTEMPTS,
  GLOBAL_LOCKOUT_MS,
  LATE_ACCEPT_MS,
  LOCKOUT_ATTEMPTS,
  LOCKOUT_MS,
  MAX_RESUMES_PER_BATTLE,
  REJOIN_GRACE_MS,
  RESUME_WAIT_MS,
  SERVER_STOPPED_BATTLE_TEXT,
  PASSPHRASE_ENV,
  PM_IDLE_CLOSE_MS,
  PassphraseGate,
  REPLY_INTERVAL_MS,
  ReplyLimiter,
  ServeFatalError,
  decideChallenge,
  formatPhrase,
  howToPlay,
  passphraseMatches,
  passphraseProblem,
  STOPPED_BATTLE_TEXT,
  operatorText,
  otherPlayer,
  renderGameLine,
  renderServeSummary,
  replyText,
  runServe,
  serveGoal,
  type DecisionConfig,
  type IncomingChallenge,
  type GameOutcome,
  type GameStart,
  type ServeBattleView,
  type ServeClient,
  type ServeConfig,
  type ServeDeps,
} from '../../src/serve.js';
import { disconnectedMessage } from '../../src/site/actions.js';
import { clearPrivateMessages, pmWindowsMatching, readPrivateMessages, sendPrivateMessage, type PrivateMessage } from '../../src/site/lobby.js';
import type { ChallengeInfo } from '../../src/site/observe.js';
import { ShowdownSite, installEvalShim, launchBrowser, resolveSiteOptions } from '../../src/site/site.js';
import type { BattleObservation } from '../../src/types.js';
import { silentLogger } from '../../src/util/logger.js';
import { LOCAL_CONFIG_OVERRIDES, psRoot, serverPreloadSource } from '../../src/dev/local-server.js';
import { FakeAnthropic, lastToolResults, resultText, text, toolUse } from '../helpers/fake-anthropic.js';

const PASS = 'open-sesame-42';
const toIDForTest = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const MIN = 60_000;
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// The passphrase
// ---------------------------------------------------------------------------

describe('the passphrase check', () => {
  it('compares the trimmed text exactly (case-sensitive), in constant time over equal-length digests', () => {
    assert.equal(passphraseMatches(PASS, PASS), true);
    assert.equal(passphraseMatches(`  ${PASS}\n`, PASS), true, 'trimmed');
    assert.equal(passphraseMatches(PASS.toUpperCase(), PASS), false, 'case-sensitive');
    assert.equal(passphraseMatches(`${PASS}x`, PASS), false);
    assert.equal(passphraseMatches(PASS.slice(0, -1), PASS), false);
    assert.equal(passphraseMatches('', PASS), false, 'different lengths do not throw (both sides are hashed)');
    assert.equal(passphraseMatches('x'.repeat(5000), PASS), false);
    assert.equal(passphraseMatches(PASS, ''), false, 'no passphrase never matches');
    assert.equal(passphraseMatches(`${PASS.slice(0, 4)} ${PASS.slice(4)}`, PASS), false, 'inner spaces count');
  });

  it('passphraseProblem: long enough, one line, no edge spaces, nothing the chat formatting would change', () => {
    assert.equal(passphraseProblem(PASS), undefined);
    assert.equal(passphraseProblem('purple monkey dishwasher 7'), undefined);
    assert.match(passphraseProblem('abcdefghij1') ?? '', /at least 12 characters long \(it is 11\)/);
    assert.equal(passphraseProblem('abcdefghijk1'), undefined);
    assert.match(passphraseProblem('abc\ndefghijk1') ?? '', /one line/);
    assert.match(passphraseProblem(' abcdefghijk1') ?? '', /start or end with a space/);
    assert.match(passphraseProblem('/abcdefghijk1') ?? '', /must not start with "\/"/);
    assert.match(passphraseProblem('!abcdefghijk1') ?? '', /must not start/);
    for (const m of ['**', '__', '~~', '^^', '||', '`', '[[', '<<', '://']) assert.match(passphraseProblem(`abcdef${m}ghijk1`) ?? '', /chat formatting/, m);
  });

  it('S9: a passphrase that is text the page shows (a Pokémon, move or format name, "battle", "random") is refused', () => {
    // no digit: any Pokémon, move, item or ability name of 12+ characters
    for (const p of ['Flutter Mane', 'Iron Valiant', 'Swords Dance', 'Choice Scarf', 'Protosynthesis', 'purple monkey dishwasher', 'abcdefghijkl']) {
      assert.match(passphraseProblem(p) ?? '', /must contain letters and at least one digit \(so that it is no Pokémon, move, item or format name\)\. It is masked in everything the model sees and screenshots are refused/, p);
    }
    assert.match(passphraseProblem('123456789012') ?? '', /letters and at least one digit/, 'digits only');
    // format names and room ids are on the page throughout a battle
    for (const [p, word] of [['gen9randombattle', 'gen9'], ['Random Battle 9', 'Random'], ['battle12345xyz', 'battle'], ['my Gen 9 secret', 'Gen 9'], ['RANDOMIZER-2024', 'RANDOM']] as const) {
      assert.equal(passphraseProblem(p), `The passphrase must not contain "${word}": format names, "battle" and "random" are on the page throughout a battle. It is masked in everything the model sees and screenshots are refused while it is on screen, so it must never be text the page shows.`, p);
    }
    for (const ok of ['open-sesame-42', 'correct-horse-77', 'purple-teapot-42', 'blue falcon 77']) assert.equal(passphraseProblem(ok), undefined, ok);
  });

  it('PassphraseGate: authorizes the sender until --auth-minutes after the last correct passphrase', () => {
    const gate = new PassphraseGate({ passphrase: PASS, authMs: 60 * MIN });
    assert.equal(gate.isAuthorized('Alice', 0), false);
    assert.equal(gate.onMessage('Alice', PASS, 1000), 'accepted');
    assert.equal(gate.isAuthorized('alice', 1000 + 59 * MIN), true, 'by toID');
    assert.equal(gate.isAuthorized('Alice', 1000 + 60 * MIN), false, 'expired');
    assert.equal(gate.onMessage('Alice', ` ${PASS} `, 30 * MIN), 'accepted');
    assert.equal(gate.authorizedUntil('Alice'), 90 * MIN, 'renewed from the last correct one');
    assert.equal(gate.isAuthorized('Bob', 1000), false, 'per user');
    assert.equal(new PassphraseGate({ authMs: MIN }).onMessage('Alice', PASS, 0), 'no-passphrase');
  });

  it('PassphraseGate: 5 wrong PMs within 15 minutes lock the user out for 15 minutes (the passphrase is not even compared then)', () => {
    const gate = new PassphraseGate({ passphrase: PASS, authMs: 60 * MIN });
    // spread out: never 5 within the window
    for (let i = 0; i < 8; i++) assert.equal(gate.onMessage('Slow', 'a long guess', i * 4 * MIN), 'wrong');
    for (let i = 0; i < 4; i++) assert.equal(gate.onMessage('Eve', `a long guess ${i}`, i * 1000), 'wrong');
    assert.equal(gate.onMessage('Eve', 'a long guess 4', 5000), 'locked-now');
    assert.equal(gate.lockedOut('Eve', 6000), true);
    assert.equal(gate.onMessage('Eve', PASS, 6000), 'ignored', 'even the passphrase is ignored while locked out');
    assert.equal(gate.isAuthorized('Eve', 6000), false);
    assert.equal(gate.onMessage('Eve', PASS, 5000 + LOCKOUT_MS), 'accepted', 'the lockout ends');
    assert.equal(gate.isAuthorized('Eve', 5000 + LOCKOUT_MS + 1), true);
    assert.equal(gate.onMessage('Other', PASS, 6000), 'accepted', 'others are not affected');
  });

  it('PASS-2: wrong passphrases from all users together (20 within 15 minutes) pause every comparison for 15 minutes', () => {
    assert.equal(GLOBAL_LOCKOUT_ATTEMPTS, 20);
    const gate = new PassphraseGate({ passphrase: PASS, authMs: 60 * MIN });
    assert.equal(gate.onMessage('Alice', PASS, 0), 'accepted');
    // four guesses per alt, switching names before the per-user lockout trips: the shared budget still does
    const verdicts = Array.from({ length: 20 }, (_, i) => gate.onMessage(`alt${Math.floor(i / 4)}`, `dictionary word ${i}`, 1000 + i));
    assert.deepEqual(verdicts.slice(0, 19), Array(19).fill('wrong'));
    assert.equal(verdicts[19], 'paused-now');
    assert.equal(gate.paused(1100), true);
    assert.equal(gate.onMessage('alt9', PASS, 2000), 'paused', 'even the right passphrase is not compared');
    assert.equal(gate.isAuthorized('alt9', 2000), false);
    assert.equal(gate.isAuthorized('Alice', 2000), true, 'users authorized before the pause can still play');
    assert.equal(gate.onMessage('alt9', PASS, 1019 + GLOBAL_LOCKOUT_MS), 'accepted', 'the pause ends');
    // spread out (fewer than 20 within any 15 minutes): never paused
    const slow = new PassphraseGate({ passphrase: PASS, authMs: MIN });
    for (let i = 0; i < 60; i++) assert.equal(slow.onMessage(`n${i}`, 'another long guess', i * MIN), 'wrong');
  });

  it('FR-3: chat that cannot be a passphrase is not an attempt (neither the lockout nor the shared budget counts it)', () => {
    const gate = new PassphraseGate({ passphrase: PASS, authMs: 60 * MIN });
    // the scenario: a friend chats, then mistypes the passphrase twice – and is not locked out
    const sent = ['hey', 'are you a bot?', 'how do i play', 'open-sesam-42', 'open-sesame42'];
    assert.deepEqual(sent.map((t, i) => gate.onMessage('Friend', t, i * 1000)), ['not-an-attempt', 'wrong', 'wrong', 'wrong', 'wrong']);
    assert.equal(gate.onMessage('Friend', PASS, 6000), 'accepted');
    for (const t of ['hi', 'gg wp', 'line one is long\nand line two too']) assert.equal(gate.onMessage('Chatty', t, 1000), 'not-an-attempt', t);
    for (let i = 0; i < 30; i++) gate.onMessage(`c${i}`, 'gg', 2000 + i);
    assert.equal(gate.paused(3000), false, 'short chat never pauses the gate');
    assert.equal(gate.onMessage('Late', PASS, 3000), 'accepted');
  });

  it('G2: a passphrase the client would show (partly) as a link – a web or e-mail address – is refused', () => {
    // the link is a separate element of the page: masking the passphrase as one string would miss it
    for (const p of ['tango kiwi7.net', 'trainer@kanto.region7', 'www7.example.org', 'kiwi7.de/route', 'Mail me at a7@b.cc', 'TANGO KIWI7.NET']) {
      assert.equal(
        passphraseProblem(p),
        'The passphrase must not contain "." or "@" between letters or digits: the client would show that part as a link (a web or e-mail address), which could not be masked.',
        p,
      );
    }
    for (const ok of ['purple-teapot-42', 'blue falcon 77', 'open-sesame-42', 'tango kiwi7 net', 'kiwi7 . net 99']) assert.equal(passphraseProblem(ok), undefined, ok);
  });

  it('U8: PMs from a user who is authorized are chat, not attempts (no lockout, no pause); a resent passphrase still renews them', () => {
    const gate = new PassphraseGate({ passphrase: PASS, authMs: 60 * MIN });
    assert.equal(gate.onMessage('Alice', PASS, 0), 'accepted');
    const friendly = ['good luck, have fun!', 'gg, that was fun', 'one more game please?', 'that Garchomp was scary', 'see you tomorrow then'];
    assert.deepEqual(friendly.map((t, i) => gate.onMessage('Alice', t, 1000 + i)), ['chat', 'chat', 'chat', 'chat', 'chat']);
    assert.equal(gate.lockedOut('Alice', 2000), false);
    assert.equal(gate.onMessage('Alice', PASS, 30 * MIN), 'accepted', 'not locked out');
    assert.equal(gate.authorizedUntil('Alice'), 90 * MIN);
    // five regulars chatting a lot never pause the checks for newcomers
    for (const u of ['A1', 'A2', 'A3', 'A4', 'A5']) {
      gate.onMessage(u, PASS, 0);
      for (let i = 0; i < 6; i++) assert.equal(gate.onMessage(u, `a friendly line number ${i}`, 1000 + i), 'chat');
    }
    assert.equal(gate.paused(2000), false);
    assert.equal(gate.onMessage('Newcomer', PASS, 3000), 'accepted');
    // once the authorization is over, wrong ones count again
    assert.equal(gate.onMessage('Alice', 'a long wrong guess', 91 * MIN), 'wrong');
  });

  it('R4: during a pause, a user who is not authorized gets "paused"; one who is still compares (and renews)', () => {
    const gate = new PassphraseGate({ passphrase: PASS, authMs: 60 * MIN });
    gate.onMessage('Alice', PASS, 0);
    for (let i = 0; i < GLOBAL_LOCKOUT_ATTEMPTS; i++) gate.onMessage(`g${i}`, `a long guess ${i}`, 1000 + i);
    assert.equal(gate.paused(2000), true);
    assert.equal(gate.pausedUntil(2000), 1000 + GLOBAL_LOCKOUT_ATTEMPTS - 1 + GLOBAL_LOCKOUT_MS);
    assert.equal(gate.onMessage('Bob', PASS, 2000), 'paused', 'not compared');
    assert.equal(gate.onMessage('Alice', PASS, 2000), 'accepted', 'an authorized user knows it: comparing tells her nothing');
    assert.equal(gate.onMessage('Alice', 'just chatting with you', 2000), 'chat');
    assert.equal(gate.pausedUntil(2000 + GLOBAL_LOCKOUT_MS), undefined, 'over');
    assert.equal(gate.onMessage('Bob', PASS, 2000 + GLOBAL_LOCKOUT_MS), 'accepted');
  });

  it('LEAK-1: passphrases the page would show differently are refused; redaction matches collapsed whitespace', () => {
    assert.match(passphraseProblem('blue  falcon 77') ?? '', /runs of spaces/);
    assert.match(passphraseProblem('blue\tfalcon 77') ?? '', /tabs/);
    assert.match(passphraseProblem('blue\u00a0falcon 77') ?? '', /special spaces/);
    assert.match(passphraseProblem('blue\u200bfalcon 77') ?? '', /control or invisible/);
    assert.equal(passphraseProblem('blue falcon 77'), undefined);
    assert.equal(redactSecrets('x blue falcon 77 y', ['blue  falcon 77']), 'x [redacted] y');
    assert.equal(redactSecrets('a blue\n falcon\t77.', ['blue falcon 77']), 'a [redacted].');
    assert.equal(redactSecrets('p.a+s(s)[x]', ['a+s(s)[x]']), 'p.[redacted]', 'regex characters are literal');
    assert.equal(redactor(['blue  falcon 77'])('model says: blue falcon 77'), 'model says: [redacted]');
  });
});

// ---------------------------------------------------------------------------
// Challenges and replies
// ---------------------------------------------------------------------------

describe('decideChallenge', () => {
  it('FR-3: a locked-out challenger who is not authorized is rejected as locked (not "send me the passphrase")', () => {
    const cfg: DecisionConfig = { passphraseRequired: true, formats: ['random'], authorizedUntil: (u) => (u === 'Alice' ? 10 * MIN : undefined), lockedOut: () => true };
    assert.deepEqual(decideChallenge(cfg, { user: 'Eve', formatId: 'gen9randombattle' }, MIN, false), {
      accept: false,
      reason: 'locked',
      detail: 'Eve is locked out after too many wrong passphrases',
    });
    assert.deepEqual(decideChallenge(cfg, { user: 'Alice', formatId: 'gen9randombattle' }, MIN, false), { accept: true }, 'an authorized user still plays');
    assert.equal(replyText('locked', { formats: ['random'], authMinutes: 60 }), "Too many messages that were not the passphrase – I'm ignoring your private messages for 15 minutes. After that, send me the passphrase on its own.");
  });

  it('R4: while every passphrase check is paused, a challenger who is not authorized is rejected as paused', () => {
    const cfg: DecisionConfig = { passphraseRequired: true, formats: ['random'], authorizedUntil: (u) => (u === 'Alice' ? 10 * MIN : undefined), paused: () => true };
    assert.deepEqual(decideChallenge(cfg, { user: 'Bob', formatId: 'gen9randombattle' }, MIN, false), {
      accept: false,
      reason: 'paused',
      detail: 'passphrase checks are paused after too many wrong passphrases from all users, so Bob could not be authorized',
    });
    assert.deepEqual(decideChallenge(cfg, { user: 'Alice', formatId: 'gen9randombattle' }, MIN, false), { accept: true }, 'an authorized user still plays');
    assert.equal((decideChallenge(cfg, { user: 'Alice', formatId: 'gen9randombattle' }, 10 * MIN, false) as { reason: string }).reason, 'paused', 'expired meanwhile');
    assert.equal((decideChallenge({ ...cfg, lockedOut: () => true }, { user: 'Bob', formatId: 'gen9randombattle' }, MIN, false) as { reason: string }).reason, 'locked', 'locked comes first');
    assert.deepEqual(decideChallenge({ ...cfg, paused: () => false }, { user: 'Bob', formatId: 'gen9randombattle' }, MIN, false), {
      accept: false,
      reason: 'not-authorized',
      detail: 'Bob has not sent the passphrase',
    });
  });

  it('G4: an invitation to join a battle (not "<user> wants to battle!") is rejected, also from an authorized user', () => {
    const cfg: DecisionConfig = { passphraseRequired: true, formats: ['random'], authorizedUntil: () => 10 * MIN };
    const invite = { user: 'Alice', formatId: 'gen9randombattle', message: "You're invited to join a battle (with Tom9133)" };
    assert.deepEqual(decideChallenge(cfg, invite, MIN, false), { accept: false, reason: 'invite', detail: 'Alice sent an invitation to join an existing battle, not a challenge' });
    assert.equal((decideChallenge({ ...cfg, passphraseRequired: false }, invite, MIN, false) as { reason: string }).reason, 'invite', 'with --anyone too');
    for (const message of ['Alice wants to battle!', ' +Alice wants to battle! ', undefined, '']) {
      assert.deepEqual(decideChallenge(cfg, { user: 'Alice', formatId: 'gen9randombattle', message }, MIN, false), { accept: true }, String(message));
    }
    assert.equal((decideChallenge({ ...cfg, authorizedUntil: () => undefined }, invite, MIN, false) as { reason: string }).reason, 'not-authorized', 'who comes first');
  });

  const auth = new Map<string, number>([['alice', 10 * MIN], ['carol', 10 * MIN]]);
  const cfg = (over: Partial<DecisionConfig> = {}): DecisionConfig => ({ passphraseRequired: true, formats: ['random'], authorizedUntil: (u) => auth.get(u.toLowerCase()), ...over });
  const ch = (user: string, formatId = 'gen9randombattle') => ({ user, formatId, format: 'Random Battle' });

  it('accepts an authorized challenger in an allowed format while nothing else runs', () => {
    assert.deepEqual(decideChallenge(cfg(), ch('Alice'), MIN, false), { accept: true });
    assert.deepEqual(decideChallenge(cfg(), ch('Alice', 'gen9randomdoublesbattle'), MIN, false), { accept: true });
  });

  it('rejects, in this order: not in --from, not authorized (none / expired), format not allowed (unknown too), busy', () => {
    const reason = (c: DecisionConfig, x: IncomingChallenge, now = MIN, busy = false) => {
      const d = decideChallenge(c, x, now, busy);
      return d.accept ? 'accept' : d.reason;
    };
    assert.equal(reason(cfg({ from: ['Carol'] }), ch('Alice', 'gen9ou'), MIN, true), 'not-listed');
    assert.equal(reason(cfg({ from: ['Carol'] }), ch('carol')), 'accept');
    assert.equal(reason(cfg(), ch('Bob', 'gen9ou'), MIN, true), 'not-authorized');
    assert.equal(reason(cfg(), ch('Alice'), 10 * MIN), 'not-authorized', 'expired');
    assert.match((decideChallenge(cfg(), ch('Alice'), 10 * MIN, false) as { detail: string }).detail, /expired/);
    assert.equal(reason(cfg(), ch('Alice', 'gen9ou'), MIN, true), 'format');
    assert.equal(reason(cfg(), { user: 'Alice' }), 'format', 'an unknown format is not allowed');
    // F3: an allowed format with custom rules (a ticked "Best-of") has its own reason and reply
    assert.equal(reason(cfg(), ch('Alice', 'gen9randombattle@@@Best of = 3')), 'rules', 'custom rules');
    assert.equal(reason(cfg(), ch('Alice', 'gen9randomdoublesbattle@@@Best of = 3')), 'rules');
    assert.equal(reason(cfg(), ch('Alice', 'gen9ou@@@Best of = 3')), 'format', 'its base format is not allowed either');
    assert.equal(reason(cfg(), ch('Alice'), MIN, true), 'busy');
    // no passphrase configured (only --from, or --anyone): nobody needs one
    assert.equal(reason(cfg({ passphraseRequired: false }), ch('Bob')), 'accept');
    assert.equal(reason(cfg({ passphraseRequired: false, from: ['Alice'] }), ch('Bob')), 'not-listed');
    // the format comes from the shown name when the form has no id
    assert.equal(reason(cfg(), { user: 'Alice', format: '[Gen 9] Random Battle' }), 'accept');
  });

  it('F2: 4-player and best-of random formats are rejected (serve cannot play them), even when --formats names one', () => {
    const reason = (c: DecisionConfig, x: IncomingChallenge) => {
      const d = decideChallenge(c, x, MIN, false);
      return d.accept ? 'accept' : `${d.reason}: ${d.detail}`;
    };
    for (const id of ['gen9freeforallrandombattle', 'gen9multirandombattle', 'gen8multirandombattle', 'gen8freeforallrandombattle', 'gen9chimera1v1randombattlebo5']) {
      assert.equal(reason(cfg(), ch('Alice', id)), `format: ${id} is a 4-player or best-of format, which serve cannot play`, id);
      assert.match(reason(cfg({ formats: [id] }), ch('Alice', id)), /^format: .* which serve cannot play$/, `explicit --formats ${id}`);
    }
    assert.match(reason(cfg(), { user: 'Alice', format: '[Gen 9] Free-For-All Random Battle' }), /^format: /, 'the shown name too');
    for (const id of ['gen9randombattle', 'gen9randomdoublesbattle', 'gen9babyrandombattle', 'gen9randombattlemayhem', 'gen1randombattle']) assert.equal(reason(cfg(), ch('Alice', id)), 'accept', id);
  });

  it('F4: the locked reply says how long the lockout still lasts', () => {
    const c = { formats: ['random'], authMinutes: 60 };
    assert.equal(replyText('locked', c, { minutes: 4.2 }), "Too many messages that were not the passphrase – I'm ignoring your private messages for 5 minutes. After that, send me the passphrase on its own.");
    assert.equal(replyText('locked', c, { minutes: 0.3 }), "Too many messages that were not the passphrase – I'm ignoring your private messages for 1 minute. After that, send me the passphrase on its own.");
    const gate = new PassphraseGate({ passphrase: PASS, authMs: 60 * MIN });
    for (let i = 0; i < 5; i++) gate.onMessage('Eve', `a long guess ${i}`, 1000);
    assert.equal(gate.lockedUntil('Eve', 2000), 1000 + LOCKOUT_MS);
    assert.equal(gate.lockedUntil('Eve', 1000 + LOCKOUT_MS), undefined, 'over');
    assert.equal(gate.lockedUntil('Bob', 2000), undefined);
  });
});

describe('replies', () => {
  const cfg = { formats: ['random'], authMinutes: 60 };
  it('are fixed texts adapted to the formats and minutes', () => {
    assert.equal(replyText('accepted', cfg), 'Passphrase accepted – challenge me to a Random Battle within 60 minutes.');
    assert.equal(replyText('not-authorized', cfg), 'To play me, first send me the passphrase in a private message, then challenge me to a Random Battle.');
    assert.equal(replyText('format', cfg), 'I only play two-player Random Battle formats such as [Gen 9] Random Battle or [Gen 9] Random Doubles Battle (not 1v1, Challenge Cup, Free-For-All, Multi or Best-of) – challenge me again in one of those.');
    assert.equal(
      replyText('rules', cfg),
      'Please untick "Best-of" and any other extra rules – I only play single games with the standard rules. Challenge me again without them.',
    );
    assert.equal(replyText('busy', cfg), "I'm in a battle right now – challenge me again when it is over.");
    assert.equal(replyText('failed', cfg), 'Sorry – I could not accept that challenge. Please challenge me again to a Random Battle.');
    assert.equal(replyText('accepted', { formats: ['gen9ou'], authMinutes: 1 }), 'Passphrase accepted – challenge me to a gen9ou battle within 1 minute.');
    assert.equal(
      replyText('format', { formats: ['random', 'gen9ou'], authMinutes: 5 }),
      'I only play these formats: two-player Random Battle formats such as [Gen 9] Random Battle or [Gen 9] Random Doubles Battle (not 1v1, Challenge Cup, Free-For-All, Multi or Best-of), gen9ou – challenge me again in one of those.',
    );
    assert.equal(formatPhrase(['random', 'gen9ou']), 'a Random Battle or a gen9ou battle');
    assert.equal(replyText('invite', cfg), 'I only accept challenges, not invitations to join a battle – challenge me to a Random Battle.');
    assert.equal(replyText('paused', cfg), 'Passphrase checks are paused for 15 minutes because of too many wrong guesses – send it again on its own after that.');
    assert.equal(replyText('paused', cfg, { minutes: 0.2 }), 'Passphrase checks are paused for 1 minute because of too many wrong guesses – send it again on its own after that.');
    for (const k of ['accepted', 'not-authorized', 'locked', 'paused', 'unregistered', 'invite', 'format', 'rules', 'busy', 'failed'] as const) {
      assert.doesNotMatch(replyText(k, cfg), /^[/!]/, 'never a command');
      assert.doesNotMatch(replyText(k, cfg), /\*\*|__|~~|\^\^|\|\||`|\[\[|<<|:\/\//, 'no chat formatting');
    }
  });

  it('at most one per user and kind every 10 minutes', () => {
    const r = new ReplyLimiter();
    assert.equal(r.take('Bob', 'busy', 0), true);
    assert.equal(r.take('bob', 'busy', REPLY_INTERVAL_MS - 1), false);
    assert.equal(r.take('Bob', 'format', 1), true, 'another kind');
    assert.equal(r.take('Carol', 'busy', 1), true, 'another user');
    assert.equal(r.take('Bob', 'busy', REPLY_INTERVAL_MS), true);
  });

  it('the goal names the room, format and challenger; the startup text says how to play', () => {
    const g = serveGoal('battle-gen9randombattle-5', 'gen9randombattle', 'Alice');
    assert.match(g, /^You are already in battle battle-gen9randombattle-5 \(gen9randombattle\) against Alice, who challenged you\. Call wait_for_turn and play it to the end\./);
    assert.match(g, /Do not start, accept or search for any other battle\. When it is over, stop and reply with a short summary \(the harness closes the room\)\./);
    const how = howToPlay({ username: 'ShoggothBot', passphrase: PASS, formats: ['random'], authMinutes: 60 }, 'play.pokemonshowdown.com');
    assert.match(how, /"Find a user", type ShoggothBot/);
    assert.match(how, /send the passphrase as a private message/);
    assert.match(how, /choose a two-player Random Battle format \(e\.g\. \[Gen 9\] Random Battle or \[Gen 9\] Random Doubles Battle; not 1v1, Challenge Cup, Free-For-All, Multi or Best-of\), leave "Best-of" unticked/);
    assert.match(how, /While ShoggothBot is in a battle, Showdown says it is not accepting challenges right now/);
    // U1: on the official server only registered names can send the passphrase (and get replies)
    assert.match(
      how,
      /1\. Open the Pokémon Showdown client and log in with a registered account \("Choose name" → your name, then its password\)\. Only registered names can send the passphrase: to register one, choose a name, then Options \(the gear\) → "Register" \(free\)\./,
    );
    // without a passphrase (--from / --anyone) challenges need no registration
    assert.match(howToPlay({ username: 'ShoggothBot', formats: ['random'], authMinutes: 60, from: ['Alice'] }, 'play.pokemonshowdown.com'), /1\. Open the Pokémon Showdown client and choose a name\./);
    assert.ok(!how.includes(PASS), 'never the passphrase itself');
    // F12: on a local test server, where to open the client
    const local = howToPlay({ username: 'ShoggothBot', passphrase: PASS, formats: ['random'], authMinutes: 60 }, 'the local test server (port 8123)', { localPort: 8123 });
    assert.match(local, /1\. In a browser on this machine, open http:\/\/localhost:8123\/ \(it opens the Pokémon Showdown client connected to this test server/);
    assert.match(serveGoal('battle-gen9randombattle-5', 'gen9randombattle', 'Bob', { resumed: true }), /against Bob\. The battle is already in progress \(it was started before\)\. Call wait_for_turn/);
    assert.equal(
      renderGameLine({ game: 2, roomId: 'battle-gen9randombattle-9', opponent: 'USER', format: 'gen9randombattle', result: 'USER won (you lost)', costUsd: 1.84, steps: 63, stopReason: 'end_turn' }),
      'Game 2 vs USER in gen9randombattle: USER won (you lost) – ~$1.84, 63 API calls',
    );
  });
});

// ---------------------------------------------------------------------------
// The PM reader, /clear and secrets on real pages
// ---------------------------------------------------------------------------

describe('PMs, /clear and the passphrase as a secret (real page)', () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let site: ShowdownSite;
  before(async () => {
    browser = await launchBrowser({ proxy: null });
    context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    await installEvalShim(context);
    page = await context.newPage();
    const options = resolveSiteOptions({ proxy: null });
    site = {
      browser,
      context,
      page,
      options,
      logger: silentLogger,
      consoleLines: [],
      clientUrl: options.clientUrl,
      roomUrl: (id: string) => `${options.clientUrl}${id}`,
      async currentUser() {
        return { name: 'ShoggothBot', named: true };
      },
    } as unknown as ShowdownSite;
  });
  after(async () => {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  });

  const line = (uid: string, name: string, msg: string, extra = '') =>
    `<div class="chat chatmessage-${uid}${extra}"><small>[12:00] </small><strong style="color:#a00"><small> </small><span class="username" data-roomgroup=" " data-name="${name}">${name}</span>:</strong> <em>${msg}</em></div>`;
  const pmWindow = (uid: string, name: string, lines: string) =>
    `<div class="pm-window pm-window-${uid}" data-userid="${uid}" data-name=" ${name}"><h3><button class="closebutton"></button>${name}</h3>
      <div class="pm-log"><div class="inner" role="log">${lines}</div></div>
      <div class="pm-log-add"><form class="chatbox nolabel"><textarea class="textbox" name="message"></textarea></form></div></div>`;

  it('readPrivateMessages: only plain messages the PM partner wrote, each once; attribution from the client\'s classes, never the text', async () => {
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu"></div><div class="pmbox">
      ${pmWindow('alice', 'Alice', [
        line('alice', 'Alice', 'hello there'),
        line('shoggothbot', 'ShoggothBot', 'my own line', ' mine'),
        '<div class="chat chatmessage-alice"><span class="message-log">Alice wants to battle!</span></div>',
        '<div class="chat chatmessage-alice"><strong style="">&bull;</strong> <em><small></small><span class="username" data-name="Alice">Alice</span><i> waves</i></em></div>',
        '<div class="chat">User alice ignored.</div>',
        '<div class="chat chatmessage-alice">raw box</div>',
        line('bob', 'Bob', 'a line of another user in this window'),
        `<div class="chat chatmessage-alice"><strong><span class="username" data-name="Alice">Alice</span>:</strong> <em><div class="chat chatmessage-carol"><strong><span class="username">Carol</span></strong><em>nested</em></div>[chat from Carol] ${PASS}</em></div>`,
        line('alice', 'Alice', `  ${PASS}  `),
      ].join(''))}
      ${pmWindow('bob', 'Bob', line('bob', '@Bob', 'hi from bob'))}
      <div class="pm-window news-embed"><div class="pm-log"><div class="inner">${line('x', 'X', 'news')}</div></div></div>
    </div></div>
    <script>window.app = { user: { get: (k) => (k === 'userid' ? 'shoggothbot' : 'ShoggothBot') } };</script></body>`);
    const first = await readPrivateMessages(site);
    assert.deepEqual(
      first.map((m) => [m.userid, m.name, m.text]),
      [
        ['alice', 'Alice', 'hello there'],
        // the whole message as shown (a nested line is never read as Carol's)
        ['alice', 'Alice', `Carolnested[chat from Carol] ${PASS}`],
        ['alice', 'Alice', `  ${PASS}  `],
        ['bob', 'Bob', 'hi from bob'],
      ],
    );
    assert.deepEqual(await readPrivateMessages(site), [], 'each line once');
    await page.evaluate((html) => document.querySelector('.pm-window[data-userid=bob] .inner')!.insertAdjacentHTML('beforeend', html), line('bob', 'Bob', 'second'));
    assert.deepEqual((await readPrivateMessages(site)).map((m) => m.text), ['second']);
  });

  it('clearPrivateMessages types the client\'s own /clear into that PM box; sendPrivateMessage never sends commands', async () => {
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu"></div><div class="pmbox">
      ${pmWindow('alice', 'Alice', line('alice', 'Alice', PASS))}${pmWindow('bob', 'Bob', line('bob', 'Bob', 'keep me'))}</div></div>
      <script>
        window.__typed = [];
        // like MainMenuRoom.submitPM: "/clear" empties that window's log and sends nothing
        for (const box of document.querySelectorAll('.pm-log-add textarea')) box.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const w = box.closest('.pm-window');
          window.__typed.push(w.dataset.userid + ':' + box.value);
          if (box.value.trim() === '/clear') {
            w.querySelector('.inner').innerHTML = '';
            // a line that arrives right after the clear ("X wants to battle!")
            if (window.__late) w.querySelector('.inner').insertAdjacentHTML('beforeend', '<div class="chat message-log">Alice wants to battle!</div>');
          }
          box.value = '';
        });
      </script></body>`);
    await clearPrivateMessages(site, 'Alice');
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __typed: string[] }).__typed), ['alice:/clear']);
    assert.equal(await page.locator('.pm-window[data-userid=alice] .inner').innerHTML(), '');
    // F7: a line that arrives meanwhile does not make the clear fail (only the lines shown before must go)
    await page.evaluate((p) => {
      (window as unknown as { __late: boolean }).__late = true;
      document.querySelector('.pm-window[data-userid=alice] .inner')!.insertAdjacentHTML('beforeend', `<div class="chat chatmessage-alice"><strong><small></small><span class="username">Alice:</span></strong> <em>${p}</em></div>`);
    }, PASS);
    await clearPrivateMessages(site, 'Alice');
    assert.equal(await page.locator('.pm-window[data-userid=alice] .inner').innerText(), 'Alice wants to battle!');
    assert.match(await page.locator('.pm-window[data-userid=bob] .inner').innerText(), /keep me/);
    await assert.rejects(sendPrivateMessage(site, 'Alice', '/forfeit'), /not commands/);
    await assert.rejects(sendPrivateMessage(site, 'Alice', '  '), /needs a message/);
  });

  it('G6: pmWindowsMatching finds the passphrase in lines the PM reader skips ("/me", nested lines, links) and returns only user ids', async () => {
    const me = (uid: string, name: string, msg: string) =>
      `<div class="chat chatmessage-${uid}"><strong style="">&bull;</strong> <em><small></small><span class="username" data-name="${name}">${name}</span><i> ${msg}</i></em></div>`;
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu"></div><div class="pmbox">
      ${pmWindow('alice', 'Alice', me('alice', 'Alice', PASS))}
      ${pmWindow('carol', 'Carol', '<div class="chat chatmessage-carol"><strong><span class="username">Carol</span>:</strong> <em><div class="chat">blue</div> falcon\n    77</em></div>')}
      ${pmWindow('dave', 'Dave', line('dave', 'Dave', `see <a href="http://x.y">${PASS}</a>`))}
      ${pmWindow('bob', 'Bob', line('bob', 'Bob', 'nothing to see') + me('bob', 'Bob', 'waves'))}
    </div></div>
    <script>window.app = { user: { get: (k) => (k === 'userid' ? 'shoggothbot' : 'ShoggothBot') } };</script></body>`);
    // the PM reader never returns the "/me" line, so the clear decision cannot rely on it
    assert.ok(!(await readPrivateMessages(site)).some((m) => m.userid === 'alice'));
    const pattern = secretPattern(PASS);
    assert.deepEqual((await pmWindowsMatching(site, pattern)).sort(), ['alice', 'dave']);
    // a line nested in another, with whitespace the page collapses (a newline, a run of spaces)
    assert.deepEqual(await pmWindowsMatching(site, secretPattern('blue falcon 77')), ['carol']);
    assert.deepEqual(await pmWindowsMatching(site, /never shown 9/), []);
    // a global pattern is not stateful across windows
    assert.deepEqual((await pmWindowsMatching(site, new RegExp(pattern.source, 'g'))).sort(), ['alice', 'dave']);
  });

  it('the passphrase is redacted from tool output, and screenshots are refused while it is on the page', async () => {
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu"><p>Main menu</p></div><div class="pmbox">
      ${pmWindow('alice', 'Alice', line('alice', 'Alice', PASS))}</div></div></body>`);
    const tools = createTools();
    const credentials = { username: 'ShoggothBot', secrets: [PASS] };
    const ctx = createToolContext({ site, data: {} as SiteData, credentials });
    const look = await runTool(toolByName(tools, 'look')!, ctx, {});
    assert.equal(look.isError, undefined, look.text);
    assert.ok(!look.text.includes(PASS), 'look never shows it');
    assert.match(look.text, /\[redacted\]/);
    const shot = await runTool(toolByName(tools, 'screenshot')!, ctx, {});
    assert.equal(shot.isError, true);
    assert.equal(shot.text, SECRET_ON_SCREEN);
    // the browser toolset: text results masked, screenshot and zoom refused
    const ex = new BrowserToolsetExecutor({ site, secrets: () => [PASS] });
    try {
      const textResult = await ex.run({ id: 'p1', name: 'get_page_text', input: {} });
      const asText = JSON.stringify(textResult.content);
      assert.ok(!asText.includes(PASS), asText);
      assert.match(asText, /\[redacted\]/);
      const s = await ex.run({ id: 'p2', name: 'screenshot', input: {} });
      assert.equal(s.is_error, true);
      assert.match(JSON.stringify(s.content), /screenshot refused: The configured password is shown on the page right now, or another secret/);
      assert.equal((await ex.run({ id: 'p3', name: 'zoom', input: { region: [0, 0, 200, 100] } })).is_error, true);
    } finally {
      await ex.dispose();
    }
    // once the PM log is cleared, screenshots work again
    await page.evaluate(() => (document.querySelector('.pm-window .inner')!.innerHTML = ''));
    assert.equal((await runTool(toolByName(tools, 'screenshot')!, ctx, {})).isError, undefined);
  });

  it('LEAK-1: a secret with a run of spaces is masked as the page shows it (collapsed), and screenshots are refused', async () => {
    const spaced = 'blue  falcon 77';
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu"><p>Main menu</p></div><div class="pmbox">
      ${pmWindow('alice', 'Alice', line('alice', 'Alice', spaced))}</div></div></body>`);
    const tools = createTools();
    const ctx = createToolContext({ site, data: {} as SiteData, credentials: { username: 'ShoggothBot', secrets: [spaced] } });
    const look = await runTool(toolByName(tools, 'look')!, ctx, {});
    assert.ok(!/blue\s+falcon\s+77/.test(look.text), look.text);
    assert.match(look.text, /\[redacted\]/);
    assert.equal((await runTool(toolByName(tools, 'screenshot')!, ctx, {})).text, SECRET_ON_SCREEN);
    const ex = new BrowserToolsetExecutor({ site, secrets: () => [spaced] });
    try {
      const asText = JSON.stringify((await ex.run({ id: 'q1', name: 'get_page_text', input: {} })).content);
      assert.ok(!/blue\s+falcon\s+77/.test(asText), asText);
      assert.match(asText, /\[redacted\]/);
      assert.equal((await ex.run({ id: 'q2', name: 'screenshot', input: {} })).is_error, true);
    } finally {
      await ex.dispose();
    }
  });

  it('the agent masks every secret in tool results before they reach the model', async () => {
    const leak = defineTool({ name: 'leak', kind: 'showdown', description: 'Returns page text with the passphrase in it (to test redaction).', schema: z.object({}), run: async () => ({ text: `Alice: ${PASS}` }) });
    const fake = new FakeAnthropic([{ content: [toolUse('leak', {}, 'l1')] }, { content: [text('done')], stop_reason: 'end_turn' }]);
    const events: AgentEvent[] = [];
    const agent = new ClaudeAgent({ site, client: fake, tools: [leak], logger: silentLogger, timerSafety: false, credentials: { username: 'ShoggothBot', secrets: [PASS] }, onEvent: (e) => events.push(e) });
    await agent.run('Go.');
    assert.equal(resultText(lastToolResults(fake.requests[1]!.params)[0]!), 'Alice: [redacted]');
    assert.ok(!fake.requests.some((r) => r.json.includes(PASS)), 'never sent to the model');
    assert.ok(!JSON.stringify(events).includes(PASS), 'never in the events');
  });
});

describe('local test servers: autoconfirm (PMs between unregistered test users)', () => {
  it('is opt-in, applied in memory by the preload, and wraps the server\'s User.handleRename', () => {
    const plain = serverPreloadSource();
    assert.doesNotMatch(plain, /autoconfirmed/);
    const ac = serverPreloadSource(LOCAL_CONFIG_OVERRIDES, { autoconfirm: true });
    assert.match(ac, /U\.prototype\.handleRename = function/);
    assert.match(ac, /if \(this\.named && this\.id\) this\.autoconfirmed = this\.id;/);
    assert.ok(ac.includes(JSON.stringify(LOCAL_CONFIG_OVERRIDES)), 'the config overrides are still applied');
    // what the patch relies on in the installed server: users.js exports User, whose handleRename sets the name;
    // and the rule it works around: only registered or autoconfirmed users may send or receive PMs
    const users = readFileSync(path.join(psRoot(), 'dist', 'server', 'users.js'), 'utf8');
    assert.match(users, /User: \(\) => User/);
    assert.match(users, /\n {2}handleRename\(name, userid, newlyRegistered, userType\) \{/);
    const chat = readFileSync(path.join(psRoot(), 'dist', 'server', 'chat.js'), 'utf8');
    assert.match(chat, /if \(!\(user\.registered \|\| user\.autoconfirmed\)\) \{\s*this\.sendReply\(\s*this\.tr`\|html\|<div class="message-error">You must be registered to send private messages/);
    assert.match(chat, /!\(targetUser\.registered \|\| targetUser\.autoconfirmed\)\) \{\s*throw new Chat\.ErrorMessage\(this\.tr`That user is unregistered and cannot be PMed\.`\)/);
  });
});

describe('secrets in the CLI output', () => {
  it('the event printer and the redactor mask the password and the passphrase', () => {
    const lines: string[] = [];
    const print = agentEventPrinter({ out: () => {}, err: (t) => lines.push(t) }, { password: 'hunter22', secrets: [PASS] });
    print({ type: 'tool_result', name: 'look', isError: false, text: `pw hunter22 and ${PASS}`, hasImage: false, ms: 3 });
    print({ type: 'text', text: `I saw ${PASS}` });
    assert.ok(!lines.join('\n').includes(PASS));
    assert.ok(!lines.join('\n').includes('hunter22'));
    assert.match(lines.join('\n'), /\[redacted\] and \[redacted\]/);
    assert.equal(redactor([undefined, PASS])(`x ${PASS} y`), 'x [redacted] y');
    assert.equal(redactSecrets(`${PASS}${PASS}`, [PASS]), '[redacted][redacted]');
    assert.deepEqual(secretsOf({ password: 'pw1', secrets: [PASS, '', 'pw1'] }), [PASS, 'pw1']);
  });
});

// ---------------------------------------------------------------------------
// Option parsing
// ---------------------------------------------------------------------------

describe('parseCli: serve', () => {
  // a registered account (PS_PASSWORD): on the official server only registered names can receive PMs
  const env = { [PASSPHRASE_ENV]: PASS, PS_PASSWORD: 'account-pw-1' };
  const serve = (argv: string[], e: NodeJS.ProcessEnv = env) => {
    const p = parseCli(['serve', ...argv], e);
    assert.ok(p.command === 'serve');
    return p;
  };
  const usage = (argv: string[], e: NodeJS.ProcessEnv, re: RegExp) =>
    assert.throws(() => parseCli(['serve', ...argv], e), (err: unknown) => err instanceof CliError && err.exitCode === 2 && re.test(err.message), argv.join(' '));

  it('defaults: random formats, 60 minutes, $5 per game, no limits, replies on', () => {
    const p = serve(['--username', 'ShoggothBot']);
    const o = p.options;
    assert.equal(o.username, 'ShoggothBot');
    assert.equal(o.passphrase, PASS);
    assert.equal(o.passphraseEnv, PASSPHRASE_ENV);
    assert.deepEqual(o.formats, ['random']);
    assert.equal(o.authMinutes, DEFAULT_AUTH_MINUTES);
    assert.equal(o.maxCostPerGameUsd, DEFAULT_MAX_COST_PER_GAME_USD);
    assert.equal(o.maxCostUsd, undefined);
    assert.equal(o.games, undefined);
    assert.equal(o.quiet, false);
    assert.equal(o.allowChat, false);
    assert.equal(o.anyone, false);
    assert.deepEqual(o.server, { kind: 'official' });
    assert.ok(p.notices.includes(SERVE_BOT_NOTICE), 'the bot notice on the official server');
    assert.equal(serve(['--username', 'B', '--local']).notices.includes(SERVE_BOT_NOTICE), false);
    assert.equal(serve([], { ...env, PS_USERNAME: 'EnvBot' }).options.username, 'EnvBot');
  });

  it('all flags', () => {
    const o = serve([
      '--username', 'ShoggothBot', '--from', 'Alice, Bob', '--auth-minutes', '15', '--formats', 'random,gen9randombattle', '--games', '3',
      '--max-cost-per-game', '2.5', '--max-cost', '$10', '--quiet', '--allow-chat', '--json', '-v', '--server-port', '8000', '--effort', 'low',
    ]).options;
    assert.deepEqual(o.from, ['Alice', 'Bob']);
    assert.equal(o.authMinutes, 15);
    assert.deepEqual(o.formats, ['random', 'gen9randombattle']);
    assert.equal(o.games, 3);
    assert.equal(o.maxCostPerGameUsd, 2.5);
    assert.equal(o.maxCostUsd, 10);
    assert.equal(o.quiet, true);
    assert.equal(o.allowChat, true);
    assert.equal(o.json, true);
    assert.equal(o.verbose, true);
    assert.equal(o.effort, 'low');
    assert.deepEqual(o.server, { kind: 'existing', port: 8000 });
  });

  it('who may play: a passphrase, --from or an explicit --anyone (with a notice)', () => {
    usage(['--username', 'B'], {}, new RegExp(SERVE_NEEDS_ACCESS.slice(0, 40).replace(/[()]/g, '\\$&')));
    const from = serve(['--username', 'B', '--from', 'Alice'], {}).options;
    assert.equal(from.passphrase, undefined);
    assert.deepEqual(from.from, ['Alice']);
    const anyone = serve(['--username', 'B', '--anyone'], {});
    assert.equal(anyone.options.anyone, true);
    assert.ok(anyone.notices.includes(ANYONE_NOTICE));
    assert.match(ANYONE_NOTICE, /anyone who finds this name can challenge it and make Claude play, at your API cost/);
    usage(['--username', 'B', '--anyone'], env, /--anyone lets everyone play, but a passphrase is set/);
    usage(['--username', 'B', '--anyone', '--from', 'Alice'], {}, /--anyone lets everyone play, but --from is given/);
    usage(['--username', 'B', '--from', ','], {}, /--from needs one or more user names/);
    usage(['--username', 'B', '--from', 'ThisNameIsWayTooLongForShowdown'], {}, /longer than 18 characters/);
  });

  it('the passphrase: from the environment only, at least 12 characters, --passphrase-env names the variable', () => {
    usage(['--username', 'B'], { [PASSPHRASE_ENV]: 'abc' }, /SHOGGOTH_PASSPHRASE: The passphrase must be at least 12 characters long \(it is 3\)/);
    usage(['--username', 'B'], { [PASSPHRASE_ENV]: '**bold**pass' }, /chat formatting/);
    const custom = serve(['--username', 'B', '--passphrase-env', 'BOT_PASS', '--local'], { BOT_PASS: 'another-secret-9' }).options;
    assert.equal(custom.passphrase, 'another-secret-9');
    // S9: page text is refused at startup (exit 2)
    usage(['--username', 'B'], { [PASSPHRASE_ENV]: 'Flutter Mane' }, /SHOGGOTH_PASSPHRASE: The passphrase must contain letters and at least one digit/);
    usage(['--username', 'B'], { [PASSPHRASE_ENV]: 'gen9randombattle' }, /SHOGGOTH_PASSPHRASE: The passphrase must not contain "gen9"/);
    assert.equal(custom.passphraseEnv, 'BOT_PASS');
    usage(['--username', 'B', '--passphrase-env', 'BOT_PASS'], {}, /the environment variable BOT_PASS is not set/);
    usage(['--username', 'B', '--passphrase-env', 'not a name'], { 'not a name': 'xxxxxxx' }, /needs the name of an environment variable/);
    assert.equal(serve(['--username', 'B', '--from', 'A'], { [PASSPHRASE_ENV]: '' }).options.passphrase, undefined, 'an empty variable is not a passphrase');
    for (const flag of [['--passphrase', PASS], [`--passphrase=${PASS}`]]) usage(['--username', 'B', ...flag], {}, new RegExp(PASSPHRASE_FLAG_REFUSED.slice(0, 30)));
  });

  it('on the official server a passphrase needs a registered name (unregistered names cannot be PMed); without a password no replies are sent', () => {
    usage(['--username', 'ShoggothBot'], { [PASSPHRASE_ENV]: PASS }, /ShoggothBot is an unregistered name .*does not deliver private messages to unregistered names .*Register the name .*PS_PASSWORD.*--from/);
    assert.equal(unregisteredPassphraseError('ShoggothBot').includes(PASS), false);
    // registered: fine, with a note that the passphrase only counts from registered names (PASS-1)
    const reg = serve(['--username', 'ShoggothBot']);
    assert.equal(reg.options.password, 'account-pw-1');
    assert.equal(reg.options.quiet, false);
    assert.ok(reg.notices.some((n) => /only registered names can send the passphrase successfully: .*serve ignores a passphrase from an unregistered name/.test(n)));
    // unregistered with --from: allowed, but it cannot send replies
    const from = serve(['--username', 'ShoggothBot', '--from', 'Alice'], {});
    assert.equal(from.options.quiet, true);
    assert.ok(from.notices.some((n) => /unregistered name \(no password\).*no replies are sent \(as with --quiet\)/.test(n)));
    // a local test server started by serve delivers PMs between its (unregistered) test users
    const local = serve(['--username', 'ShoggothBot', '--local'], { [PASSPHRASE_ENV]: PASS });
    assert.equal(local.options.quiet, false);
    assert.deepEqual(local.options.server, { kind: 'local' });
    // a running one only if it was started with --autoconfirm: a note says so
    const running = serve(['--username', 'ShoggothBot', '--server-port', '8000'], { [PASSPHRASE_ENV]: PASS });
    assert.ok(running.notices.some((n) => /shoggoth local-server 8000 --autoconfirm/.test(n)));
    const ls = parseCli(['local-server', '8001', '--autoconfirm'], {});
    assert.ok(ls.command === 'local-server' && ls.autoconfirm === true && ls.port === 8001);
    const plain = parseCli(['local-server'], {});
    assert.ok(plain.command === 'local-server' && plain.autoconfirm === undefined);
  });

  it('U3: PS_PASSWORD that belongs to another PS_USERNAME (e.g. from the Quick start) says so, instead of "register the name"', () => {
    const quickStart = { [PASSPHRASE_ENV]: PASS, PS_USERNAME: 'YourBotAccount', PS_PASSWORD: 'bot-pw-1' };
    assert.throws(
      () => parseCli(['serve', '--username', 'ShoggothBot'], quickStart),
      (err: unknown) =>
        err instanceof CliError &&
        err.exitCode === 2 &&
        err.message ===
          'PS_PASSWORD is set, but it belongs to PS_USERNAME=YourBotAccount, not to --username ShoggothBot, so it is not used and ShoggothBot counts as unregistered. ' +
            'Set PS_USERNAME=ShoggothBot (or unset PS_USERNAME) so that PS_PASSWORD is used for ShoggothBot.',
    );
    // matching names (by id), or PS_USERNAME unset: the password is used
    assert.equal(serve(['--username', 'ShoggothBot'], { ...quickStart, PS_USERNAME: 'shoggoth bot' }).options.password, 'bot-pw-1');
    assert.equal(serve(['--username', 'ShoggothBot'], { [PASSPHRASE_ENV]: PASS, PS_PASSWORD: 'bot-pw-1' }).options.password, 'bot-pw-1');
    // no password at all: the registration advice as before
    usage(['--username', 'ShoggothBot'], { [PASSPHRASE_ENV]: PASS, PS_USERNAME: 'YourBotAccount' }, /ShoggothBot is an unregistered name/);
    assert.match(HELP.main!, /SHOGGOTH_PASSPHRASE=… PS_USERNAME=ShoggothBot PS_PASSWORD=… shoggoth serve/);
  });

  it('S2: --formats can only name Random Battle formats (serve\'s browser has no teams)', () => {
    for (const f of ['gen9ou', 'random,gen9ou', 'gen9customgame', 'gen9challengecup1v1,random', 'gen9hackmonscup']) {
      usage(['--username', 'B', '--formats', f], env, /^--formats [a-z0-9, ]+: serve's browser has no teams, so it can only play Random Battle formats \(use --formats random, or ids that contain "random", such as gen9randombattle\)\.$/);
    }
    assert.deepEqual(serve(['--username', 'B', '--formats', 'random,gen9randombattle,gen9randomdoublesbattle']).options.formats, ['random', 'gen9randombattle', 'gen9randomdoublesbattle']);
    assert.match(HELP.serve!, /serve's\s+browser\s+has no teams, so other formats cannot be named/);
  });

  it('F2: --formats cannot name a 4-player or best-of format; F6: --max-game-minutes (default 60)', () => {
    for (const f of ['gen9freeforallrandombattle', 'random,gen9multirandombattle', 'gen9chimera1v1randombattlebo5']) {
      usage(['--username', 'B', '--formats', f], env, /serve only plays two-player single battles, and this is a 4-player \(Free-For-All, Multi\) or best-of format/);
    }
    assert.equal(serve(['--username', 'B']).options.maxGameMinutes, 60);
    assert.equal(serve(['--username', 'B', '--max-game-minutes', '25']).options.maxGameMinutes, 25);
    usage(['--username', 'B', '--max-game-minutes', '0'], env, /--max-game-minutes must be between 1/);
    assert.match(HELP.serve!, /--max-game-minutes N +the longest Claude plays one battle \(default 60\)/);
    assert.match(HELP['local-server']!, /Use it with --server-port PORT \(play, serve, mcp, observe\)/);
  });

  it('F12: serve --server-port with no server running suggests a local server with --autoconfirm', async () => {
    const err: string[] = [];
    const code = await main(['serve', '--username', 'TestBot', '--server-port', '1'], {
      io: { out: () => {}, err: (t) => err.push(t) },
      env: { [PASSPHRASE_ENV]: PASS },
      handleSignals: false,
      createAgent: () => ({ run: async () => ({ finalText: '', stopReason: 'end_turn', steps: 0, totalCostUsd: 0, battles: [] }) }),
    });
    assert.equal(code, 1);
    assert.match(err.join('\n'), /No server is listening on 127\.0\.0\.1:1\. Start one with "shoggoth local-server 1 --autoconfirm" or use --local\./);
  });

  it('other usage errors', () => {
    usage([], env, /serve needs the name to play under: --username NAME \(or PS_USERNAME\)/);
    usage(['--username', 'B', '--auth-minutes', '0'], env, /--auth-minutes must be between 1/);
    usage(['--username', 'B', '--formats', ''], env, /--formats needs/);
    usage(['--username', 'B', '--max-cost-per-game', '0'], env, /positive amount/);
    usage(['--username', 'B', '--games', 'x'], env, /--games must be a whole number/);
    usage(['--username', 'B', '--ladder'], env, /Unknown option '--ladder'/);
  });

  it('help lists serve; main refuses to serve without an API key (exit 2, before opening a browser)', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t) };
    assert.equal(await main(['help'], { io }), 0);
    assert.match(out.join('\n'), /serve +stay online under one name/);
    assert.equal(await main(['help', 'serve'], { io }), 0);
    assert.match(out.join('\n'), /Exit status: 0 stopped \(signal, --games or --max-cost\); 1 fatal error/);
    let opened = false;
    const code = await main(['serve', '--username', 'B', '--local'], {
      io,
      env: { [PASSPHRASE_ENV]: PASS },
      handleSignals: false,
      openSite: async () => {
        opened = true;
        throw new Error('no');
      },
    });
    assert.equal(code, 2);
    assert.equal(opened, false);
    assert.match(err.join('\n'), /ANTHROPIC_API_KEY is not set/);
  });
});

// ---------------------------------------------------------------------------
// The serve loop (fakes)
// ---------------------------------------------------------------------------

function challenge(user: string, formatId = 'gen9randombattle', state: ChallengeInfo['state'] = 'received'): ChallengeInfo {
  return { user, format: formatId, formatId, direction: 'incoming', state, message: `${user} wants to battle!` };
}

type Obs = ServeBattleView;
const view = (over: Record<string, unknown> = {}): Obs =>
  ({ ended: null, controls: { state: 'move' }, opponent: { player: 'Bob' }, format: '[Gen 9] Random Battle', timer: { on: false }, logCursor: 1, ...over }) as unknown as Obs;
const inProgress = (over: Record<string, unknown> = {}): Obs => view(over);
const ended = (winner: string, youWon: boolean): Obs => view({ ended: { winner, youWon, tie: false }, controls: { state: 'ended' } });

/** A ServeClient over plain state; every call is logged. */
class FakeClient implements ServeClient {
  log: string[] = [];
  pms: PrivateMessage[] = [];
  list: ChallengeInfo[] = [];
  rooms: string[] = [];
  obs = new Map<string, Obs>();
  sent: Array<[string, string]> = [];
  name = '';
  isGone: string | undefined;
  isDisconnected = false;
  failOpen?: Error;
  failChallenges = 0;
  /** The server accepts this format instead (the challenger swapped the challenge after the check). */
  swapTo?: string;
  /** Custom rules per battle room (customRules). */
  rules = new Map<string, string>();
  /** customRules throws for every room. */
  rulesUnreadable = false;
  /** Challenges the client holds back while a draft for that user is open (data-pendingchallenge). */
  pending = new Map<string, ChallengeInfo>();
  /** closePopups calls (not in `log`: most tests compare it as a whole). */
  popupCloses = 0;
  /** blockChallenges calls, in order. */
  blocks: boolean[] = [];
  /** setTimer calls ("room:on"). */
  timers: string[] = [];
  /** sendBattleMessage calls. */
  said: Array<[string, string]> = [];
  /** blockChallenges / setTimer throw. */
  failBlock = false;
  failTimer = false;
  /** clearPrivateMessages throws this many times. */
  failClear = 0;
  /** Battle rooms the server has expired (still shown). */
  expired: string[] = [];
  /** What a PM window's log shows besides the plain messages ("/me" lines …), by user id; a clear empties it. */
  pmText = new Map<string, string>();
  /** The opponent the started battle shows (default: the challenger). */
  seatedOpponent?: string;
  private roomSeq = 0;
  readonly fakeSite = { roomUrl: (id: string) => `https://play.pokemonshowdown.com/${id}`, options: {}, logger: silentLogger } as unknown as ShowdownSite;

  get site(): ShowdownSite {
    return this.fakeSite;
  }
  async open() {
    this.log.push('open');
    if (this.failOpen) throw this.failOpen;
    this.name = 'ShoggothBot';
  }
  async reopen() {
    this.log.push('reopen');
    this.isGone = undefined;
    this.name = 'ShoggothBot';
  }
  async close() {
    this.log.push('close');
  }
  gone() {
    return this.isGone;
  }
  async disconnected() {
    return this.isDisconnected;
  }
  async reconnect() {
    this.log.push('reconnect');
    this.isDisconnected = false;
  }
  async currentName() {
    return this.name;
  }
  async login() {
    this.log.push('login');
    this.name = 'ShoggothBot';
  }
  async closePopups() {
    this.popupCloses++;
  }
  async readPrivateMessages() {
    return this.pms.splice(0);
  }
  async pmWindowsShowing(pattern: RegExp) {
    const re = new RegExp(pattern.source, pattern.flags.replace('g', ''));
    return [...this.pmText].filter(([, t]) => re.test(t)).map(([u]) => u);
  }
  async clearPrivateMessages(user: string) {
    if (this.failClear > 0) {
      this.failClear--;
      throw new Error('locator.click: Timeout 5000ms exceeded.\nCall log:\n  \u001b[2m- waiting for locator\u001b[22m');
    }
    this.pmText.delete(user);
    this.log.push(`clear:${user}`);
  }
  async sendPrivateMessage(user: string, msg: string) {
    this.sent.push([user, msg]);
  }
  async challenges() {
    if (this.failChallenges > 0) {
      this.failChallenges--;
      throw new Error('page crashed');
    }
    return this.list.map((c) => ({ ...c }));
  }
  async accept(user: string, check: (c: ChallengeInfo) => string | undefined) {
    const c = this.list.find((x) => x.user === user && x.state === 'received');
    if (!c) throw new Error(`no challenge from ${user}`);
    const refused = check(c);
    if (refused) throw new Error(refused);
    this.list = this.list.filter((x) => x !== c);
    const room = this.swapTo?.startsWith('game-') ? `${this.swapTo}-${++this.roomSeq}` : `battle-${this.swapTo ?? c.formatId}-${++this.roomSeq}`;
    this.rooms.push(room);
    this.obs.set(room, inProgress({ opponent: { player: this.seatedOpponent ?? user } }));
    this.log.push(`accept:${user}`);
  }
  async reject(user: string) {
    this.list = this.list.filter((x) => !(x.user === user && x.state === 'received'));
    this.log.push(`reject:${user}`);
  }
  async dismissCancelled() {
    this.list = this.list.filter((x) => x.state !== 'cancelled');
  }
  async cancelOutgoing(user: string) {
    this.list = this.list.filter((x) => !(x.user === user && x.direction === 'outgoing'));
    this.log.push(`cancelout:${user}`);
    // the client replays a challenge it held back while the draft was open
    const held = this.pending.get(user);
    if (held) {
      this.pending.delete(user);
      this.list.push(held);
    }
  }
  async customRules(room: string) {
    if (this.rulesUnreadable) throw new Error('The battle did not start within 15s.');
    return this.rules.get(room);
  }
  async forfeitBattle(room: string) {
    this.rooms = this.rooms.filter((x) => x !== room);
    this.log.push(`forfeit:${room}`);
  }
  async openBattles() {
    return this.rooms.filter((r) => !this.expired.includes(r));
  }
  async expiredBattles() {
    return this.expired.filter((r) => this.rooms.includes(r));
  }
  async waitForBattle(ignore: string[]) {
    const r = this.rooms.find((x) => !ignore.includes(x));
    if (!r) throw new Error('No new battle started within 30s.');
    return r;
  }
  /** Like the real client (observeBattle → resolveRoomId), it throws for a room that is not open. */
  async battle(room: string) {
    if (!this.rooms.includes(room)) throw new Error(`Battle room "${room}" is not open. Open battles: ${this.rooms.join(', ') || 'none'}. Start or accept a battle first.`);
    return this.obs.get(room) ?? inProgress();
  }
  async setTimer(room: string, on: boolean) {
    if (this.failTimer) throw new Error('There is no Timer button right now.');
    this.timers.push(`${room}:${on ? 'on' : 'off'}`);
    this.obs.set(room, { ...(this.obs.get(room) ?? inProgress()), timer: { on } });
  }
  async blockChallenges(on: boolean) {
    if (this.failBlock) throw new Error('The Options menu shows no "Block Challenges" box.');
    this.blocks.push(on);
  }
  async sendBattleMessage(room: string, text: string) {
    this.said.push([room, text]);
  }
  async leaveBattle(room: string) {
    this.rooms = this.rooms.filter((x) => x !== room);
    this.log.push(`leave:${room}`);
  }
  async closePrivateWindow(user: string) {
    this.log.push(`closepm:${user}`);
  }
}

const config = (over: Partial<ServeConfig> = {}): ServeConfig => ({
  username: 'ShoggothBot',
  passphrase: PASS,
  anyone: false,
  authMinutes: 60,
  formats: ['random'],
  maxCostPerGameUsd: 5,
  quiet: false,
  ...over,
});

/**
 * Run the loop with a fake clock: every sleep advances it and calls `tick(n, clock)` (n = 1, 2, …),
 * which changes the fake client's state; the loop stops when the signal is aborted (or a limit).
 */
async function serveWith(
  client: FakeClient,
  cfg: ServeConfig,
  tick: (n: number, ac: AbortController, clock: number) => void | Promise<void>,
  play: (g: GameStart, ac: AbortController) => Promise<GameOutcome> = async (g) => {
    client.obs.set(g.roomId, ended('ShoggothBot', true));
    return { result: 'ShoggothBot won (you won)', costUsd: 1.84, steps: 63, stopReason: 'end_turn' };
  },
  over: Partial<ServeDeps> = {},
) {
  const ac = new AbortController();
  const logs: string[] = [];
  const results: string[] = [];
  const games: GameStart[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  let n = 0;
  const deps: ServeDeps = {
    client,
    playGame: (g) => {
      games.push(g);
      return play(g, ac);
    },
    log: (t) => logs.push(t),
    result: (t) => results.push(t),
    signal: ac.signal,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      if (++n > 5000) ac.abort();
      await tick(n, ac, clock);
    },
    ...over,
  };
  let error: unknown;
  const result = await runServe(cfg, deps).catch((e) => {
    error = e;
    return undefined;
  });
  return { result, error, logs, results, games, sleeps, log: logs.join('\n') };
}

describe('the serve loop (fakes)', () => {
  it('passphrase → challenge → accept → the agent plays → result → leave → waiting → next game, until --games', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: `  ${PASS} ` });
    const r = await serveWith(c, config({ games: 2 }), (n) => {
      if (n === 1 || n === 3) c.list.push(challenge('Alice'));
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.result?.stopReason, 'games');
    assert.deepEqual(c.log, [
      'open',
      'clear:alice',
      'accept:Alice',
      'leave:battle-gen9randombattle-1',
      'accept:Alice',
      'leave:battle-gen9randombattle-2',
      'close',
    ]);
    assert.deepEqual(c.sent, [['alice', 'Passphrase accepted – challenge me to a Random Battle within 60 minutes.']]);
    assert.deepEqual(r.games.map((g) => [g.game, g.roomId, g.opponent, g.format]), [
      [1, 'battle-gen9randombattle-1', 'Alice', 'gen9randombattle'],
      [2, 'battle-gen9randombattle-2', 'Alice', 'gen9randombattle'],
    ]);
    assert.deepEqual(r.results, [
      'Game 1 vs Alice in gen9randombattle: ShoggothBot won (you won) – ~$1.84, 63 API calls',
      'Game 2 vs Alice in gen9randombattle: ShoggothBot won (you won) – ~$1.84, 63 API calls',
    ]);
    assert.match(r.log, /Alice sent the passphrase: they may play for 60 minutes\./);
    assert.match(r.log, /Accepting Alice's challenge \(gen9randombattle\)\./);
    assert.match(r.log, /Game 1: battle-gen9randombattle-1 vs Alice \(gen9randombattle\) started\./);
    assert.ok(!r.log.includes(PASS), 'the passphrase is never logged');
    assert.equal(r.result?.totalCostUsd.toFixed(2), '3.68');
    // idle: about once a second, no API calls (the agent only runs for accepted battles)
    assert.ok(r.sleeps.every((ms) => ms === 1000), r.sleeps.join(','));
  });

  it('every reject reason with its reply; not-listed users get none; wrong passphrases get none', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'mallory', name: 'Mallory', text: 'let me in please' }, { userid: 'carol', name: 'Carol', text: PASS }, { userid: 'dave', name: 'Dave', text: PASS });
    const r = await serveWith(c, config({ from: ['Bob', 'Carol', 'Mallory'] }), (n, ac) => {
      if (n === 1) c.list.push(challenge('Bob'), challenge('Carol', 'gen9ou'), challenge('Dave'), challenge('Mallory'));
      if (n === 3) ac.abort();
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(c.log.filter((l) => l.startsWith('reject:')), ['reject:Bob', 'reject:Carol', 'reject:Dave', 'reject:Mallory']);
    assert.deepEqual(c.sent, [
      ['carol', 'Passphrase accepted – challenge me to a Random Battle within 60 minutes.'],
      ['Bob', 'To play me, first send me the passphrase in a private message, then challenge me to a Random Battle.'],
      ['Carol', 'I only play two-player Random Battle formats such as [Gen 9] Random Battle or [Gen 9] Random Doubles Battle (not 1v1, Challenge Cup, Free-For-All, Multi or Best-of) – challenge me again in one of those.'],
      ['Mallory', 'To play me, first send me the passphrase in a private message, then challenge me to a Random Battle.'],
    ]);
    assert.match(r.log, /Mallory sent a PM that is not the passphrase\./);
    assert.match(r.log, /Dave sent the passphrase, but is not in --from\./);
    assert.match(r.log, /Rejecting Bob's challenge \(gen9randombattle\): Bob has not sent the passphrase\./);
    assert.match(r.log, /Rejecting Carol's challenge \(gen9ou\): gen9ou is not an allowed format\./);
    assert.match(r.log, /Rejecting Dave's challenge \(gen9randombattle\): Dave is not in --from\./);
    assert.ok(c.log.includes('clear:dave'), 'a correct passphrase is cleared even from someone who may not play');
    assert.equal(r.games.length, 0);
    assert.equal(r.result?.stopReason, 'signal');
  });

  it('an expired passphrase; busy (two at once, or a battle still running); --quiet sends nothing', async () => {
    const c2 = new FakeClient();
    c2.pms.push({ userid: 'alice', name: 'Alice', text: PASS }, { userid: 'bob', name: 'Bob', text: PASS });
    let played = 0;
    const r2 = await serveWith(
      c2,
      config({ authMinutes: 1 }),
      (n, ac) => {
        if (n === 1) c2.list.push(challenge('Alice'), challenge('Bob'));
        if (n === 70) c2.list.push(challenge('Alice'));
        if (n === 72) ac.abort();
      },
      async (g) => {
        played++;
        c2.obs.set(g.roomId, ended('Alice', false));
        return { result: 'Alice won (you lost)', costUsd: 0.5, steps: 9, stopReason: 'end_turn' };
      },
    );
    assert.equal(played, 1);
    // S6: Bob is turned down as busy only once Alice's battle has started
    assert.deepEqual(c2.log.filter((l) => /^(accept|reject):/.test(l)), ['accept:Alice', 'reject:Bob', 'reject:Alice']);
    assert.deepEqual(c2.sent.slice(2), [
      ['Bob', "I'm in a battle right now – challenge me again when it is over."],
      ['Alice', 'To play me, first send me the passphrase in a private message, then challenge me to a Random Battle.'],
    ]);
    assert.match(r2.log, /Rejecting Alice's challenge \(gen9randombattle\): Alice's passphrase has expired\./);

    // --quiet sends nothing
    const c3 = new FakeClient();
    c3.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r3 = await serveWith(c3, config({ quiet: true }), (n, ac) => {
      if (n === 1) c3.list.push(challenge('Alice', 'gen9ou'), challenge('Zed'));
      if (n === 2) ac.abort();
    });
    assert.deepEqual(c3.log.filter((l) => /^(accept|reject):/.test(l)), ['reject:Alice', 'reject:Zed']);
    assert.match(r3.log, /Rejecting Zed's challenge \(gen9randombattle\): Zed has not sent the passphrase\./);
    assert.deepEqual(c3.sent, [], '--quiet: no replies at all');
  });

  it('F1: a battle the bot is still a player in when serve starts (the server put it back in) is played first, then challenges are taken', async () => {
    const c = new FakeClient();
    // left over from a run stopped mid-battle: the server puts the bot back into it at login
    c.rooms.push('battle-gen9randombattle-50');
    c.obs.set('battle-gen9randombattle-50', inProgress({ opponent: { player: 'Bob' }, timer: { on: true } }));
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const order: string[] = [];
    const r = await serveWith(
      c,
      config({ games: 2 }),
      (n) => {
        if (n === 1) c.list.push(challenge('Alice'));
      },
      async (g) => {
        order.push(`${g.roomId}|${g.opponent}|${g.format}|${g.resumed ? 'resumed' : 'new'}|${c.log.filter((l) => l.startsWith('accept:')).length}`);
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        return { result: 'ShoggothBot won (you won)', costUsd: 1, steps: 10, stopReason: 'end_turn' };
      },
    );
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(order, ['battle-gen9randombattle-50|Bob|gen9randombattle|resumed|0', 'battle-gen9randombattle-1|Alice|gen9randombattle|new|1']);
    assert.match(r.log, /battle-gen9randombattle-50 vs Bob is still in progress \(left over from an earlier run or game\): playing it to the end before taking new challenges\./);
    assert.match(r.log, /Game 1: battle-gen9randombattle-50 vs Bob \(gen9randombattle\) resumed\./);
    assert.equal(r.results[0], 'Game 1 vs Bob in gen9randombattle: ShoggothBot won (you won) – ~$1.00, 10 API calls (resumed: it was already in progress)');
    assert.deepEqual(c.log.filter((l) => /^(accept|reject|leave):/.test(l)), ['leave:battle-gen9randombattle-50', 'accept:Alice', 'leave:battle-gen9randombattle-1']);
    assert.ok(!c.sent.some(([, m]) => /in a battle right now/.test(m)), 'Alice is not turned away as busy');
    // G3: a leftover in a format that is not allowed is never played – and never forfeited either (it may be another
    // client's battle): its timer is turned on and it keeps challenges busy until it ends
    const bad = new FakeClient();
    bad.rooms.push('battle-gen9ou-7');
    bad.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const rb = await serveWith(bad, config(), (n, ac) => {
      if (n === 2) bad.list.push(challenge('Alice'));
      if (n === 4) ac.abort();
    });
    assert.equal(rb.games.length, 0);
    assert.deepEqual(bad.log.filter((l) => /^(forfeit|accept|leave):/.test(l)), [], 'never forfeited, left or replaced by a new battle');
    assert.deepEqual(bad.timers, ['battle-gen9ou-7:on']);
    assert.match(rb.log, /battle-gen9ou-7 \(gen9ou\) is still in progress, but is not an allowed format: not playing it \(its battle timer is on; challenges are turned down as busy until it ends\)\./);
    assert.match(rb.log, /Rejecting Alice's challenge \(gen9randombattle\): a battle is already running\./);
    assert.deepEqual(bad.said, [], 'no hand-off line in a battle that is not ours');
  });

  it('F1: a battle still not over after playing gets its timer turned on, is not played again, and keeps challenges busy until it ends', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS }, { userid: 'carol', name: 'Carol', text: PASS });
    let plays = 0;
    const r = await serveWith(
      c,
      config(),
      (n, ac) => {
        if (n === 1) c.list.push(challenge('Alice'));
        if (n === 40) c.list.push(challenge('Carol'));
        if (n === 100) c.obs.set('battle-gen9randombattle-1', ended('Alice', false));
        if (n === 140) c.list.push(challenge('Carol'));
        if (n === 150) ac.abort();
      },
      // the agent and the heuristic gave up on Alice's battle: it is still running
      async (g) => {
        if (++plays > 1) c.obs.set(g.roomId, ended('ShoggothBot', true));
        return { costUsd: 0.5, steps: 3, stopReason: 'error', error: 'gave up' };
      },
    );
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(plays, 2, 'played once, then Carol after it ended – never adopted again');
    assert.deepEqual(c.timers, ['battle-gen9randombattle-1:on'], 'its timer was turned on once');
    assert.match(r.log, /battle-gen9randombattle-1 is not over yet; its battle timer is on, so that it ends \(challenges are turned down as busy until it ends\)\./);
    assert.match(r.log, /Rejecting Carol's challenge \(gen9randombattle\): a battle is already running\./);
    assert.deepEqual(c.log.filter((l) => /^(accept|reject):/.test(l)), ['accept:Alice', 'reject:Carol', 'accept:Carol']);
  });

  it('replies are rate-limited per user and kind (10 minutes)', async () => {
    const c = new FakeClient();
    const r = await serveWith(c, config(), (n, ac) => {
      // Bob (no passphrase) challenges again and again, every 2 minutes for 22 minutes
      if (n % 120 === 1) c.list.push(challenge('Bob'));
      if (n >= 22 * 60) ac.abort();
    });
    assert.equal(c.log.filter((l) => l === 'reject:Bob').length, 11, 'every challenge is rejected');
    assert.equal(c.sent.length, 3, 'but answered only at 0, 10 and 20 minutes');
    assert.ok(c.sent.every(([u, m]) => u === 'Bob' && /first send me the passphrase/.test(m)));
    assert.equal(r.games.length, 0);
  });

  it('a wrong-passphrase lockout ignores even the right one for 15 minutes', async () => {
    const c = new FakeClient();
    for (let i = 0; i < 5; i++) c.pms.push({ userid: 'eve', name: 'Eve', text: `a long guess ${i}` });
    c.pms.push({ userid: 'eve', name: 'Eve', text: PASS });
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 1) c.list.push(challenge('Eve'));
      if (n === 16 * 60) c.pms.push({ userid: 'eve', name: 'Eve', text: PASS });
      if (n === 16 * 60 + 1) c.list.push(challenge('Eve'));
    });
    assert.equal(r.result?.stopReason, 'games');
    assert.match(r.log, /Eve sent a PM that is not the passphrase – 5 wrong ones within 15 minutes: ignoring their PMs for 15 minutes\./);
    // FR-3: the locked-out user is told once (not "send me the passphrase", which they did)
    assert.match(r.log, /Rejecting Eve's challenge \(gen9randombattle\): Eve is locked out after too many wrong passphrases\./);
    // F4: the right passphrase sent while locked out is not checked, says so in the log – and (F7) it is cleared from the page
    assert.match(r.log, /Eve sent a PM while locked out: ignoring their PMs until the lockout ends \(too many wrong passphrases; they are not checked\)\./);
    assert.deepEqual(c.log.filter((l) => /^(accept|reject|clear):/.test(l)), ['clear:eve', 'reject:Eve', 'clear:eve', 'accept:Eve']);
    assert.equal(c.sent.filter(([, m]) => /Passphrase accepted/.test(m)).length, 1);
    assert.deepEqual(
      c.sent.filter(([, m]) => /^Too many messages that were not the passphrase/.test(m)),
      [['eve', "Too many messages that were not the passphrase – I'm ignoring your private messages for 15 minutes. After that, send me the passphrase on its own."]],
      'one reply (rate-limited)',
    );
    assert.ok(!c.sent.some(([, m]) => /first send me the passphrase/.test(m)));
  });

  it('F4: a locked-out user who sends the right passphrase or challenges again later is told how long the lockout still lasts', async () => {
    const c = new FakeClient();
    for (let i = 0; i < 5; i++) c.pms.push({ userid: 'carol', name: 'Carol', text: `purple teapot ${i}x` });
    const r = await serveWith(c, config(), (n, ac) => {
      // 11 minutes later (after the reply interval), the right one and a challenge
      if (n === 11 * 60) c.pms.push({ userid: 'carol', name: 'Carol', text: PASS });
      if (n === 11 * 60 + 2) c.list.push(challenge('Carol'));
      if (n === 11 * 60 + 4) ac.abort();
    });
    assert.deepEqual(c.sent, [
      ['carol', "Too many messages that were not the passphrase – I'm ignoring your private messages for 15 minutes. After that, send me the passphrase on its own."],
      ['carol', "Too many messages that were not the passphrase – I'm ignoring your private messages for 4 minutes. After that, send me the passphrase on its own."],
    ]);
    assert.match(r.log, /Rejecting Carol's challenge \(gen9randombattle\): Carol is locked out after too many wrong passphrases\./);
    assert.ok(c.log.includes('clear:carol'), 'the passphrase sent while locked out is still cleared from the page');
    assert.equal(r.games.length, 0);
  });

  it('stops once --max-cost is used up (the battle in progress is finished first)', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(
      c,
      config({ maxCostUsd: 3 }),
      () => {
        if (!c.list.length) c.list.push(challenge('Alice'));
      },
      async (g) => {
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        return { result: 'ShoggothBot won (you won)', costUsd: 2, steps: 30, stopReason: 'end_turn' };
      },
    );
    assert.equal(r.result?.stopReason, 'max-cost');
    assert.equal(r.games.length, 2);
    assert.equal(r.result?.totalCostUsd, 4);
    assert.match(r.log, /Stopping: the --max-cost budget \(\$3\) is used up \(~\$4\.00\)\./);
  });

  it('keeps the client healthy: reconnects, logs in again, reopens a dead browser, backs off on errors and gives up after too many', async () => {
    const c = new FakeClient();
    const r = await serveWith(c, config(), (n, ac) => {
      if (n === 1) c.isDisconnected = true;
      if (n === 2) c.name = '';
      if (n === 3) c.isGone = 'the browser was closed or crashed';
      if (n === 4) c.failChallenges = 2;
      if (n === 8) ac.abort();
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(c.log.slice(0, 4), ['open', 'reconnect', 'login', 'reopen']);
    assert.match(r.log, /The client lost its connection to the server; reconnecting…/);
    assert.match(r.log, /The client is not logged in as ShoggothBot \(it shows a guest\); logging in again…/);
    assert.match(r.log, /The web client is gone \(the browser was closed or crashed\); opening it again and logging in as ShoggothBot…/);
    assert.match(r.log, /Problem: page crashed – trying again in 2 s\./);
    assert.match(r.log, /Problem: page crashed – trying again in 4 s\./);
    assert.deepEqual(r.sleeps.slice(3, 7), [1000, 2000, 4000, 1000]);
    // never spins: repeated failures back off and finally stop
    const bad = new FakeClient();
    bad.failChallenges = 99;
    const fatal = await serveWith(bad, config(), () => {}, undefined, { maxFailures: 4 });
    assert.ok(fatal.error instanceof ServeFatalError);
    assert.match(String((fatal.error as Error).message), /Giving up after 4 failed attempts in a row: page crashed/);
    assert.deepEqual(fatal.sleeps, [2000, 4000, 8000]);
    // S4: with the games played until then (none here), for the summary
    assert.deepEqual((fatal.error as ServeFatalError).result, { games: [], totalCostUsd: 0, stopReason: 'fatal', error: 'Giving up after 4 failed attempts in a row: page crashed' });
    assert.equal(renderServeSummary((fatal.error as ServeFatalError).result!), 'Served 0 games – ~$0.00 in all (stopped by a fatal error: Giving up after 4 failed attempts in a row: page crashed).');
    // the client cannot be opened at all
    const closed = new FakeClient();
    closed.failOpen = new Error('Someone is already using the name');
    const none = await serveWith(closed, config(), () => {});
    assert.ok(none.error instanceof ServeFatalError);
    assert.match(String((none.error as Error).message), /Could not open the web client and log in as ShoggothBot: Someone is already using the name/);
    assert.equal((none.error as ServeFatalError).result, undefined, 'no games to report');
  });

  it('closes PM windows nobody used for a while, dismisses cancelled challenges', async () => {
    class Logged extends FakeClient {
      override async blockChallenges(on: boolean) {
        this.log.push(`block:${on}`);
        await super.blockChallenges(on);
      }
    }
    const c = new Logged();
    c.pms.push({ userid: 'mallory', name: 'Mallory', text: 'hi' });
    c.list.push(challenge('Old', 'gen9randombattle', 'cancelled'));
    // a finished battle whose room is still open (leaving failed earlier), one the bot only watches (G1: a player there could
    // seat it with /addplayer), and one that looks watched but shows the bot's name (or no names yet): never left
    c.rooms.push('battle-gen9randombattle-90', 'battle-gen9randombattle-91', 'battle-gen9randombattle-92', 'battle-gen9randombattle-93');
    c.obs.set('battle-gen9randombattle-90', ended('X', false));
    c.obs.set('battle-gen9randombattle-91', inProgress({ controls: { state: 'spectating' }, you: { player: 'Str' }, opponent: { player: 'StrAlt' } }));
    c.obs.set('battle-gen9randombattle-92', inProgress({ controls: { state: 'spectating' }, you: { player: 'ShoggothBot' }, opponent: { player: 'Bob' } }));
    c.obs.set('battle-gen9randombattle-93', inProgress({ controls: { state: 'spectating' }, you: { player: '' }, opponent: { player: '' } }));
    const r = await serveWith(c, config(), (n, ac) => {
      if (n * 1000 > PM_IDLE_CLOSE_MS + 2000) ac.abort();
    });
    assert.ok(c.log.includes('closepm:mallory'));
    assert.equal(c.list.length, 0, 'the cancelled challenge was dismissed');
    assert.deepEqual(c.log.filter((l) => l.startsWith('leave:')).sort(), ['leave:battle-gen9randombattle-90', 'leave:battle-gen9randombattle-91'], 'the finished room and the watched one');
    // the watched room goes before challenges are unblocked at the start
    assert.deepEqual(c.log.slice(0, 3), ['open', 'leave:battle-gen9randombattle-91', 'block:false']);
    assert.match(r.log, /Left battle-gen9randombattle-91, a battle the bot was only watching \(a player could seat it there\)\./);
  });

  it('a challenge replaced right before the click is decided again', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const accept = c.accept.bind(c);
    c.accept = async (user, check) => {
      // the challenger switched to a format that is not allowed meanwhile
      const ch = c.list.find((x) => x.user === user)!;
      ch.formatId = 'gen9ou';
      return accept(user, check);
    };
    const r = await serveWith(c, config(), (n, ac) => {
      if (n === 1) c.list.push(challenge('Alice'));
      if (n === 2) ac.abort();
    });
    assert.match(r.log, /Could not accept Alice's challenge: Not accepted after all: gen9ou is not an allowed format\./);
    assert.equal(r.games.length, 0);
  });

  it('S2: a challenge whose Accept keeps failing is tried twice, then rejected with a reply; it never turns the others down as busy', async () => {
    const TEAMBUILDER = 'Accepting Alice\'s challenge failed: You need to go into the Teambuilder and build a team for this format.';
    class NoTeams extends FakeClient {
      attempts: string[] = [];
      override async accept(user: string, check: (c: ChallengeInfo) => string | undefined) {
        this.attempts.push(user);
        const ch = this.list.find((x) => x.user === user && x.state === 'received');
        // the client refuses to accept a format that needs a team: the challenge stays shown as received
        if (ch?.formatId === 'gen9ou') throw new Error(TEAMBUILDER);
        return super.accept(user, check);
      }
    }
    // alone: two attempts, then rejected with the "failed" reply – not retried every second forever
    const c = new NoTeams();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(c, config({ formats: ['random', 'gen9ou'] }), (n, ac) => {
      if (n === 1) c.list.push(challenge('Alice', 'gen9ou'));
      if (n === 60) ac.abort();
    });
    assert.deepEqual(c.attempts, ['Alice', 'Alice']);
    assert.deepEqual(c.log.filter((l) => /^(accept|reject):/.test(l)), ['reject:Alice']);
    assert.match(r.log, /Could not accept Alice's challenge: Accepting Alice's challenge failed: You need to go into the Teambuilder .* \(if it is still there, it is tried once more\)\./);
    assert.match(r.log, /Could not accept Alice's challenge again: .*Teambuilder.* – rejecting it\./);
    assert.deepEqual(c.sent.at(-1), ['Alice', 'Sorry – I could not accept that challenge. Please challenge me again to a Random Battle or a gen9ou battle.']);
    assert.equal(r.games.length, 0);

    // Alice's failing challenge first, Bob's good one after it: Bob is not turned away as busy, and plays
    const c2 = new NoTeams();
    c2.pms.push({ userid: 'alice', name: 'Alice', text: PASS }, { userid: 'bob', name: 'Bob', text: PASS });
    const r2 = await serveWith(c2, config({ formats: ['random', 'gen9ou'], games: 1 }), (n) => {
      if (n === 1) c2.list.push(challenge('Alice', 'gen9ou'), challenge('Bob'));
    });
    assert.equal(r2.error, undefined, String(r2.error));
    assert.deepEqual(r2.games.map((g) => g.opponent), ['Bob']);
    assert.deepEqual(c2.attempts, ['Alice', 'Bob'], 'the one that failed comes last');
    // Alice is turned down as busy only once Bob's battle has started
    assert.deepEqual(c2.log.filter((l) => /^(accept|reject):/.test(l)), ['accept:Bob', 'reject:Alice']);
    assert.ok(!c2.sent.some(([u, m]) => u === 'Bob' && /in a battle right now/.test(m)), 'Bob never got the busy reply');
  });

  it('S6: when two challenge at once and the accept of the first fails, the second is not turned down as busy, and is accepted next', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS }, { userid: 'bob', name: 'Bob', text: PASS });
    const accept = c.accept.bind(c);
    let cancelled = false;
    c.accept = async (user, check) => {
      // Alice cancels right before the click: nothing is accepted
      if (user === 'Alice' && !cancelled) {
        cancelled = true;
        c.list = c.list.filter((x) => x.user !== 'Alice');
        throw new Error("Accepting Alice's challenge failed: it is no longer shown (cancelled or replaced), so nothing was accepted.");
      }
      return accept(user, check);
    };
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 1) c.list.push(challenge('Alice'), challenge('Bob'));
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.games.map((g) => g.opponent), ['Bob']);
    assert.deepEqual(c.log.filter((l) => /^(accept|reject):/.test(l)), ['accept:Bob']);
    assert.ok(!c.sent.some(([, m]) => /in a battle right now/.test(m)), 'nobody was told the bot is busy');
    assert.ok(!/Rejecting Bob's challenge/.test(r.log));
  });

  it('S5: Ctrl-C while Accept is being clicked: before the click nothing is accepted; after it, the battle is reported as interrupted and handed off', async () => {
    // stopped before the click: the check refuses it
    const before = new FakeClient();
    before.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let stop: AbortController | undefined;
    const acceptBefore = before.accept.bind(before);
    before.accept = async (user, check) => {
      stop!.abort();
      return acceptBefore(user, check);
    };
    const rb = await serveWith(before, config(), (n, ac) => {
      stop = ac;
      if (n === 1) before.list.push(challenge('Alice'));
    });
    assert.equal(rb.error, undefined, String(rb.error));
    assert.ok(!before.log.some((l) => l.startsWith('accept:')), 'no click once stopped');
    assert.match(rb.log, /Stopping: Alice's challenge was not accepted\./);
    assert.equal(rb.result?.games.length, 0);
    assert.ok(!/Could not accept/.test(rb.log));

    // stopped right after the click (the real client's waitForBattle then throws): the battle that started is reported
    class Late extends FakeClient {
      override async accept(user: string, check: (c: ChallengeInfo) => string | undefined) {
        await super.accept(user, check);
        stop!.abort();
      }
      override async waitForBattle(ignore: string[], _ms?: number, signal?: AbortSignal): Promise<string> {
        if (signal?.aborted) throw new Error('Stopped.');
        return super.waitForBattle(ignore);
      }
    }
    const after = new Late();
    after.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const ra = await serveWith(after, config(), (n, ac) => {
      stop = ac;
      if (n === 1) after.list.push(challenge('Alice'));
    });
    assert.equal(ra.error, undefined, String(ra.error));
    assert.equal(ra.games.length, 0, 'never played');
    assert.match(ra.log, /Game 1: battle-gen9randombattle-1 vs Alice \(gen9randombattle\) started just as serve was stopped; it is not played\./);
    assert.match(ra.results[0] ?? '', /^Game 1 vs Alice in gen9randombattle: interrupted – ~\$0\.00, 0 API calls/);
    assert.match(renderServeSummary(ra.result!), /^Served 1 game – ~\$0\.00 in all \(stopped\)\.\n  Game 1 vs Alice in gen9randombattle: interrupted .*left unfinished: its battle timer is on/);
    // never left or forfeited: handed off like any battle at a stop
    assert.ok(!after.log.some((l) => /^(leave|forfeit):/.test(l)));
    assert.deepEqual(after.timers, ['battle-gen9randombattle-1:on']);
    assert.equal(after.log.at(-1), 'close');
  });

  it('S10: a finished room the agent closed itself is not reported as "Could not leave"', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(
      c,
      config({ games: 1 }),
      (n) => {
        if (n === 1) c.list.push(challenge('Alice'));
      },
      async (g) => {
        // the agent's leave_battle after the end ("Main menu"): the room is gone
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        c.rooms = c.rooms.filter((x) => x !== g.roomId);
        return { result: 'ShoggothBot won (you won)', costUsd: 1, steps: 9, stopReason: 'end_turn' };
      },
    );
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.results, ['Game 1 vs Alice in gen9randombattle: ShoggothBot won (you won) – ~$1.00, 9 API calls']);
    assert.ok(!/Could not leave|not over yet/.test(r.log), r.log);
    assert.ok(!c.log.some((l) => l.startsWith('leave:')));
  });

  it('S3: an API error every game would hit stops serve after that game (exit 1), with the games so far; so do 3 games in a row without one API request', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(
      c,
      config(),
      () => {
        if (!c.list.length) c.list.push(challenge('Alice'));
      },
      async (g) => {
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        return {
          result: 'ShoggothBot won (you won)',
          costUsd: 0,
          steps: 0,
          stopReason: 'error',
          harnessFinished: true,
          error: 'Anthropic API error 401: invalid x-api-key',
          fatal: 'the Anthropic API refuses every request (Anthropic API error 401: invalid x-api-key): check ANTHROPIC_API_KEY',
        };
      },
    );
    assert.ok(r.error instanceof ServeFatalError, String(r.error));
    const fatal = r.error as ServeFatalError;
    assert.equal(fatal.message, 'Stopping: the Anthropic API refuses every request (Anthropic API error 401: invalid x-api-key): check ANTHROPIC_API_KEY.');
    assert.equal(fatal.result?.stopReason, 'fatal');
    assert.equal(fatal.result?.games.length, 1, 'after the first game');
    assert.ok(c.log.includes('leave:battle-gen9randombattle-1'), 'that game was finished and its room left first');
    assert.equal(c.log.at(-1), 'close');
    // the cause is in the game line, also when the heuristic finished the battle
    assert.equal(
      r.results[0],
      "Game 1 vs Alice in gen9randombattle: ShoggothBot won (you won) – ~$0.00, 0 API calls (Claude stopped (error: Anthropic API error 401: invalid x-api-key); the harness's heuristic player finished it)",
    );

    // no status to go by (e.g. the API host cannot be reached): 3 games in a row without a single request
    const c2 = new FakeClient();
    c2.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r2 = await serveWith(
      c2,
      config(),
      () => {
        if (!c2.list.length) c2.list.push(challenge('Alice'));
      },
      async (g) => {
        c2.obs.set(g.roomId, ended('ShoggothBot', true));
        return { result: 'ShoggothBot won (you won)', costUsd: 0, steps: 0, stopReason: 'error', harnessFinished: true, error: 'Anthropic API request failed: getaddrinfo ENOTFOUND' };
      },
    );
    assert.ok(r2.error instanceof ServeFatalError, String(r2.error));
    assert.equal((r2.error as Error).message, 'Stopping: Claude could not make a single API request in 3 games in a row (the last: Anthropic API request failed: getaddrinfo ENOTFOUND).');
    assert.equal((r2.error as ServeFatalError).result?.games.length, 3);
    // a game in between that worked starts the count again
    const c3 = new FakeClient();
    c3.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let k = 0;
    const r3 = await serveWith(
      c3,
      config({ games: 5 }),
      () => {
        if (!c3.list.length) c3.list.push(challenge('Alice'));
      },
      async (g) => {
        c3.obs.set(g.roomId, ended('ShoggothBot', true));
        return ++k === 3 ? { result: 'x', costUsd: 1, steps: 20, stopReason: 'end_turn' } : { result: 'x', costUsd: 0, steps: 0, stopReason: 'error', error: 'Anthropic API request failed: timeout' };
      },
    );
    assert.equal(r3.error, undefined, String(r3.error));
    assert.equal(r3.result?.stopReason, 'games');
  });

  it('FMT-2: a battle that started in a format that is not allowed (the challenge was swapped after the check) is forfeited, never played', async () => {
    const cases: Array<{ swap?: string; rules?: string; unreadable?: boolean; room: string }> = [
      { swap: 'gen9challengecup1v1', room: 'battle-gen9challengecup1v1-1' },
      { swap: 'game-bestof3-gen9randombattle', room: 'game-bestof3-gen9randombattle-1' },
      { rules: 'Best of = 3', room: 'battle-gen9randombattle-1' },
      { unreadable: true, room: 'battle-gen9randombattle-1' },
    ];
    for (const k of cases) {
      const c = new FakeClient();
      c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
      c.swapTo = k.swap;
      c.rulesUnreadable = !!k.unreadable;
      if (k.rules) c.rules.set(k.room, k.rules);
      const r = await serveWith(c, config(), (n, ac) => {
        if (n === 1) c.list.push(challenge('Alice'));
        if (n === 3) ac.abort();
      });
      const what = JSON.stringify(k);
      assert.equal(r.error, undefined, String(r.error));
      assert.equal(r.games.length, 0, `never handed to the agent: ${what}`);
      assert.ok(c.log.includes(`forfeit:${k.room}`), `forfeited by the harness: ${what} ${c.log.join(',')}`);
      assert.match(r.log, new RegExp(`Alice's challenge started ${k.room} \\(.*\\), which is not an allowed format \\(the challenge was changed after it was checked\\): forfeiting it without playing\\.`));
      // F3: custom rules on an allowed format get the "untick Best-of" reply
      assert.deepEqual(c.sent.at(-1), ['Alice', k.rules ? replyText('rules', config()) : 'I only play two-player Random Battle formats such as [Gen 9] Random Battle or [Gen 9] Random Doubles Battle (not 1v1, Challenge Cup, Free-For-All, Multi or Best-of) – challenge me again in one of those.'], what);
    }
    // an allowed room without custom rules is played as before
    const ok = new FakeClient();
    ok.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const played = await serveWith(ok, config({ games: 1 }), (n) => {
      if (n === 1) ok.list.push(challenge('Alice'));
    });
    assert.deepEqual(played.games.map((g) => [g.roomId, g.format]), [['battle-gen9randombattle-1', 'gen9randombattle']]);
  });

  it('PASS-1: a passphrase from a name that is not registered authorizes nobody (a failed lookup counts as unregistered)', async () => {
    const lookups: Array<() => Promise<boolean>> = [async () => false, async () => Promise.reject(new Error('network down'))];
    for (const lookup of lookups) {
      const c = new FakeClient();
      c.pms.push({ userid: 'alt8759', name: 'Alt8759', text: PASS });
      const asked: string[] = [];
      const r = await serveWith(
        c,
        config(),
        (n, ac) => {
          if (n === 1) c.list.push(challenge('Alt8759'));
          if (n === 3) ac.abort();
        },
        undefined,
        {
          senderRegistered: (u) => {
            asked.push(u);
            return lookup();
          },
        },
      );
      assert.deepEqual(asked, ['alt8759']);
      assert.ok(c.log.includes('clear:alt8759'), 'still cleared from the page');
      assert.match(r.log, /Alt8759 sent the passphrase from an unregistered name \(anyone could take that name later\): not authorized\./);
      assert.match(r.log, /Rejecting Alt8759's challenge \(gen9randombattle\): Alt8759 has not sent the passphrase\./);
      assert.deepEqual(c.sent[0], ['alt8759', 'Passphrase received, but this name is not registered, so others could use it after you – send it again from a registered name.']);
      assert.equal(r.games.length, 0);
    }
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 1) c.list.push(challenge('Alice'));
    }, undefined, { senderRegistered: async () => true });
    assert.equal(r.games.length, 1, 'a registered name plays as before');
  });

  it('FR-1: a challenge draft left open is dismissed, so the challenge the client held back is answered; a challenge the bot sent is cancelled', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const outgoing = (user: string, state: 'draft' | 'sent'): ChallengeInfo => ({ user, format: 'gen9randombattle', formatId: 'gen9randombattle', direction: 'outgoing', state, message: '' });
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 1) {
        // e.g. the model clicked the battle's Rematch: a draft for Alice, and her new challenge is held back
        c.list.push(outgoing('Alice', 'draft'), outgoing('Bob', 'sent'));
        c.pending.set('Alice', challenge('Alice'));
      }
    });
    assert.equal(r.result?.stopReason, 'games');
    assert.deepEqual(c.log.filter((l) => /^(cancelout|accept):/.test(l)), ['cancelout:Alice', 'cancelout:Bob', 'accept:Alice']);
    assert.match(r.log, /Dismissed the challenge draft for Alice \(serve does not challenge anyone\)\./);
    assert.match(r.log, /Cancelled the challenge sent to Bob \(serve does not challenge anyone\)\./);
  });

  it('PASS-2: with --from, other users\' PMs are not attempts (they cannot pause the gate); the pause is logged once as a warning', async () => {
    const c = new FakeClient();
    for (let i = 0; i < 25; i++) c.pms.push({ userid: `x${i}`, name: `X${i}`, text: `dictionary word ${i}` });
    c.pms.push({ userid: 'dave', name: 'Dave', text: PASS }, { userid: 'carol', name: 'Carol', text: PASS });
    const r = await serveWith(c, config({ from: ['Carol'], games: 1 }), (n) => {
      if (n === 1) c.list.push(challenge('Carol'));
    });
    assert.equal(r.games.length, 1, 'Carol plays: strangers did not pause the gate');
    assert.ok(!/someone may be guessing/.test(r.log));
    assert.match(r.log, /X0 sent a PM, but is not in --from\./);
    assert.match(r.log, /Dave sent the passphrase, but is not in --from\./);
    assert.ok(c.log.includes('clear:dave'), 'a correct passphrase is still cleared');

    const open = new FakeClient();
    for (let i = 0; i < 22; i++) open.pms.push({ userid: `alt${i}`, name: `Alt${i}`, text: `dictionary word ${i}` });
    open.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const p = await serveWith(open, config(), (n, ac) => {
      if (n === 1) open.list.push(challenge('Alice'));
      if (n === 3) ac.abort();
    });
    assert.equal((p.log.match(/Warning: 20 wrong passphrases from all users within 15 minutes – someone may be guessing it/g) ?? []).length, 1);
    // R4: the log and the reply say that the checks are paused (not "has not sent the passphrase")
    assert.match(p.log, /Rejecting Alice's challenge \(gen9randombattle\): passphrase checks are paused after too many wrong passphrases from all users, so Alice could not be authorized\./);
    assert.ok(!p.log.includes(PASS));
  });

  it('F5: while a battle runs, Showdown\'s "Block Challenges" is on (new challenges are turned down by the server); it is off again afterwards and after opening', async () => {
    const atLeave: boolean[] = [];
    class Watched extends FakeClient {
      override async leaveBattle(room: string) {
        atLeave.push(this.blocks.at(-1)!);
        await super.leaveBattle(room);
      }
    }
    const c = new Watched();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const seen: boolean[][] = [];
    let first = true;
    const r = await serveWith(
      c,
      config({ games: 3 }),
      (n) => {
        if (n % 3 === 1 && !c.list.length) c.list.push(challenge('Alice'));
      },
      async (g) => {
        seen.push([...c.blocks]);
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        if (first) {
          first = false;
          throw new Error('the agent crashed');
        }
        return { result: 'ShoggothBot won (you won)', costUsd: 0, steps: 1, stopReason: 'end_turn' };
      },
    );
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.games.length, 3);
    // off at the start, on during each battle, off again in the round after it (also after the one that threw)
    assert.deepEqual(seen, [[false, true], [false, true, false, true], [false, true, false, true, false, true]]);
    assert.deepEqual(atLeave, [false, false, false], 'off again as soon as the game is over, before its room is left');
    // a client whose Options menu has no such box: logged, and the battles are still played
    const nb = new FakeClient();
    nb.failBlock = true;
    nb.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const rn = await serveWith(nb, config({ games: 1 }), (n) => {
      if (n === 1) nb.list.push(challenge('Alice'));
    });
    assert.equal(rn.games.length, 1);
    assert.equal((rn.log.match(/Could not make sure that challenges are not blocked/g) ?? []).length, 1, 'logged once');
    assert.match(rn.log, /Could not block challenges during the battle \(Options → Block Challenges\): The Options menu shows no "Block Challenges" box\./);
  });

  it('F6: an opponent who stops moving while our choice is in gets the battle timer turned on (once); one who keeps moving does not', async () => {
    for (const moving of [false, true]) {
      const c = new FakeClient();
      c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
      c.list.push(challenge('Alice'));
      let clock = 0;
      let polls = 0;
      let done!: () => void;
      const fiveMinutes = new Promise<void>((res) => (done = res));
      const logs: string[] = [];
      const ac = new AbortController();
      const res = await runServe(config({ games: 1 }), {
        client: c,
        log: (t) => logs.push(t),
        result: () => {},
        signal: ac.signal,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        // every 10 s the battle is looked at: our choice is in ("waiting"); the log moves on only when the opponent moves
        watchSleep: async (ms) => {
          await new Promise((r) => setImmediate(r));
          clock += ms;
          const room = c.rooms[0]!;
          if (++polls <= 30) c.obs.set(room, { ...c.obs.get(room)!, controls: { state: 'waiting' } as ServeBattleView['controls'], logCursor: moving ? polls : 7 });
          if (polls === 30) done();
        },
        playGame: async (g) => {
          await fiveMinutes;
          c.obs.set(g.roomId, ended('ShoggothBot', true));
          return { result: 'ShoggothBot won (you won)', costUsd: 0, steps: 1, stopReason: 'end_turn' };
        },
      });
      assert.equal(res.games.length, 1);
      if (moving) {
        assert.deepEqual(c.timers, [], 'an opponent who moves is never timed');
      } else {
        assert.deepEqual(c.timers, ['battle-gen9randombattle-1:on'], 'turned on once (it then stays on)');
        assert.match(logs.join('\n'), /Alice has not moved in battle-gen9randombattle-1 for 2 minutes: turning the battle timer on \(an opponent who left then loses on time\)\./);
      }
    }
  });

  it('F6: a battle room the server expired (inactivity) does not keep the loop busy and is closed', async () => {
    const c = new FakeClient();
    c.rooms.push('battle-gen9randombattle-77');
    c.expired.push('battle-gen9randombattle-77');
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 1) c.list.push(challenge('Alice'));
    });
    assert.deepEqual(r.games.map((g) => g.roomId), ['battle-gen9randombattle-1'], 'not adopted, not busy');
    // within 30 s of idling the expired room is closed (never forfeited)
    const idle = new FakeClient();
    idle.rooms.push('battle-gen9randombattle-78');
    idle.expired.push('battle-gen9randombattle-78');
    const ri = await serveWith(idle, config(), (n, ac) => {
      if (n === 40) ac.abort();
    });
    assert.deepEqual(idle.log.filter((l) => /^(leave|forfeit):/.test(l)), ['leave:battle-gen9randombattle-78']);
    assert.equal((ri.log.match(/battle-gen9randombattle-78 has expired on the server \(no activity for a long time\): closing its room\./g) ?? []).length, 1);
    assert.equal(ri.games.length, 0);
  });

  it('F7: a PM window that still shows the passphrase is cleared again every round, and no battle starts until it is', async () => {
    const c = new FakeClient();
    c.failClear = 3;
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 1) c.list.push(challenge('Alice'));
    });
    assert.equal(r.result?.stopReason, 'games');
    assert.deepEqual(c.log.filter((l) => /^(accept|clear):/.test(l)), ['clear:alice', 'accept:Alice'], 'accepted only once the window was cleared');
    assert.equal((r.log.match(/Could not clear the PM window with alice/g) ?? []).length, 1, 'the failure is logged once');
    // F8: one line, no Playwright call log, no ANSI codes
    assert.match(r.log, /Could not clear the PM window with alice: locator\.click: Timeout 5000ms exceeded\. – trying again \(no battle starts until it is cleared\)\./);
    assert.ok(!/Call log|\u001b/.test(r.log), r.log);
    assert.equal((r.log.match(/Not accepting Alice's challenge yet: the passphrase is still shown in the PM window with alice/g) ?? []).length, 1);
    assert.match(r.log, /Cleared the PM window with alice\./);
    // a passphrase inside a longer PM, or with other spaces, is cleared as well (without authorizing anyone)
    const p = new FakeClient();
    p.pms.push({ userid: 'bob', name: 'Bob', text: `is it ${PASS}?` });
    await serveWith(p, config(), (n, ac) => {
      if (n === 2) ac.abort();
    });
    assert.ok(p.log.includes('clear:bob'));
  });

  it('F8, F9: stray popups are closed every round; a recovery after a "Problem:" is logged; model hints stay out of the operator log', async () => {
    class Flaky extends FakeClient {
      loginFails = 1;
      override async login() {
        this.log.push('login');
        // the rename went through, but a popup about a room that no longer exists made it look failed
        this.name = 'ShoggothBot';
        if (this.loginFails-- > 0) throw new Error('Changing name to "ShoggothBot" failed: The room "battle-gen9randombattle-4514" does not exist.');
      }
      override async reconnect() {
        this.log.push('reconnect');
        throw new Error(
          'Clicked "Reconnect" (the page reloaded), but the client is still NOT connected to the game server (it gave up after 1s). ' +
            'The server may be down or restarting: wait a little, then reconnect again. Nothing you do in the client reaches the server until then.',
        );
      }
    }
    const c = new Flaky();
    const r = await serveWith(c, config(), (n, ac) => {
      if (n === 1) c.name = '';
      if (n === 4) c.isDisconnected = true;
      if (n === 6) c.isDisconnected = false;
      if (n === 12) ac.abort();
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.ok(c.popupCloses >= 8, `closePopups every round (${c.popupCloses})`);
    const lines = r.logs;
    const problem = lines.findIndex((l) => /^Problem: Changing name to "ShoggothBot" failed/.test(l));
    assert.ok(problem >= 0, r.log);
    assert.equal(lines[problem + 1], 'Back to normal: online as ShoggothBot.');
    const down = lines.find((l) => /^Problem: Clicked "Reconnect"/.test(l));
    assert.equal(down, 'Problem: Clicked "Reconnect" (the page reloaded), but the client is still NOT connected to the game server (it gave up after 1s). – trying again in 2 s.');
    // a challenge accepted, but no battle room: the operator's words, not the model's
    class NoRoom extends FakeClient {
      override async accept(user: string) {
        this.list = this.list.filter((x) => x.user !== user);
        this.log.push(`accept:${user}`);
      }
      override async waitForBattle(): Promise<string> {
        throw new Error('No new battle started within 30s. No challenges. Ladder search: not searching. Challenge someone, accept a challenge or search for a battle first, then wait again.');
      }
    }
    const nr = new NoRoom();
    nr.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const rr = await serveWith(nr, config(), (n, ac) => {
      if (n === 1) nr.list.push(challenge('Alice'));
      if (n === 3) ac.abort();
    });
    assert.match(rr.log, /Accepted Alice's challenge, but no battle room opened within 30 s yet \(the challenger may have cancelled it\); if its battle still starts within 5 minutes, it is played\. Waiting for challenges again\./);
    assert.ok(!/Challenge someone/.test(rr.log));
    assert.equal(operatorText(new Error('No battle. Take a fresh observation (element refs have changed).')), 'No battle.');
  });

  it('F11: stopped (Ctrl-C) during a battle: never forfeited or left; its timer is turned on, one fixed line says so, and the summary names the room', async () => {
    for (const quiet of [false, true]) {
      const c = new FakeClient();
      c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
      const r = await serveWith(
        c,
        config({ quiet }),
        (n) => {
          if (n === 1) c.list.push(challenge('Alice'));
        },
        async (g, ac) => {
          c.obs.set(g.roomId, inProgress({ opponent: { player: 'Alice' } }));
          ac.abort();
          return { costUsd: 0.3, steps: 4, stopReason: 'aborted' };
        },
      );
      assert.equal(r.error, undefined, String(r.error));
      assert.ok(!c.log.some((l) => /^(leave|forfeit):/.test(l)), 'never left or forfeited');
      assert.deepEqual(c.timers, ['battle-gen9randombattle-1:on']);
      assert.deepEqual(c.said, quiet ? [] : [['battle-gen9randombattle-1', STOPPED_BATTLE_TEXT]]);
      assert.equal(c.log.at(-1), 'close', 'the hand-off happens before the client closes');
      assert.match(
        r.log,
        /battle-gen9randombattle-1 is left unfinished \(never forfeited\): its battle timer is on, so Alice wins on time unless serve is started again with this name within a few minutes \(it then plays the battle to the end\)\./,
      );
      assert.equal(r.result?.games[0]?.leftUnfinished, true);
      assert.match(renderServeSummary(r.result!), /Game 1 vs Alice in gen9randombattle: interrupted – .*battle-gen9randombattle-1 left unfinished: its battle timer is on, never forfeited, but normally lost on time\)/);
    }
    assert.doesNotMatch(STOPPED_BATTLE_TEXT, /^[/!]|\*\*|__|~~|\|\||`|:\/\//, 'a plain line, never a command');
    // S12: one whose timer could not be turned on says so
    const off = new FakeClient();
    off.failTimer = true;
    off.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const ro = await serveWith(
      off,
      config(),
      (n) => {
        if (n === 1) off.list.push(challenge('Alice'));
      },
      async (g, ac) => {
        off.obs.set(g.roomId, inProgress({ opponent: { player: 'Alice' } }));
        ac.abort();
        return { costUsd: 0, steps: 0, stopReason: 'aborted' };
      },
    );
    assert.equal(ro.result?.games[0]?.timerOff, true);
    assert.match(renderServeSummary(ro.result!), /battle-gen9randombattle-1 left unfinished, never forfeited; its battle timer is off \(the server forfeits it after an hour offline\)\)/);
    assert.deepEqual(off.said, [], 'no "the timer is on" line when it is not');
  });

  it('R1: a served battle whose connection dropped is played to the end once the client is back online (not given up); at most 3 times', async () => {
    class Dropping extends FakeClient {
      override async reconnect() {
        await super.reconnect();
        this.failTimer = false;
      }
    }
    const c = new Dropping();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let plays = 0;
    const r = await serveWith(
      c,
      config({ games: 1 }),
      (n) => {
        if (n === 1) c.list.push(challenge('Alice'));
      },
      async (g) => {
        if (++plays === 1) {
          // the websocket dropped: nobody can move (the heuristic finish stopped at once), and the timer cannot be turned on
          c.isDisconnected = true;
          c.failTimer = true;
          return { costUsd: 0.4, steps: 5, stopReason: 'error', error: 'Stopped waiting for your turn: the client is disconnected' };
        }
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        return { result: 'ShoggothBot won (you won)', costUsd: 1, steps: 9, stopReason: 'end_turn' };
      },
    );
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.games.map((g) => [g.roomId, g.opponent, !!g.resumed]), [
      ['battle-gen9randombattle-1', 'Alice', false],
      ['battle-gen9randombattle-1', 'Alice', true],
    ]);
    assert.match(r.log, /battle-gen9randombattle-1 is not over yet, but the client lost its connection: it is played to the end once the client is back online\./);
    assert.ok(!/is not over yet; its battle timer could not be turned on/.test(r.log), r.log);
    assert.deepEqual(c.log.filter((l) => /^(accept:|leave:|reconnect)/.test(l)), ['accept:Alice', 'reconnect', 'leave:battle-gen9randombattle-1']);
    // L2/E1: one battle in two parts is one game (same number); --games 1 waited for the second part
    assert.equal(
      r.results[0],
      'Game 1 vs Alice in gen9randombattle: not over yet – ~$0.40, 5 API calls (Claude stopped: Stopped waiting for your turn: the client is disconnected; ' +
        'connection lost – the battle goes on, resumed under the same game number, once the client is back online)',
    );
    assert.equal(r.results[1], 'Game 1 vs Alice in gen9randombattle: ShoggothBot won (you won) – ~$1.00, 9 API calls (resumed: it was already in progress)');
    assert.deepEqual(r.games.map((g) => g.game), [1, 1]);
    assert.equal(r.result?.stopReason, 'games');
    assert.deepEqual(r.result?.games.map((g) => [g.game, !!g.continued]), [[1, true], [1, false]]);
    assert.match(renderServeSummary(r.result!), /^Served 1 game – ~\$1\.40 in all \(the number of games \(--games\) was reached\)\./);
    assert.ok(!/timer is off|left unfinished/.test(r.log), r.log);

    // the client is back online already when the game ends (it reconnected by itself), but the heuristic finish gave up on the disconnect
    const quick = new FakeClient();
    quick.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let qp = 0;
    const rq = await serveWith(
      quick,
      config({ games: 1 }),
      (n) => {
        if (n === 1) quick.list.push(challenge('Alice'));
      },
      async (g) => {
        if (++qp === 1) {
          return {
            costUsd: 0.4,
            steps: 5,
            stopReason: 'max_cost',
            harnessFinished: false,
            error: 'Stopped waiting for your turn in battle-gen9randombattle-1: the client is disconnected from the game server, so nothing you do in it reaches the server.',
          };
        }
        quick.obs.set(g.roomId, ended('ShoggothBot', true));
        return { result: 'ShoggothBot won (you won)', costUsd: 1, steps: 9, stopReason: 'end_turn' };
      },
    );
    assert.deepEqual(rq.games.map((g) => !!g.resumed), [false, true]);

    // a connection that keeps dropping does not replay one battle without end: after 3 resumes it is given up (timer on)
    const k = new Dropping();
    k.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let tries = 0;
    const rk = await serveWith(
      k,
      config(),
      (n, ac) => {
        if (n === 1) k.list.push(challenge('Alice'));
        if (n === 40) ac.abort();
      },
      async () => {
        tries++;
        k.isDisconnected = true;
        return { costUsd: 0, steps: 1, stopReason: 'error', error: 'disconnected' };
      },
    );
    assert.equal(tries, 1 + MAX_RESUMES_PER_BATTLE);
    assert.match(rk.log, /battle-gen9randombattle-1 is not over yet; its battle timer is on, so that it ends/);
  });

  it('R3/G5: a battle found in progress waits too while a PM window still shows the passphrase; it is resumed once that is cleared', async () => {
    const c = new FakeClient();
    c.rooms.push('battle-gen9randombattle-50');
    c.obs.set('battle-gen9randombattle-50', inProgress({ opponent: { player: 'Bob' } }));
    c.failClear = 3;
    c.pms.push({ userid: 'eve', name: 'Eve', text: `hey ${PASS}` });
    const atPlay: string[][] = [];
    const r = await serveWith(
      c,
      config({ games: 1 }),
      () => {},
      async (g) => {
        atPlay.push([g.roomId, String(!!g.resumed), ...c.log.filter((l) => l.startsWith('clear:'))]);
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        return { result: 'ShoggothBot won (you won)', costUsd: 1, steps: 9, stopReason: 'end_turn' };
      },
    );
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(atPlay, [['battle-gen9randombattle-50', 'true', 'clear:eve']], 'played only after the clear worked');
    assert.equal((r.log.match(/Not resuming battle-gen9randombattle-50 yet: the passphrase is still shown in the PM window with eve, and no battle starts until it is cleared\./g) ?? []).length, 1);
    const lines = r.logs;
    assert.ok(lines.findIndex((l) => /^Cleared the PM window with eve\./.test(l)) < lines.findIndex((l) => /^Game 1: .* resumed\./.test(l)));
  });

  it('G1/G3: a battle the name is a player in that shows up later (not right after a login) is never played or forfeited: timer on, busy, no hand-off', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const room = 'battle-gen9randombattle-5308';
    const r = await serveWith(c, config(), (n, ac) => {
      // a stranger seated the bot with /addplayer, or another client of the name started it
      if (n === 60) {
        c.rooms.push(room);
        c.obs.set(room, inProgress({ opponent: { player: 'Str9231' } }));
      }
      if (n === 62) c.list.push(challenge('Alice'));
      if (n === 66) ac.abort();
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.games.length, 0, 'never handed to the agent');
    assert.ok(!c.log.some((l) => /^(forfeit|leave|accept):/.test(l)), c.log.join(','));
    assert.deepEqual(c.timers, [`${room}:on`]);
    assert.equal(
      (r.log.match(/battle-gen9randombattle-5308 vs Str9231 was not started by this serve run \(another client of this name, or someone seated it with \/addplayer\): not playing it; its battle timer is on, and challenges are turned down as busy until it ends\./g) ?? []).length,
      1,
    );
    assert.match(r.log, /Rejecting Alice's challenge \(gen9randombattle\): a battle is already running\./);
    assert.deepEqual(c.said, [], 'not handed off at the stop: it is not ours');
    assert.equal(r.result?.games.length, 0);

    // right after a reconnect, a battle the server puts the name back into is its own: played to the end
    const back = new FakeClient();
    const rb = await serveWith(back, config({ games: 1 }), (n) => {
      if (n === 60) {
        back.isDisconnected = true;
        back.rooms.push(room);
        back.obs.set(room, inProgress({ opponent: { player: 'Bob' } }));
      }
    });
    assert.deepEqual(rb.games.map((g) => [g.roomId, g.opponent, g.resumed]), [[room, 'Bob', true]]);
  });

  it('G1: a battle room the agent opened to watch is closed after the game, before challenges are unblocked', async () => {
    class Logged extends FakeClient {
      override async blockChallenges(on: boolean) {
        this.log.push(`block:${on}`);
        await super.blockChallenges(on);
      }
    }
    const c = new Logged();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const watched = 'battle-gen9randombattle-5308';
    const r = await serveWith(
      c,
      config({ games: 1 }),
      (n) => {
        if (n === 1) c.list.push(challenge('Alice'));
      },
      async (g) => {
        // the agent's navigate tool opened a stranger's battle (a link in the chat): a player there could seat the bot
        c.rooms.push(watched);
        c.obs.set(watched, inProgress({ controls: { state: 'spectating' }, you: { player: 'Str9231' }, opponent: { player: 'Alt9231' } }));
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        return { result: 'ShoggothBot won (you won)', costUsd: 1, steps: 9, stopReason: 'end_turn' };
      },
    );
    assert.equal(r.error, undefined, String(r.error));
    const left = c.log.indexOf(`leave:${watched}`);
    const on = c.log.lastIndexOf('block:true');
    assert.ok(on >= 0 && left > on, c.log.join(','));
    assert.ok(!c.log.slice(on, left).includes('block:false'), `left while challenges were still blocked: ${c.log.join(',')}`);
    assert.equal(c.log.slice(left).find((l) => l.startsWith('block:')), 'block:false');
  });

  it('G4: an invitation to join a battle is rejected with a reply; a started battle whose opponent is not the challenger is forfeited, never played', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(c, config(), (n, ac) => {
      if (n === 1) c.list.push({ ...challenge('Alice'), message: "You're invited to join a battle (with Tom9133)" });
      if (n === 3) ac.abort();
    });
    assert.equal(r.games.length, 0);
    assert.deepEqual(c.log.filter((l) => /^(accept|reject):/.test(l)), ['reject:Alice']);
    assert.match(r.log, /Rejecting Alice's challenge \(gen9randombattle\): Alice sent an invitation to join an existing battle, not a challenge\./);
    assert.deepEqual(c.sent.at(-1), ['Alice', 'I only accept challenges, not invitations to join a battle – challenge me to a Random Battle.']);

    // swapped in after the check: the battle that starts is against someone else
    const s = new FakeClient();
    s.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    s.seatedOpponent = 'Tom9133';
    const rs = await serveWith(s, config(), (n, ac) => {
      if (n === 1) s.list.push(challenge('Alice'));
      if (n === 3) ac.abort();
    });
    assert.equal(rs.games.length, 0, 'never handed to the agent');
    assert.ok(s.log.includes('forfeit:battle-gen9randombattle-1'), s.log.join(','));
    assert.match(rs.log, /Alice's challenge started battle-gen9randombattle-1 against Tom9133, not against Alice \(an invitation to join another battle\): forfeiting it without playing\./);
    assert.deepEqual(s.sent.at(-1), ['Alice', 'I only accept challenges, not invitations to join a battle – challenge me to a Random Battle.']);
    assert.ok(!/Game 1/.test(rs.log));
    // the opponent the agent is told about (and allowed to play) is the one the battle shows
    const ok = new FakeClient();
    ok.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    ok.seatedOpponent = 'alice';
    const ro = await serveWith(ok, config({ games: 1 }), (n) => {
      if (n === 1) ok.list.push(challenge('Alice'));
    });
    assert.deepEqual(ro.games.map((g) => g.opponent), ['alice']);
  });

  it('G6: a PM window that shows the passphrase in a line the PM reader skips ("/me PASS") is cleared within one round, without judging it', async () => {
    const c = new FakeClient();
    c.pmText.set('alice', `• Alice ${PASS}`);
    c.pmText.set('bob', '• Bob waves');
    const r = await serveWith(c, config(), (n, ac) => {
      if (n === 1) ac.abort();
    });
    assert.deepEqual(c.log.filter((l) => l.startsWith('clear:')), ['clear:alice']);
    assert.deepEqual([...c.pmText.keys()], ['bob']);
    assert.ok(!/sent (a PM|the passphrase)/.test(r.log), 'no attempt, no authorization');
    assert.ok(!r.log.includes(PASS));
  });

  it('R4: a passphrase sent while the checks are paused gets the "paused" reply; the challenge says why; sent again after the pause, it works', async () => {
    const c = new FakeClient();
    for (let i = 0; i < GLOBAL_LOCKOUT_ATTEMPTS; i++) c.pms.push({ userid: `alt${i}`, name: `Alt${i}`, text: `dictionary word ${i}` });
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 1 || n === 3) c.list.push(challenge('Alice'));
      if (n === 16 * 60) c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
      if (n === 16 * 60 + 1) c.list.push(challenge('Alice'));
    });
    assert.equal(r.result?.stopReason, 'games');
    assert.deepEqual(
      c.sent.filter(([u]) => u.toLowerCase() === 'alice').map(([, m]) => m),
      [
        'Passphrase checks are paused for 15 minutes because of too many wrong guesses – send it again on its own after that.',
        'Passphrase accepted – challenge me to a Random Battle within 60 minutes.',
      ],
      'the paused reply (rate-limited), never "first send me the passphrase"',
    );
    assert.equal((r.log.match(/Alice sent a PM while passphrase checks are paused: it was not checked\./g) ?? []).length, 1);
    assert.equal(
      (r.log.match(/Rejecting Alice's challenge \(gen9randombattle\): passphrase checks are paused after too many wrong passphrases from all users, so Alice could not be authorized\./g) ?? []).length,
      2,
    );
    assert.ok(!/Alice has not sent the passphrase/.test(r.log));
    assert.deepEqual(r.games.map((g) => g.opponent), ['Alice']);
  });

  it('U8: an authorized player\'s friendly PMs neither lock them out nor count toward the pause', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 2) for (const t of ['good luck, have fun!', 'gg, that was fun', 'one more game please?', 'that Garchomp was scary', 'see you tomorrow then']) c.pms.push({ userid: 'alice', name: 'Alice', text: t });
      if (n === 3) c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
      if (n === 4) c.list.push(challenge('Alice'));
    });
    assert.equal(r.games.length, 1);
    assert.equal((r.log.match(/Alice sent a PM \(they are authorized: it does not count as a wrong passphrase\)\./g) ?? []).length, 5);
    assert.ok(!/locked out|Too many/.test(r.log + c.sent.join()), r.log);
    assert.equal(c.sent.filter(([, m]) => /^Passphrase accepted/.test(m)).length, 1, 'the second one is rate-limited, but it renewed her time');
  });

  it('U1: a reply that fails because the name is not registered is logged once, in words', async () => {
    class Unregistered extends FakeClient {
      override async sendPrivateMessage(): Promise<void> {
        throw new Error('Could not send the message: That user is unregistered and cannot be PMed.');
      }
    }
    const c = new Unregistered();
    const r = await serveWith(c, config(), (n, ac) => {
      if (n === 1 || n === 700) c.list.push(challenge('Fresh'));
      if (n === 702) ac.abort();
    });
    assert.equal(c.log.filter((l) => l === 'reject:Fresh').length, 2);
    assert.equal((r.log.match(/Fresh is not registered, so they cannot get replies \(and cannot send the passphrase\)\./g) ?? []).length, 1);
    assert.ok(!/Could not send Fresh a reply/.test(r.log));
  });

  it('R2: a fatal cause found in the game that was being stopped (Ctrl-C) still stops serve as fatal', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(
      c,
      config(),
      (n) => {
        if (n === 1) c.list.push(challenge('Alice'));
      },
      async (g, ac) => {
        c.obs.set(g.roomId, ended('ShoggothBot', true));
        ac.abort();
        return { result: 'ShoggothBot won (you won)', costUsd: 0, steps: 0, stopReason: 'error', error: 'Anthropic API error 401: invalid x-api-key', fatal: 'the Anthropic API refuses every request' };
      },
    );
    assert.ok(r.error instanceof ServeFatalError, String(r.error));
    assert.equal((r.error as ServeFatalError).message, 'Stopping: the Anthropic API refuses every request.');
    assert.equal((r.error as ServeFatalError).result?.games.length, 1);
    assert.equal(c.log.at(-1), 'close');
  });

  it('L1: otherPlayer names the side that is not the bot (before its first request the bot is drawn on the far side)', () => {
    assert.equal(otherPlayer({ you: { player: 'Alice' }, opponent: { player: 'ShoggothBot' } }, 'ShoggothBot'), 'Alice', 'before the request: p1 near, the bot (p2) far');
    assert.equal(otherPlayer({ you: { player: 'ShoggothBot' }, opponent: { player: 'Alice' } }, 'Shoggoth Bot'), 'Alice', 'after it (compared by id)');
    assert.equal(otherPlayer({ you: { player: '' }, opponent: { player: 'ShoggothBot' } }, 'ShoggothBot'), undefined, 'the near name not shown yet');
    assert.equal(otherPlayer({ you: { player: 'Alice' }, opponent: { player: '' } }, 'ShoggothBot'), undefined, 'the far name not shown yet');
    assert.equal(otherPlayer({ you: { player: 'Carol' }, opponent: { player: 'Alice' } }, 'ShoggothBot'), undefined, 'neither side is the bot');
    assert.equal(otherPlayer({ opponent: { player: 'Alice' } }, 'ShoggothBot'), 'Alice', 'a view without the near side');
    assert.equal(otherPlayer({ opponent: { player: 'ShoggothBot' } }, 'ShoggothBot'), undefined);
    assert.equal(otherPlayer(undefined, 'ShoggothBot'), undefined);
  });

  it('L1: a battle read right after the accept, before the bot\'s first request (the bot is still the far side), is played against the challenger, not forfeited', async () => {
    /** The first look at the new battle shows it as the client draws it before the bot's first request: p1 near, the bot (p2) far. */
    class PreRequest extends FakeClient {
      constructor(readonly near: string) {
        super();
      }
      private early = new Set<string>();
      override async accept(user: string, check: (c: ChallengeInfo) => string | undefined) {
        await super.accept(user, check);
        this.early.add(this.rooms.at(-1)!);
      }
      override async battle(room: string) {
        const obs = await super.battle(room);
        if (!this.early.delete(room)) return obs;
        return { ...obs, you: { player: this.near }, opponent: { player: 'ShoggothBot' }, controls: { ...obs.controls, state: 'spectating' } } as Obs;
      }
    }
    const c = new PreRequest('Alice');
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === 1) c.list.push(challenge('Alice'));
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.games.map((g) => [g.roomId, g.opponent]), [['battle-gen9randombattle-1', 'Alice']]);
    assert.ok(!c.log.some((l) => l.startsWith('forfeit:')), c.log.join(','));
    assert.ok(!/not against Alice|invitation/.test(r.log), r.log);
    assert.ok(!c.sent.some(([, m]) => /invitations/.test(m)));

    // the near side (p1) is someone else: an invitation swapped in after the check – forfeited, never played
    const o = new PreRequest('Carol');
    o.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const ro = await serveWith(o, config(), (n, ac) => {
      if (n === 1) o.list.push(challenge('Alice'));
      if (n === 3) ac.abort();
    });
    assert.equal(ro.games.length, 0);
    assert.ok(o.log.includes('forfeit:battle-gen9randombattle-1'), o.log.join(','));
    assert.match(ro.log, /Alice's challenge started battle-gen9randombattle-1 against Carol, not against Alice/);
    assert.deepEqual(o.sent.at(-1), ['Alice', replyText('invite', config())]);
  });

  it('L3: an accepted challenge whose battle room opens after the wait is still played (not taken for another client\'s battle); one against someone else is not', async () => {
    /** The server starts the battle late: the room shows only when the test releases it (first before the bot's first request). */
    class SlowStart extends FakeClient {
      held: string[] = [];
      override async accept(user: string, check: (c: ChallengeInfo) => string | undefined) {
        await super.accept(user, check);
        this.held.push(this.rooms.pop()!);
      }
      release(spectating: boolean) {
        const room = this.held.shift()!;
        this.rooms.push(room);
        const obs = this.obs.get(room)!;
        this.obs.set(room, { ...obs, controls: { ...obs.controls, state: spectating ? 'spectating' : 'move' } } as Obs);
        return room;
      }
    }
    const at = REJOIN_GRACE_MS / 1000 + 10;
    const c = new SlowStart();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS }, { userid: 'bob', name: 'Bob', text: PASS });
    let room = '';
    const r = await serveWith(c, config({ games: 1 }), (n) => {
      if (n === at) c.list.push(challenge('Alice'));
      if (n === at + 3) room = c.release(true);
      // while the late battle still shows the pre-request controls, another challenge is turned down as busy
      if (n === at + 4) c.list.push(challenge('Bob'));
      // the bot's first request is in: the battle shows its controls
      if (n === at + 6) c.obs.set(room, inProgress({ opponent: { player: 'Alice' } }));
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.match(r.log, /Accepted Alice's challenge, but no battle room opened within 30 s yet/);
    assert.deepEqual(r.games.map((g) => [g.roomId, g.opponent, !!g.resumed]), [['battle-gen9randombattle-1', 'Alice', false]]);
    assert.deepEqual(c.timers, [], 'no timer: it is played');
    assert.ok(!/not started by this serve run/.test(r.log), r.log);
    assert.match(r.log, /battle-gen9randombattle-1 vs Alice is the battle of the challenge accepted earlier \(its room opened late\): playing it\./);
    assert.match(r.log, /Rejecting Bob's challenge \(gen9randombattle\): a battle is already running\./);
    assert.equal(r.result?.stopReason, 'games');

    // a late room whose opponent is not the challenger is still another battle (another client of the name …)
    const f = new SlowStart();
    f.seatedOpponent = 'Tom9133';
    f.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const rf = await serveWith(f, config(), (n, ac) => {
      if (n === at) f.list.push(challenge('Alice'));
      if (n === at + 3) f.release(false);
      if (n === at + 8) ac.abort();
    });
    assert.equal(rf.games.length, 0);
    assert.ok(!f.log.some((l) => l.startsWith('forfeit:')), f.log.join(','));
    assert.deepEqual(f.timers, ['battle-gen9randombattle-1:on']);
    assert.match(rf.log, /battle-gen9randombattle-1 vs Tom9133 was not started by this serve run/);

    // the claim runs out: a battle against the challenger much later is not that accept's
    const x = new SlowStart();
    x.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const rx = await serveWith(x, config(), (n, ac) => {
      if (n === at) x.list.push(challenge('Alice'));
      if (n === at + LATE_ACCEPT_MS / 1000 + 5) x.release(false);
      if (n === at + LATE_ACCEPT_MS / 1000 + 40) ac.abort();
    });
    assert.equal(rx.games.length, 0);
    assert.match(rx.log, /vs Alice was not started by this serve run/);
  });

  it('L2/E1: --games and --max-cost wait for a battle whose connection was lost (it is finished first); a reconnect that keeps failing does not hold serve forever', async () => {
    class Dropping extends FakeClient {
      reconnectFails = 0;
      override async reconnect() {
        this.log.push('reconnect');
        if (this.reconnectFails-- > 0) throw new Error('Clicked "Reconnect" (the page reloaded), but the client is still NOT connected to the game server.');
        this.isDisconnected = false;
        this.failTimer = false;
      }
    }
    const drop = (c: Dropping) => {
      c.isDisconnected = true;
      c.failTimer = true;
      return { costUsd: 0.4, steps: 5, stopReason: 'error', error: 'Stopped waiting for your turn: the client is disconnected from the game server, so nothing you do in it reaches the server.' };
    };
    // --max-cost reached by the first part: the battle is still played to the end
    const m = new Dropping();
    m.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let mp = 0;
    const rm = await serveWith(
      m,
      config({ maxCostUsd: 0.3 }),
      (n) => {
        if (n === 1) m.list.push(challenge('Alice'));
      },
      async (g) => {
        if (++mp === 1) return drop(m);
        m.obs.set(g.roomId, ended('ShoggothBot', true));
        return { result: 'ShoggothBot won (you won)', costUsd: 1, steps: 9, stopReason: 'end_turn' };
      },
    );
    assert.equal(rm.error, undefined, String(rm.error));
    assert.deepEqual(rm.games.map((g) => [g.game, g.roomId, !!g.resumed]), [
      [1, 'battle-gen9randombattle-1', false],
      [1, 'battle-gen9randombattle-1', true],
    ]);
    assert.equal(rm.result?.stopReason, 'max-cost');
    assert.ok(!/left unfinished|timer is off/.test(rm.log), rm.log);

    // the client cannot get back online: after RESUME_WAIT_MS the --games stop applies (the hand-off still tries to reconnect)
    const k = new Dropping();
    k.reconnectFails = 1000;
    k.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let clockAtStop = 0;
    const rk = await serveWith(
      k,
      config({ games: 1 }),
      (n, _ac, clock) => {
        if (n === 1) k.list.push(challenge('Alice'));
        clockAtStop = clock;
      },
      async () => drop(k),
    );
    assert.equal(rk.error, undefined, String(rk.error));
    assert.equal(rk.result?.stopReason, 'games');
    assert.ok(clockAtStop >= RESUME_WAIT_MS, `stopped after ${clockAtStop} ms`);
    assert.equal(rk.games.length, 1);
  });

  it('E1: stopped while the battle waits to be taken up again (the client is offline): the hand-off reconnects first, then turns the timer on and posts the line', async () => {
    class Dropping extends FakeClient {
      override async reconnect() {
        await super.reconnect();
        this.failTimer = false;
      }
    }
    const c = new Dropping();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let played = false;
    const r = await serveWith(
      c,
      config(),
      (n, ac) => {
        if (n === 1) c.list.push(challenge('Alice'));
        else if (played) ac.abort();
      },
      async () => {
        played = true;
        c.isDisconnected = true;
        c.failTimer = true;
        return { costUsd: 0.4, steps: 5, stopReason: 'error', error: 'Stopped waiting for your turn: the client is disconnected from the game server, so nothing you do in it reaches the server.' };
      },
    );
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(c.log.filter((l) => /^(reconnect|close)$/.test(l)), ['reconnect', 'close']);
    assert.deepEqual(c.timers, ['battle-gen9randombattle-1:on']);
    assert.deepEqual(c.said, [['battle-gen9randombattle-1', STOPPED_BATTLE_TEXT]]);
    assert.equal(r.result?.games[0]?.leftUnfinished, true);
    assert.equal(r.result?.games[0]?.timerOff, undefined);
    assert.match(r.log, /The client is offline: reconnecting to hand the unfinished battle over…/);
  });

  it('E2: with a game server that stops together with serve (serve --local), a battle in progress ends with it: no timer, its own line, and the summary says so', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveWith(
      c,
      config(),
      (n) => {
        if (n === 1) c.list.push(challenge('Alice'));
      },
      async (g, ac) => {
        c.obs.set(g.roomId, inProgress({ opponent: { player: 'Alice' } }));
        ac.abort();
        return { costUsd: 0.3, steps: 4, stopReason: 'aborted' };
      },
      { serverStopsWithServe: true },
    );
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(c.timers, []);
    assert.deepEqual(c.said, [['battle-gen9randombattle-1', SERVER_STOPPED_BATTLE_TEXT]]);
    assert.match(r.log, /battle-gen9randombattle-1 vs Alice ends with the local test server \(serve --local stops it\)\./);
    assert.ok(!/wins on time|timer is on/.test(r.log), r.log);
    assert.equal(r.result?.games[0]?.serverStopped, true);
    assert.match(renderServeSummary(r.result!), /Game 1 vs Alice in gen9randombattle: interrupted – .*\(battle-gen9randombattle-1 ended with the local test server \(serve --local stops it\)\)$/);
    assert.doesNotMatch(SERVER_STOPPED_BATTLE_TEXT, /^[/!]|\*\*|__|~~|\|\||`|:\/\//);
  });

  it('E3: the operator log and the game line leave out the reconnect advice meant for the model; long errors are cut at a sentence or word', () => {
    const ref = disconnectedMessage({ popup: { text: 'You have been disconnected – possibly because the server was restarted.', selector: '.ps-popup', reconnectRef: 'e130' } }, 'Stopped waiting for your turn');
    const noRef = disconnectedMessage({ popup: undefined }, 'Could not turn the battle timer on');
    assert.equal(
      operatorText(new Error(ref)),
      'Stopped waiting for your turn: the client is disconnected from the game server, so nothing you do in it reaches the server. The client shows: "You have been disconnected – possibly because the server was restarted.".',
    );
    assert.equal(operatorText(new Error(noRef)), 'Could not turn the battle timer on: the client is disconnected from the game server, so nothing you do in it reaches the server.');
    assert.equal(operatorText(new Error('No battle. take a fresh observation.')), 'No battle.');
    const g = {
      game: 1,
      roomId: 'battle-gen9randombattle-1',
      opponent: 'Alice',
      format: 'gen9randombattle',
      costUsd: 0.4,
      steps: 5,
      stopReason: 'error',
      continued: true,
      error: operatorText(new Error(ref)),
    };
    const line = renderGameLine(g);
    assert.equal(
      line,
      'Game 1 vs Alice in gen9randombattle: not over yet – ~$0.40, 5 API calls (Claude stopped: Stopped waiting for your turn: the client is disconnected from the game server, ' +
        'so nothing you do in it reaches the server. …; connection lost – the battle goes on, resumed under the same game number, once the client is back online)',
    );
    // no sentence end: cut at a word, never mid-word
    const words = renderGameLine({ ...g, continued: false, error: 'word '.repeat(60).trim() });
    assert.match(words, /Claude stopped: (word ){30,}word…\)$/);
  });

  it('E6: a wrong PM that both locks its sender out and starts the pause still tells that sender (and logs the lockout)', async () => {
    const c = new FakeClient();
    for (const u of ['GuessE9017', 'GuessF9017', 'GuessH9017']) for (let i = 0; i < LOCKOUT_ATTEMPTS; i++) c.pms.push({ userid: toIDForTest(u), name: u, text: `my best guess number ${i}` });
    for (let i = 0; i < LOCKOUT_ATTEMPTS; i++) c.pms.push({ userid: 'guessg9017', name: 'GuessG9017', text: `my best guess number ${i}` });
    const r = await serveWith(c, config(), (n, ac) => {
      if (n === 1) ac.abort();
    });
    assert.match(r.log, /Warning: 20 wrong passphrases from all users within 15 minutes/);
    assert.match(r.log, /GuessG9017 sent a PM that is not the passphrase – 5 wrong ones within 15 minutes: ignoring their PMs for 15 minutes\./);
    assert.deepEqual(
      c.sent.filter(([u]) => u === 'guessg9017').map(([, m]) => m),
      [replyText('locked', config())],
    );
    assert.equal(c.sent.length, 4, 'every user who was locked out is told once');
  });
});

// ---------------------------------------------------------------------------
// main serve: the agent per battle, the heuristic finish, Ctrl-C (fakes injected)
// ---------------------------------------------------------------------------

describe('main serve (fakes injected)', () => {
  const runResult = (over: Partial<AgentRunResult> = {}): AgentRunResult => ({ finalText: 'gg', stopReason: 'end_turn', steps: 12, totalCostUsd: 0.75, battles: [], ...over });

  async function serveMain(argv: string[], sc: {
    client: FakeClient;
    tick?: (n: number, ac: AbortController) => void;
    run: (opts: ClaudeAgentOptions, extra: RunExtra | undefined, goal: string, ac: AbortController) => Promise<AgentRunResult>;
    heuristic?: (roomId: string) => Promise<Pick<BattleObservation, 'ended'>>;
    /** Whether a passphrase sender's name is registered (the official server's check; default: yes). */
    registered?: (user: string) => Promise<boolean>;
    /** The per-game time cap in ms (CliDeps.serveMaxGameMs). */
    maxGameMs?: number;
    /** CliDeps.serveMaxFailures. */
    maxFailures?: number;
  }) {
    const ac = new AbortController();
    const out: string[] = [];
    const err: string[] = [];
    const agentOpts: ClaudeAgentOptions[] = [];
    const heuristicCalls: string[] = [];
    let n = 0;
    const interval = setInterval(() => sc.tick?.(++n, ac), 5);
    const deps: CliDeps = {
      io: { out: (t) => out.push(t), err: (t) => err.push(t) },
      env: { [PASSPHRASE_ENV]: PASS, PS_PASSWORD: 'account-pw-1' },
      logger: silentLogger,
      handleSignals: false,
      signal: ac.signal,
      servePollMs: 5,
      ...(sc.maxGameMs !== undefined ? { serveMaxGameMs: sc.maxGameMs } : {}),
      ...(sc.maxFailures !== undefined ? { serveMaxFailures: sc.maxFailures } : {}),
      senderRegistered: sc.registered ?? (async () => true),
      createServeClient: () => sc.client,
      createAgent: (opts) => {
        agentOpts.push(opts);
        return { run: (goal, extra) => sc.run(opts, extra, goal, ac) };
      },
      activeBattles: async () => [...sc.client.rooms],
      observeBattle: async (_s, roomId) => sc.client.obs.get(roomId) ?? inProgress(),
      playHeuristicBattle: async (_s, _d, roomId) => {
        heuristicCalls.push(roomId);
        const end = sc.heuristic ? await sc.heuristic(roomId) : (ended('ShoggothBot', true) as Pick<BattleObservation, 'ended'>);
        if (end.ended) sc.client.obs.set(roomId, ended(end.ended.winner ?? '', end.ended.youWon));
        return end;
      },
    };
    try {
      const code = await main(['serve', '--username', 'ShoggothBot', ...argv], deps);
      return { code, out: out.join('\n'), err: err.join('\n'), agentOpts, heuristicCalls };
    } finally {
      clearInterval(interval);
    }
  }

  it('runs a fresh agent per battle with the serve policy, goal and secrets; the summary goes to stdout (JSON with --json)', async () => {
    const client = new FakeClient();
    client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let pushed = false;
    const r = await serveMain(['--games', '1', '--json', '--max-cost-per-game', '2'], {
      client,
      tick: () => {
        if (!pushed) {
          pushed = true;
          client.list.push(challenge('Alice'));
        }
      },
      run: async (opts, extra, goal) => {
        const room = client.rooms[0]!;
        client.obs.set(room, ended('ShoggothBot', true));
        assert.equal(goal, serveGoal(room, 'gen9randombattle', 'Alice'));
        assert.deepEqual(extra, { format: 'gen9randombattle', username: 'ShoggothBot', games: 1 });
        return runResult({ battles: [{ roomId: room, url: 'u', result: 'ShoggothBot won (you won)' }] });
      },
    });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.agentOpts.length, 1);
    const o = r.agentOpts[0]!;
    assert.deepEqual(o.policy, { allowLadder: false, allowChat: false, allowForfeit: false, allowNewBattles: false, allowedOpponents: ['Alice'], allowedFormats: ['random'] });
    assert.equal(o.maxCostUsd, 2);
    assert.deepEqual(o.credentials, { username: 'ShoggothBot', password: 'account-pw-1', secrets: [PASS] });
    assert.equal(o.site, client.site);
    assert.ok(o.signal, 'Ctrl-C reaches the agent');
    const json = JSON.parse(r.out) as { stopReason: string; games: Array<{ opponent: string; result: string; costUsd: number }>; username: string };
    assert.equal(json.stopReason, 'games');
    assert.deepEqual(json.games.map((g) => [g.opponent, g.result, g.costUsd]), [['Alice', 'ShoggothBot won (you won)', 0.75]]);
    assert.ok(!r.out.includes(PASS) && !r.err.includes(PASS), 'the passphrase is in no output');
    assert.ok(!r.out.includes('account-pw-1') && !r.err.includes('account-pw-1'), 'nor the password');
    assert.match(r.err, /Logged in as ShoggothBot\. Who may play: anyone after sending the passphrase/);
    assert.match(r.err, /How to play ShoggothBot on play\.pokemonshowdown\.com:/);
    assert.match(r.err, /Game 1 vs Alice in gen9randombattle: ShoggothBot won \(you won\) – ~\$0\.75, 12 API calls/);
    assert.match(r.err, /Served 1 game – ~\$0\.75 in all \(the number of games \(--games\) was reached\)\./);
    assert.deepEqual(r.heuristicCalls, []);
  });

  it('a battle the agent left in progress is finished by the heuristic player (also when the run did not record it)', async () => {
    for (const recorded of [true, false]) {
      const client = new FakeClient();
      client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
      let pushed = false;
      const r = await serveMain(['--games', '1'], {
        client,
        tick: () => {
          if (!pushed) {
            pushed = true;
            client.list.push(challenge('Alice'));
          }
        },
        run: async () => {
          const room = client.rooms[0]!;
          return runResult({ stopReason: 'max_cost', totalCostUsd: 5.01, battles: recorded ? [{ roomId: room, url: 'u' }] : [] });
        },
      });
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(r.heuristicCalls, ['battle-gen9randombattle-1'], `recorded: ${recorded}`);
      assert.match(r.err, /\[harness\] Claude stopped \(max_cost\) while battle-gen9randombattle-1 was still in progress/);
      assert.match(r.out, /Game 1 vs Alice in gen9randombattle: ShoggothBot won \(you won\) – ~\$5\.01, 12 API calls \(Claude stopped \(max_cost\); the harness's heuristic player finished it\)/);
      assert.ok(client.log.includes('leave:battle-gen9randombattle-1'), 'the finished room is left');
    }
  });

  it('E3: a heuristic finish that stopped on a lost connection is reported without the advice meant for the model; the battle goes on as the same game', async () => {
    const client = new FakeClient();
    client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let pushed = false;
    let finishes = 0;
    const r = await serveMain(['--games', '1'], {
      client,
      tick: () => {
        if (!pushed) {
          pushed = true;
          client.list.push(challenge('Alice'));
        }
      },
      run: async () => runResult({ stopReason: 'max_cost', totalCostUsd: 0.5, battles: [{ roomId: client.rooms[0]!, url: 'u' }] }),
      heuristic: async (roomId) => {
        if (++finishes === 1) {
          throw new Error(
            disconnectedMessage({ popup: { text: 'You have been disconnected.', selector: '.ps-popup', reconnectRef: 'e130' } }, `Stopped waiting for your turn in ${roomId}`),
          );
        }
        return ended('ShoggothBot', true) as Pick<BattleObservation, 'ended'>;
      },
    });
    assert.equal(r.code, 0, r.err);
    assert.match(
      r.err,
      /\[harness\] The heuristic player could not finish battle-gen9randombattle-1: Stopped waiting for your turn in battle-gen9randombattle-1: the client is disconnected from the game server, so nothing you do in it reaches the server\. The client shows: "You have been disconnected\."\.\n/,
    );
    assert.ok(!/Click the popup|fresh observation|Work offline|about a minute to come back/.test(r.err + r.out), r.err);
    assert.match(r.out, /^Game 1 vs Alice in gen9randombattle: not over yet – .*connection lost – the battle goes on, resumed under the same game number/m);
    assert.match(r.out, /^Game 1 vs Alice in gen9randombattle: ShoggothBot won \(you won\) – .*\(resumed: it was already in progress; Claude stopped \(max_cost\); the harness's heuristic player finished it\)$/m);
    assert.match(r.out, /^Served 1 game – ~\$1\.00 in all \(the number of games \(--games\) was reached\)\./m);
  });

  it('Ctrl-C during a battle: the agent is aborted, nothing is finished or left, exit 0 with the summary', async () => {
    const client = new FakeClient();
    client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let pushed = false;
    const r = await serveMain([], {
      client,
      tick: () => {
        if (!pushed) {
          pushed = true;
          client.list.push(challenge('Alice'));
        }
      },
      run: async (opts, _extra, _goal, ac) => {
        ac.abort();
        assert.equal(opts.signal?.aborted, true);
        return runResult({ stopReason: 'aborted', battles: [{ roomId: client.rooms[0]!, url: 'u' }] });
      },
    });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.heuristicCalls, []);
    assert.ok(!client.log.some((l) => /^(leave|forfeit):/.test(l)), 'a running battle is never left or forfeited (that would forfeit it)');
    assert.ok(client.log.includes('close'));
    assert.match(r.out, /Game 1 vs Alice in gen9randombattle: interrupted/);
    assert.match(r.out, /Served 1 game .*\(stopped\)\./);
    // F11: its timer is on (it ends), one fixed line says so, and the summary names the room
    assert.deepEqual(client.timers, ['battle-gen9randombattle-1:on']);
    assert.deepEqual(client.said, [['battle-gen9randombattle-1', STOPPED_BATTLE_TEXT]]);
    assert.match(r.out, /  Game 1 vs Alice in gen9randombattle: interrupted – .*battle-gen9randombattle-1 left unfinished: its battle timer is on, never forfeited, but normally lost on time\)/);
    assert.match(r.err, /battle-gen9randombattle-1 is left unfinished \(never forfeited\): its battle timer is on/);
  });

  it('F6: Claude plays one battle for at most --max-game-minutes; the heuristic player then finishes it', async () => {
    const client = new FakeClient();
    client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let pushed = false;
    const r = await serveMain(['--games', '1'], {
      client,
      maxGameMs: 50,
      tick: () => {
        if (!pushed) {
          pushed = true;
          client.list.push(challenge('Alice'));
        }
      },
      // an agent that would wait for an opponent who left until its signal aborts it
      run: (opts) =>
        new Promise((resolve) => {
          opts.signal!.addEventListener('abort', () => resolve(runResult({ stopReason: 'aborted', battles: [{ roomId: client.rooms[0]!, url: 'u' }] })), { once: true });
        }),
    });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.heuristicCalls, ['battle-gen9randombattle-1'], 'not skipped as if it were Ctrl-C');
    assert.match(r.err, /\[harness\] Claude played battle-gen9randombattle-1 for 60 minutes \(--max-game-minutes\): stopping it\./);
    assert.match(r.err, /\[harness\] Claude stopped \(max_time\) while battle-gen9randombattle-1 was still in progress/);
    assert.match(r.out, /Game 1 vs Alice in gen9randombattle: ShoggothBot won \(you won\) – .*\(Claude stopped \(max_time\); the harness's heuristic player finished it\)/);
  });

  it('PASS-1: on the official server the CLI asks whether a passphrase sender is registered; an unregistered one never gets a game', async () => {
    const client = new FakeClient();
    client.pms.push({ userid: 'alt8759', name: 'Alt8759', text: PASS });
    let n = 0;
    const r = await serveMain([], {
      client,
      registered: async () => false,
      tick: (i, ac) => {
        n = i;
        if (i === 2) client.list.push(challenge('Alt8759'));
        if (i === 60) ac.abort();
      },
      run: async () => runResult(),
    });
    assert.ok(n >= 60);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.agentOpts.length, 0);
    assert.match(r.err, /Alt8759 sent the passphrase from an unregistered name/);
  });

  it('S3: a revoked key (401), no permission, an unknown model or no credit: the battle is finished by the heuristic, then serve stops (exit 1) with the cause', async () => {
    const cases: Array<[Partial<AgentRunResult>, RegExp]> = [
      [{ apiStatus: 401, error: 'Anthropic API error 401: {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' }, /authentication_error/],
      [{ apiStatus: 404, error: 'Anthropic API error 404: model: no-such-model' }, /no-such-model/],
      [{ apiStatus: 400, error: 'Anthropic API error 400: Your credit balance is too low to access the Anthropic API.' }, /credit balance/],
    ];
    for (const [over, cause] of cases) {
      const client = new FakeClient();
      client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
      const r = await serveMain([], {
        client,
        tick: () => {
          if (!client.list.length && !client.rooms.length) client.list.push(challenge('Alice'));
        },
        run: async () => runResult({ stopReason: 'error', steps: 0, totalCostUsd: 0, ...over }),
      });
      assert.equal(r.code, 1, r.err);
      assert.deepEqual(r.heuristicCalls, ['battle-gen9randombattle-1'], 'the battle in progress is still finished (not lost on the timer)');
      assert.equal(r.agentOpts.length, 1, 'no second game');
      assert.match(r.out, /Game 1 vs Alice in gen9randombattle: ShoggothBot won \(you won\) – ~\$0\.00, 0 API calls \(Claude stopped \(error: Anthropic API error \d+: /);
      assert.match(r.out, cause, 'the cause is in the game line');
      assert.match(r.out, /^Served 1 game – ~\$0\.00 in all \(stopped by a fatal error: Stopping: the Anthropic API refuses every request/m);
      assert.match(r.err, /shoggoth: Stopping: the Anthropic API refuses every request \(Anthropic API error \d+: .*\): check ANTHROPIC_API_KEY, the account's credit and --model\./);
    }
    // an error that is about this game only (e.g. a bad request) does not stop serve
    const client = new FakeClient();
    client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r = await serveMain(['--games', '2'], {
      client,
      tick: () => {
        if (!client.list.length && !client.rooms.length) client.list.push(challenge('Alice'));
      },
      run: async () => runResult({ stopReason: 'error', steps: 3, apiStatus: 400, error: 'Anthropic API error 400: prompt is too long' }),
    });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.agentOpts.length, 2);
  });

  it('S4: a fatal error after some games still prints them (the summary, or the JSON with stopReason "fatal" and the error), then exits 1', async () => {
    const client = new FakeClient();
    client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let played = 0;
    const r = await serveMain(['--json'], {
      client,
      maxFailures: 1,
      tick: () => {
        if (played < 2 && !client.list.length && !client.rooms.length) client.list.push(challenge('Alice'));
      },
      run: async () => {
        const room = client.rooms[0]!;
        client.obs.set(room, ended('ShoggothBot', true));
        // after the second game the server goes away
        if (++played === 2) client.failChallenges = 999;
        return runResult({ totalCostUsd: 1.8, battles: [{ roomId: room, url: 'u', result: 'ShoggothBot won (you won)' }] });
      },
    });
    assert.equal(r.code, 1, r.err);
    const json = JSON.parse(r.out) as { stopReason: string; error: string; totalCostUsd: number; games: unknown[] };
    assert.equal(json.stopReason, 'fatal');
    assert.equal(json.games.length, 2);
    assert.equal(json.totalCostUsd.toFixed(2), '3.60');
    assert.equal(json.error, 'Giving up after 1 failed attempt in a row: page crashed');
    assert.match(r.err, /Served 2 games – ~\$3\.60 in all \(stopped by a fatal error: Giving up after 1 failed attempt in a row: page crashed\)\./);
    assert.match(r.err, /shoggoth: Giving up after 1 failed attempt in a row: page crashed$/);
  });

  it('R2: Ctrl-C while serve is stopping on a fatal error (here: while the browser closes) still prints the games and the reason, exit 1', async () => {
    const client = new FakeClient();
    client.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    let stop: AbortController | undefined;
    const close = client.close.bind(client);
    client.close = async () => {
      // the operator presses Ctrl-C while the hand-off / the browser close takes its time
      stop?.abort();
      await close();
    };
    let played = 0;
    const r = await serveMain(['--json'], {
      client,
      tick: (_n, ac) => {
        stop = ac;
        if (played < 2 && !client.list.length && !client.rooms.length) client.list.push(challenge('Alice'));
      },
      run: async () => {
        const room = client.rooms[0]!;
        client.obs.set(room, ended('ShoggothBot', true));
        return ++played === 1
          ? runResult({ totalCostUsd: 2.5, battles: [{ roomId: room, url: 'u', result: 'ShoggothBot won (you won)' }] })
          : runResult({ stopReason: 'error', steps: 0, totalCostUsd: 0, apiStatus: 401, error: 'Anthropic API error 401: invalid x-api-key', battles: [{ roomId: room, url: 'u', result: 'ShoggothBot won (you won)' }] });
      },
    });
    assert.equal(stop?.signal.aborted, true, 'the signal did abort');
    assert.equal(r.code, 1, r.err);
    const json = JSON.parse(r.out) as { stopReason: string; error: string; games: unknown[] };
    assert.equal(json.stopReason, 'fatal');
    assert.equal(json.games.length, 2);
    assert.match(json.error, /the Anthropic API refuses every request/);
    assert.match(r.err, /Served 2 games – ~\$2\.50 in all \(stopped by a fatal error: Stopping: the Anthropic API refuses every request/);
    assert.match(r.err, /shoggoth: Stopping: the Anthropic API refuses every request \(Anthropic API error 401: invalid x-api-key\): check ANTHROPIC_API_KEY/);
    assert.ok(!/^Stopped\.$/m.test(r.err), r.err);
  });

  it('a client that cannot be opened is exit 1', async () => {
    const client = new FakeClient();
    client.failOpen = new Error('browser cannot be launched');
    const r = await serveMain([], { client, run: async () => runResult() });
    assert.equal(r.code, 1);
    assert.match(r.err, /shoggoth: Could not open the web client and log in as ShoggothBot: browser cannot be launched/);
  });
});
