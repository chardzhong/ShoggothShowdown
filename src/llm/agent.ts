/**
 * ClaudeAgent – the autonomous player: a manual tool-use loop over the Anthropic Messages API
 * (`client.beta.messages.create`, model claude-opus-5-5) that plays Pokémon Showdown through the
 * real web client.
 *
 * Tools offered to Claude (identical on every request so prompt caching works):
 *  - Anthropic's browser use toolset (`browser_toolset_20260801`, executed client-side by
 *    BrowserToolsetExecutor) – screenshot, read_page, find, left_click by ref, type, key, …
 *  - the Showdown shortcuts and site-data tools from ./tools.ts (the generic page tools from
 *    ./tools.ts replace the browser toolset when it is turned off).
 *
 * The loop: the assistant message is always `response.content` appended unchanged (thinking and
 * fallback blocks included – the conversation is append-only). On `tool_use` every call is run in
 * order; after the first failure the remaining calls are answered with HALT_TEXT (the halt rule).
 * All results of a turn go into ONE user message (browser results echo `toolset_name: "browser"`),
 * followed by an optional `[harness] …` text block. `pause_turn` is resent, `max_tokens` gets a
 * "continue more concisely" note (any cut-off calls are answered as not executed), `refusal` stops.
 *
 * Timer safety net: while the agent waits for the API, open battles are polled cheaply; when it is
 * our decision, the turn timer is on and it is about to run out, a heuristic choice is made through
 * the UI (never while Claude's own tool calls run) and Claude is told in its next user message.
 */
import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaClearToolUses20250919Edit,
  BetaContentBlock,
  BetaImageBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  BetaToolResultBlockParam,
  BetaToolUnion,
  BetaToolUseBlock,
  BetaUsage,
  MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { BROWSER_MEMBERS, BROWSER_TOOLSET_NAME, BrowserToolsetExecutor, HALT_TEXT, browserToolsetDefinition, errorResult, haltResult } from '../browser/toolset.js';
import { DEFAULT_MODEL, roomUrl } from '../config.js';
import { SiteData } from '../data/site-data.js';
import { activeBattles, observeBattle } from '../site/battle.js';
import type { ShowdownSite } from '../site/site.js';
import type { BattleObservation, Logger, ToolResult } from '../types.js';
import { createLogger } from '../util/logger.js';
import { playHeuristicTurn } from './heuristic.js';
import { SYSTEM_PROMPT, goalMessage } from './prompt.js';
import {
  DEFAULT_POLICY,
  createAgentState,
  runTool,
  toolInputJsonSchema,
  type AgentEvent,
  type AgentRunResult,
  type AgentState,
  type CredentialsProvider,
  type Effort,
  type ShoggothTool,
  type ToolContext,
  type ToolPolicy,
} from './tool-types.js';
import { createToolContext, createTools } from './tools.js';

export type { BetaMessageCreateParamsNonStreaming };

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

/** The part of the Anthropic client the agent uses (tests inject a fake). */
export interface AnthropicLike {
  beta: {
    messages: {
      create(params: BetaMessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }): Promise<BetaMessage>;
    };
  };
}

export interface ClaudeAgentOptions {
  site: ShowdownSite;
  data?: SiteData;
  /** Default: `new Anthropic()` (credentials from the environment), created on the first request. */
  client?: AnthropicLike;
  /** Default 'claude-opus-5-5'. */
  model?: string;
  /** Default 'medium'. */
  effort?: Effort;
  /** Default 16000. */
  maxTokens?: number;
  policy?: Partial<ToolPolicy>;
  credentials?: CredentialsProvider;
  logger?: Logger;
  /** Offer Anthropic's browser use toolset (default true); false offers the generic page tools instead. */
  useBrowserToolset?: boolean;
  /** Default: createTools(). */
  tools?: ShoggothTool[];
  /** Max API calls per run (default 400). */
  maxSteps?: number;
  /** Stop once the estimated spend of a run reaches this many USD. */
  maxCostUsd?: number;
  /** Make a heuristic choice when the battle timer is about to run out (default true). */
  timerSafety?: boolean;
  /** Seconds left on the turn timer at which the safety net acts (default 20). */
  timerSafetySeconds?: number;
  /** How often the safety net polls the battle while waiting for the API (default 3000 ms). */
  timerPollMs?: number;
  /** A custom safety net (tests / advanced use). Default: one built from `site` and `data`. */
  timerSafetyNet?: TimerSafetyNet;
  /** Ask for summarized thinking and emit it as 'thinking' events (default false: thinking display omitted). */
  showThinking?: boolean;
  onEvent?: (e: AgentEvent) => void;
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Request constants and pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export const DEFAULT_MAX_TOKENS = 16_000;
export const DEFAULT_MAX_STEPS = 400;
export const DEFAULT_EFFORT: Effort = 'medium';
export const DEFAULT_TIMER_SAFETY_SECONDS = 20;
export const DEFAULT_TIMER_POLL_MS = 3_000;
export const AGENT_BETAS = ['server-side-fallback-2026-07-01', 'context-management-2025-06-27'] as const;

/** Server-side clearing of old tool results once the prompt grows past ~80k input tokens. */
export const CONTEXT_EDIT: BetaClearToolUses20250919Edit = {
  type: 'clear_tool_uses_20250919',
  trigger: { type: 'input_tokens', value: 80_000 },
  keep: { type: 'tool_uses', value: 6 },
  clear_at_least: { type: 'input_tokens', value: 20_000 },
};

/** USD per million tokens. Unknown models (e.g. a fallback) are estimated at claude-opus-5-5 rates. */
export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const PRICING: Record<string, ModelPricing> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

export function pricingFor(model: string | undefined): ModelPricing {
  return (model && PRICING[model]) || PRICING['claude-opus-5-5']!;
}

export interface UsageTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function usageTokens(usage: Pick<BetaUsage, 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'> | null | undefined): UsageTokens {
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
  };
}

