/**
 * MCP server end-to-end on a LOCAL Showdown server (never the official one):
 *  1. An MCP Client talks to createMcpServer() over an in-memory transport. The browser opens
 *     lazily on the first tool call; the client logs in (configured account, password never
 *     shown), is refused a ladder search, gets a screenshot as image content, challenges an
 *     opponent tab (which accepts and plays with the heuristic), plays a few turns from the tool
 *     text alone, forfeits, leaves, and reopens the site with open_site.
 *  2. The real stdio entry point (`src/cli.ts mcp --server-port …`) spawned as a child process:
 *     stdout carries only JSON-RPC, tools are listed, `look` opens the browser, and closing stdin
 *     shuts the server (and its browser) down by itself.
 *  3. Shutdown and environment details that need no Showdown server: closing the server while the
 *     browser is still opening does not wait for the page, the stdio server runs without Playwright's
 *     signal handlers, SIGHUP shuts it down gracefully, and it ignores a .env in its working directory.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SiteData } from '../../src/data/site-data.js';
import { playHeuristicBattle } from '../../src/llm/heuristic.js';
import { createTools } from '../../src/llm/tools.js';
import { NO_BROWSER_SIGNALS, createMcpServer, toCallToolResult } from '../../src/mcp/server.js';
import { acceptChallenge, waitForBattleStart } from '../../src/site/lobby.js';
import { silentLogger } from '../../src/util/logger.js';
import type { BattleObservation } from '../../src/types.js';
import { openLocalPlayer } from '../helpers/battle-pair.js';
import { quickLogin, startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface CallOutput {
  text: string;
  isError: boolean;
  images: Array<{ data: string; mimeType: string }>;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<CallOutput> {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
  const content = (r.content ?? []) as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  return {
    text: content
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n'),
    isError: r.isError === true,
    images: content.filter((c) => c.type === 'image').map((c) => ({ data: c.data ?? '', mimeType: c.mimeType ?? '' })),
  };
}

function assertOk(r: CallOutput, what: string): void {
  assert.equal(r.isError, false, `${what} failed: ${r.text}`);
}

/** Lines of a numbered section of the rendered battle ("  Moves (…):" → following "    N. …" lines). */
function sectionLines(text: string, header: RegExp): string[] {
  const lines = text.split('\n');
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

/** Pick an option from wait_for_turn's text alone (like an LLM reading it). */
function pickFromText(text: string): { tool: string; input: Record<string, unknown> } | undefined {
  const m = /Your decision \(turn \d+, (move|switch|team-preview)\)/.exec(text);
  if (!m) return undefined;
  if (m[1] === 'team-preview') return { tool: 'team_preview', input: { lead: 1 } };
  const switches = sectionLines(text, /Switch to \(switch_pokemon/)
    .filter((l) => !/\((active|fainted|unavailable)/.test(l))
    .map((l) => Number(/^ {4}(\d+)\./.exec(l)![1]));
  if (m[1] === 'switch') return switches.length ? { tool: 'switch_pokemon', input: { pokemon: switches[0] } } : undefined;
  const moves = sectionLines(text, /Moves \(choose_move/)
    .filter((l) => !/\(DISABLED\)/.test(l))
    .map((l) => Number(/^ {4}(\d+)\./.exec(l)![1]));
  if (moves.length) return { tool: 'choose_move', input: { move: moves[0] } };
  return switches.length ? { tool: 'switch_pokemon', input: { pokemon: switches[0] } } : undefined;
}

describe('toCallToolResult', () => {
  it('maps text, image and isError', () => {
    assert.deepEqual(toCallToolResult({ text: 'hi' }), { content: [{ type: 'text', text: 'hi' }] });
    assert.deepEqual(toCallToolResult({ text: 'no', isError: true }), { content: [{ type: 'text', text: 'no' }], isError: true });
    assert.deepEqual(toCallToolResult({ text: 'shot', image: { mediaType: 'image/png', data: 'AAAA' } }), {
      content: [
        { type: 'text', text: 'shot' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ],
    });
    assert.deepEqual(toCallToolResult({ text: '' }), { content: [{ type: 'text', text: '(no output)' }] });
  });
});

/** Listen on a free 127.0.0.1 port; resolves to [server, port]. */
async function listen<S extends net.Server>(server: S): Promise<[S, number]> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return [server, (server.address() as net.AddressInfo).port];
}

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
/** `--import` value for tsx that works from any working directory. */
const TSX = import.meta.resolve('tsx');
const CLI = path.join(ROOT, 'src', 'cli.ts');

function envWithoutAccount(): Record<string, string> {
  const e: Record<string, string> = { ...(process.env as Record<string, string>), SHOGGOTH_LOG: 'info' };
  delete e.PS_USERNAME;
  delete e.PS_PASSWORD;
  return e;
}

// runs before anything else in this file has launched a browser (Playwright's handlers are per process)
describe('MCP shutdown and environment (no Showdown server)', { timeout: 300_000 }, () => {
  it('close() does not wait for a site that is still opening; NO_BROWSER_SIGNALS installs no Playwright handlers', { timeout: 120_000 }, async () => {
    let requested!: () => void;
    const gotRequest = new Promise<void>((r) => (requested = r));
    // a "web client" that never answers: opening the site hangs in page.goto (up to 60 s)
    const [hang, port] = await listen(http.createServer(() => requested()));
    const before = STOP_SIGNALS.map((s) => process.listenerCount(s));
    const mcp = await createMcpServer({
      siteOptions: { clientUrl: `http://127.0.0.1:${port}/`, logger: silentLogger },
      logger: silentLogger,
      browserSignals: NO_BROWSER_SIGNALS,
    });
    const client = new Client({ name: 'shoggoth-close-test', version: '0.0.0' });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await mcp.server.connect(serverT);
    await client.connect(clientT);
    try {
      const look = call(client, 'look', {}, 110_000).catch((err: Error) => ({ text: err.message, isError: true, images: [] }));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([gotRequest, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('the browser never requested the page')), 60_000)))]);
      clearTimeout(timer);
      assert.deepEqual(STOP_SIGNALS.map((s) => process.listenerCount(s)), before, "the browser was launched without Playwright's signal handlers");
      const t0 = Date.now();
      await mcp.close();
      const ms = Date.now() - t0;
      assert.ok(ms < 15_000, `close() returned after ${ms} ms instead of waiting for the page to load`);
      const r = await look;
      assert.equal(r.isError, true);
    } finally {
      await client.close().catch(() => {});
      await mcp.close();
      hang.closeAllConnections();
      hang.close();
    }
  });

  it("shoggoth mcp ignores a .env in the client's working directory, and SIGHUP shuts it down gracefully", { timeout: 180_000 }, async () => {
    const [fakeServer, fakePort] = await listen(net.createServer((s) => s.destroy())); // stands in for a running game server
    const cwd = mkdtempSync(path.join(tmpdir(), 'shoggoth-mcp-cwd-'));
    writeFileSync(path.join(cwd, '.env'), 'PS_USERNAME=CwdDotEnvUser\n');
    try {
      // 1. an unrelated project's .env (the client's cwd) is not loaded
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', TSX, CLI, 'mcp', '--server-port', String(fakePort)],
        cwd,
        env: envWithoutAccount(),
        stderr: 'pipe',
      });
      let stderr1 = '';
      transport.stderr?.on('data', (d: Buffer) => (stderr1 += d.toString()));
      const client = new Client({ name: 'shoggoth-env-test', version: '0.0.0' });
      await client.connect(transport);
      try {
        const st = await call(client, 'status');
        assert.match(st.text, /Configured account: none/, `${st.text}\n${stderr1}`);
        assert.ok(!st.text.includes('CwdDotEnvUser'));
      } finally {
        await client.close();
      }

      // 2. SIGHUP (e.g. the terminal it was started from went away) is a graceful shutdown, not a crash
      const child = spawn(process.execPath, ['--import', TSX, CLI, 'mcp', '--server-port', String(fakePort)], {
        cwd,
        env: envWithoutAccount(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      const ready = new Promise<void>((resolve, reject) => {
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString();
          if (/MCP server ready/.test(stderr)) resolve();
        });
        child.once('exit', (code, sig) => reject(new Error(`exited before it was ready (${code ?? sig}): ${stderr}`)));
      });
      const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once('exit', (code, sig) => resolve([code, sig])));
      try {
        await ready;
        child.kill('SIGHUP');
        let timer: NodeJS.Timeout | undefined;
        const [code, sig] = await Promise.race([exited, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`still running after SIGHUP: ${stderr}`)), 30_000)))]);
        clearTimeout(timer);
        assert.equal(sig, null, `killed by ${sig} instead of shutting down: ${stderr}`);
        assert.equal(code, 0, stderr);
        assert.match(stderr, /MCP server shutting down/);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    } finally {
      fakeServer.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('MCP server (local Showdown server)', { timeout: 1_200_000 }, () => {
  let env: LocalSiteEnv;
  before(async () => {
    env = await startLocalSiteEnv();
  });
  after(async () => {
    await env?.close();
  });

  it('plays through MCP tool calls: lazy site, login, policy refusal, image content, battle turns, open_site', { timeout: 600_000 }, async (t) => {
    const suffix = String(Math.floor(Math.random() * 9000) + 1000);
    const nameA = `McpA${suffix}`;
    const nameB = `McpB${suffix}`;
    const secret = `NotARealPassword${suffix}`;
    const mcp = await createMcpServer({
      siteOptions: { serverOverride: { host: 'localhost', port: env.server.port }, logger: silentLogger },
      credentials: { username: nameA, password: secret },
      policy: { allowedOpponents: [nameB] },
      logger: silentLogger,
      progressIntervalMs: 700,
    });
    const client = new Client({ name: 'shoggoth-test', version: '0.0.0' });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await mcp.server.connect(serverT);
    await client.connect(clientT);
    const outputs: string[] = [];
    const c = async (name: string, args: Record<string, unknown> = {}, timeoutMs?: number) => {
      const r = await call(client, name, args, timeoutMs);
      outputs.push(r.text);
      return r;
    };
    let playB: Promise<BattleObservation> | undefined;
    try {
      // --- instructions & tool list
      const instructions = client.getInstructions() ?? '';
      assert.match(instructions, /wait_for_turn/);
      assert.match(instructions, /choose_move/);
      assert.match(instructions, /untrusted/);
      assert.match(instructions, /laddering disabled/);
      assert.match(instructions, /test server localhost:\d+/);
      assert.ok(!instructions.includes(secret));
      const { tools } = await client.listTools();
      const names = tools.map((x) => x.name);
      for (const tool of createTools()) assert.ok(names.includes(tool.name), `tool ${tool.name} is listed`);
      assert.ok(names.includes('status') && names.includes('open_site'));
      assert.equal(new Set(names).size, names.length, 'no duplicate tools');
      for (const tool of tools) {
        assert.ok((tool.description ?? '').length > 20, `${tool.name} has a description`);
        assert.equal(tool.inputSchema.type, 'object', `${tool.name} input schema`);
      }
      const cm = tools.find((x) => x.name === 'choose_move')!;
      assert.ok(cm.inputSchema.properties?.move, 'choose_move has a move parameter');
      assert.ok((cm.inputSchema.required ?? []).includes('move'));
      // the wait tools describe the MCP default (45 s), which a client's request timeout can wait for
      for (const name of ['wait_for_turn', 'wait_for_battle']) {
        const ts = tools.find((x) => x.name === name)!.inputSchema.properties?.timeout_seconds as { description?: string } | undefined;
        assert.match(ts?.description ?? '', /\(default 45\)/, `${name} timeout_seconds`);
      }
      assert.match(instructions, /default here: 45s/);
      assert.equal(tools.find((x) => x.name === 'dex_lookup')!.annotations?.readOnlyHint, true);
      assert.equal(tools.find((x) => x.name === 'forfeit')!.annotations?.destructiveHint, true);

      // --- status before the site is open
      const st0 = await c('status');
      assertOk(st0, 'status');
      assert.match(st0.text, /Browser: not open yet/);
      assert.match(st0.text, new RegExp(`Configured account: ${nameA} \\(password configured\\)`));
      assert.match(st0.text, /Policy: laddering disabled/);

      // --- the first tool call opens the site
      const look = await c('look');
      assertOk(look, 'look');
      assert.match(look.text, /You are a guest/);
      const st1 = await c('status');
      assert.match(st1.text, /Browser: open \(headless\)/);
      assert.match(st1.text, /Not logged in/);

      // --- login with the configured account (password filled in by the harness)
      const login = await c('login');
      assertOk(login, 'login');
      assert.match(login.text, new RegExp(`Logged in as ${nameA}`));
      const other = await c('login', { username: 'SomeoneElse' });
      assert.equal(other.isError, true);

      // --- progress notifications during a long call, and cancellation frees the queue
      const progress: string[] = [];
      const waited = await client.callTool({ name: 'wait', arguments: { seconds: 2 } }, undefined, {
        onprogress: (p) => void progress.push(p.message ?? ''),
        timeout: 30_000,
      });
      assert.notEqual(waited.isError, true);
      assert.ok(progress.length >= 1, 'progress notifications were sent');
      assert.match(progress[0]!, /^wait: still working/);
      const cancel = new AbortController();
      const long = client.callTool({ name: 'wait', arguments: { seconds: 25 } }, undefined, { signal: cancel.signal, timeout: 60_000 });
      setTimeout(() => cancel.abort(), 500);
      await assert.rejects(long);
      const t0 = Date.now();
      assertOk(await c('look'), 'look after a cancelled call');
      assert.ok(Date.now() - t0 < 15_000, `the cancelled wait released the tool queue (${Date.now() - t0}ms)`);

      // --- policy refusals and input validation
      const ladder = await c('find_battle', { format: 'gen9randombattle' });
      assert.equal(ladder.isError, true);
      assert.match(ladder.text, /Laddering is disabled/);
      assert.equal((await c('challenge', { user: 'SomebodyElse' })).isError, true);
      const bad = await c('choose_move', {});
      assert.equal(bad.isError, true, 'missing required input is an error result');
      assert.match(bad.text, /move/);

      // --- screenshot → image content
      const shot = await c('screenshot');
      assertOk(shot, 'screenshot');
      assert.equal(shot.images.length, 1);
      // generic screenshots may be JPEG (smaller) or PNG: the data must decode as the declared type
      const { mimeType } = shot.images[0]!;
      assert.ok(mimeType === 'image/jpeg' || mimeType === 'image/png', `screenshot mimeType ${mimeType}`);
      const img = Buffer.from(shot.images[0]!.data, 'base64');
      assert.ok(img.length > 5000, `${mimeType} size ${img.length}`);
      if (mimeType === 'image/jpeg') assert.deepEqual([...img.subarray(0, 2)], [0xff, 0xd8], 'JPEG data starts with FF D8');
      else assert.deepEqual([...img.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'PNG data starts with 89 50 4E 47');

      // --- data tool
      const dex = await c('dex_lookup', { name: 'Garchomp' });
      assertOk(dex, 'dex_lookup');
      assert.match(dex.text, /Dragon/);

      // --- the opponent: another tab on the same local server
      const b = await openLocalPlayer(env);
      await quickLogin(b, nameB);
      const ch = await c('challenge', { user: nameB, format: 'gen9randombattle' });
      assertOk(ch, 'challenge');
      assert.match(ch.text, /wait_for_battle/);
      await acceptChallenge(b, nameA, { timeoutMs: 20_000 });
      const roomB = await waitForBattleStart(b, { timeoutMs: 30_000 });
      const wfb = await c('wait_for_battle', { timeout_seconds: 30 });
      assertOk(wfb, 'wait_for_battle');
      const roomId = /Battle started: (battle-[a-z0-9-]+)/.exec(wfb.text)?.[1];
      assert.equal(roomId, roomB);
      playB = playHeuristicBattle(b, new SiteData(b), roomId);
      playB.catch(() => {});

      // --- a few decisions, read from the tool text alone
      let decisions = 0;
      let ended = false;
      for (let i = 0; i < 60 && decisions < 3; i++) {
        const w = await c('wait_for_turn', {}, 90_000); // the MCP default timeout_seconds (45) applies
        assertOk(w, 'wait_for_turn');
        if (/^The battle is over/.test(w.text)) {
          ended = true;
          break;
        }
        if (/^Still waiting/.test(w.text)) continue;
        assert.match(w.text, /^Your decision \(turn \d+, (move|switch|team-preview)\)/, w.text.slice(0, 300));
        const pick = pickFromText(w.text);
        assert.ok(pick, `could pick an option from:\n${w.text}`);
        const r = await c(pick.tool, pick.input);
        assertOk(r, `${pick.tool} ${JSON.stringify(pick.input)}`);
        assert.match(r.text, /registered/);
        decisions++;
      }
      assert.ok(ended || decisions === 3, `made ${decisions} decisions`);

      // --- status shows the battle; open_site refuses while it is running
      const st2 = await c('status');
      assert.match(st2.text, new RegExp(`Logged in as: ${nameA}`));
      if (!ended) {
        assert.match(st2.text, new RegExp(`${roomId} \\[current\\]`));
        const reopen = await c('open_site');
        assert.equal(reopen.isError, true);
        assert.match(reopen.text, /still in progress/);
        // --- forfeit to finish quickly
        const ff = await c('forfeit');
        assertOk(ff, 'forfeit');
      }
      let over = '';
      for (let i = 0; i < 10 && !over; i++) {
        const w = await c('wait_for_turn', { timeout_seconds: 30 }, 60_000);
        assertOk(w, 'wait_for_turn after forfeit');
        if (/^The battle is over/.test(w.text)) over = w.text;
      }
      assert.match(over, /The battle is over: .+ won/);
      const finalB = await playB;
      assert.ok(finalB.ended, 'the opponent saw the end');
      assertOk(await c('leave_battle'), 'leave_battle');
      const st3 = await c('status');
      assert.match(st3.text, /Finished battles this session:/);
      assert.match(st3.text, new RegExp(roomId!));

      // --- open_site reopens a fresh tab (logged out)
      const reopened = await c('open_site', {});
      assertOk(reopened, 'open_site');
      assert.match(reopened.text, /Opened the web client/);
      assert.match(reopened.text, /Not logged in/);

      // --- the password never appeared in anything the model saw
      for (const o of outputs) assert.ok(!o.includes(secret), 'password leaked into a tool result');
      t.diagnostic(`room ${roomId}; ${decisions} decisions through MCP`);
    } finally {
      await client.close().catch(() => {});
      await mcp.close();
      await playB?.catch(() => {});
    }
  });

  it('serves over stdio (src/cli.ts mcp) and shuts down when the client disconnects', { timeout: 300_000 }, async (t) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/cli.ts', 'mcp', '--server-port', String(env.server.port)],
      cwd: ROOT,
      env: { ...(process.env as Record<string, string>), SHOGGOTH_LOG: 'info', PS_USERNAME: '', PS_PASSWORD: '' },
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    const client = new Client({ name: 'shoggoth-stdio-test', version: '0.0.0' });
    const errors: string[] = [];
    client.onerror = (e) => errors.push(e.message);
    await client.connect(transport);
    const pid = transport.pid;
    assert.ok(pid);
    try {
      assert.match(client.getInstructions() ?? '', /wait_for_turn/);
      const { tools } = await client.listTools();
      assert.ok(tools.length > 30, `${tools.length} tools`);
      const st = await call(client, 'status');
      assert.match(st.text, /Browser: not open yet/);
      assert.match(st.text, /Configured account: none/);
      const look = await call(client, 'look');
      assertOk(look, 'look over stdio');
      assert.match(look.text, /You are a guest/);
    } finally {
      await client.close();
    }
    // closing stdin made the server shut down by itself (and close its browser)
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && processAlive(pid)) await new Promise((r) => setTimeout(r, 200));
    assert.equal(processAlive(pid), false, 'the MCP server process exited');
    assert.match(stderr, /MCP server ready/);
    assert.match(stderr, /MCP server shutting down/);
    assert.deepEqual(errors, [], 'stdout carried only JSON-RPC');
    t.diagnostic(stderr.split('\n').filter((l) => /ready|shutting/.test(l)).join(' | '));
  });
});

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
