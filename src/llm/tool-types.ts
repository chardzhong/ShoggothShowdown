/**
 * Contracts for the LLM-facing layer: the tool registry (shared by the Claude agent
 * and the MCP server) and the agent itself.
 */
import { z } from 'zod';
import type { ShowdownSite } from '../site/site.js';
import type { SiteData } from '../data/site-data.js';
import type { Logger, ToolResult } from '../types.js';

/** What the operator allows the LLM to do. Enforced by the tools, not just the prompt. */
export interface ToolPolicy {
  /** Allow searching the ladder (find_battle / clicking "Battle!"). Default false. */
  allowLadder: boolean;
  /** Allow sending chat messages / PMs. Default false. Read-only data commands (/dt …) are always allowed. */
  allowChat: boolean;
  /** If set, only challenge / accept challenges from these users (compared by toID). */
  allowedOpponents?: string[];
  /** Allow forfeiting. Default true. */
  allowForfeit: boolean;
}

export const DEFAULT_POLICY: ToolPolicy = { allowLadder: false, allowChat: false, allowForfeit: true };

/** Mutable per-session state the tools share (log cursors, current battle, …). */
export interface AgentState {
  /** Battle-log cursor per room so repeated observations show only new lines. */
  logCursors: Record<string, number>;
  /** The battle the agent is focused on, used when a tool's `room` is omitted. */
  currentBattle?: string;
  /** Battles that have ended (roomId → summary line). */
  finishedBattles: Record<string, string>;
}

export function createAgentState(): AgentState {
  return { logCursors: {}, finishedBattles: {} };
}

/** Credentials are given to the login tool by the harness; the model never sees a password. */
export interface CredentialsProvider {
  username?: string;
  password?: string;
}

export interface ToolContext {
  site: ShowdownSite;
  data: SiteData;
  logger: Logger;
  state: AgentState;
  policy: ToolPolicy;
  credentials: CredentialsProvider;
  signal?: AbortSignal;
}

/**
 * Tool kinds:
 *  - generic:  page-level primitives (look/click/type/…) – used by MCP clients; the Claude agent
 *              normally uses Anthropic's browser toolset instead.
 *  - showdown: Showdown UI shortcuts (they click the same UI a human would).
 *  - data:     information pulled from the site's own data.
 */
export type ToolKind = 'generic' | 'showdown' | 'data';

export interface ShoggothTool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  kind: ToolKind;
  description: string;
  schema: S;
  /** Must not throw: return { isError: true, text } on failure (runTool also guards this). */
  run(ctx: ToolContext, input: z.infer<S>): Promise<ToolResult>;
}

/** Define a tool with type inference for its input. */
export function defineTool<S extends z.ZodObject>(tool: ShoggothTool<S>): ShoggothTool<S> {
  return tool;
}

/** JSON Schema (draft 2020-12 style object) for a tool's input, suitable for the Claude API and MCP. */
export function toolInputJsonSchema(tool: ShoggothTool): Record<string, unknown> {
  const schema = z.toJSONSchema(tool.schema, { target: 'draft-2020-12', io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

/** Validate input and run a tool, converting any failure into an error result. */
export async function runTool(tool: ShoggothTool, ctx: ToolContext, rawInput: unknown): Promise<ToolResult> {
  const parsed = tool.schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(input)'}: ${i.message}`).join('; ');
    return { isError: true, text: `Invalid input for ${tool.name}: ${issues}` };
  }
  try {
    return await tool.run(ctx, parsed.data);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { isError: true, text: `${tool.name} failed: ${msg}` };
  }
}

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type AgentEvent =
  | { type: 'thinking'; text: string }
  /** Claude's commentary: a text block, or (progress: true) a between-tool progress note. */
  | { type: 'text'; text: string; progress?: boolean }
  | { type: 'tool_call'; name: string; toolset?: string; input: unknown }
  | { type: 'tool_result'; name: string; isError: boolean; text: string; hasImage: boolean; ms: number }
  | { type: 'usage'; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number; totalCostUsd: number }
  | { type: 'battle'; roomId: string; url: string; event: 'started' | 'ended'; summary?: string }
  | { type: 'timer_fallback'; roomId: string; choice: string; summary?: string }
  | { type: 'warning'; message: string }
  | { type: 'error'; message: string };

export interface AgentRunResult {
  finalText: string;
  stopReason: 'end_turn' | 'max_steps' | 'max_cost' | 'aborted' | 'refusal' | 'error';
  steps: number;
  totalCostUsd: number;
  battles: Array<{ roomId: string; url: string; result?: string }>;
  error?: string;
}