/** Estimated cost of one response in USD (cache writes at 1.25× input, cache reads at the cache-read rate). */
export function estimateCostUsd(t: UsageTokens, model?: string): number {
  const p = pricingFor(model);
  return (t.inputTokens * p.input + t.outputTokens * p.output + t.cacheReadTokens * p.cacheRead + t.cacheWriteTokens * p.cacheWrite) / 1_000_000;
}

/** `[harness]` note telling Claude that the timer safety net chose for it. */
export function timerFallbackNote(roomId: string, choice: string): string {
  return `[harness] The turn timer was about to run out in ${roomId}, so the fallback choice '${choice}' was made for you this turn.`;
}

export const MAX_TOKENS_NOTE =
  '[harness] Your last response hit the max_tokens limit and was cut off, so its unfinished tool calls (if any) were not run. Continue from where you were, more concisely: think less per step and make one or two tool calls per response.';

export const MAX_TOKENS_TOOL_TEXT = 'Not executed: your response hit the max_tokens limit before this call was complete.';

const DECISION_STATES = new Set(['move', 'switch', 'team-preview']);

/** Whether the safety net should choose now: our decision, timer on and at most `thresholdSeconds` left. */
export function timerFallbackNeeded(obs: Pick<BattleObservation, 'ended' | 'controls' | 'timer'>, thresholdSeconds: number): boolean {
  if (obs.ended) return false;
  if (!DECISION_STATES.has(obs.controls.state)) return false;
  if (!obs.timer.on || obs.timer.secondsLeft === undefined) return false;
  return obs.timer.secondsLeft <= thresholdSeconds;
}

/** Text of a result's text blocks (for events and logs). */
export function toolResultText(r: BetaToolResultBlockParam): string {
  if (typeof r.content === 'string') return r.content;
  return (r.content ?? [])
    .map((b) => (b.type === 'text' ? b.text : b.type === 'browser_state' ? `[browser_state: ${b.tabs.length} tab(s)]` : ''))
    .filter(Boolean)
    .join('\n');
}

export function toolResultHasImage(r: BetaToolResultBlockParam): boolean {
  return Array.isArray(r.content) && r.content.some((b) => b.type === 'image');
}

const RESULT_MAX_CHARS = 100_000;
/** tool_result events carry at most this much of the result text (the model gets all of it). */
const EVENT_TEXT_MAX = 4_000;

/** A ShoggothTool ToolResult as a tool_result block (text, plus an image block for images). */
export function toToolResultBlock(toolUseId: string, res: ToolResult): BetaToolResultBlockParam {
  let text = res.text?.trim() ? res.text : res.isError ? 'Error (no details).' : '(no output)';
  if (text.length > RESULT_MAX_CHARS) text = `${text.slice(0, RESULT_MAX_CHARS)}\n[… output truncated at ${RESULT_MAX_CHARS} characters]`;
  const content: Array<BetaTextBlockParam | BetaImageBlockParam> = [{ type: 'text', text }];
  if (res.image) content.push({ type: 'image', source: { type: 'base64', media_type: res.image.mediaType, data: res.image.data } });
  const block: BetaToolResultBlockParam = { type: 'tool_result', tool_use_id: toolUseId, content };
  if (res.isError) block.is_error = true;
  return block;
}

