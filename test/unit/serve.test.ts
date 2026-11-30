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
import { defineTool, redactSecrets, runTool, secretsOf, type AgentEvent, type AgentRunResult } from '../../src/llm/tool-types.js';
import { createToolContext, createTools, toolByName } from '../../src/llm/tools.js';
import {
  DEFAULT_AUTH_MINUTES,
  DEFAULT_MAX_COST_PER_GAME_USD,
  GLOBAL_LOCKOUT_ATTEMPTS,
  GLOBAL_LOCKOUT_MS,
  LOCKOUT_MS,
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
  renderGameLine,
  replyText,
  runServe,
  serveGoal,
  type DecisionConfig,
  type IncomingChallenge,
  type GameOutcome,
  type GameStart,
  type ServeClient,
  type ServeConfig,
  type ServeDeps,
} from '../../src/serve.js';
import { clearPrivateMessages, readPrivateMessages, sendPrivateMessage, type PrivateMessage } from '../../src/site/lobby.js';
import type { ChallengeInfo } from '../../src/site/observe.js';
import { ShowdownSite, installEvalShim, launchBrowser, resolveSiteOptions } from '../../src/site/site.js';
import type { BattleObservation } from '../../src/types.js';
import { silentLogger } from '../../src/util/logger.js';
import { LOCAL_CONFIG_OVERRIDES, psRoot, serverPreloadSource } from '../../src/dev/local-server.js';
import { FakeAnthropic, lastToolResults, resultText, text, toolUse } from '../helpers/fake-anthropic.js';

const PASS = 'open-sesame-42';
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
    assert.equal(passphraseProblem('purple monkey dishwasher'), undefined);
    assert.match(passphraseProblem('abcdefghijk') ?? '', /at least 12 characters long \(it is 11\)/);
    assert.equal(passphraseProblem('abcdefghijkl'), undefined);
    assert.match(passphraseProblem('abc\ndefghijkl') ?? '', /one line/);
    assert.match(passphraseProblem(' abcdefghijkl') ?? '', /start or end with a space/);
    assert.match(passphraseProblem('/abcdefghijkl') ?? '', /must not start with "\/"/);
    assert.match(passphraseProblem('!abcdefghijkl') ?? '', /must not start/);
    for (const m of ['**', '__', '~~', '^^', '||', '`', '[[', '<<', '://']) assert.match(passphraseProblem(`abcdef${m}ghijkl`) ?? '', /chat formatting/, m);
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
    assert.equal(replyText('locked', { formats: ['random'], authMinutes: 60 }), 'Too many wrong passphrases – try again in 15 minutes.');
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
    assert.equal(reason(cfg(), ch('Alice', 'gen9randombattle@@@Best of = 3')), 'format', 'custom rules');
    assert.equal(reason(cfg(), ch('Alice'), MIN, true), 'busy');
    // no passphrase configured (only --from, or --anyone): nobody needs one
    assert.equal(reason(cfg({ passphraseRequired: false }), ch('Bob')), 'accept');
    assert.equal(reason(cfg({ passphraseRequired: false, from: ['Alice'] }), ch('Bob')), 'not-listed');
    // the format comes from the shown name when the form has no id
    assert.equal(reason(cfg(), { user: 'Alice', format: '[Gen 9] Random Battle' }), 'accept');
  });
});

