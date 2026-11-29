/**
 * Unit tests for the Claude agent loop (src/llm/agent.ts) with a scripted fake Anthropic client.
 * Claude is never called. Browser toolset calls run against a real Chromium page filled with
 * page.setContent (no Showdown server); Showdown tools are small test doubles passed as `tools`.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { BetaContentBlock, BetaToolResultBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { launchBrowser, installEvalShim, resolveSiteOptions, type ShowdownSite } from '../../src/site/site.js';
import { silentLogger } from '../../src/util/logger.js';
import { BROWSER_MEMBERS, HALT_TEXT, browserToolsetDefinition } from '../../src/browser/toolset.js';
import { createTools } from '../../src/llm/tools.js';
import { SYSTEM_PROMPT, goalMessage } from '../../src/llm/prompt.js';
import { defineTool, type AgentEvent, type ShoggothTool } from '../../src/llm/tool-types.js';
import {
  AGENT_BETAS,
  ClaudeAgent,
  CONTEXT_EDIT,
  MAX_TOKENS_NOTE,
  MAX_TOKENS_TOOL_TEXT,
  TimerSafetyNet,
  estimateCostUsd,
  redactInput,
  timerFallbackNeeded,
  timerFallbackNote,
  type ClaudeAgentOptions,
  type ObservedBattle,
} from '../../src/llm/agent.js';
import {
  FakeAnthropic,
  browserUse,
  lastToolResults,
  lastUserTexts,
  resultText,
  text,
  thinking,
  toolUse,
  type FakeResponse,
} from '../helpers/fake-anthropic.js';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

const calls: string[] = [];
const intervals: Array<{ what: string; start: number; end: number }> = [];

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    }, { once: true });
  });
}

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const TOOLS: ShoggothTool[] = [
  defineTool({
    name: 'echo',
    kind: 'showdown',
    description: 'Echo the text back.',
    schema: z.object({ text: z.string() }),
    run: async (_ctx, i) => {
      calls.push(`echo:${i.text}`);
      return { text: `echo: ${i.text}` };
    },
  }),
  defineTool({
    name: 'fail',
    kind: 'showdown',
    description: 'Always fails.',
    schema: z.object({}),
    run: async () => {
      calls.push('fail');
      return { isError: true, text: 'it failed on purpose' };
    },
  }),
  defineTool({
    name: 'boom',
    kind: 'showdown',
    description: 'Throws.',
    schema: z.object({}),
    run: async () => {
      throw new Error('kaboom');
    },
  }),
  defineTool({
    name: 'snap',
    kind: 'data',
    description: 'Returns a picture.',
    schema: z.object({}),
    run: async () => ({ text: 'a picture', image: { mediaType: 'image/png', data: PNG_1X1 } }),
  }),
  defineTool({
    name: 'slow',
    kind: 'showdown',
    description: 'Sleeps (honours the abort signal).',
    schema: z.object({ ms: z.number() }),
    run: async (ctx, i) => {
      const start = Date.now();
      calls.push('slow');
      try {
        await abortableSleep(i.ms, ctx.signal);
      } finally {
        intervals.push({ what: 'tool', start, end: Date.now() });
      }
      return { text: `slept ${i.ms}ms` };
    },
  }),
  defineTool({
    name: 'secret',
    kind: 'showdown',
    description: 'Leaks the password (to test redaction).',
    schema: z.object({}),
    run: async () => ({ text: 'the password field says hunter22!' }),
  }),
  defineTool({
    name: 'battle_start',
    kind: 'showdown',
    description: 'Pretends a battle started.',
    schema: z.object({ room: z.string() }),
    run: async (ctx, i) => {
      ctx.state.currentBattle = i.room;
      return { text: `in ${i.room}` };
    },
  }),
  defineTool({
    name: 'battle_end',
    kind: 'showdown',
    description: 'Pretends a battle ended.',
    schema: z.object({ room: z.string(), summary: z.string() }),
    run: async (ctx, i) => {
      ctx.state.finishedBattles[i.room] = i.summary;
      return { text: `ended ${i.room}` };
    },
  }),
  defineTool({
    name: 'look',
    kind: 'generic',
    description: 'Generic page tool (replaced by the browser toolset).',
    schema: z.object({}),
    run: async () => ({ text: 'page' }),
  }),
];

const FIXTURE = `<!doctype html><html><head><title>Fixture</title></head><body>
  <h1>Pokémon Showdown fixture</h1>
  <button id="battle">Battle!</button>
  <input name="username" placeholder="Username">
</body></html>`;

let browser: Browser;
let context: BrowserContext;
let page: Page;
let site: ShowdownSite;

before(async () => {
  browser = await launchBrowser({ proxy: null });
  context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  await installEvalShim(context);
  page = await context.newPage();
  await page.setContent(FIXTURE);
  site = {
    browser,
    context,
    page,
    options: resolveSiteOptions({ proxy: null }),
    logger: silentLogger,
    consoleLines: [],
    clientUrl: 'https://play.pokemonshowdown.com/',
    roomUrl: (id: string) => `https://play.pokemonshowdown.com/${id}`,
  } as unknown as ShowdownSite;
});

after(async () => {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
});

function makeAgent(client: FakeAnthropic, extra: Partial<ClaudeAgentOptions> = {}): { agent: ClaudeAgent; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  const agent = new ClaudeAgent({ site, client, tools: TOOLS, logger: silentLogger, timerSafety: false, onEvent: (e) => events.push(e), ...extra });
  return { agent, events };
}

const done = (t = 'All done.'): FakeResponse => ({ content: [text(t)], stop_reason: 'end_turn' });

// ---------------------------------------------------------------------------
// Request shape
// ---------------------------------------------------------------------------

describe('request shape', () => {
  it('sends the model, betas, fallbacks, effort, thinking, context management, caching and a static tool list', async () => {
    const fake = new FakeAnthropic([{ content: [toolUse('echo', { text: 'a' })] }, { content: [toolUse('echo', { text: 'b' })] }, done()]);
    const { agent } = makeAgent(fake);
    const res = await agent.run('Play one game.', { format: 'gen9randombattle', username: 'ShogTest' });
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(fake.requests.length, 3);
    const r = fake.requests[0]!.params;
    assert.equal(r.model, 'claude-opus-5-5');
    assert.equal(r.max_tokens, 16000);
    assert.deepEqual(r.betas, ['server-side-fallback-2026-07-01', 'context-management-2025-06-27']);
    assert.deepEqual(r.betas, [...AGENT_BETAS]);
    assert.equal(r.fallbacks, 'default');
    assert.deepEqual(r.output_config, { effort: 'medium' });
    assert.deepEqual(r.thinking, { type: 'adaptive', display: 'omitted' });
    assert.deepEqual(r.cache_control, { type: 'ephemeral' });
    assert.equal(r.tool_choice, undefined, 'no forced tool_choice');
    assert.deepEqual(r.context_management, {
      edits: [
        {
          type: 'clear_tool_uses_20250919',
          trigger: { type: 'input_tokens', value: 80000 },
          keep: { type: 'tool_uses', value: 6 },
          clear_at_least: { type: 'input_tokens', value: 20000 },
        },
      ],
    });
    assert.deepEqual(r.context_management?.edits?.[0], CONTEXT_EDIT);
    assert.equal(r.system, SYSTEM_PROMPT);
    // tools: the browser toolset entry first, then every non-generic tool
    const tools = r.tools ?? [];
    assert.deepEqual(tools[0], JSON.parse(JSON.stringify(browserToolsetDefinition())));
    assert.equal((tools[0] as { type: string }).type, 'browser_toolset_20260801');
    const names = tools.slice(1).map((t) => (t as { name: string }).name);
    assert.deepEqual(names, ['echo', 'fail', 'boom', 'snap', 'slow', 'secret', 'battle_start', 'battle_end']);
    assert.ok(!names.includes('look'), 'generic tools are replaced by the browser toolset');
    const echo = tools[1] as { name: string; description: string; input_schema: Record<string, unknown> };
    assert.equal(echo.description, 'Echo the text back.');
    assert.equal(echo.input_schema.type, 'object');
    assert.deepEqual(Object.keys(echo.input_schema.properties as object), ['text']);
    assert.equal('$schema' in echo.input_schema, false);
    // the first user message is the goal message
    assert.equal(r.messages.length, 1);
    assert.equal(r.messages[0]!.role, 'user');
    assert.equal(
      r.messages[0]!.content,
      goalMessage({ goal: 'Play one game.', username: 'ShogTest', format: 'gen9randombattle', allowLadder: false, allowChat: false }),
    );
    // system prompt and tools are byte-identical on every request (prompt caching)
    for (const rec of fake.requests) {
      assert.equal(JSON.stringify(rec.params.system), JSON.stringify(r.system));
      assert.equal(JSON.stringify(rec.params.tools), JSON.stringify(r.tools));
      assert.ok(rec.hadSignal === false);
    }
  });

  it('offers every non-generic tool of createTools() (including all the system prompt names) next to the browser toolset', () => {
    const agent = new ClaudeAgent({ site, client: new FakeAnthropic([]), logger: silentLogger });
    const all = createTools();
    const defs = agent.toolDefinitions;
    assert.equal((defs[0] as { type: string }).type, 'browser_toolset_20260801');
    assert.deepEqual(agent.toolNames, all.filter((t) => t.kind !== 'generic').map((t) => t.name));
    for (const d of defs.slice(1)) {
      const t = d as { name: string; description: string; input_schema: { type: string } };
      assert.equal(t.input_schema.type, 'object', t.name);
      assert.ok(t.description.length > 10, t.name);
      assert.ok(!(BROWSER_MEMBERS as readonly string[]).includes(t.name), `${t.name} does not clash with a browser member`);
    }
    // the tool names the system prompt tells Claude about exist
    const promptNames = ['battle_state', 'wait_for_turn', 'choose_move', 'switch_pokemon', 'team_preview', 'inspect', 'find_battle', 'challenge', 'accept_challenge', 'chat', 'chat_command', 'forfeit', 'timer', 'save_replay', 'dex_lookup', 'type_matchup', 'sets', 'ladder', 'user_info', 'search_replays', 'read_replay', 'login'];
    for (const n of promptNames) {
      assert.ok(agent.toolNames.includes(n), `prompt tool ${n} is offered`);
      assert.match(SYSTEM_PROMPT, new RegExp(`\\b${n}\\b`));
    }
    for (const n of ['screenshot', 'read_page', 'find', 'get_page_text', 'left_click', 'hover', 'type', 'key', 'scroll', 'navigate']) {
      assert.ok((BROWSER_MEMBERS as readonly string[]).includes(n), `prompt browser member ${n} exists`);
    }
    // with the browser toolset off, the generic tools are offered instead
    const plain = new ClaudeAgent({ site, client: new FakeAnthropic([]), logger: silentLogger, useBrowserToolset: false });
    assert.deepEqual(plain.toolNames, all.map((t) => t.name));
    assert.ok(!plain.toolDefinitions.some((d) => (d as { type?: string }).type === 'browser_toolset_20260801'));
  });

  it('honours effort, maxTokens, showThinking, policy and the generic tools when the browser toolset is off', async () => {
    const fake = new FakeAnthropic([done()]);
    const { agent } = makeAgent(fake, {
      effort: 'high',
      maxTokens: 9000,
      showThinking: true,
      useBrowserToolset: false,
      model: 'claude-opus-5-5',
      policy: { allowChat: true, allowedOpponents: ['Alice'] },
    });
    await agent.run('Chat a bit.');
    const r = fake.requests[0]!.params;
    assert.deepEqual(r.output_config, { effort: 'high' });
    assert.equal(r.max_tokens, 9000);
    assert.deepEqual(r.thinking, { type: 'adaptive', display: 'summarized' });
    const names = (r.tools ?? []).map((t) => (t as { name?: string; type?: string }).name ?? (t as { type: string }).type);
    assert.ok(names.includes('look'));
    assert.ok(!names.includes('browser_toolset_20260801'));
    const first = r.messages[0]!;
    assert.ok(first.role === 'user' && typeof first.content === 'string');
    assert.match(first.content as string, /You may send short, friendly chat messages/);
    assert.match(first.content as string, /Only battle these users: Alice/);
  });
});

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

describe('history', () => {
  it('is append-only and carries response.content back byte-identically (thinking and fallback blocks included)', async () => {
    const fallbackBlock = {
      type: 'fallback',
      from: { model: 'claude-opus-5-5' },
      to: { model: 'claude-opus-5' },
      trigger: { type: 'refusal', category: null },
    } as unknown as BetaContentBlock;
    const contents: BetaContentBlock[][] = [
      [thinking('Let me look at the page first.', 'sig-1'), text('Checking the page.'), browserUse('find', { query: 'Battle button' })],
      [fallbackBlock, thinking('', 'sig-2'), toolUse('echo', { text: 'ünïcödé ✓ "quotes" \\ slash' })],
      [thinking('Done.', 'sig-3'), text('Finished: nothing else to do.')],
    ];
    const fake = new FakeAnthropic(contents.map((content, i) => ({ content, stop_reason: i < 2 ? 'tool_use' : 'end_turn' })));
    const { agent, events } = makeAgent(fake);
    const res = await agent.run('Look around.');
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(res.finalText, 'Finished: nothing else to do.');
    assert.ok(events.some((e) => e.type === 'warning' && /claude-opus-5-5 declined; claude-opus-5 continued/.test(e.message)), 'fallback hops are reported');
    assert.deepEqual(events.filter((e) => e.type === 'thinking').map((e) => (e.type === 'thinking' ? e.text : '')), ['Let me look at the page first.', 'Done.'], 'empty thinking blocks are not reported');
    assert.equal(res.steps, 3);
    const reqs = fake.requests.map((r) => r.params);
    for (let i = 0; i + 1 < reqs.length; i++) {
      const prev = reqs[i]!.messages;
      const next = reqs[i + 1]!.messages;
      assert.equal(JSON.stringify(next.slice(0, prev.length)), JSON.stringify(prev), `request ${i + 1} starts with request ${i}'s history`);
      const assistant = next[prev.length]!;
      assert.equal(assistant.role, 'assistant');
      assert.equal(JSON.stringify(assistant.content), JSON.stringify(contents[i]), `assistant turn ${i} is response.content unchanged`);
      assert.equal(next.length, prev.length + 2, 'one assistant + one user message per tool turn');
      assert.equal(next[prev.length + 1]!.role, 'user');
    }
  });
});

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

describe('tool execution', () => {
  it('answers every call in order in one user message; browser results echo toolset_name', async () => {
    calls.length = 0;
    const turn = [browserUse('find', { query: 'Battle button' }, 'tu_1'), toolUse('echo', { text: 'x' }, 'tu_2'), browserUse('read_page', { filter: 'interactive' }, 'tu_3'), toolUse('snap', {}, 'tu_4')];
    const fake = new FakeAnthropic([{ content: turn }, done()]);
    const { agent, events } = makeAgent(fake);
    await agent.run('Go.');
    const results = lastToolResults(fake.requests[1]!.params);
    assert.deepEqual(results.map((r) => r.tool_use_id), ['tu_1', 'tu_2', 'tu_3', 'tu_4']);
    assert.deepEqual(results.map((r) => r.toolset_name ?? null), ['browser', null, 'browser', null]);
    assert.ok(results.every((r) => !r.is_error), JSON.stringify(results.map(resultText)));
    assert.match(resultText(results[0]!), /button "Battle!" \[ref_\d+\]/);
    assert.equal(resultText(results[1]!), 'echo: x');
    assert.match(resultText(results[2]!), /textbox/);
    const snap = results[3]!.content as Array<{ type: string; source?: { media_type: string; data: string } }>;
    assert.deepEqual(snap.map((b) => b.type), ['text', 'image']);
    assert.equal(snap[1]!.source!.media_type, 'image/png');
    assert.equal(snap[1]!.source!.data, PNG_1X1);
    const last = fake.requests[1]!.params.messages.at(-1)!;
    assert.equal(last.role, 'user');
    assert.equal((last.content as unknown[]).length, 4, 'no extra blocks without harness notes');
    // events: tool_call + tool_result (with duration) per call
    const callsEv = events.filter((e) => e.type === 'tool_call');
    const resultsEv = events.filter((e): e is Extract<AgentEvent, { type: 'tool_result' }> => e.type === 'tool_result');
    assert.deepEqual(callsEv.map((e) => (e.type === 'tool_call' ? [e.name, e.toolset ?? null] : null)), [['find', 'browser'], ['echo', null], ['read_page', 'browser'], ['snap', null]]);
    assert.equal(resultsEv.length, 4);
    assert.ok(resultsEv.every((e) => typeof e.ms === 'number' && e.ms >= 0));
    assert.equal(resultsEv[3]!.hasImage, true);
  });

  it('halt rule: after a failure the remaining calls are not executed', async () => {
    calls.length = 0;
    const turn = [toolUse('echo', { text: '1' }, 'h1'), toolUse('fail', {}, 'h2'), browserUse('read_page', {}, 'h3'), toolUse('echo', { text: '2' }, 'h4')];
    const fake = new FakeAnthropic([{ content: turn }, done()]);
    const { agent } = makeAgent(fake);
    await agent.run('Go.');
    assert.deepEqual(calls, ['echo:1', 'fail'], 'nothing ran after the failure');
    const results = lastToolResults(fake.requests[1]!.params);
    assert.deepEqual(results.map((r) => r.tool_use_id), ['h1', 'h2', 'h3', 'h4']);
    assert.deepEqual(results.map((r) => !!r.is_error), [false, true, true, true]);
    assert.equal(resultText(results[1]!), 'it failed on purpose');
    assert.equal(resultText(results[2]!), HALT_TEXT);
    assert.equal(results[2]!.toolset_name, 'browser', 'halted browser calls still echo toolset_name');
    assert.equal(resultText(results[3]!), HALT_TEXT);
    assert.equal(results[3]!.toolset_name, undefined);
  });

  it('halt rule applies to browser failures too (stale ref)', async () => {
    calls.length = 0;
    const turn = [browserUse('left_click', { target: { type: 'ref', ref: 'ref_9999' } }, 'b1'), toolUse('echo', { text: 'never' }, 'b2')];
    const fake = new FakeAnthropic([{ content: turn }, done()]);
    const { agent } = makeAgent(fake);
    await agent.run('Go.');
    const results = lastToolResults(fake.requests[1]!.params);
    assert.equal(results[0]!.is_error, true);
    assert.equal(results[0]!.toolset_name, 'browser');
    assert.match(resultText(results[0]!), /stale or not found/);
    assert.equal(resultText(results[1]!), HALT_TEXT);
    assert.deepEqual(calls, []);
  });

  it('unknown tools, invalid input and throwing tools become error results', async () => {
    const fake = new FakeAnthropic([
      { content: [toolUse('no_such_tool', {}, 'u1'), toolUse('echo', { text: 'skipped' }, 'u2')] },
      { content: [toolUse('echo', { text: 42 }, 'u3')] },
      { content: [toolUse('boom', {}, 'u4')] },
      { content: [toolUse('look', {}, 'u5')] },
      done(),
    ]);
    const { agent } = makeAgent(fake);
    const res = await agent.run('Go.');
    assert.equal(res.stopReason, 'end_turn');
    const r1 = lastToolResults(fake.requests[1]!.params);
    assert.equal(r1[0]!.is_error, true);
    assert.match(resultText(r1[0]!), /Unknown tool "no_such_tool"\. Available tools: echo, fail/);
    assert.equal(resultText(r1[1]!), HALT_TEXT);
    const r2 = lastToolResults(fake.requests[2]!.params);
    assert.equal(r2[0]!.is_error, true);
    assert.match(resultText(r2[0]!), /Invalid input for echo/);
    const r3 = lastToolResults(fake.requests[3]!.params);
    assert.equal(r3[0]!.is_error, true);
    assert.match(resultText(r3[0]!), /boom failed: kaboom/);
    const r4 = lastToolResults(fake.requests[4]!.params);
    assert.match(resultText(r4[0]!), /Unknown tool "look"/, 'generic tools are not offered (or run) with the browser toolset on');
  });

  it('answers browser calls with an error when the browser toolset is off', async () => {
    const fake = new FakeAnthropic([{ content: [browserUse('screenshot', {}, 'x1'), toolUse('look', {}, 'x2')] }, done()]);
    const { agent } = makeAgent(fake, { useBrowserToolset: false });
    await agent.run('Go.');
    const results = lastToolResults(fake.requests[1]!.params);
    assert.equal(results[0]!.is_error, true);
    assert.equal(results[0]!.toolset_name, 'browser');
    assert.match(resultText(results[0]!), /browser toolset is not enabled/);
    assert.equal(resultText(results[1]!), HALT_TEXT);
  });

  it('masks the configured password in tool results and password-like fields in events', async () => {
    const fake = new FakeAnthropic([{ content: [toolUse('secret', {}, 's1'), toolUse('echo', { text: 'ok', password: 'x' } as unknown as object, 's2')] }, done()]);
    const { agent, events } = makeAgent(fake, { credentials: { username: 'ShogBot', password: 'hunter22' } });
    await agent.run('Go.');
    const results = lastToolResults(fake.requests[1]!.params);
    assert.equal(resultText(results[0]!), 'the password field says [redacted]!');
    assert.ok(!fake.requests.some((r) => r.json.includes('hunter22')), 'the password never reaches the model');
    assert.ok(!JSON.stringify(events).includes('hunter22'));
    const call = events.find((e) => e.type === 'tool_call' && e.name === 'echo');
    assert.deepEqual(call && call.type === 'tool_call' ? call.input : null, { text: 'ok', password: '***' });
    assert.deepEqual(redactInput({ a: { apiKey: 'k', list: [{ token: 't' }] } }), { a: { apiKey: '***', list: [{ token: '***' }] } });
    // the goal message mentions the configured account, never the password
    const first = fake.requests[0]!.params.messages[0]!;
    assert.match(String(first.role !== 'system' ? first.content : ''), /credentials for "ShogBot" are configured/i);
  });
});

// ---------------------------------------------------------------------------
// Stop reasons and limits
// ---------------------------------------------------------------------------

describe('stop reasons and limits', () => {
  it('pause_turn: resends without a new user message', async () => {
    const fake = new FakeAnthropic([{ content: [text('Still thinking…')], stop_reason: 'pause_turn' }, done('Resumed and done.')]);
    const { agent } = makeAgent(fake);
    const res = await agent.run('Go.');
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(res.finalText, 'Resumed and done.');
    const second = fake.requests[1]!.params.messages;
    assert.equal(second.length, 2);
    assert.equal(second[1]!.role, 'assistant', 'the paused turn is the last message of the resend');
  });

  it('max_tokens: cut-off calls are not run and Claude is asked to continue concisely', async () => {
    calls.length = 0;
    const fake = new FakeAnthropic([
      { content: [thinking('long…'), toolUse('echo', { text: 'cut' }, 'm1'), browserUse('screenshot', {}, 'm2')], stop_reason: 'max_tokens' },
      done(),
    ]);
    const { agent, events } = makeAgent(fake);
    const res = await agent.run('Go.');
    assert.equal(res.stopReason, 'end_turn');
    assert.deepEqual(calls, [], 'the cut-off tool call did not run');
    const results = lastToolResults(fake.requests[1]!.params);
    assert.equal(results.length, 2, 'every tool_use still gets a tool_result');
    assert.deepEqual(results.map((r) => r.tool_use_id), ['m1', 'm2']);
    assert.ok(results.every((r) => r.is_error && resultText(r) === MAX_TOKENS_TOOL_TEXT));
    assert.deepEqual(results.map((r) => r.toolset_name ?? null), [null, 'browser']);
    assert.deepEqual(lastUserTexts(fake.requests[1]!.params), [MAX_TOKENS_NOTE]);
    assert.ok(events.some((e) => e.type === 'warning' && /max_tokens/.test(e.message)));
  });

  it('max_tokens without a tool call only adds the note', async () => {
    const fake = new FakeAnthropic([{ content: [text('A very long ans')], stop_reason: 'max_tokens' }, done()]);
    const { agent } = makeAgent(fake);
    await agent.run('Go.');
    const last = fake.requests[1]!.params.messages.at(-1)!;
    assert.equal(last.role, 'user');
    assert.deepEqual(last.content, [{ type: 'text', text: MAX_TOKENS_NOTE }]);
  });

  it('refusal: stops with stopReason refusal and a warning', async () => {
    const fake = new FakeAnthropic([
      { content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'test refusal', fallback_credit_token: null, fallback_has_prefill_claim: false, recommended_model: null } },
    ]);
    const { agent, events } = makeAgent(fake);
    const res = await agent.run('Go.');
    assert.equal(res.stopReason, 'refusal');
    assert.equal(fake.requests.length, 1);
    assert.ok(events.some((e) => e.type === 'warning' && /refusal.*cyber.*test refusal/.test(e.message)));
  });

  it('accounts usage and stops at maxCostUsd', async () => {
    calls.length = 0;
    const usage = { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 4_000 };
    const fake = new FakeAnthropic(() => ({ content: [toolUse('echo', { text: 'again' })], usage }));
    const { agent, events } = makeAgent(fake, { maxCostUsd: 0.1 });
    const res = await agent.run('Go.');
    const per = (10_000 * 4 + 2_000 * 20 + 50_000 * 0.2 + 4_000 * 5) / 1e6; // $0.11
    assert.ok(Math.abs(estimateCostUsd({ inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 50_000, cacheWriteTokens: 4_000 }) - per) < 1e-12);
    assert.equal(res.stopReason, 'max_cost');
    assert.equal(fake.requests.length, 1, 'no request after the budget is spent');
    assert.deepEqual(calls, ['echo:again'], 'the calls of the last response still ran');
    assert.ok(Math.abs(res.totalCostUsd - per) < 1e-12);
    const u = events.find((e): e is Extract<AgentEvent, { type: 'usage' }> => e.type === 'usage')!;
    assert.deepEqual(
      { i: u.inputTokens, o: u.outputTokens, r: u.cacheReadTokens, w: u.cacheWriteTokens },
      { i: 10_000, o: 2_000, r: 50_000, w: 4_000 },
    );
    assert.ok(Math.abs(u.costUsd - per) < 1e-12);
    assert.ok(Math.abs(u.totalCostUsd - per) < 1e-12);
  });

  it('stops at maxSteps', async () => {
    const fake = new FakeAnthropic(() => ({ content: [toolUse('echo', { text: 'loop' })] }));
    const { agent } = makeAgent(fake, { maxSteps: 3 });
    const res = await agent.run('Go.');
    assert.equal(res.stopReason, 'max_steps');
    assert.equal(res.steps, 3);
    assert.equal(fake.requests.length, 3);
  });

  it('API errors stop the run with stopReason error (typed errors, not string matching)', async () => {
    const fake = new FakeAnthropic(() => {
      throw new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad thing' } }, 'bad thing', new Headers());
    });
    const { agent, events } = makeAgent(fake);
    const res = await agent.run('Go.');
    assert.equal(res.stopReason, 'error');
    assert.match(res.error ?? '', /400/);
    assert.ok(events.some((e) => e.type === 'error'));
  });

  it('abort while waiting for the API', async () => {
    const ac = new AbortController();
    const fake = new FakeAnthropic([{ content: [text('late')], delayMs: 10_000 }]);
    const { agent } = makeAgent(fake, { signal: ac.signal });
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 100);
    const res = await agent.run('Go.');
    assert.equal(res.stopReason, 'aborted');
    assert.ok(Date.now() - t0 < 3000, 'stops promptly');
    assert.equal(fake.requests[0]!.hadSignal, true);
  });

  it('abort during tool execution, and before the run starts', async () => {
    calls.length = 0;
    const ac = new AbortController();
    const fake = new FakeAnthropic([{ content: [toolUse('slow', { ms: 10_000 }), toolUse('echo', { text: 'after' })] }, done()]);
    const { agent } = makeAgent(fake, { signal: ac.signal });
    setTimeout(() => ac.abort(), 150);
    const t0 = Date.now();
    const res = await agent.run('Go.');
    assert.equal(res.stopReason, 'aborted');
    assert.ok(Date.now() - t0 < 3000);
    assert.deepEqual(calls, ['slow']);
    assert.equal(fake.requests.length, 1);

    const fake2 = new FakeAnthropic([done()]);
    const { agent: agent2 } = makeAgent(fake2, { signal: ac.signal });
    const res2 = await agent2.run('Go.');
    assert.equal(res2.stopReason, 'aborted');
    assert.equal(fake2.requests.length, 0);
  });

  it('emits text, thinking and battle events; reports battles in the result', async () => {
    const room = 'battle-gen9randombattle-77';
    const fake = new FakeAnthropic([
      { content: [thinking('I should start.'), text('Starting.'), toolUse('battle_start', { room })] },
      { content: [toolUse('battle_end', { room, summary: 'ShogBot won' })] },
      done('Won 1 game.'),
    ]);
    const { agent, events } = makeAgent(fake, { showThinking: true });
    const res = await agent.run('Win.');
    assert.ok(events.some((e) => e.type === 'thinking' && e.text === 'I should start.'));
    assert.ok(events.some((e) => e.type === 'text' && e.text === 'Starting.'));
    const battleEvents = events.filter((e) => e.type === 'battle');
    assert.deepEqual(battleEvents, [
      { type: 'battle', roomId: room, url: `https://play.pokemonshowdown.com/${room}`, event: 'started' },
      { type: 'battle', roomId: room, url: `https://play.pokemonshowdown.com/${room}`, event: 'ended', summary: 'ShogBot won' },
    ]);
    assert.deepEqual(res.battles, [{ roomId: room, url: `https://play.pokemonshowdown.com/${room}`, result: 'ShogBot won' }]);
    assert.equal(res.finalText, 'Won 1 game.');
    // a second run on the same agent does not re-report the finished battle
    (agent as unknown as { clientInstance: FakeAnthropic }).clientInstance = new FakeAnthropic([done()]);
    const before = events.length;
    const res2 = await agent.run('Again.');
    assert.equal(res2.battles.length, 0);
    assert.ok(!events.slice(before).some((e) => e.type === 'battle'));
  });

  it('rejects concurrent runs on the same agent', async () => {
    const fake = new FakeAnthropic([{ content: [text('slow')], delayMs: 300 }]);
    const { agent } = makeAgent(fake);
    const first = agent.run('One.');
    await assert.rejects(agent.run('Two.'), /already in progress/);
    await first;
  });
});

// ---------------------------------------------------------------------------
// Timer safety net
// ---------------------------------------------------------------------------

function obsStub(o: { state?: string; on?: boolean; secondsLeft?: number; ended?: boolean; turn?: number }): ObservedBattle {
  return {
    turn: o.turn ?? 3,
    ended: o.ended ? { winner: 'X', youWon: false, tie: false } : null,
    controls: { state: (o.state ?? 'move') as ObservedBattle['controls']['state'], moves: [], switches: [], gimmicks: [], targets: [], other: [] },
    timer: o.on === false ? { on: false } : { on: true, text: `0:${String(o.secondsLeft ?? 15).padStart(2, '0')}`, secondsLeft: o.secondsLeft ?? 15 },
  };
}

describe('timer safety net', () => {
  it('decides only for our pending decision with the timer on and little time left', () => {
    assert.equal(timerFallbackNeeded(obsStub({ secondsLeft: 15 }), 20), true);
    assert.equal(timerFallbackNeeded(obsStub({ secondsLeft: 20 }), 20), true);
    assert.equal(timerFallbackNeeded(obsStub({ state: 'switch', secondsLeft: 5 }), 20), true);
    assert.equal(timerFallbackNeeded(obsStub({ state: 'team-preview', secondsLeft: 5 }), 20), true);
    assert.equal(timerFallbackNeeded(obsStub({ secondsLeft: 21 }), 20), false);
    assert.equal(timerFallbackNeeded(obsStub({ state: 'waiting', secondsLeft: 5 }), 20), false);
    assert.equal(timerFallbackNeeded(obsStub({ state: 'animating', secondsLeft: 5 }), 20), false);
    assert.equal(timerFallbackNeeded(obsStub({ on: false }), 20), false);
    assert.equal(timerFallbackNeeded(obsStub({ ended: true, secondsLeft: 5 }), 20), false);
    const noSeconds = obsStub({});
    noSeconds.timer = { on: true, text: '-:--' };
    assert.equal(timerFallbackNeeded(noSeconds, 20), false);
    assert.equal(
      timerFallbackNote('battle-gen9randombattle-5', 'Thunderbolt'),
      "[harness] The turn timer was about to run out in battle-gen9randombattle-5, so the fallback choice 'Thunderbolt' was made for you this turn.",
    );
  });

  it('check(): falls back once per room/turn (at most two attempts) and never throws', async () => {
    const made: string[] = [];
    let state = obsStub({ secondsLeft: 12 });
    let failNext = false;
    const net = new TimerSafetyNet({
      site,
      data: {} as never,
      thresholdSeconds: 20,
      logger: silentLogger,
      rooms: async () => ['battle-a', 'battle-b'],
      observe: async (roomId) => {
        if (roomId === 'battle-b') throw new Error('room went away');
        return state;
      },
      fallback: async (roomId) => {
        made.push(roomId);
        if (failNext) throw new Error('click failed');
        return 'Tackle';
      },
    });
    assert.deepEqual(await net.check(), [{ roomId: 'battle-a', choice: 'Tackle', turn: 3, secondsLeft: 12 }]);
    state = obsStub({ state: 'waiting', secondsLeft: 12 });
    assert.deepEqual(await net.check(), [], 'no fallback once the choice is made');
    state = obsStub({ secondsLeft: 9, turn: 4 });
    failNext = true;
    assert.deepEqual(await net.check(), [], 'a failed fallback is reported as nothing made');
    assert.deepEqual(await net.check(), []);
    assert.deepEqual(await net.check(), [], 'gives up after two attempts on the same turn');
    assert.deepEqual(made, ['battle-a', 'battle-a', 'battle-a']);
  });

  it('the agent runs the net only while waiting for the API and tells Claude in the next user message', async () => {
    intervals.length = 0;
    let turn = 0;
    const net = new TimerSafetyNet({
      site,
      data: {} as never,
      thresholdSeconds: 20,
      intervalMs: 40,
      logger: silentLogger,
      rooms: async () => ['battle-gen9randombattle-9'],
      // a new turn every poll, so the net would act on every poll it gets
      observe: async () => obsStub({ secondsLeft: 10, turn: ++turn }),
      fallback: async () => {
        const start = Date.now();
        await new Promise((r) => setTimeout(r, 30));
        intervals.push({ what: 'fallback', start, end: Date.now() });
        return 'Thunderbolt';
      },
    });
    const fake = new FakeAnthropic([
      { content: [toolUse('slow', { ms: 400 }, 't1')], delayMs: 200 },
      { content: [toolUse('echo', { text: 'x' }, 't2')], delayMs: 200 },
      done(),
    ]);
    const { agent, events } = makeAgent(fake, { timerSafety: true, timerSafetyNet: net });
    const res = await agent.run('Play.');
    assert.equal(res.stopReason, 'end_turn');
    const fallbacks = intervals.filter((i) => i.what === 'fallback');
    const tool = intervals.find((i) => i.what === 'tool')!;
    assert.ok(fallbacks.length >= 2, `the net acted during the API waits (${fallbacks.length})`);
    for (const f of fallbacks) assert.ok(f.end <= tool.start || f.start >= tool.end, 'never concurrently with a tool call');
    const fbEvents = events.filter((e) => e.type === 'timer_fallback');
    assert.equal(fbEvents.length, fallbacks.length);
    assert.deepEqual(fbEvents[0], { type: 'timer_fallback', roomId: 'battle-gen9randombattle-9', choice: 'Thunderbolt' });
    // the next user message: tool results first, then the harness note(s) as one trailing text block
    const msg = fake.requests[1]!.params.messages.at(-1)!;
    const content = (msg.role !== 'system' ? msg.content : []) as Array<BetaToolResultBlockParam | { type: 'text'; text: string }>;
    assert.equal(content[0]!.type, 'tool_result');
    assert.equal(content.length, 2);
    const note = content[1] as { type: string; text: string };
    assert.equal(note.type, 'text');
    const lines = note.text.split('\n');
    assert.ok(lines.length >= 1);
    for (const l of lines) assert.equal(l, timerFallbackNote('battle-gen9randombattle-9', 'Thunderbolt'));
  });
});