/** The is_error result for a call skipped by the halt rule (browser calls echo toolset_name). */
export function skippedResult(block: Pick<BetaToolUseBlock, 'id' | 'toolset_name'>, text = HALT_TEXT): BetaToolResultBlockParam {
  if (block.toolset_name === BROWSER_TOOLSET_NAME) {
    return text === HALT_TEXT ? haltResult(block.id) : { ...haltResult(block.id), content: [{ type: 'text', text }] };
  }
  return { type: 'tool_result', tool_use_id: block.id, is_error: true, content: [{ type: 'text', text }] };
}

const SECRET_KEY = /pass(word|wd)?|secret|token|api[_-]?key/i;

/** Copy of a tool input with password-like fields masked (for events and logs). */
export function redactInput(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  if (Array.isArray(input)) return input.map(redactInput);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) out[k] = SECRET_KEY.test(k) ? '***' : redactInput(v);
  return out;
}

function oneLine(s: string, max = 300): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Timer safety net
// ---------------------------------------------------------------------------

export interface TimerFallback {
  roomId: string;
  choice: string;
  turn: number;
  secondsLeft: number;
}

/** What the safety net needs from an observation. */
export type ObservedBattle = Pick<BattleObservation, 'turn' | 'ended' | 'controls' | 'timer'>;

export interface TimerSafetyNetOptions {
  site: ShowdownSite;
  data: SiteData;
  /** Default 20. */
  thresholdSeconds?: number;
  /** Default 3000. */
  intervalMs?: number;
  logger?: Logger;
  /** Battles to check, most relevant first (default: open battle rooms, `preferred()` first). */
  rooms?: () => Promise<string[]>;
  /** The battle the agent is focused on (checked first). */
  preferred?: () => string | undefined;
  /** Cheap observation (default observeBattle without tooltips, one log line). */
  observe?: (roomId: string) => Promise<ObservedBattle>;
  /** Make the fallback choice (default playHeuristicTurn). Returns a description of the choice. */
  fallback?: (roomId: string) => Promise<string>;
}

/**
 * Polls battles while the agent waits for the API and makes a heuristic choice through the UI when
 * the turn timer is about to run out. At most two attempts per room/turn/decision.
 */
export class TimerSafetyNet {
  readonly thresholdSeconds: number;
  readonly intervalMs: number;
  private readonly logger: Logger;
  private readonly rooms: () => Promise<string[]>;
  private readonly observe: NonNullable<TimerSafetyNetOptions['observe']>;
  private readonly fallback: (roomId: string) => Promise<string>;
  private readonly attempts = new Map<string, number>();

  constructor(opts: TimerSafetyNetOptions) {
    const { site, data } = opts;
    this.thresholdSeconds = opts.thresholdSeconds ?? DEFAULT_TIMER_SAFETY_SECONDS;
    this.intervalMs = opts.intervalMs ?? DEFAULT_TIMER_POLL_MS;
    this.logger = opts.logger ?? site.logger;
    this.rooms =
      opts.rooms ??
      (async () => {
        const open = await activeBattles(site);
        const cur = opts.preferred?.();
        const ordered = cur && open.includes(cur) ? [cur, ...open.filter((r) => r !== cur)] : open;
        return ordered.slice(0, 4);
      });
    this.observe = opts.observe ?? ((roomId) => observeBattle(site, roomId, { maxLogLines: 1 }));
    this.fallback = opts.fallback ?? ((roomId) => playHeuristicTurn(site, data, roomId));
  }

  /** One pass over the battles. Never throws. */
  async check(): Promise<TimerFallback[]> {
    const made: TimerFallback[] = [];
    let rooms: string[];
    try {
      rooms = await this.rooms();
    } catch (err) {
      this.logger.debug('timer safety net: could not list battles:', errorMessage(err));
      return made;
    }
    for (const roomId of rooms) {
      let obs: ObservedBattle;
      try {
        obs = await this.observe(roomId);
      } catch (err) {
        this.logger.debug(`timer safety net: could not observe ${roomId}:`, errorMessage(err));
        continue;
      }
      if (!timerFallbackNeeded(obs, this.thresholdSeconds)) continue;
      const key = `${roomId}#${obs.turn}#${obs.controls.state}`;
      const tries = this.attempts.get(key) ?? 0;
      if (tries >= 2) continue;
      this.attempts.set(key, tries + 1);
      const secondsLeft = obs.timer.secondsLeft ?? 0;
      this.logger.warn(`timer safety net: ${secondsLeft}s left in ${roomId} (turn ${obs.turn}) – making a fallback choice`);
      try {
        const choice = await this.fallback(roomId);
        made.push({ roomId, choice, turn: obs.turn, secondsLeft });
      } catch (err) {
        this.logger.warn(`timer safety net: fallback choice in ${roomId} failed:`, errorMessage(err));
      }
    }
    return made;
  }

