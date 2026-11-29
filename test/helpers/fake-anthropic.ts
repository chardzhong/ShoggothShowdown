/**
 * Test helper: a scriptable fake of the Anthropic client (`AnthropicLike`) for ClaudeAgent tests.
 * Claude is never called in tests. Each response is produced by a function of the request, so a
 * scripted "model" can read earlier tool results and decide what to do next. Every request is
 * recorded (deep-copied, plus its exact JSON) for assertions.
 */
import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaStopReason,
  BetaTextBlock,
  BetaThinkingBlock,
  BetaToolResultBlockParam,
  BetaToolUseBlock,
  BetaUsage,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { AnthropicLike, BetaMessageCreateParamsNonStreaming } from '../../src/llm/agent.js';

export interface FakeResponse {
  content: BetaContentBlock[];
  /** Default: 'tool_use' if the content has a tool_use block, else 'end_turn'. */
  stop_reason?: BetaStopReason;
  stop_details?: BetaMessage['stop_details'];
  usage?: Partial<Pick<BetaUsage, 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens' | 'iterations'>>;
  model?: string;
  /** Wait this long before answering (aborts like the SDK when the request's signal fires). */
  delayMs?: number;
}

export interface FakeTurnContext {
  /** 0-based index of this request. */
  index: number;
  /** All requests so far, including this one. */
  requests: RecordedRequest[];
  /** The request's AbortSignal, if any. */
  signal?: AbortSignal;
}

/** Produce the next response from the request (throw to simulate an API error). */
export type FakeScript = (req: BetaMessageCreateParamsNonStreaming, ctx: FakeTurnContext) => FakeResponse | Promise<FakeResponse>;

export interface RecordedRequest {
  /** Deep copy of the params as they were when create() was called. */
  params: BetaMessageCreateParamsNonStreaming;
  /** JSON of the params at call time (byte-level comparisons). */
  json: string;
  hadSignal: boolean;
  at: number;
}

let idCounter = 0;
export function nextId(prefix = 'toolu_fake_'): string {
  return `${prefix}${(++idCounter).toString().padStart(4, '0')}`;
}

export function text(t: string): BetaTextBlock {
  return { type: 'text', text: t, citations: null };
}

export function thinking(t: string, signature = 'sig-fake'): BetaThinkingBlock {
  return { type: 'thinking', thinking: t, signature };
}

/** A custom-tool call (no toolset_name). */
export function toolUse(name: string, input: unknown = {}, id = nextId()): BetaToolUseBlock {
  return { type: 'tool_use', id, name, input };
}

/** A browser toolset member call (toolset_name "browser"). */
export function browserUse(name: string, input: unknown = {}, id = nextId()): BetaToolUseBlock {
  return { type: 'tool_use', id, name, input, toolset_name: 'browser' };
}

export function message(r: FakeResponse, index: number, defaultModel: string): BetaMessage {
  const hasTool = r.content.some((b) => b.type === 'tool_use');
  const usage: BetaUsage = {
    cache_creation: null,
    cache_creation_input_tokens: r.usage?.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: r.usage?.cache_read_input_tokens ?? 0,
    fallback_credit: null,
    inference_geo: null,
    input_tokens: r.usage?.input_tokens ?? 1000,
    iterations: r.usage?.iterations ?? null,
    output_tokens: r.usage?.output_tokens ?? 100,
    output_tokens_details: null,
    server_tool_use: null,
    service_tier: 'standard',
    speed: 'standard',
  };
  return {
    id: `msg_fake_${index}`,
    container: null,
    content: r.content,
    context_management: null,
    diagnostics: null,
    model: r.model ?? defaultModel,
    role: 'assistant',
    stop_details: r.stop_details ?? null,
    stop_reason: r.stop_reason ?? (hasTool ? 'tool_use' : 'end_turn'),
    stop_sequence: null,
    type: 'message',
    usage,
  };
}

function abortError(): Error {
  return new Anthropic.APIUserAbortError();
}

export class FakeAnthropic implements AnthropicLike {
  readonly requests: RecordedRequest[] = [];
  readonly beta: AnthropicLike['beta'];
  private readonly script: FakeScript;

  /** `script`: a function of the request, or a fixed list of responses (one per request). */
  constructor(script: FakeScript | FakeResponse[]) {
    if (Array.isArray(script)) {
      const list = script;
      this.script = (_req, ctx) => {
        const r = list[ctx.index];
        if (!r) throw new Error(`FakeAnthropic: no scripted response for request #${ctx.index}`);
        return r;
      };
    } else this.script = script;
    this.beta = { messages: { create: (params, options) => this.create(params, options) } };
  }

  get lastRequest(): BetaMessageCreateParamsNonStreaming | undefined {
    return this.requests.at(-1)?.params;
  }

  private async create(params: BetaMessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }): Promise<BetaMessage> {
    const json = JSON.stringify(params);
    const rec: RecordedRequest = { params: JSON.parse(json) as BetaMessageCreateParamsNonStreaming, json, hadSignal: !!options?.signal, at: Date.now() };
    this.requests.push(rec);
    const signal = options?.signal;
    if (signal?.aborted) throw abortError();
    const index = this.requests.length - 1;
    const r = await this.script(rec.params, { index, requests: this.requests, signal });
    if (r.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, r.delayMs);
        const onAbort = () => {
          clearTimeout(t);
          reject(abortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (signal?.aborted) throw abortError();
    return message(r, index, params.model);
  }
}

// ---------------------------------------------------------------------------
// Reading requests (for scripted models and assertions)
// ---------------------------------------------------------------------------

function blocks(m: BetaMessageParam | undefined): BetaContentBlockParam[] {
  if (!m || m.role === 'system') return [];
  return typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
}

/** The tool_result blocks of the request's last user message. */
export function lastToolResults(req: BetaMessageCreateParamsNonStreaming): BetaToolResultBlockParam[] {
  const last = req.messages.at(-1);
  if (!last || last.role !== 'user') return [];
  return blocks(last).filter((b): b is BetaToolResultBlockParam => b.type === 'tool_result');
}

/** Text of a tool_result block. */
export function resultText(r: BetaToolResultBlockParam): string {
  if (typeof r.content === 'string') return r.content;
  return (r.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('\n');
}

/** The text blocks of the last user message that are not tool results (harness notes, the goal). */
export function lastUserTexts(req: BetaMessageCreateParamsNonStreaming): string[] {
  const last = req.messages.at(-1);
  if (!last || last.role !== 'user') return [];
  return blocks(last)
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text);
}

/** Every tool_use block Claude sent so far in the conversation (in order). */
export function allToolUses(req: BetaMessageCreateParamsNonStreaming): BetaToolUseBlock[] {
  return req.messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => blocks(m))
    .filter((b): b is BetaToolUseBlock => b.type === 'tool_use') as BetaToolUseBlock[];
}

/** The tool_use block a result answers. */
export function callFor(req: BetaMessageCreateParamsNonStreaming, result: BetaToolResultBlockParam): BetaToolUseBlock | undefined {
  return allToolUses(req).find((b) => b.id === result.tool_use_id);
}
