/**
 * Claude agent integration tests on a LOCAL Showdown server (never the official one): a scripted
 * fake model (no Anthropic API call) drives ClaudeAgent, which operates the real web client through
 * the browser toolset (screenshot, read_page, find, left_click by ref) and the Showdown tools
 * (login, challenge, wait_for_battle, wait_for_turn, choose_move, switch_pokemon). The opponent tab
 * accepts the challenge and plays with playHeuristicBattle.
 *
 * The second test turns the battle timer on (custom challenge rules make the first turn 30 s) and
 * lets the fake model stall until the agent's timer safety net makes a fallback choice.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toID } from '../../src/config.js';
import { SiteData } from '../../src/data/site-data.js';
import { ClaudeAgent, MAX_CONSECUTIVE_NUDGES, battleInProgressNudge, timerFallbackNote } from '../../src/llm/agent.js';
import { playHeuristicBattle } from '../../src/llm/heuristic.js';
import type { AgentEvent } from '../../src/llm/tool-types.js';
import { activeBattles, setTimer } from '../../src/site/battle.js';
import { acceptChallenge, listChallenges, waitForBattleStart } from '../../src/site/lobby.js';
import type { ShowdownSite } from '../../src/site/site.js';
import { silentLogger } from '../../src/util/logger.js';
import type { BattleObservation } from '../../src/types.js';
import { openLocalPlayer, startBattlePair } from '../helpers/battle-pair.js';
import { startLocalSiteEnv, quickLogin, type LocalSiteEnv } from '../helpers/local-site.js';
import {
  FakeAnthropic,
  browserUse,
  callFor,
  lastToolResults,
  lastUserTexts,
  resultText,
  text,
  thinking,
  toolUse,
  type FakeResponse,
  type FakeScript,
} from '../helpers/fake-anthropic.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let env: LocalSiteEnv;

before(async () => {
  env = await startLocalSiteEnv();
});

after(async () => {
  await env?.close();
});

/** Opponent: accept the challenge from `from` like a human, then play with the heuristic. */
async function opponent(site: ShowdownSite, from: string, signal: AbortSignal): Promise<{ roomId: string; final: BattleObservation }> {
  const before = await activeBattles(site);
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (signal.aborted) throw new Error('opponent aborted');
    const incoming = (await listChallenges(site)).filter((c) => c.direction === 'incoming' && toID(c.user) === toID(from));
    if (incoming.length) break;
    if (Date.now() > deadline) throw new Error(`no challenge from ${from} arrived`);
    await sleep(300);
  }
  await acceptChallenge(site, from);
  const roomId = await waitForBattleStart(site, { timeoutMs: 30_000, ignore: before, signal });
  const final = await playHeuristicBattle(site, new SiteData(site), roomId, { signal, maxDecisions: 800 });
  return { roomId, final };
}

/** Parse the numbered options of a battle_state / wait_for_turn rendering. */
function options(out: string, header: RegExp): Array<{ index: number; name: string; rest: string }> {
  const lines = out.split('\n');
  const start = lines.findIndex((l) => header.test(l));
  if (start < 0) return [];
  const opts: Array<{ index: number; name: string; rest: string }> = [];
  for (const line of lines.slice(start + 1)) {
    const m = /^ {4}(\d+)\. \[e\d+\] (.*)$/.exec(line);
    if (!m) {
      if (/^ {7}/.test(line)) continue; // tooltip detail line
      break;
    }
    const [name, ...rest] = m[2]!.split(' — ');
    opts.push({ index: Number(m[1]), name: name!.trim(), rest: rest.join(' — ') });
  }
  return opts;
}

interface ScriptStats {
  decisions: number;
  browserMoveClicks: number;
  roomId?: string;
  result?: string;
}