  /**
   * Check now and then every `intervalMs` until `stop()` is called; `onFallback` hears of each choice
   * as soon as it is made. `stop()` resolves – with every fallback made – only after an in-flight
   * check has finished, so nothing clicks afterwards.
   */
  watch(onFallback?: (f: TimerFallback) => void): { stop(): Promise<TimerFallback[]> } {
    const made: TimerFallback[] = [];
    const stopper = new AbortController();
    const loop = (async () => {
      while (!stopper.signal.aborted) {
        for (const f of await this.check()) {
          made.push(f);
          try {
            onFallback?.(f);
          } catch (err) {
            this.logger.debug('timer safety net: onFallback threw:', errorMessage(err));
          }
        }
        await sleep(this.intervalMs, stopper.signal);
      }
    })();
    return {
      stop: async () => {
        stopper.abort();
        await loop;
        return made;
      },
    };
  }
}

// ---------------------------------------------------------------------------
// The agent
// ---------------------------------------------------------------------------

interface BattleRecord {
  roomId: string;
  url: string;
  result?: string;
  ended: boolean;
}

interface RunState {
  messages: BetaMessageParam[];
  steps: number;
  totalCostUsd: number;
  lastText: string;
  notes: string[];
  battles: Map<string, BattleRecord>;
  /** Battle rooms that were already over when the run started (never reported). */
  stale: Set<string>;
  /** finishedBattles entries that predate the run. */
  finishedBefore: Set<string>;
}

class StopRun extends Error {
  constructor(readonly reason: AgentRunResult['stopReason'], message?: string) {
    super(message ?? reason);
  }
}

export class ClaudeAgent {
  readonly site: ShowdownSite;
  readonly logger: Logger;
  readonly model: string;
  readonly effort: Effort;
  readonly maxTokens: number;
  readonly policy: ToolPolicy;
  readonly credentials: CredentialsProvider;
  readonly useBrowserToolset: boolean;
  readonly maxSteps: number;
  readonly maxCostUsd?: number;
  readonly timerSafety: boolean;
  readonly timerSafetySeconds: number;
  readonly showThinking: boolean;
  /** Shared tool state (log cursors, current battle, finished battles); kept across runs. */
  readonly state: AgentState;

  private readonly opts: ClaudeAgentOptions;
  private clientInstance?: AnthropicLike;
  private dataInstance?: SiteData;
  private ctxInstance?: ToolContext;
  private timerNet?: TimerSafetyNet;
  private browser?: BrowserToolsetExecutor;
  private readonly offered: ShoggothTool[];
  private readonly toolMap: Map<string, ShoggothTool>;
  private readonly toolDefs: BetaToolUnion[];
  private running = false;
  private lastMessages: BetaMessageParam[] = [];

  constructor(opts: ClaudeAgentOptions) {
    this.opts = opts;
    this.site = opts.site;
    this.logger = opts.logger ?? createLogger(undefined, 'agent');
    this.model = opts.model ?? DEFAULT_MODEL;
    this.effort = opts.effort ?? DEFAULT_EFFORT;
    this.maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.policy = { ...DEFAULT_POLICY, ...opts.policy };
    this.credentials = opts.credentials ?? {};
    this.useBrowserToolset = opts.useBrowserToolset ?? true;
    this.maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
    this.maxCostUsd = opts.maxCostUsd;
    this.timerSafety = opts.timerSafety ?? true;
    this.timerSafetySeconds = opts.timerSafetySeconds ?? DEFAULT_TIMER_SAFETY_SECONDS;
    this.showThinking = !!opts.showThinking;
    this.clientInstance = opts.client;
    this.dataInstance = opts.data;
    this.state = createAgentState();

    const all = opts.tools ?? createTools();
    this.offered = [];
    for (const t of all) {
      if (this.useBrowserToolset && t.kind === 'generic') continue;
      if (this.useBrowserToolset && (BROWSER_MEMBERS as readonly string[]).includes(t.name)) {
        this.logger.warn(`tool "${t.name}" clashes with a browser toolset member and is not offered`);
        continue;
      }
      if (this.offered.some((o) => o.name === t.name)) {
        this.logger.warn(`duplicate tool name "${t.name}" – only the first is offered`);
        continue;
      }
      this.offered.push(t);
    }
    this.toolMap = new Map(this.offered.map((t) => [t.name, t]));
    const defs: BetaToolUnion[] = [];
    if (this.useBrowserToolset) defs.push(browserToolsetDefinition());
    for (const t of this.offered) defs.push({ name: t.name, description: t.description, input_schema: { ...toolInputJsonSchema(t), type: 'object' } });
    this.toolDefs = defs;
  }