describe('replies', () => {
  const cfg = { formats: ['random'], authMinutes: 60 };
  it('are fixed texts adapted to the formats and minutes', () => {
    assert.equal(replyText('accepted', cfg), 'Passphrase accepted – challenge me to a Random Battle within 60 minutes.');
    assert.equal(replyText('not-authorized', cfg), 'To play me, first send me the passphrase in a private message, then challenge me to a Random Battle.');
    assert.equal(replyText('format', cfg), 'I only play Random Battle formats – challenge me again in one of those.');
    assert.equal(replyText('busy', cfg), "I'm in a battle right now – challenge me again when it is over.");
    assert.equal(replyText('accepted', { formats: ['gen9ou'], authMinutes: 1 }), 'Passphrase accepted – challenge me to a gen9ou battle within 1 minute.');
    assert.equal(replyText('format', { formats: ['random', 'gen9ou'], authMinutes: 5 }), 'I only play these formats: Random Battle formats, gen9ou – challenge me again in one of those.');
    assert.equal(formatPhrase(['random', 'gen9ou']), 'a Random Battle or a gen9ou battle');
    for (const k of ['accepted', 'not-authorized', 'format', 'busy'] as const) assert.doesNotMatch(replyText(k, cfg), /^[/!]/, 'never a command');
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
    assert.match(g, /Do not start, accept or search for any other battle\. When it is over, stop and reply with a short summary\./);
    const how = howToPlay({ username: 'ShoggothBot', passphrase: PASS, formats: ['random'], authMinutes: 60 }, 'play.pokemonshowdown.com');
    assert.match(how, /"Find a user", type ShoggothBot/);
    assert.match(how, /send the passphrase as a private message/);
    assert.match(how, /choose a Random Battle format/);
    assert.ok(!how.includes(PASS), 'never the passphrase itself');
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
          if (box.value.trim() === '/clear') w.querySelector('.inner').innerHTML = '';
          box.value = '';
        });
      </script></body>`);
    await clearPrivateMessages(site, 'Alice');
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __typed: string[] }).__typed), ['alice:/clear']);
    assert.equal(await page.locator('.pm-window[data-userid=alice] .inner').innerHTML(), '');
    assert.match(await page.locator('.pm-window[data-userid=bob] .inner').innerText(), /keep me/);
    await assert.rejects(sendPrivateMessage(site, 'Alice', '/forfeit'), /not commands/);
    await assert.rejects(sendPrivateMessage(site, 'Alice', '  '), /needs a message/);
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
      '--username', 'ShoggothBot', '--from', 'Alice, Bob', '--auth-minutes', '15', '--formats', 'random,gen9ou', '--games', '3',
      '--max-cost-per-game', '2.5', '--max-cost', '$10', '--quiet', '--allow-chat', '--json', '-v', '--server-port', '8000', '--effort', 'low',
    ]).options;
    assert.deepEqual(o.from, ['Alice', 'Bob']);
    assert.equal(o.authMinutes, 15);
    assert.deepEqual(o.formats, ['random', 'gen9ou']);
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
    const custom = serve(['--username', 'B', '--passphrase-env', 'BOT_PASS', '--local'], { BOT_PASS: 'another-secret' }).options;
    assert.equal(custom.passphrase, 'another-secret');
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

type Obs = Pick<BattleObservation, 'ended' | 'controls'>;
const inProgress = (): Obs => ({ ended: undefined, controls: { state: 'move' } } as unknown as Obs);
const ended = (winner: string, youWon: boolean): Obs => ({ ended: { winner, youWon, tie: false }, controls: { state: 'ended' } } as unknown as Obs);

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
  async readPrivateMessages() {
    return this.pms.splice(0);
  }
  async clearPrivateMessages(user: string) {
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
    this.obs.set(room, inProgress());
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
    return [...this.rooms];
  }
  async waitForBattle(ignore: string[]) {
    const r = this.rooms.find((x) => !ignore.includes(x));
    if (!r) throw new Error('No new battle started within 30s.');
    return r;
  }
  async battle(room: string) {
    return this.obs.get(room) ?? inProgress();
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
      ['Carol', 'I only play Random Battle formats – challenge me again in one of those.'],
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
    assert.deepEqual(c2.log.filter((l) => /^(accept|reject):/.test(l)), ['reject:Bob', 'accept:Alice', 'reject:Alice']);
    assert.deepEqual(c2.sent.slice(2), [
      ['Bob', "I'm in a battle right now – challenge me again when it is over."],
      ['Alice', 'To play me, first send me the passphrase in a private message, then challenge me to a Random Battle.'],
    ]);
    assert.match(r2.log, /Rejecting Alice's challenge \(gen9randombattle\): Alice's passphrase has expired\./);

    // a battle room still in progress (one the loop does not play) keeps it busy
    const c3 = new FakeClient();
    c3.rooms.push('battle-gen9randombattle-50');
    c3.pms.push({ userid: 'alice', name: 'Alice', text: PASS });
    const r3 = await serveWith(c3, config({ quiet: true }), (n, ac) => {
      if (n === 1) c3.list.push(challenge('Alice'), challenge('Zed', 'gen9ou'));
      if (n === 2) ac.abort();
    });
    assert.deepEqual(c3.log.filter((l) => /^(accept|reject):/.test(l)), ['reject:Alice', 'reject:Zed']);
    assert.match(r3.log, /battle-gen9randombattle-50 is still in progress, so challenges are turned down as busy until it ends\./);
    assert.deepEqual(c3.sent, [], '--quiet: no replies at all');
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
    assert.deepEqual(c.log.filter((l) => /^(accept|reject|clear):/.test(l)), ['reject:Eve', 'clear:eve', 'accept:Eve']);
    assert.equal(c.sent.filter(([, m]) => /Passphrase accepted/.test(m)).length, 1);
    assert.deepEqual(c.sent.filter(([, m]) => /Too many wrong passphrases/.test(m)), [['eve', 'Too many wrong passphrases – try again in 15 minutes.']], 'one reply (rate-limited)');
    assert.ok(!c.sent.some(([, m]) => /first send me the passphrase/.test(m)));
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
    // the client cannot be opened at all
    const closed = new FakeClient();
    closed.failOpen = new Error('Someone is already using the name');
    const none = await serveWith(closed, config(), () => {});
    assert.ok(none.error instanceof ServeFatalError);
    assert.match(String((none.error as Error).message), /Could not open the web client and log in as ShoggothBot: Someone is already using the name/);
  });

  it('closes PM windows nobody used for a while, dismisses cancelled challenges', async () => {
    const c = new FakeClient();
    c.pms.push({ userid: 'mallory', name: 'Mallory', text: 'hi' });
    c.list.push(challenge('Old', 'gen9randombattle', 'cancelled'));
    // a finished battle whose room is still open (leaving failed earlier), and one still running
    c.rooms.push('battle-gen9randombattle-90', 'battle-gen9randombattle-91');
    c.obs.set('battle-gen9randombattle-90', ended('X', false));
    await serveWith(c, config(), (n, ac) => {
      if (n * 1000 > PM_IDLE_CLOSE_MS + 2000) ac.abort();
    });
    assert.ok(c.log.includes('closepm:mallory'));
    assert.equal(c.list.length, 0, 'the cancelled challenge was dismissed');
    assert.deepEqual(c.log.filter((l) => l.startsWith('leave:')), ['leave:battle-gen9randombattle-90'], 'only the finished room is left');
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
      assert.deepEqual(c.sent.at(-1), ['Alice', 'I only play Random Battle formats – challenge me again in one of those.']);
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
    assert.match(p.log, /Rejecting Alice's challenge \(gen9randombattle\): Alice has not sent the passphrase\./);
    assert.ok(!p.log.includes(PASS));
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
    assert.ok(!client.log.some((l) => l.startsWith('leave:')), 'a running battle is never left (that would forfeit it)');
    assert.ok(client.log.includes('close'));
    assert.match(r.out, /Game 1 vs Alice in gen9randombattle: interrupted/);
    assert.match(r.out, /Served 1 game .*\(stopped\)\./);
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

  it('a client that cannot be opened is exit 1', async () => {
    const client = new FakeClient();
    client.failOpen = new Error('browser cannot be launched');
    const r = await serveMain([], { client, run: async () => runResult() });
    assert.equal(r.code, 1);
    assert.match(r.err, /shoggoth: Could not open the web client and log in as ShoggothBot: browser cannot be launched/);
  });
});
