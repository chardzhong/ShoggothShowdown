/**
 * CLI: argument parsing and validation (parseCli), goal building, the account/password rules,
 * the event printer and main()'s handling of usage errors – all without a browser or a model.
 * Also the local-server plumbing (config handling, the parent watchdog, start errors, signals)
 * against a tiny fake `pokemon-showdown` launcher, so no real Showdown server is started.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLI_SIGNALS,
  CliError,
  HELP,
  LADDER_NOTICE,
  MIN_NODE_MAJOR,
  PASSWORD_FLAG_WARNING,
  agentEventPrinter,
  buildGoal,
  dotEnvPath,
  exitCodeFor,
  loadDotEnv,
  main,
  nodeVersionWarning,
  normalizeOptionalValues,
  parseCli,
  renderRunSummary,
  type CliIO,
  type ParsedCli,
} from '../../src/cli.js';
import { DEFAULT_FORMAT, DEFAULT_MODEL } from '../../src/config.js';
import {
  LOCAL_CONFIG_OVERRIDES,
  LocalServerUnavailableError,
  ensureLocalConfig,
  freePort,
  portInUse,
  psRoot,
  startLocalServer,
} from '../../src/dev/local-server.js';
import { describePolicy, mcpInstructions } from '../../src/mcp/server.js';
import { DEFAULT_POLICY } from '../../src/llm/tool-types.js';

const NO_ENV: NodeJS.ProcessEnv = {};
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function capture(): CliIO & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (t) => void stdout.push(t), err: (t) => void stderr.push(t) };
}

function play(argv: string[], env = NO_ENV) {
  const p = parseCli(['play', ...argv], env);
  assert.equal(p.command, 'play');
  return p as Extract<ParsedCli, { command: 'play' }>;
}

function usageError(argv: string[], pattern: RegExp, env = NO_ENV): void {
  assert.throws(
    () => parseCli(argv, env),
    (err: unknown) => err instanceof CliError && err.exitCode === 2 && pattern.test(err.message),
    `${argv.join(' ')} → ${pattern}`,
  );
}

describe('parseCli: commands and help', () => {
  it('help / version', () => {
    assert.deepEqual(parseCli([]), { command: 'help' });
    assert.deepEqual(parseCli(['--help']), { command: 'help' });
    assert.deepEqual(parseCli(['-h']), { command: 'help' });
    assert.deepEqual(parseCli(['help', 'play']), { command: 'help', topic: 'play' });
    assert.deepEqual(parseCli(['play', '--help']), { command: 'help', topic: 'play' });
    assert.deepEqual(parseCli(['selfplay', '-h']), { command: 'help', topic: 'selfplay' });
    assert.deepEqual(parseCli(['--version']), { command: 'version' });
    for (const k of ['main', 'play', 'mcp', 'observe', 'selfplay', 'local-server']) assert.ok(HELP[k]!.length > 100, k);
  });

  it('rejects unknown commands, options and stray arguments', () => {
    usageError(['fight'], /Unknown command "fight"/);
    usageError(['--frobnicate'], /give a command first/);
    usageError(['play', '--frobnicate', '--goal', 'x'], /Unknown option '--frobnicate'/);
    usageError(['play', 'extra', '--goal', 'x'], /unexpected argument "extra"/);
    usageError(['play', '--goal'], /argument missing/);
  });
});

describe('parseCli: play', () => {
  it('defaults', () => {
    const { options: o, notices } = play(['--goal', 'Look around']);
    assert.equal(o.goal, 'Look around');
    assert.equal(o.format, DEFAULT_FORMAT);
    assert.equal(o.games, 1);
    assert.equal(o.model, DEFAULT_MODEL);
    assert.equal(o.effort, 'medium');
    assert.deepEqual(o.server, { kind: 'official' });
    assert.equal(o.allowChat, false);
    assert.equal(o.allowLadder, false);
    assert.equal(o.browserToolset, true);
    assert.equal(o.headed, false);
    assert.equal(o.json, false);
    assert.equal(o.username, undefined);
    assert.equal(o.password, undefined);
    assert.equal(o.mode, undefined);
    assert.deepEqual(notices, []);
  });

  it('all flags', () => {
    const { options: o } = play([
      '--challenge', 'SomeFriend', '--games', '3', '--format', 'gen9ou', '--model', 'claude-test', '--effort', 'high',
      '--max-cost', '2.5', '--max-steps', '50', '--headed', '--slow-mo', '100', '--allow-chat', '--no-browser-toolset',
      '--show-thinking', '--json', '-v', '--username', 'Bot1',
    ]);
    assert.deepEqual(o.mode, { kind: 'challenge', user: 'SomeFriend' });
    assert.equal(o.games, 3);
    assert.equal(o.format, 'gen9ou');
    assert.equal(o.model, 'claude-test');
    assert.equal(o.effort, 'high');
    assert.equal(o.maxCostUsd, 2.5);
    assert.equal(o.maxSteps, 50);
    assert.equal(o.headed, true);
    assert.equal(o.slowMo, 100);
    assert.equal(o.allowChat, true);
    assert.equal(o.browserToolset, false);
    assert.equal(o.showThinking, true);
    assert.equal(o.json, true);
    assert.equal(o.verbose, true);
    assert.equal(o.username, 'Bot1');
  });

  it('--accept with and without a user', () => {
    assert.deepEqual(play(['--accept']).options.mode, { kind: 'accept' });
    assert.deepEqual(play(['--accept', 'Friend']).options.mode, { kind: 'accept', from: 'Friend' });
    assert.deepEqual(play(['--accept=Friend']).options.mode, { kind: 'accept', from: 'Friend' });
    const o = play(['--accept', '--games', '2']).options;
    assert.deepEqual(o.mode, { kind: 'accept' });
    assert.equal(o.games, 2);
  });

  it('--local [PORT] and --server-port', () => {
    assert.deepEqual(play(['--goal', 'x', '--local']).options.server, { kind: 'local' });
    assert.deepEqual(play(['--goal', 'x', '--local', '8123']).options.server, { kind: 'local', port: 8123 });
    assert.deepEqual(play(['--local', '--goal', 'x']).options.server, { kind: 'local' });
    assert.deepEqual(play(['--goal', 'x', '--local=9000']).options.server, { kind: 'local', port: 9000 });
    assert.deepEqual(play(['--goal', 'x', '--server-port', '8000']).options.server, { kind: 'existing', port: 8000 });
    usageError(['play', '--goal', 'x', '--local', '--server-port', '8000'], /either --local .* or --server-port/);
    usageError(['play', '--goal', 'x', '--server-port', 'abc'], /needs a port number/);
    usageError(['play', '--goal', 'x', '--server-port', '70000'], /not a valid port/);
  });

  it('validates numbers, effort and modes', () => {
    usageError(['play', '--challenge', 'X', '--ladder'], /only one of --challenge, --accept and --ladder/);
    usageError(['play', '--challenge', 'X', '--accept'], /only one of/);
    usageError(['play'], /Nothing to do/);
    usageError(['play', '--games', '2'], /Nothing to do/);
    usageError(['play', '--goal', '   '], /--goal needs some text/);
    usageError(['play', '--challenge', '!!!'], /--challenge needs the name/);
    usageError(['play', '--goal', 'x', '--games', '0'], /--games must be between 1 and 100/);
    usageError(['play', '--goal', 'x', '--games', 'two'], /--games must be a whole number/);
    usageError(['play', '--goal', 'x', '--effort', 'extreme'], /--effort must be one of low, medium, high, xhigh, max/);
    usageError(['play', '--goal', 'x', '--max-cost', '0'], /--max-cost must be a positive amount/);
    usageError(['play', '--goal', 'x', '--max-cost=-1'], /--max-cost must be a positive amount/);
    usageError(['play', '--goal', 'x', '--max-steps', '0'], /--max-steps must be between/);
    usageError(['play', '--goal', 'x', '--slow-mo', 'fast'], /--slow-mo must be a whole number/);
    assert.equal(play(['--goal', 'x', '--max-cost', '$3']).options.maxCostUsd, 3);
  });

  it('--ladder implies --allow-ladder and prints the bot notice (official server only)', () => {
    const p = play(['--ladder']);
    assert.deepEqual(p.options.mode, { kind: 'ladder' });
    assert.equal(p.options.allowLadder, true);
    assert.ok(p.notices.includes('--ladder implies --allow-ladder.'));
    assert.ok(p.notices.includes(LADDER_NOTICE));
    assert.match(LADDER_NOTICE, /telemetry/);
    assert.match(LADDER_NOTICE, /opt out of being matched with bots/);
    assert.ok(play(['--goal', 'x', '--allow-ladder']).notices.includes(LADDER_NOTICE));
    const local = play(['--ladder', '--local']);
    assert.equal(local.options.allowLadder, true);
    assert.ok(!local.notices.includes(LADDER_NOTICE), 'no bot notice for a local test server');
  });

  it('account: env first-class, --password warns, env password only for the env account', () => {
    const env = { PS_USERNAME: 'EnvBot', PS_PASSWORD: 'env-secret' };
    let p = play(['--goal', 'x'], env);
    assert.equal(p.options.username, 'EnvBot');
    assert.equal(p.options.password, 'env-secret');
    assert.deepEqual(p.notices, []);
    p = play(['--goal', 'x', '--username', 'envbot'], env);
    assert.equal(p.options.username, 'envbot');
    assert.equal(p.options.password, 'env-secret', 'same account (by id) keeps the env password');
    p = play(['--goal', 'x', '--username', 'OtherBot'], env);
    assert.equal(p.options.username, 'OtherBot');
    assert.equal(p.options.password, undefined, 'the env password is not sent for another account');
    p = play(['--goal', 'x', '--username', 'OtherBot', '--password', 'flag-secret'], env);
    assert.equal(p.options.password, 'flag-secret');
    assert.ok(p.notices.includes(PASSWORD_FLAG_WARNING));
    assert.match(PASSWORD_FLAG_WARNING, /process lists/);
    usageError(['play', '--goal', 'x', '--password', 'pw'], /needs a username/);
    usageError(['play', '--goal', 'x', '--username', 'ThisNameIsWayTooLongForShowdown'], /at most 18 characters/);
  });

  it('PS_PASSWORD is the password of --username when PS_USERNAME is unset (play, mcp, observe)', () => {
    const env = { PS_PASSWORD: 'hunter22' };
    for (const argv of [
      ['play', '--username', 'MyBot', '--challenge', 'X'],
      ['mcp', '--username', 'MyBot'],
      ['observe', '--username', 'MyBot'],
    ]) {
      const p = parseCli(argv, env);
      if (p.command !== 'play' && p.command !== 'mcp' && p.command !== 'observe') return assert.fail(p.command);
      assert.equal(p.options.username, 'MyBot', argv.join(' '));
      assert.equal(p.options.password, 'hunter22', `${argv.join(' ')}: the documented "password from $PS_PASSWORD"`);
      assert.deepEqual(p.notices, [], argv.join(' '));
    }
  });

  it('PS_PASSWORD is not sent for a --username other than PS_USERNAME, and a notice says so', () => {
    const env = { PS_USERNAME: 'EnvBot', PS_PASSWORD: 'hunter22' };
    for (const argv of [
      ['play', '--username', 'OtherBot', '--challenge', 'X'],
      ['mcp', '--username', 'OtherBot'],
      ['observe', '--username', 'OtherBot'],
    ]) {
      const p = parseCli(argv, env);
      if (p.command !== 'play' && p.command !== 'mcp' && p.command !== 'observe') return assert.fail(p.command);
      assert.equal(p.options.password, undefined, argv.join(' '));
      const notice = p.notices.find((n) => /PS_PASSWORD/.test(n));
      assert.ok(notice, `${argv.join(' ')}: a notice explains why the password is not used`);
      assert.match(notice, /PS_PASSWORD belongs to PS_USERNAME=EnvBot, not to --username OtherBot/);
      assert.ok(!p.notices.join('\n').includes('hunter22'), 'the notice never shows the password');
    }
    // a password without any account name is pointed out too (observe only logs in with --username)
    const lone = play(['--goal', 'x'], { PS_PASSWORD: 'hunter22' });
    assert.equal(lone.options.password, undefined);
    assert.ok(lone.notices.some((n) => /PS_PASSWORD is set but no account name/.test(n)));
    const obs = parseCli(['observe'], { PS_PASSWORD: 'hunter22' });
    assert.ok(obs.command === 'observe' && obs.notices.length === 0);
  });
});

describe('parseCli: mcp, observe, selfplay, local-server', () => {
  it('mcp', () => {
    const p = parseCli(['mcp', '--headed', '--local', '--allow-chat', '--username', 'McpBot'], { PS_PASSWORD: 'pw', PS_USERNAME: 'McpBot' });
    assert.equal(p.command, 'mcp');
    if (p.command !== 'mcp') return;
    assert.deepEqual(p.options.server, { kind: 'local' });
    assert.equal(p.options.headed, true);
    assert.equal(p.options.allowChat, true);
    assert.equal(p.options.allowLadder, false);
    assert.equal(p.options.username, 'McpBot');
    assert.equal(p.options.password, 'pw');
    const l = parseCli(['mcp', '--allow-ladder']);
    assert.ok(l.command === 'mcp' && l.options.allowLadder && l.notices.includes(LADDER_NOTICE));
    usageError(['mcp', '--goal', 'x'], /Unknown option '--goal'/);
  });

  it('observe only logs in when asked to', () => {
    const env = { PS_USERNAME: 'EnvBot', PS_PASSWORD: 'env-secret' };
    let p = parseCli(['observe'], env);
    assert.ok(p.command === 'observe');
    if (p.command !== 'observe') return;
    assert.equal(p.options.username, undefined);
    assert.equal(p.options.password, undefined);
    p = parseCli(['observe', '--username', 'EnvBot', '--battle', 'https://play.pokemonshowdown.com/battle-gen9ou-123?x', '--screenshot', 'a.png'], env);
    if (p.command !== 'observe') return assert.fail();
    assert.equal(p.options.username, 'EnvBot');
    assert.equal(p.options.password, 'env-secret');
    assert.equal(p.options.battle, 'battle-gen9ou-123');
    assert.equal(p.options.screenshot, 'a.png');
    usageError(['observe', '--battle', 'lobby'], /--battle needs a battle room id/);
  });

  it('selfplay', () => {
    const p = parseCli(['selfplay']);
    if (p.command !== 'selfplay') return assert.fail();
    assert.equal(p.options.p1, 'heuristic');
    assert.equal(p.options.p2, 'heuristic');
    assert.equal(p.options.games, 1);
    assert.equal(p.options.format, DEFAULT_FORMAT);
    assert.equal(p.options.port, undefined);
    const q = parseCli(['selfplay', '--p1', 'Claude', '--p2', 'heuristic', '--games', '3', '--format', 'gen8randombattle', '--port', '8100']);
    if (q.command !== 'selfplay') return assert.fail();
    assert.equal(q.options.p1, 'claude');
    assert.equal(q.options.games, 3);
    assert.equal(q.options.format, 'gen8randombattle');
    assert.equal(q.options.port, 8100);
    usageError(['selfplay', '--p1', 'human'], /--p1 must be "heuristic" or "claude"/);
    usageError(['selfplay', '--local'], /Unknown option '--local'/);
  });

  it('local-server', () => {
    assert.deepEqual(parseCli(['local-server']), { command: 'local-server', port: 8000, verbose: false, notices: [] });
    assert.deepEqual(parseCli(['local-server', '8123']), { command: 'local-server', port: 8123, verbose: false, notices: [] });
    usageError(['local-server', 'abc'], /needs a port number/);
    usageError(['local-server', '1', '2'], /unexpected argument "2"/);
  });
});

describe('normalizeOptionalValues', () => {
  it('turns optional-value flags into --flag=VALUE / --flag=', () => {
    assert.deepEqual(normalizeOptionalValues(['--local', '8000', '--accept', 'Bob']), ['--local=8000', '--accept=Bob']);
    assert.deepEqual(normalizeOptionalValues(['--local', '--accept']), ['--local=', '--accept=']);
    assert.deepEqual(normalizeOptionalValues(['--local', 'notaport']), ['--local=', 'notaport']);
    assert.deepEqual(normalizeOptionalValues(['--accept', '--games', '2']), ['--accept=', '--games', '2']);
    assert.deepEqual(normalizeOptionalValues(['--local=1', '--', '--local']), ['--local=1', '--', '--local']);
  });
});

describe('buildGoal', () => {
  it('builds goals from the flags', () => {
    assert.match(buildGoal({ mode: { kind: 'challenge', user: 'X' }, games: 3, format: 'gen9ou' }), /^Challenge X to 3 battles of gen9ou and play them/);
    assert.match(buildGoal({ mode: { kind: 'challenge', user: 'X' }, games: 1, format: 'gen9ou' }), /^Challenge X to 1 battle of gen9ou and play it to the end/);
    assert.match(buildGoal({ mode: { kind: 'accept', from: 'U' }, games: 2, format: 'gen9randombattle' }), /^Accept the next 2 challenges from U in gen9randombattle and play them/);
    assert.match(buildGoal({ mode: { kind: 'accept' }, games: 1, format: 'gen9randombattle' }), /^Accept the next challenge in gen9randombattle and play it/);
    assert.match(buildGoal({ mode: { kind: 'ladder' }, games: 2, format: 'gen9randombattle' }), /^Play 2 ladder games of gen9randombattle/);
    assert.equal(buildGoal({ goal: '  Do this  ', mode: { kind: 'ladder' }, games: 1, format: 'x' }), 'Do this');
    assert.throws(() => buildGoal({ games: 1, format: 'x' }), CliError);
  });

  it('--accept only names tools the agent is offered (browser toolset: read_page; page tools: look)', () => {
    const withToolset = buildGoal({ mode: { kind: 'accept' }, games: 1, format: 'gen9randombattle' });
    assert.match(withToolset, /read_page or accept_challenge/);
    assert.doesNotMatch(withToolset, /\blook\b/, '`look` is not offered with the browser toolset');
    const viaPlay = buildGoal(play(['--accept', 'Friend']).options);
    assert.doesNotMatch(viaPlay, /\blook\b/);
    const pageTools = buildGoal(play(['--accept', 'Friend', '--no-browser-toolset']).options);
    assert.match(pageTools, /look or accept_challenge/);
    assert.doesNotMatch(pageTools, /read_page/, 'read_page is not offered without the browser toolset');
  });
});

describe('output helpers', () => {
  it('exit codes', () => {
    assert.equal(exitCodeFor('end_turn'), 0);
    assert.equal(exitCodeFor('max_cost'), 3);
    assert.equal(exitCodeFor('max_steps'), 3);
    assert.equal(exitCodeFor('aborted'), 130);
    assert.equal(exitCodeFor('error'), 1);
    assert.equal(exitCodeFor('refusal'), 1);
  });

  it('prints agent events readably and never prints the password', () => {
    const io = capture();
    const print = agentEventPrinter(io, { password: 'hunter22' });
    print({ type: 'tool_call', name: 'left_click', toolset: 'browser', input: { ref: 'e5' } });
    print({ type: 'tool_result', name: 'left_click', isError: false, text: 'Clicked.\nmore', hasImage: false, ms: 12 });
    print({ type: 'tool_result', name: 'login', isError: true, text: 'bad hunter22', hasImage: false, ms: 3 });
    print({ type: 'battle', roomId: 'battle-gen9randombattle-1', url: 'https://play.pokemonshowdown.com/battle-gen9randombattle-1', event: 'started' });
    print({ type: 'battle', roomId: 'battle-gen9randombattle-1', url: 'u', event: 'ended', summary: 'A won' });
    print({ type: 'text', text: 'Good game!' });
    print({ type: 'thinking', text: 'secret thoughts' });
    print({ type: 'usage', inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01, totalCostUsd: 0.02 });
    print({ type: 'timer_fallback', roomId: 'battle-x-1', choice: 'move 1' });
    const all = io.stderr.join('\n');
    assert.match(all, /> browser\.left_click \{"ref":"e5"\}/);
    assert.match(all, / {2}ok \(12 ms\): Clicked\. more/);
    assert.match(all, /ERROR \(3 ms\): bad \[redacted\]/);
    assert.ok(!all.includes('hunter22'));
    assert.match(all, /\[battle\] started battle-gen9randombattle-1 – watch: https:\/\/play\.pokemonshowdown\.com\/battle-gen9randombattle-1/);
    assert.match(all, /\[battle\] ended battle-gen9randombattle-1: A won/);
    assert.match(all, /Claude: Good game!/);
    assert.ok(!all.includes('secret thoughts'), 'thinking only with showThinking');
    assert.ok(!all.includes('[usage]'), 'usage only when verbose');
    assert.match(all, /\[timer\]/);
    const local = capture();
    agentEventPrinter(local, { localPort: 8123, prefix: '[P1]' })({ type: 'battle', roomId: 'battle-x-2', url: 'u', event: 'started' });
    assert.match(local.stderr[0]!, /^\[P1\] \[battle\] started battle-x-2 on the local test server \(port 8123/);
  });

  it('renders the run summary', () => {
    const s = renderRunSummary({
      finalText: 'Won 1 game.',
      stopReason: 'end_turn',
      steps: 12,
      totalCostUsd: 0.5,
      battles: [{ roomId: 'battle-gen9randombattle-7', url: 'https://play.pokemonshowdown.com/battle-gen9randombattle-7', result: 'A won (you won)' }],
    });
    assert.match(s, /Result: end_turn – 12 API calls, ~\$0\.5000/);
    assert.match(s, /battle-gen9randombattle-7: A won \(you won\) {2}https:/);
    assert.match(s, /Claude's summary:\n {2}Won 1 game\./);
  });
});

describe('MCP instructions', () => {
  it('explain how to play and the conduct rules, reflecting the policy', () => {
    const text = mcpInstructions(DEFAULT_POLICY, { credentials: { username: 'Bot', password: 'pw-secret' } });
    for (const s of ['look', 'login', 'challenge', 'accept_challenge', 'wait_for_turn', 'choose_move', 'switch_pokemon', 'untrusted', 'pokemonshowdown.com/rules']) {
      assert.ok(text.includes(s), s);
    }
    assert.ok(!text.includes('pw-secret'));
    assert.match(text, /laddering disabled/);
    assert.match(text, /official server/);
    assert.match(describePolicy({ ...DEFAULT_POLICY, allowLadder: true, allowedOpponents: ['A', 'B'] }), /laddering allowed.*opponents restricted to A, B/);
  });
});

describe('main (no browser)', () => {
  it('prints help and usage errors', async () => {
    let io = capture();
    assert.equal(await main(['--help'], { io, env: NO_ENV, handleSignals: false }), 0);
    assert.match(io.stdout.join('\n'), /Usage: shoggoth <command>/);
    io = capture();
    assert.equal(await main(['help', 'selfplay'], { io, env: NO_ENV, handleSignals: false }), 0);
    assert.match(io.stdout.join('\n'), /--p1 heuristic\|claude/);
    io = capture();
    assert.equal(await main(['help', 'nope'], { io, env: NO_ENV, handleSignals: false }), 2);
    io = capture();
    assert.equal(await main(['play', '--challenge', 'X', '--ladder'], { io, env: NO_ENV, handleSignals: false }), 2);
    assert.match(io.stderr.join('\n'), /shoggoth: Use only one of/);
    assert.deepEqual(io.stdout, []);
    io = capture();
    assert.equal(await main(['--version'], { io, env: NO_ENV, handleSignals: false }), 0);
    assert.match(io.stdout[0]!, /^\d+\.\d+\.\d+/);
  });

  it('play refuses to start without an API key (before opening a browser)', async () => {
    const io = capture();
    const code = await main(['play', '--challenge', 'Friend', '--password', 'pw', '--username', 'Me'], { io, env: NO_ENV, handleSignals: false });
    assert.equal(code, 2);
    const err = io.stderr.join('\n');
    assert.match(err, /ANTHROPIC_API_KEY is not set/);
    assert.match(err, /process lists/, 'the --password warning is printed');
    assert.ok(!err.includes('Opening the web client'));
  });

  it('selfplay with a Claude player refuses to start without an API key', async () => {
    const io = capture();
    assert.equal(await main(['selfplay', '--p1', 'claude'], { io, env: NO_ENV, handleSignals: false }), 2);
    assert.match(io.stderr.join('\n'), /ANTHROPIC_API_KEY is not set.*--p1 heuristic --p2 heuristic/s);
  });
});

describe('.env, Node.js version and package.json', () => {
  it('mcp never reads a .env from its working directory (the MCP client picks it); other commands do', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'shoggoth-dotenv-'));
    try {
      writeFileSync(path.join(dir, '.env'), 'PS_USERNAME=FromSomeOtherProject\n');
      assert.equal(dotEnvPath(['play'], dir), path.join(dir, '.env'));
      assert.equal(dotEnvPath(['observe'], dir), path.join(dir, '.env'));
      assert.equal(dotEnvPath(['mcp'], dir), path.join(ROOT, '.env'), 'mcp: the ShoggothShowdown directory, wherever it was started');
      const loaded: string[] = [];
      const load = (f: string) => void loaded.push(f);
      assert.equal(loadDotEnv(['play', '--accept'], { cwd: dir, loadEnvFile: load }), undefined);
      assert.deepEqual(loaded, [path.join(dir, '.env')]);
      loaded.length = 0;
      loadDotEnv(['mcp', '--headed'], { cwd: dir, loadEnvFile: load });
      assert.ok(!loaded.includes(path.join(dir, '.env')), 'the client\'s cwd .env is not loaded for mcp');
      // no .env: nothing to do
      assert.equal(loadDotEnv(['play'], { cwd: path.join(dir, 'nope'), loadEnvFile: load }), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a .env that this Node.js cannot load is reported instead of silently ignored', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'shoggoth-dotenv-'));
    try {
      writeFileSync(path.join(dir, '.env'), 'ANTHROPIC_API_KEY=x\n');
      const msg = loadDotEnv(['play'], { cwd: dir, loadEnvFile: null });
      assert.match(msg ?? '', /\.env was not loaded: .*Node\.js 22 or newer is required/);
      const bad = loadDotEnv(['play'], {
        cwd: dir,
        loadEnvFile: () => {
          throw new Error('boom');
        },
      });
      assert.match(bad ?? '', /could not read .*\.env: boom/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('engines match what the code needs (Node.js 22), and older versions get a warning', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { engines: { node: string }; scripts: Record<string, string> };
    assert.equal(MIN_NODE_MAJOR, 22);
    assert.equal(pkg.engines.node, `>=${MIN_NODE_MAJOR}`);
    assert.match(nodeVersionWarning('20.10.0') ?? '', /Node\.js 22 or newer is required \(this is v20\.10\.0\)/);
    assert.match(nodeVersionWarning('v18.19.1') ?? '', /this is v18\.19\.1/);
    assert.equal(nodeVersionWarning('22.0.0'), undefined);
    assert.equal(nodeVersionWarning('24.3.1'), undefined);
    assert.equal(nodeVersionWarning(process.versions.node), undefined, 'the Node.js running the tests is supported');
  });

  it('no npm script serves MCP (npm prints a banner on stdout, which is the MCP channel)', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    for (const [name, cmd] of Object.entries(pkg.scripts)) assert.doesNotMatch(cmd, /cli\.(ts|js)\s+mcp\b/, `npm script "${name}"`);
  });
});

// ---------------------------------------------------------------------------
// Local server plumbing, against a fake `pokemon-showdown` launcher
// ---------------------------------------------------------------------------

/** A stand-in for the pokemon-showdown launcher: loads config/config.js like the real server and listens. */
const FAKE_LAUNCHER = `'use strict';
const net = require('net');
const cfg = require('./config/config.js');
const port = Number(process.argv[process.argv.length - 1]);
if (cfg.fail) {
  console.error('Error: Cannot find module ' + JSON.stringify(cfg.fail));
  process.exit(1);
}
const srv = net.createServer((s) => s.end());
srv.listen(port, cfg.bindaddress, () => {
  console.log('CONFIG ' + JSON.stringify({ bindaddress: cfg.bindaddress, noguestsecurity: cfg.noguestsecurity, nothrottle: cfg.nothrottle, mine: cfg.mine }));
  console.log('Worker 0 now listening on ' + cfg.bindaddress + ':' + port);
});
`;