  /** The `tools` array sent on every request. */
  get toolDefinitions(): readonly BetaToolUnion[] {
    return this.toolDefs;
  }

  /** The conversation of the current (or last) run, exactly as sent to the API (read-only). */
  get history(): readonly BetaMessageParam[] {
    return this.lastMessages;
  }

  /** Names of the ShoggothTools offered to Claude. */
  get toolNames(): string[] {
    return this.offered.map((t) => t.name);
  }

  private get client(): AnthropicLike {
    // the SDK retries 408/409/429/5xx and connection errors itself
    this.clientInstance ??= new Anthropic({ maxRetries: 4, timeout: Math.max(600_000, Math.ceil((3_600_000 * this.maxTokens) / 128_000) + 60_000) });
    return this.clientInstance;
  }

  private get data(): SiteData {
    this.dataInstance ??= new SiteData(this.site);
    return this.dataInstance;
  }

  private get ctx(): ToolContext {
    if (this.ctxInstance) return this.ctxInstance;
    this.ctxInstance = createToolContext({
      site: this.site,
      data: this.data,
      logger: this.logger,
      policy: this.policy,
      credentials: this.credentials,
      state: this.state,
      signal: this.opts.signal,
    });
    return this.ctxInstance;
  }

  private get signal(): AbortSignal | undefined {
    return this.opts.signal;
  }

  private emit(e: AgentEvent): void {
    try {
      this.opts.onEvent?.(e);
    } catch (err) {
      this.logger.debug('onEvent handler threw:', errorMessage(err));
    }
  }

  /** The request for the current history (everything but `messages` is identical on every call). */
  buildRequest(messages: BetaMessageParam[]): BetaMessageCreateParamsNonStreaming {
    return {
      model: this.model,
      max_tokens: this.maxTokens,
      system: SYSTEM_PROMPT,
      tools: this.toolDefs,
      messages: [...messages],
      output_config: { effort: this.effort },
      thinking: { type: 'adaptive', display: this.showThinking ? 'summarized' : 'omitted' },
      betas: [...AGENT_BETAS],
      fallbacks: 'default',
      context_management: { edits: [CONTEXT_EDIT] },
      cache_control: { type: 'ephemeral' },
    };
  }

  /** The first user message of a run. */
  firstMessage(goal: string, extra: { format?: string; username?: string } = {}): string {
    const notes: string[] = [];
    const override = this.site.options?.serverOverride;
    if (override) notes.push(`This browser is connected to a test server (${override.host}:${override.port}), not the official one.`);
    if (this.credentials.username && !extra.username) {
      notes.push(`Login credentials for "${this.credentials.username}" are configured: use the login tool to log in (it fills in the password; you never need it).`);
    }
    return goalMessage({
      goal,
      username: extra.username,
      format: extra.format,
      allowLadder: this.policy.allowLadder,
      allowChat: this.policy.allowChat,
      allowedOpponents: this.policy.allowedOpponents,
      serverNote: notes.length ? notes.join('\n') : undefined,
    });
  }

  /** Run one goal to completion. Never throws for API/tool failures: see `stopReason` / `error`. */
  async run(goal: string, extra: { format?: string; username?: string } = {}): Promise<AgentRunResult> {
    if (this.running) throw new Error('ClaudeAgent.run() is already in progress on this agent.');
    this.running = true;
    const run: RunState = {
      messages: [{ role: 'user', content: this.firstMessage(goal, extra) }],
      steps: 0,
      totalCostUsd: 0,
      lastText: '',
      notes: [],
      battles: new Map(),
      stale: new Set(),
      finishedBefore: new Set(Object.keys(this.state.finishedBattles)),
    };
    this.lastMessages = run.messages;
    const finish = (stopReason: AgentRunResult['stopReason'], error?: string): AgentRunResult => {
      const result: AgentRunResult = {
        finalText: run.lastText,
        stopReason,
        steps: run.steps,
        totalCostUsd: run.totalCostUsd,
        battles: [...run.battles.values()].map((b) => (b.result !== undefined ? { roomId: b.roomId, url: b.url, result: b.result } : { roomId: b.roomId, url: b.url })),
      };
      if (error) result.error = error;
      this.logger.info(`agent stopped: ${stopReason} after ${run.steps} step(s), ~$${run.totalCostUsd.toFixed(4)}${error ? ` – ${error}` : ''}`);
      return result;
    };
    try {
      await this.syncBattles(run, true);
      await this.loop(run);
      return finish('end_turn');
    } catch (err) {
      if (err instanceof StopRun) return finish(err.reason, err.reason === 'error' ? err.message : undefined);
      if (this.signal?.aborted) return finish('aborted');
      const msg = errorMessage(err);
      this.emit({ type: 'error', message: msg });
      return finish('error', msg);
    } finally {
      this.running = false;
      const browser = this.browser;
      this.browser = undefined;
      await browser?.dispose().catch(() => {});
    }
  }

