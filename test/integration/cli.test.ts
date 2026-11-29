/**
 * CLI end-to-end, always against LOCAL Showdown servers (never the official one) and never
 * with the real Anthropic API (a scripted fake client stands in for Claude):
 *  - `selfplay --games 1` (heuristic vs heuristic) starts its own local server, plays a whole
 *    battle through two browser tabs and prints the winner – the end-to-end demo of the stack;
 *  - `selfplay --p1 claude` with a fake model that makes one decision and stops – the heuristic
 *    finishes the battle;
 *  - `play --server-port … --json` with a fake model (logs in, runs a tool, prints JSON);
 *  - `play --challenge …` with a fake model that stops mid-battle: the harness plays the battle to
 *    its end with the heuristic player, says so, and exits 1;
 *  - `observe --server-port … --screenshot` (the header names the test server), and `observe --battle`
 *    with a room id that has no battle (exit 1);
 *  - `npx tsx src/cli.ts --help` and, after `npm run build`, `node dist/cli.js --help`.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, type CliIO } from '../../src/cli.js';
import { toID } from '../../src/config.js';
import { SiteData } from '../../src/data/site-data.js';
import { playHeuristicBattle } from '../../src/llm/heuristic.js';
import { activeBattles } from '../../src/site/battle.js';
import { acceptChallenge, listChallenges, login, waitForBattleStart } from '../../src/site/lobby.js';
import { ShowdownSite, launchBrowser } from '../../src/site/site.js';
import type { BattleObservation } from '../../src/types.js';
import { silentLogger } from '../../src/util/logger.js';
import { FakeAnthropic, lastToolResults, resultText, text, toolUse } from '../helpers/fake-anthropic.js';
import { startLocalServer, type LocalServer } from '../helpers/local-server.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function capture(): CliIO & { stdout: string[]; stderr: string[]; all(): string } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    out: (t) => void stdout.push(t),
    err: (t) => void stderr.push(t),
    all: () => `--- stdout\n${stdout.join('\n')}\n--- stderr\n${stderr.join('\n')}`,
  };
}

function sectionLines(textIn: string, header: RegExp): string[] {
  const lines = textIn.split('\n');
  const start = lines.findIndex((l) => header.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^ {4}\d+\. /.test(l)) out.push(l);
    else if (/^ {7}/.test(l)) continue;
    else break;
  }
  return out;
}

/** What a model reading wait_for_turn's output could pick. */
function pickFromText(t: string): { tool: string; input: Record<string, unknown> } | undefined {
  const m = /Your decision \(turn \d+, (move|switch|team-preview)\)/.exec(t);
  if (!m) return undefined;
  if (m[1] === 'team-preview') return { tool: 'team_preview', input: { lead: 1 } };
  const sw = sectionLines(t, /Switch to \(switch_pokemon/)
    .filter((l) => !/\((active|fainted|unavailable)/.test(l))
    .map((l) => Number(/^ {4}(\d+)\./.exec(l)![1]));
  if (m[1] === 'switch') return sw.length ? { tool: 'switch_pokemon', input: { pokemon: sw[0] } } : undefined;
  const mv = sectionLines(t, /Moves \(choose_move/)
    .filter((l) => !/\(DISABLED\)/.test(l))
    .map((l) => Number(/^ {4}(\d+)\./.exec(l)![1]));
  return mv.length ? { tool: 'choose_move', input: { move: mv[0] } } : sw.length ? { tool: 'switch_pokemon', input: { pokemon: sw[0] } } : undefined;
}

const deps = (io: CliIO, extra: Record<string, unknown> = {}) => ({ io, env: { PS_USERNAME: '', PS_PASSWORD: '' }, logger: silentLogger, handleSignals: false, ...extra });

describe('CLI (local servers only)', { timeout: 1_500_000 }, () => {
  let server: LocalServer;
  before(async () => {
    server = await startLocalServer();
  });
  after(async () => {
    await server?.stop();
  });

  it('selfplay --games 1: heuristic vs heuristic on its own local server, prints the winner', { timeout: 600_000 }, async (t) => {
    const io = capture();
    const code = await main(['selfplay', '--games', '1'], deps(io));
    assert.equal(code, 0, io.all());
    const out = io.stdout.join('\n');
    assert.match(out, /^Game 1\/1: (winner ShoggothA\d+ \(P1, heuristic\) – beat ShoggothB\d+ \(P2, heuristic\)|winner ShoggothB\d+ \(P2, heuristic\) – beat ShoggothA\d+ \(P1, heuristic\)|tie) /m, io.all());
    assert.match(out, /Result after 1 game: P1 ShoggothA\d+ \(heuristic\) [01] – [01] P2 ShoggothB\d+ \(heuristic\)/);
    assert.match(io.stderr.join('\n'), /Starting a local Showdown server/);
    t.diagnostic(io.stdout.join(' | '));
  });

  it('selfplay --p1 claude (fake model): one decision by "Claude", the heuristic finishes; --json', { timeout: 600_000 }, async (t) => {
    const fake = new FakeAnthropic((req, ctx) => {
      if (ctx.index === 0) return { content: [toolUse('wait_for_turn', { timeout_seconds: 60 })] };
      if (ctx.index === 1) {
        const r = lastToolResults(req)[0];
        const pick = r ? pickFromText(resultText(r)) : undefined;
        if (pick) return { content: [text('I will take this turn.'), toolUse(pick.tool, pick.input)] };
      }
      return { content: [text('That is enough for a test – stopping here.')] };
    });
    const io = capture();
    const code = await main(['selfplay', '--p1', 'claude', '--games', '1', '--port', String(server.port), '--json'], deps(io, { client: fake }));
    assert.equal(code, 0, io.all());
    const err = io.stderr.join('\n');
    assert.match(err, /Using the local server already running on port \d+/);
    assert.match(err, /\[P1\] > wait_for_turn/);
    assert.match(err, /\[P1\] > (choose_move|switch_pokemon|team_preview)/);
    assert.match(err, /\[P1\] Claude stopped before the battle ended \(end_turn\); the heuristic finished it/);
    const json = JSON.parse(io.stdout.join('\n')) as { players: { p1: { kind: string } }; games: Array<{ winnerSide: string; turns: number }>; tally: Record<string, number> };
    assert.equal(json.players.p1.kind, 'claude');
    assert.equal(json.games.length, 1);
    assert.ok(['p1', 'p2', 'tie'].includes(json.games[0]!.winnerSide), JSON.stringify(json));
    assert.ok(fake.requests.length >= 3);
    // the fake model was asked to play the battle on the local test server
    assert.match(fake.requests[0]!.json, /test server \(localhost:\d+\)/);
    t.diagnostic(`turns ${json.games[0]!.turns}, winner ${json.games[0]!.winnerSide}`);
  });

  it('play --server-port … --json with a fake model: logs in, runs a tool, prints the result', { timeout: 300_000 }, async () => {
    const name = `CliPlay${Math.floor(Math.random() * 9000) + 1000}`;
    const fake = new FakeAnthropic([
      { content: [text('Checking my battles.'), toolUse('list_battles', {})] },
      { content: [text('No battles are open – done.')] },
    ]);
    const io = capture();
    const code = await main(
      ['play', '--server-port', String(server.port), '--username', name, '--goal', 'List your battles, then stop.', '--json', '--max-steps', '5'],
      deps(io, { client: fake }),
    );
    assert.equal(code, 0, io.all());
    const err = io.stderr.join('\n');
    assert.match(err, new RegExp(`Logged in as ${name}`));
    assert.match(err, /Goal: List your battles, then stop\./);
    assert.match(err, /> list_battles/);
    assert.match(err, / {2}ok \(\d+ ms\): No battle rooms are open/);
    assert.match(err, /Claude: No battles are open – done\./);
    assert.match(err, /Result: end_turn – 2 API calls/);
    const json = JSON.parse(io.stdout.join('\n')) as { stopReason: string; steps: number; username: string; finalText: string; goal: string };
    assert.equal(json.stopReason, 'end_turn');
    assert.equal(json.steps, 2);
    assert.equal(json.username, name);
    assert.match(json.finalText, /done/);
    const first = fake.requests[0]!.json;
    assert.match(first, new RegExp(`You are logged in as \\\\"${name}\\\\"`));
    assert.match(first, /Do NOT search the ladder/);
    assert.match(first, /"model":"claude-opus-5-5"/);
  });

  it('play --challenge with a fake model that stops mid-battle: the harness finishes the battle heuristically, exit 1', { timeout: 900_000 }, async (t) => {
    const sfx = String(Math.floor(Math.random() * 9000) + 1000);
    const nameA = `CliLeft${sfx}`;
    const nameB = `CliOpp${sfx}`;
    const browser = await launchBrowser({});
    const stop = new AbortController();
    let opponent: Promise<BattleObservation> | undefined;
    try {
      const b = await ShowdownSite.open({ serverOverride: { host: 'localhost', port: server.port }, logger: silentLogger }, browser);
      await login(b, nameB);
      // the opponent: accepts the challenge from A like a human and plays with the heuristic
      opponent = (async () => {
        const before = await activeBattles(b);
        for (const deadline = Date.now() + 240_000; ; ) {
          if (stop.signal.aborted) throw new Error('stopped');
          const incoming = (await listChallenges(b)).filter((c) => c.direction === 'incoming' && toID(c.user) === toID(nameA));
          if (incoming.length) break;
          if (Date.now() > deadline) throw new Error(`no challenge from ${nameA} arrived`);
          await new Promise((r) => setTimeout(r, 500));
        }
        await acceptChallenge(b, nameA, { timeoutMs: 20_000 });
        const roomId = await waitForBattleStart(b, { timeoutMs: 60_000, ignore: before, signal: stop.signal });
        return playHeuristicBattle(b, new SiteData(b), roomId, { signal: stop.signal });
      })();
      opponent.catch(() => {});
      // "Claude": challenge, wait for the battle, make one decision, then stop (nudges or not)
      const fake = new FakeAnthropic((req, ctx) => {
        if (ctx.index === 0) return { content: [toolUse('challenge', { user: nameB, format: 'gen9randombattle' })] };
        if (ctx.index === 1) return { content: [toolUse('wait_for_battle', { timeout_seconds: 120 })] };
        if (ctx.index === 2) return { content: [toolUse('wait_for_turn', { timeout_seconds: 120 })] };
        if (ctx.index === 3) {
          const r = lastToolResults(req)[0];
          const pick = r ? pickFromText(resultText(r)) : undefined;
          if (pick) return { content: [text('One move, then I stop.'), toolUse(pick.tool, pick.input)] };
        }
        return { content: [text('I am stopping here for this test.')] };
      });
      const io = capture();
      const code = await main(
        ['play', '--server-port', String(server.port), '--username', nameA, '--challenge', nameB, '--json', '--max-steps', '20'],
        deps(io, { client: fake }),
      );
      assert.equal(code, 1, io.all());
      const err = io.stderr.join('\n');
      const room = /\[harness\] Claude stopped \(end_turn\) while (battle-gen9randombattle-\d+) was still in progress\. The harness is playing it to the end with its built-in heuristic player \(not Claude\)/.exec(err)?.[1];
      assert.ok(room, io.all());
      assert.match(err, new RegExp(`\\[harness\\] ${room} was finished by the harness's heuristic player \\(not Claude\\): (.+ won \\(you (won|lost)\\)|tie)\\.`));
      const json = JSON.parse(io.stdout.join('\n')) as { stopReason: string; harnessFinished: Array<{ roomId: string; result?: string }>; battles: Array<{ roomId: string; result?: string }> };
      assert.equal(json.stopReason, 'end_turn');
      assert.equal(json.harnessFinished.length, 1);
      assert.equal(json.harnessFinished[0]!.roomId, room);
      assert.match(json.harnessFinished[0]!.result ?? '', /won|tie/);
      assert.deepEqual(json.battles.map((x) => x.roomId), [room]);
      const final = await opponent;
      assert.ok(final.ended, 'the battle was played to its end');
      assert.equal(final.roomId, room);
      t.diagnostic(`${room}: ${json.harnessFinished[0]!.result} after ${fake.requests.length} model requests`);
    } finally {
      stop.abort();
      await opponent?.catch(() => {});
      await browser.close().catch(() => {});
    }
  });

  it('observe --server-port … --screenshot prints the page and saves a PNG', { timeout: 300_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'shoggoth-observe-'));
    try {
      const file = path.join(dir, 'page.png');
      const name = `CliObs${Math.floor(Math.random() * 9000) + 1000}`;
      const io = capture();
      const code = await main(['observe', '--server-port', String(server.port), '--username', name, '--screenshot', file], deps(io));
      assert.equal(code, 0, io.all());
      const out = io.stdout.join('\n');
      assert.match(out, new RegExp(name));
      assert.match(out, /Interactive elements/);
      assert.match(out.split('\n')[0]!, new RegExp(`on the test server localhost:${server.port}, not the official server`));
      assert.ok(existsSync(file));
      assert.equal(readFileSync(file).subarray(1, 4).toString('latin1'), 'PNG');
      // an unused port is reported clearly
      const io2 = capture();
      assert.equal(await main(['observe', '--server-port', '1'], deps(io2)), 1);
      assert.match(io2.stderr.join('\n'), /No server is listening on 127\.0\.0\.1:1/);
      // a room id with no battle behind it (a typo, or a battle that has expired) is an error, not an empty battle
      const io3 = capture();
      assert.equal(await main(['observe', '--server-port', String(server.port), '--battle', 'battle-gen9randombattle-999999'], deps(io3)), 1, io3.all());
      assert.match(io3.stderr.join('\n'), /No battle in room battle-gen9randombattle-999999|"battle-gen9randombattle-999999" does not exist/, io3.all());
      assert.deepEqual(io3.stdout, [], 'no empty battle is printed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs as a program: npx tsx src/cli.ts --help, and node dist/cli.js after npm run build', { timeout: 300_000 }, () => {
    const viaTsx = spawnSync('npx', ['tsx', 'src/cli.ts', '--help'], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
    assert.equal(viaTsx.status, 0, viaTsx.stderr);
    assert.match(viaTsx.stdout, /Usage: shoggoth <command>/);
    const viaNpm = spawnSync('npm', ['run', '--silent', 'shoggoth', '--', 'help', 'play'], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
    assert.equal(viaNpm.status, 0, viaNpm.stderr);
    assert.match(viaNpm.stdout, /Usage: shoggoth play/);
    const bad = spawnSync('npx', ['tsx', 'src/cli.ts', 'play', '--ladder', '--challenge', 'x'], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Use only one of/);

    const build = spawnSync('npm', ['run', 'build'], { cwd: ROOT, encoding: 'utf8', timeout: 240_000 });
    assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
    const dist = path.join(ROOT, 'dist', 'cli.js');
    assert.ok(readFileSync(dist, 'utf8').startsWith('#!/usr/bin/env node'), 'shebang preserved');
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    assert.equal(pkg.bin.shoggoth, 'dist/cli.js');
    const viaNode = spawnSync(process.execPath, [dist, '--help'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    assert.equal(viaNode.status, 0, viaNode.stderr);
    assert.match(viaNode.stdout, /Usage: shoggoth <command>/);
    const version = spawnSync(process.execPath, [dist, '--version'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    assert.equal(version.stdout.trim(), (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version);
  });
});