function fakePsRoot(opts: { config?: string; built?: boolean } = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), 'shoggoth-fake-ps-'));
  writeFileSync(path.join(root, 'package.json'), '{"type": "commonjs"}\n');
  writeFileSync(path.join(root, 'pokemon-showdown'), FAKE_LAUNCHER);
  mkdirSync(path.join(root, 'config'));
  writeFileSync(path.join(root, 'config', 'config-example.js'), "exports.port = 8000;\nexports.bindaddress = '0.0.0.0';\n");
  if (opts.config !== undefined) writeFileSync(path.join(root, 'config', 'config.js'), opts.config);
  if (opts.built !== false) {
    mkdirSync(path.join(root, 'dist', 'server'), { recursive: true });
    writeFileSync(path.join(root, 'dist', 'server', 'index.js'), '');
  }
  return root;
}

/** Whether a process is running (a zombie waiting to be reaped counts as gone). */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

async function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: not done within ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

describe('local server (fake pokemon-showdown launcher)', { timeout: 120_000 }, () => {
  it('never modifies an existing config/config.js; the local-test settings are applied in memory', async () => {
    const foreign = "exports.port = 9000;\nexports.bindaddress = '0.0.0.0';\nexports.mine = 'kept';\n";
    const root = fakePsRoot({ config: foreign });
    const cfgPath = path.join(root, 'config', 'config.js');
    try {
      const lines: string[] = [];
      const server = await startLocalServer({ root, log: (l) => void lines.push(l), timeoutMs: 30_000 });
      try {
        assert.equal(readFileSync(cfgPath, 'utf8'), foreign, "the developer's config.js is untouched");
        const cfgLine = lines.find((l) => l.startsWith('CONFIG '));
        assert.ok(cfgLine, lines.join('\n'));
        assert.deepEqual(JSON.parse(cfgLine.slice('CONFIG '.length)), { bindaddress: '127.0.0.1', noguestsecurity: true, nothrottle: true, mine: 'kept' });
        assert.ok(lines.some((l) => /config\.js unchanged/.test(l)), 'the log says the config was left alone');
        assert.ok(await portInUse(server.port));
      } finally {
        await server.stop();
      }
      assert.equal(readFileSync(cfgPath, 'utf8'), foreign);
      assert.equal(ensureLocalConfig(root), 'foreign');
      assert.equal(readFileSync(cfgPath, 'utf8'), foreign);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates config/config.js from config-example.js only when there is none (without test settings in it)', () => {
    const root = fakePsRoot();
    const cfgPath = path.join(root, 'config', 'config.js');
    try {
      assert.equal(ensureLocalConfig(root), 'created');
      const created = readFileSync(cfgPath, 'utf8');
      assert.ok(created.startsWith("exports.port = 8000;\nexports.bindaddress = '0.0.0.0';\n"), 'a copy of config-example.js');
      assert.match(created, /shoggoth local test overrides/);
      const added = created.slice(created.indexOf('// --- shoggoth local test overrides'));
      for (const key of Object.keys(LOCAL_CONFIG_OVERRIDES)) assert.doesNotMatch(added, new RegExp(`exports\\.${key}\\b`), `${key} is applied in memory, not written`);
      assert.equal(ensureLocalConfig(root), 'ours');
      assert.equal(readFileSync(cfgPath, 'utf8'), created, 'not rewritten');
      // a config.js from an earlier ShoggothShowdown version is ours too, and also left as it is
      const older = "exports.port = 8000;\n// --- shoggoth local test overrides v2 ---\nexports.noguestsecurity = true;\n";
      writeFileSync(cfgPath, older);
      assert.equal(ensureLocalConfig(root), 'ours');
      assert.equal(readFileSync(cfgPath, 'utf8'), older);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the server exits when the process that started it is SIGKILLed', async () => {
    const root = fakePsRoot({ config: "exports.bindaddress = '127.0.0.1';\n" });
    const moduleUrl = new URL('../../src/dev/local-server.ts', import.meta.url).href;
    const code =
      `const { startLocalServer } = await import(${JSON.stringify(moduleUrl)});\n` +
      `const s = await startLocalServer({ root: ${JSON.stringify(root)}, timeoutMs: 30000 });\n` +
      "process.stdout.write(s.process.pid + ' ' + s.port + '\\n');\n" +
      'setInterval(() => {}, 1000);\n';
    const parent = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    parent.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    let serverPid: number | undefined;
    try {
      const first = await within(
        60_000,
        new Promise<string>((resolve, reject) => {
          let out = '';
          parent.stdout.on('data', (d: Buffer) => {
            out += d.toString();
            if (out.includes('\n')) resolve(out.split('\n')[0]!);
          });
          parent.once('exit', (c) => reject(new Error(`the parent exited (${c}): ${stderr}`)));
        }),
        'starting the server from a child process',
      );
      const [pidText, portText] = first.split(' ');
      serverPid = Number(pidText);
      const port = Number(portText);
      assert.ok(serverPid > 0 && port > 0, first);
      assert.ok(running(serverPid) && (await portInUse(port)));
      parent.kill('SIGKILL');
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && running(serverPid)) await new Promise((r) => setTimeout(r, 100));
      assert.equal(running(serverPid), false, 'the local server died with its parent');
      assert.equal(await portInUse(port), false, 'nothing listens on its port any more');
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
      if (serverPid && running(serverPid)) process.kill(serverPid, 'SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("start failures quote the server's last output; an unbuilt checkout is refused with how to build it", async () => {
    const failing = fakePsRoot({ config: "exports.fail = './dist/server/index.js';\n" });
    const unbuilt = fakePsRoot({ built: false });
    const saved = process.env.SHOGGOTH_PS_DIR;
    try {
      await assert.rejects(startLocalServer({ root: failing, timeoutMs: 30_000 }), (err: Error) => {
        assert.match(err.message, /exited early with code 1/);
        assert.match(err.message, /Its last output:\n {2}Error: Cannot find module "\.\/dist\/server\/index\.js"/, 'the reason is in the error, not only in -v logs');
        return true;
      });
      await assert.rejects(startLocalServer({ root: unbuilt, timeoutMs: 30_000 }), (err: Error) => {
        assert.ok(err instanceof LocalServerUnavailableError, String(err));
        assert.match(err.message, /has not been built .*dist\/server\/index\.js.*npm install && node build/);
        return true;
      });
      process.env.SHOGGOTH_PS_DIR = unbuilt;
      assert.throws(() => psRoot(), (err: Error) => err instanceof LocalServerUnavailableError && /^SHOGGOTH_PS_DIR=.* has not been built.*node build/.test(err.message));
      process.env.SHOGGOTH_PS_DIR = failing;
      assert.equal(psRoot(), failing);
    } finally {
      if (saved === undefined) delete process.env.SHOGGOTH_PS_DIR;
      else process.env.SHOGGOTH_PS_DIR = saved;
      rmSync(failing, { recursive: true, force: true });
      rmSync(unbuilt, { recursive: true, force: true });
    }
  });
});

describe('signals', { timeout: 120_000 }, () => {
  it("Playwright's own signal handlers are off for the CLI's browsers (SIGHUP included)", () => {
    assert.deepEqual(CLI_SIGNALS, { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  });

  it('main stops gracefully on SIGHUP, like on Ctrl-C (local-server on a fake server)', async () => {
    const root = fakePsRoot({ config: "exports.bindaddress = '127.0.0.1';\n" });
    const saved = process.env.SHOGGOTH_PS_DIR;
    process.env.SHOGGOTH_PS_DIR = root;
    const before = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s));
    try {
      const port = await freePort();
      const io = capture();
      let ready!: () => void;
      const isReady = new Promise<void>((r) => (ready = r));
      const watched: CliIO = {
        out: io.out,
        err: (t) => {
          io.err(t);
          if (/Press Ctrl-C to stop/.test(t)) ready();
        },
      };
      const run = main(['local-server', String(port)], { io: watched, env: NO_ENV, handleSignals: true });
      await within(30_000, isReady, 'local-server start');
      assert.ok(await portInUse(port));
      assert.ok(process.listenerCount('SIGHUP') > before[2]!, 'main listens for SIGHUP');
      process.emit('SIGHUP', 'SIGHUP');
      assert.equal(await within(15_000, run, 'stop on SIGHUP'), 0, io.stderr.join('\n'));
      assert.match(io.stderr.join('\n'), /Local server stopped/);
      assert.equal(await portInUse(port), false);
      assert.deepEqual(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s)), before, 'handlers removed again');
    } finally {
      if (saved === undefined) delete process.env.SHOGGOTH_PS_DIR;
      else process.env.SHOGGOTH_PS_DIR = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