  private checkLimits(run: RunState): void {
    if (this.signal?.aborted) throw new StopRun('aborted');
    if (run.steps >= this.maxSteps) throw new StopRun('max_steps');
    if (this.maxCostUsd !== undefined && run.totalCostUsd >= this.maxCostUsd) throw new StopRun('max_cost');
  }

  private async loop(run: RunState): Promise<void> {
    for (;;) {
      this.checkLimits(run);
      const response = await this.callApi(run);
      run.steps++;
      // append-only history: the content goes back exactly as it came
      run.messages.push({ role: 'assistant', content: response.content });
      this.accountUsage(run, response);
      this.reportContent(run, response.content);
      const toolUses = response.content.filter((b): b is BetaToolUseBlock => b.type === 'tool_use');
      switch (response.stop_reason) {
        case 'end_turn':
        case 'stop_sequence':
          return;
        case 'refusal': {
          const d = response.stop_details;
          const what = `Claude declined to continue (refusal${d?.category ? `, category ${d.category}` : ''})${d?.explanation ? `: ${d.explanation}` : ''}`;
          this.logger.warn(what, d ? JSON.stringify({ category: d.category, explanation: d.explanation }) : '');
          this.emit({ type: 'warning', message: what });
          throw new StopRun('refusal');
        }
        case 'pause_turn':
          if (!toolUses.length) {
            this.logger.debug('pause_turn: resending to let Claude continue');
            continue;
          }
          await this.answerToolUses(run, toolUses);
          continue;
        case 'tool_use':
          if (!toolUses.length) {
            this.emit({ type: 'warning', message: 'stop_reason was tool_use but the response had no tool calls; stopping.' });
            return;
          }
          await this.answerToolUses(run, toolUses);
          continue;
        case 'max_tokens': {
          this.logger.warn(`response hit max_tokens (${this.maxTokens}); asking Claude to continue more concisely`);
          this.emit({ type: 'warning', message: `Response hit max_tokens (${this.maxTokens}); asked Claude to continue more concisely.` });
          const content: Array<BetaToolResultBlockParam | BetaTextBlockParam> = toolUses.map((b) => skippedResult(b, MAX_TOKENS_TOOL_TEXT));
          content.push({ type: 'text', text: [MAX_TOKENS_NOTE, ...run.notes.splice(0)].join('\n') });
          run.messages.push({ role: 'user', content });
          continue;
        }
        default: {
          const msg = `Unexpected stop_reason ${JSON.stringify(response.stop_reason)} – stopping.`;
          this.emit({ type: 'error', message: msg });
          throw new StopRun('error', msg);
        }
      }
    }
  }

  /** One API call; the timer safety net runs while it is in flight. */
  private async callApi(run: RunState): Promise<BetaMessage> {
    const params = this.buildRequest(run.messages);
    const watcher = this.timerSafety
      ? this.timerSafetyNet().watch((f) => {
          this.emit({ type: 'timer_fallback', roomId: f.roomId, choice: f.choice });
          run.notes.push(timerFallbackNote(f.roomId, f.choice));
        })
      : undefined;
    try {
      return await this.client.beta.messages.create(params, this.signal ? { signal: this.signal } : undefined);
    } catch (err) {
      if (this.signal?.aborted || err instanceof Anthropic.APIUserAbortError) throw new StopRun('aborted');
      let msg: string;
      if (err instanceof Anthropic.APIError) msg = `Anthropic API error${err.status ? ` ${err.status}` : ''}: ${err.message}`;
      else msg = `Anthropic API request failed: ${errorMessage(err)}`;
      this.logger.error(msg);
      this.emit({ type: 'error', message: msg });
      throw new StopRun('error', msg);
    } finally {
      // the net never acts while Claude's own tool calls run: wait for an in-flight check to finish
      await watcher?.stop();
    }
  }