/** A scripted "model" that logs in, challenges `opponentName` and plays the battle to the end. */
function battleScript(me: string, opponentName: string): { script: FakeScript; stats: ScriptStats } {
  const stats: ScriptStats = { decisions: 0, browserMoveClicks: 0 };
  let pendingMove: { index: number; name: string } | undefined;
  let failures = 0; // consecutive rejected choices: try the next option
  const call = (name: string, input: Record<string, unknown> = {}): FakeResponse => ({ content: [toolUse(name, input)] });

  const decide = (out: string): FakeResponse => {
    const over = /^The battle is over: (.*)$/m.exec(out);
    if (over) {
      stats.result = over[1];
      return { content: [thinking('The battle has ended.'), text(`Played one battle. Result: ${over[1]}`)], stop_reason: 'end_turn' };
    }
    if (/^Now: TEAM-PREVIEW/m.test(out)) {
      stats.decisions++;
      return call('team_preview', { lead: 1 });
    }
    if (/^Now: SWITCH/m.test(out)) {
      stats.decisions++;
      const healthy = options(out, /^ {2}Switch to/).filter((o) => !/\((active|fainted|unavailable)/.test(o.name));
      const pick = healthy[failures % Math.max(1, healthy.length)];
      return call('switch_pokemon', { pokemon: pick?.index ?? 1 });
    }
    if (/^Now: MOVE/m.test(out)) {
      stats.decisions++;
      const usable = options(out, /^ {2}Moves/).filter((o) => !/\(DISABLED\)/.test(o.rest) && !/\(DISABLED\)/.test(o.name));
      const move = usable[failures % Math.max(1, usable.length)];
      if (move && stats.browserMoveClicks === 0) {
        // first move decision: find the move button and click it by ref, like a human using the page
        pendingMove = move;
        return { content: [thinking(`I will click ${move.name} myself.`), browserUse('find', { query: `${move.name} move button` })] };
      }
      return call('choose_move', { move: move?.index ?? 1 });
    }
    return call('wait_for_turn', { timeout_seconds: 90 });
  };

  const script: FakeScript = (req) => {
    if (req.messages.length === 1) {
      return {
        content: [
          text('Let me look at the page first.'),
          browserUse('screenshot', {}),
          browserUse('read_page', { filter: 'interactive' }),
          toolUse('login', { username: me }),
        ],
      };
    }
    const results = lastToolResults(req);
    const last = results.at(-1);
    const prev = last && callFor(req, last);
    if (!last || !prev) throw new Error('scripted model: no tool result to react to');
    const out = resultText(last);
    switch (prev.name) {
      case 'login':
        if (results.some((r) => r.is_error)) throw new Error(`scripted model: start-up failed: ${results.map(resultText).join(' | ')}`);
        return call('challenge', { user: opponentName, format: 'gen9randombattle' });
      case 'challenge':
        if (last.is_error) throw new Error(`scripted model: challenge failed: ${out}`);
        return call('wait_for_battle', { timeout_seconds: 60 });
      case 'wait_for_battle': {
        const m = /Battle started: (battle-[a-z0-9]+-\d+)/.exec(out);
        if (!m) return call('wait_for_battle', { timeout_seconds: 60 });
        stats.roomId = m[1];
        return call('wait_for_turn', { timeout_seconds: 90 });
      }
      case 'wait_for_turn':
        if (last.is_error) throw new Error(`scripted model: wait_for_turn failed: ${out}`);
        return decide(out);
      case 'choose_move':
      case 'switch_pokemon':
      case 'team_preview':
        failures = last.is_error ? failures + 1 : 0;
        return call('wait_for_turn', { timeout_seconds: 90 });
      case 'find': {
        const line = out.split('\n').find((l) => pendingMove && l.toLowerCase().includes(pendingMove.name.toLowerCase()) && /\[ref_\d+\]/.test(l));
        const ref = line && /\[(ref_\d+)\]/.exec(line)?.[1];
        const move = pendingMove;
        pendingMove = undefined;
        if (!ref) return call('choose_move', { move: move?.index ?? 1 });
        stats.browserMoveClicks++;
        return { content: [browserUse('left_click', { target: { type: 'ref', ref } }), browserUse('screenshot', {})] };
      }
      case 'screenshot':
        return call('wait_for_turn', { timeout_seconds: 90 });
      default:
        throw new Error(`scripted model: unexpected tool ${prev.name}`);
    }
  };
  return { script, stats };
}

describe('ClaudeAgent on a local server', () => {
  it('plays a full battle through the real site with browser toolset calls and Showdown tools', { timeout: 600_000 }, async () => {
    const suffix = String(Math.floor(Math.random() * 9000) + 1000);
    const nameA = `ShogAgent${suffix}`;
    const nameB = `ShogOpp${suffix}`;
    const a = await openLocalPlayer(env);
    const b = await openLocalPlayer(env);
    const stop = new AbortController();
    try {
      await quickLogin(b, nameB);
      const opp = opponent(b, nameA, stop.signal);
      opp.catch(() => {});
      const { script, stats } = battleScript(nameA, nameB);
      const fake = new FakeAnthropic(script);
      const events: AgentEvent[] = [];
      const agent = new ClaudeAgent({ site: a, client: fake, logger: silentLogger, onEvent: (e) => events.push(e), timerSafety: true, maxSteps: 400 });
      const res = await agent.run(`Challenge ${nameB} to one gen9randombattle and play it to the end.`, { format: 'gen9randombattle' });

      assert.equal(res.stopReason, 'end_turn', `agent stopped: ${res.stopReason} ${res.error ?? ''}`);
      assert.match(res.finalText, /Played one battle\. Result: .* won/);
      assert.ok(stats.roomId, 'the battle started');
      assert.ok(stats.decisions >= 2, `made ${stats.decisions} decisions`);
      assert.equal(stats.browserMoveClicks, 1, 'one move was chosen by clicking its button through the browser toolset');

      // battle events and result
      const battleEvents = events.filter((e): e is Extract<AgentEvent, { type: 'battle' }> => e.type === 'battle');
      assert.deepEqual(battleEvents.map((e) => [e.roomId, e.event]), [[stats.roomId, 'started'], [stats.roomId, 'ended']]);
      assert.match(battleEvents[1]!.summary ?? '', /won/);
      assert.equal(res.battles.length, 1);
      assert.equal(res.battles[0]!.roomId, stats.roomId);
      assert.ok(res.battles[0]!.result);

      // browser toolset results echo toolset_name; screenshots carry an image; the click by ref worked
      const browserResults = fake.requests.flatMap((r) => lastToolResults(r.params)).filter((r) => r.toolset_name === 'browser');
      const byName = (n: string) => browserResults.filter((r) => fake.requests.some((q) => callFor(q.params, r)?.name === n));
      assert.ok(byName('screenshot').length >= 2);
      for (const r of byName('screenshot')) assert.ok(Array.isArray(r.content) && r.content.some((c) => c.type === 'image'), 'screenshot has an image');
      assert.match(resultText(byName('read_page')[0]!), /button/);
      assert.match(resultText(byName('find')[0]!), /\[ref_\d+\]/);
      const click = byName('left_click')[0]!;
      assert.ok(!click.is_error, resultText(click));
      assert.match(resultText(click), /Clicked element ref_\d+/);

      // tool calls and results were reported
      const names = new Set(events.filter((e) => e.type === 'tool_call').map((e) => (e.type === 'tool_call' ? e.name : '')));
      for (const n of ['screenshot', 'read_page', 'login', 'challenge', 'wait_for_battle', 'wait_for_turn', 'find', 'left_click']) assert.ok(names.has(n), `called ${n}`);
      assert.ok(events.some((e) => e.type === 'usage'));

      // the opponent's heuristic loop saw the same battle end
      const o = await opp;
      assert.equal(o.roomId, stats.roomId);
      assert.ok(o.final.ended, 'the opponent saw the battle end');
      // the conversation stayed append-only
      for (let i = 0; i + 1 < fake.requests.length; i++) {
        const prev = fake.requests[i]!.params.messages;
        assert.equal(JSON.stringify(fake.requests[i + 1]!.params.messages.slice(0, prev.length)), JSON.stringify(prev));
      }
    } finally {
      stop.abort();
      await a.close().catch(() => {});
      await b.close().catch(() => {});
    }
  });

  it('timer safety net: makes a fallback choice when the turn timer is about to run out while the model stalls', { timeout: 300_000 }, async (t) => {
    // custom challenge rules: 30 s for the first turn (and every later one)
    const pair = await startBattlePair(env, { format: 'gen9randombattle @@@ Timer Max First Turn = 30, Timer Max Per Turn = 30' });
    const stop = new AbortController();
    try {
      // the opponent turns the timer on and keeps moving promptly
      await setTimer(pair.b, pair.roomId, true);
      const opp = playHeuristicBattle(pair.b, new SiteData(pair.b), pair.roomId, { signal: stop.signal, maxDecisions: 800 });
      opp.catch(() => {});

      const events: AgentEvent[] = [];
      let fallbackSeen = false;
      const fake = new FakeAnthropic(async (_req, ctx) => {
        if (ctx.index === 0) {
          // stall like a slow model until the safety net has acted (or 45 s pass)
          const deadline = Date.now() + 45_000;
          while (!fallbackSeen && Date.now() < deadline) await sleep(200);
          return { content: [text('Sorry, that took a while.'), toolUse('wait_for_turn', { timeout_seconds: 60 })] };
        }
        return { content: [text('Done.')], stop_reason: 'end_turn' };
      });
      const agent = new ClaudeAgent({
        site: pair.a,
        client: fake,
        logger: silentLogger,
        timerSafety: true,
        timerSafetySeconds: 22,
        timerPollMs: 1000,
        onEvent: (e) => {
          events.push(e);
          if (e.type === 'timer_fallback') fallbackSeen = true;
        },
      });
      const t0 = Date.now();
      const res = await agent.run('Play your battle.');
      assert.equal(res.stopReason, 'end_turn', `${res.stopReason} ${res.error ?? ''}`);
      const fb = events.filter((e): e is Extract<AgentEvent, { type: 'timer_fallback' }> => e.type === 'timer_fallback');
      assert.equal(fb.length, 1, `exactly one fallback (${JSON.stringify(fb)})`);
      assert.equal(fb[0]!.roomId, pair.roomId);
      assert.ok(fb[0]!.choice.length > 0);
      assert.ok(Date.now() - t0 < 45_000, 'the fallback came before the 30 s turn timer ran out');
      // Claude is told in the next user message, after the tool results
      const second = fake.requests[1]!.params;
      // the note names only what the harness chose (no reasons, which quote the foe's nicknames)
      assert.ok(fb[0]!.summary && /^Heuristic: /.test(fb[0]!.summary), fb[0]!.summary);
      assert.doesNotMatch(fb[0]!.summary!, / – /);
      assert.deepEqual(lastUserTexts(second), [timerFallbackNote(pair.roomId, fb[0]!.summary!)]);
      const waited = lastToolResults(second)[0]!;
      assert.ok(!waited.is_error, resultText(waited));
      // the fallback choice was played out: a later decision (next turn, or a forced switch after a faint) or the end
      assert.match(resultText(waited), /^Your decision \(turn ([2-9]|\d{2,}), |^Your decision \(turn \d+, switch\)|^The battle is over/m, 'the battle moved on');
      assert.doesNotMatch(resultText(waited), /lost due to inactivity/i);
      // "Done." while the battle is still in progress: the harness nudges (bounded) instead of ending the run
      if (!/^The battle is over/m.test(resultText(waited))) {
        assert.equal(fake.requests.length, 2 + MAX_CONSECUTIVE_NUDGES, 'nudged twice, then stopped');
        assert.deepEqual(lastUserTexts(fake.requests[2]!.params), [battleInProgressNudge([pair.roomId])]);
        assert.ok(events.some((e) => e.type === 'warning' && e.message.includes(`${pair.roomId} is still in progress`)));
        assert.deepEqual(res.battles.map((b) => [b.roomId, b.result]), [[pair.roomId, undefined]], 'reported as unfinished');
        t.diagnostic(`nudged ${MAX_CONSECUTIVE_NUDGES}× while ${pair.roomId} was still in progress`);
      }
    } finally {
      stop.abort();
      await pair.a.close().catch(() => {});
      await pair.b.close().catch(() => {});
    }
  });
});