  private timerSafetyNet(): TimerSafetyNet {
    this.timerNet ??= this.opts.timerSafetyNet ?? new TimerSafetyNet({
      site: this.site,
      data: this.data,
      thresholdSeconds: this.timerSafetySeconds,
      intervalMs: this.opts.timerPollMs,
      logger: this.logger,
      preferred: () => this.state.currentBattle,
    });
    return this.timerNet;
  }

  private accountUsage(run: RunState, response: BetaMessage): void {
    const t = usageTokens(response.usage);
    const costUsd = estimateCostUsd(t, response.model ?? this.model);
    run.totalCostUsd += costUsd;
    this.emit({ type: 'usage', ...t, costUsd, totalCostUsd: run.totalCostUsd });
    this.logger.debug(
      `usage: in ${t.inputTokens} (+${t.cacheReadTokens} cached, +${t.cacheWriteTokens} written), out ${t.outputTokens} → ~$${costUsd.toFixed(4)} (run ~$${run.totalCostUsd.toFixed(4)})`,
    );
  }

  private reportContent(run: RunState, content: BetaContentBlock[]): void {
    const texts: string[] = [];
    for (const b of content) {
      if (b.type === 'thinking') {
        if (b.thinking.trim()) {
          this.emit({ type: 'thinking', text: b.thinking });
          (this.showThinking ? this.logger.info : this.logger.debug).call(this.logger, `thinking: ${oneLine(b.thinking, 500)}`);
        }
      } else if (b.type === 'text') {
        if (b.text.trim()) {
          texts.push(b.text);
          this.emit({ type: 'text', text: b.text });
          this.logger.info(`claude: ${oneLine(b.text, 500)}`);
        }
      } else if (b.type === 'fallback') {
        const msg = `${b.from.model} declined${b.trigger?.category ? ` (${b.trigger.category})` : ''}; ${b.to.model} continued this turn.`;
        this.logger.warn(msg);
        this.emit({ type: 'warning', message: msg });
      }
    }
    if (texts.length) run.lastText = texts.join('\n\n');
  }

  /** Execute a turn's tool calls and append their results (plus harness notes) as one user message. */
  private async answerToolUses(run: RunState, toolUses: BetaToolUseBlock[]): Promise<void> {
    const results = await this.executeTools(toolUses);
    const content: Array<BetaToolResultBlockParam | BetaTextBlockParam> = [...results];
    if (run.notes.length) content.push({ type: 'text', text: run.notes.splice(0).join('\n') });
    run.messages.push({ role: 'user', content });
    await this.syncBattles(run, false);
  }

  /** Run calls in order; after the first failure the rest are answered with HALT_TEXT. */
  async executeTools(toolUses: BetaToolUseBlock[]): Promise<BetaToolResultBlockParam[]> {
    const results: BetaToolResultBlockParam[] = [];
    let failed = false;
    for (const block of toolUses) {
      if (this.signal?.aborted) throw new StopRun('aborted');
      if (failed) {
        results.push(skippedResult(block));
        this.logger.debug(`not executed (halt rule): ${block.name}`);
        continue;
      }
      const isBrowser = block.toolset_name === BROWSER_TOOLSET_NAME;
      const input = redactInput(block.input);
      this.emit({ type: 'tool_call', name: block.name, ...(isBrowser ? { toolset: BROWSER_TOOLSET_NAME } : {}), input });
      this.logger.info(`${isBrowser ? 'browser.' : ''}${block.name} ${oneLine(JSON.stringify(input) ?? '', 200)}`);
      const started = Date.now();
      let result = isBrowser ? await this.runBrowserTool(block) : await this.runShoggothTool(block);
      result = this.redactResult(result);
      const ms = Date.now() - started;
      const text = toolResultText(result);
      const shown = text.length > EVENT_TEXT_MAX ? `${text.slice(0, EVENT_TEXT_MAX)}…` : text;
      this.emit({ type: 'tool_result', name: block.name, isError: !!result.is_error, text: shown, hasImage: toolResultHasImage(result), ms });
      if (result.is_error) this.logger.info(`  ${block.name} failed in ${ms}ms: ${oneLine(text, 300)}`);
      else this.logger.debug(`  ${block.name} ok in ${ms}ms: ${oneLine(text, 200)}`);
      results.push(result);
      if (result.is_error) failed = true;
    }
    if (this.signal?.aborted) throw new StopRun('aborted');
    return results;
  }

  private async runBrowserTool(block: BetaToolUseBlock): Promise<BetaToolResultBlockParam> {
    if (!this.useBrowserToolset) return errorResult(block.id, 'The browser toolset is not enabled in this session; use the other tools.');
    this.browser ??= new BrowserToolsetExecutor({ site: this.site, logger: this.logger });
    return this.browser.run({ id: block.id, name: block.name, input: block.input }, this.signal);
  }

  private async runShoggothTool(block: BetaToolUseBlock): Promise<BetaToolResultBlockParam> {
    const tool = this.toolMap.get(block.name);
    if (!tool) {
      const names = this.offered.map((t) => t.name).join(', ');
      return toToolResultBlock(block.id, {
        isError: true,
        text: `Unknown tool "${oneLine(block.name, 100)}". Available tools: ${names || '(none)'}${this.useBrowserToolset ? ', plus the browser toolset' : ''}.`,
      });
    }
    return toToolResultBlock(block.id, await runTool(tool, this.ctx, block.input));
  }

  /** Mask the configured password if it ever shows up in a result (e.g. an input's value in read_page). */
  private redactResult(r: BetaToolResultBlockParam): BetaToolResultBlockParam {
    const pw = this.credentials.password;
    if (!pw || pw.length < 3) return r;
    const mask = (s: string) => (s.includes(pw) ? s.split(pw).join('[redacted]') : s);
    if (typeof r.content === 'string') return { ...r, content: mask(r.content) };
    if (!r.content) return r;
    return { ...r, content: r.content.map((b) => (b.type === 'text' ? { ...b, text: mask(b.text) } : b)) };
  }

  // ------------------------------------------------------------------ battles

  private battleUrl(roomId: string): string {
    try {
      return this.site.roomUrl(roomId);
    } catch {
      return roomUrl(this.site.options?.clientUrl ?? 'https://play.pokemonshowdown.com/', roomId);
    }
  }

  private startBattle(run: RunState, roomId: string): BattleRecord {
    const rec: BattleRecord = { roomId, url: this.battleUrl(roomId), ended: false };
    run.battles.set(roomId, rec);
    this.logger.info(`battle started: ${roomId} ${rec.url}`);
    this.emit({ type: 'battle', roomId, url: rec.url, event: 'started' });
    return rec;
  }

  private endBattle(rec: BattleRecord, summary: string): void {
    if (rec.ended) return;
    rec.ended = true;
    rec.result = summary;
    this.logger.info(`battle ended: ${rec.roomId} – ${summary}`);
    this.emit({ type: 'battle', roomId: rec.roomId, url: rec.url, event: 'ended', summary });
  }

  /** Detect new and finished battles (open battle rooms, the tools' state, and the rooms themselves). */
  private async syncBattles(run: RunState, initial: boolean): Promise<void> {
    let open: string[] = [];
    try {
      open = await activeBattles(this.site);
    } catch (err) {
      this.logger.debug('could not list battle rooms:', errorMessage(err));
    }
    const cur = this.state.currentBattle;
    const ids = [...open];
    if (cur && !open.includes(cur)) {
      // a battle the tools focused on but whose room is not (or no longer) listed
      if (initial) run.stale.add(cur);
      else if (!run.battles.has(cur) && this.state.finishedBattles[cur] === undefined) ids.push(cur);
    }
    for (const id of ids) {
      if (run.battles.has(id) || run.stale.has(id)) continue;
      if (initial) {
        const over = this.state.finishedBattles[id] !== undefined || (await this.observeEnded(id)) !== undefined;
        if (over) {
          run.stale.add(id);
          continue;
        }
      }
      this.startBattle(run, id);
    }
    for (const [id, summary] of Object.entries(this.state.finishedBattles)) {
      if (run.finishedBefore.has(id) || run.stale.has(id)) continue;
      const rec = run.battles.get(id) ?? this.startBattle(run, id);
      this.endBattle(rec, summary);
    }
    for (const rec of run.battles.values()) {
      if (rec.ended || !open.includes(rec.roomId)) continue;
      const summary = await this.observeEnded(rec.roomId);
      if (summary !== undefined) this.endBattle(rec, summary);
    }
  }

  /** The result line if the battle room shows that the battle is over. */
  private async observeEnded(roomId: string): Promise<string | undefined> {
    try {
      const obs = await observeBattle(this.site, roomId, { maxLogLines: 1 });
      if (!obs.ended) return undefined;
      if (obs.ended.tie) return 'tie';
      return `${obs.ended.winner ?? 'someone'} won${obs.ended.youWon ? ' (you won)' : ' (you lost)'}`;
    } catch {
      return undefined;
    }
  }
}
