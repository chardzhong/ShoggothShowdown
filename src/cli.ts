#!/usr/bin/env node
/**
 * shoggoth – command line for ShoggothShowdown.
 *
 *   shoggoth play        a Claude agent plays Pokémon Showdown through the real web client
 *   shoggoth mcp         MCP server (stdio) exposing the same browser tools to any MCP client
 *   shoggoth observe     print what the page / a battle looks like (no LLM)
 *   shoggoth selfplay    two local players (heuristic or Claude) battle on a LOCAL server
 *   shoggoth local-server  run a local Showdown server for development
 *
 * `main(argv)` is the testable entry point (returns the exit code); `parseCli(argv)` parses and
 * validates flags without side effects. Human-readable progress goes to stderr; results go to
 * stdout (except for `mcp`, where stdout is the MCP channel).
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as nodeUtil from 'node:util';
import { parseArgs } from 'node:util';
import { DEFAULT_FORMAT, DEFAULT_MODEL, toID } from './config.js';
import { SiteData } from './data/site-data.js';
import { portInUse, startLocalServer, type LocalServer } from './dev/local-server.js';
import { ClaudeAgent, GOAL_IMPOSSIBLE, browserGoneReason, type AnthropicLike, type ClaudeAgentOptions, type RunExtra } from './llm/agent.js';
import { playHeuristicBattle } from './llm/heuristic.js';
import type { AgentEvent, AgentRunResult, CredentialsProvider, Effort, ToolPolicy } from './llm/tool-types.js';
import { runMcpStdio } from './mcp/server.js';
import { navigate } from './site/actions.js';
import { activeBattles, leaveBattle, observeBattle, renderBattle } from './site/battle.js';
import { acceptChallenge, challenge, login, waitForBattleStart } from './site/lobby.js';
import { observeSite, renderSiteObservation } from './site/observe.js';
import { ShowdownSite, launchBrowser } from './site/site.js';
import type { BattleObservation, Logger, ServerOverride, SiteOptions } from './types.js';
import { createLogger, type LogLevel } from './util/logger.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export class CliError extends Error {
  override name = 'CliError';
  constructor(
    message: string,
    readonly exitCode = 2,
  ) {
    super(message);
  }
}

/** Which game server the browser talks to. */
export type ServerChoice =
  | { kind: 'official' }
  /** Start a local server (on `port`, else a free port). */
  | { kind: 'local'; port?: number }
  /** Use a local server that is already running on `port`. */
  | { kind: 'existing'; port: number };

export type PlayMode = { kind: 'challenge'; user: string } | { kind: 'accept'; from?: string } | { kind: 'ladder' };

export type PlayerKind = 'heuristic' | 'claude';

interface BrowserFlags {
  headed: boolean;
  slowMo?: number;
  verbose: boolean;
}

export interface PlayOptions extends BrowserFlags {
  goal?: string;
  format: string;
  mode?: PlayMode;
  games: number;
  username?: string;
  password?: string;
  model: string;
  effort: Effort;
  maxCostUsd?: number;
  maxSteps?: number;
  server: ServerChoice;
  allowChat: boolean;
  allowLadder: boolean;
  browserToolset: boolean;
  showThinking: boolean;
  json: boolean;
}

export interface McpCliOptions extends BrowserFlags {
  server: ServerChoice;
  allowLadder: boolean;
  allowChat: boolean;
  username?: string;
  password?: string;
}

export interface ObserveOptions extends BrowserFlags {
  server: ServerChoice;
  username?: string;
  password?: string;
  battle?: string;
  screenshot?: string;
  json: boolean;
}

export interface SelfplayOptions extends BrowserFlags {
  p1: PlayerKind;
  p2: PlayerKind;
  games: number;
  format: string;
  port?: number;
  model: string;
  effort: Effort;
  maxCostUsd?: number;
  maxSteps?: number;
  browserToolset: boolean;
  showThinking: boolean;
  json: boolean;
}

export type ParsedCli =
  | { command: 'help'; topic?: string }
  | { command: 'version' }
  | { command: 'play'; options: PlayOptions; notices: string[] }
  | { command: 'mcp'; options: McpCliOptions; notices: string[] }
  | { command: 'observe'; options: ObserveOptions; notices: string[] }
  | { command: 'selfplay'; options: SelfplayOptions; notices: string[] }
  | { command: 'local-server'; port: number; verbose: boolean; notices: string[] };

export interface CliIO {
  out(text: string): void;
  err(text: string): void;
}

export interface CliDeps {
  io?: CliIO;
  /** Environment for PS_USERNAME / PS_PASSWORD / ANTHROPIC_API_KEY (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Anthropic client (tests inject a fake; default: the SDK client from the environment). */
  client?: AnthropicLike;
  /** Logger for the library layers (default: stderr logger). */
  logger?: Logger;
  /** Abort the command from outside (tests). */
  signal?: AbortSignal;
  /** Install SIGINT/SIGTERM/SIGHUP handlers that stop the command gracefully (default true). */
  handleSignals?: boolean;
  /** `play`: open the web client (tests inject a stand-in; default: a browser launched for the CLI). */
  openSite?: (so: SiteOptions) => Promise<ShowdownSite>;
  /** `play`: create the agent (tests inject a fake; default `new ClaudeAgent(opts)`). */
  createAgent?: (opts: ClaudeAgentOptions) => PlayAgent;
  /** `play`: the open battle rooms (default activeBattles). */
  activeBattles?: (site: ShowdownSite) => Promise<string[]>;
  /** `play`: a cheap look at a battle room (default observeBattle with one log line). */
  observeBattle?: (site: ShowdownSite, roomId: string) => Promise<Pick<BattleObservation, 'ended' | 'controls'>>;
  /** `play`: play a battle to its end without Claude (default playHeuristicBattle). */
  playHeuristicBattle?: (
    site: ShowdownSite,
    data: SiteData,
    roomId: string,
    opts: { signal?: AbortSignal; onDecision?: (text: string) => void },
  ) => Promise<Pick<BattleObservation, 'ended'>>;
}

/** What `play` needs from the agent. */
export interface PlayAgent {
  run(goal: string, extra?: RunExtra): Promise<AgentRunResult>;
}

/** A battle Claude left in progress, which the harness then played out with the heuristic player (`play --json`: harnessFinished). */
export interface HarnessFinish {
  roomId: string;
  /** The result once the heuristic player finished it ("X won (you won)", "tie"). */
  result?: string;
  /** Why it could not be finished. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

const SERVER_HELP = `  --local [PORT]         start a local Showdown server (pokemon-showdown devDependency) and use it
  --server-port PORT     use a local Showdown server already running on 127.0.0.1:PORT`;

export const HELP: Record<string, string> = {
  main: `shoggoth – let an LLM play Pokémon Showdown through the real website, like a human.

Usage: shoggoth <command> [options]

Commands:
  play          a Claude agent plays on play.pokemonshowdown.com (or a local server)
  mcp           run an MCP server (stdio) so any MCP client can drive the browser
  observe       print what the page or a battle looks like (no LLM)
  selfplay      two local players (heuristic or Claude) battle on a LOCAL server
  local-server  run a local Showdown server for development
  help [command]

Examples:
  shoggoth play --challenge SomeFriend --games 1 --headed
  shoggoth play --accept SomeFriend --format gen9randombattle
  shoggoth mcp --headed
  shoggoth selfplay --games 1
  shoggoth observe --screenshot page.png

Environment: ANTHROPIC_API_KEY (play/selfplay with Claude), PS_USERNAME / PS_PASSWORD (account),
SHOGGOTH_LOG (debug|info|warn|error|silent), HTTPS_PROXY. A .env file in the current directory is loaded
(for mcp: the .env in the ShoggothShowdown directory, not in the MCP client's working directory).
Run "shoggoth help <command>" for the options of a command.`,

  play: `Usage: shoggoth play [options]

A Claude agent (default model ${DEFAULT_MODEL}) plays Pokémon Showdown in a real browser tab.

What to do (one of these, or --goal):
  --goal TEXT            free-form goal for the agent
  --challenge USER       challenge USER and play (only USER may be battled)
  --accept [USER]        accept the next challenge(s) (from USER) and play them
  --ladder               play ladder games (implies --allow-ladder; on the official server, read the
                         notice it prints)
  --games N              number of battles (default 1)
  --format F             format id (default ${DEFAULT_FORMAT})

Account:
  --username U           account name (default $PS_USERNAME); without one the agent picks a free name
  --password P           password (prefer $PS_PASSWORD: command-line arguments are visible in process lists;
                         $PS_PASSWORD is used for --username unless PS_USERNAME names a different account)

Model:
  --model M              model id (default ${DEFAULT_MODEL})
  --effort E             ${EFFORTS.join(' | ')} (default medium)
  --max-cost USD         stop when the estimated spend reaches USD
  --max-steps N          max API calls (default 400)
  --no-browser-toolset   offer the generic page tools instead of Anthropic's browser use toolset
  --show-thinking        print Claude's summarized thinking

Browser / server:
  --headed               show the browser window
  --slow-mo MS           slow every browser action down by MS milliseconds
${SERVER_HELP}

Policy:
  --allow-chat           let the agent send short, friendly chat messages (default: no chat)
  --allow-ladder         allow ladder searches (default: challenges only)

Output:
  --json                 print the result as JSON on stdout
  -v, --verbose          more detail (tool results, token usage)

If Claude stops while one of its battles is still in progress, the harness plays that battle to the end
with its built-in heuristic player (and says so), so it is not lost on the timer.
Exit status: 0 goal completed; 1 failure (an error, a refusal, "Goal impossible", fewer battles than
--games, or a battle the harness had to finish); 2 usage or configuration error (e.g. no API key);
3 --max-cost / --max-steps reached; 130 interrupted.`,

  mcp: `Usage: shoggoth mcp [options]

Serve the browser tools over MCP (stdio). The browser opens on the first tool call.

  --headed               show the browser window
  --slow-mo MS           slow every browser action down by MS milliseconds
${SERVER_HELP}
  --allow-ladder         allow ladder searches (find_battle); off by default
  --allow-chat           allow chat messages; off by default
  --username U           account for the login tool (default $PS_USERNAME; password from $PS_PASSWORD
                         unless PS_USERNAME names a different account)
  -v, --verbose          debug logging (stderr)

Give the account in the MCP client's env settings (PS_USERNAME / PS_PASSWORD). A .env file is only read
from the ShoggothShowdown directory, never from the client's working directory.

Claude Code:     claude mcp add shoggoth -- /path/to/ShoggothShowdown/node_modules/.bin/tsx /path/to/ShoggothShowdown/src/cli.ts mcp
                 (after npm run build: claude mcp add shoggoth -- node /path/to/ShoggothShowdown/dist/cli.js mcp)
Claude Desktop:  {"mcpServers": {"shoggoth": {"command": "/path/to/ShoggothShowdown/node_modules/.bin/tsx",
                 "args": ["/path/to/ShoggothShowdown/src/cli.ts", "mcp"]}}}
Use the project's own tsx (or dist/cli.js), not "npx tsx": npx looks for tsx from the client's working
directory and may download an unpinned one.`,

  observe: `Usage: shoggoth observe [options]

Open the web client and print what a human would see (no LLM, read-only).

  --username U           log in first (password from --password, or $PS_PASSWORD unless PS_USERNAME names
                         a different account)
  --battle ROOM          spectate a battle room (e.g. battle-gen9randombattle-123) and print it
                         (exits 1 if the room does not exist or has expired)
  --screenshot FILE      also save a PNG screenshot
  --json                 print the observation as JSON
  --headed, --slow-mo MS
${SERVER_HELP}`,

  selfplay: `Usage: shoggoth selfplay [options]

Two players battle each other on a LOCAL Showdown server (never the official one): two browser tabs
log in with two names, P1 challenges P2, P2 accepts, both play through the web UI.
"heuristic" needs no API key – heuristic vs heuristic is the end-to-end demo of the whole stack.

  --p1 heuristic|claude  player 1 (default heuristic)
  --p2 heuristic|claude  player 2 (default heuristic)
  --games N              number of battles (default 1)
  --format F             format id (default ${DEFAULT_FORMAT})
  --port PORT            use the local server on PORT (started there if none is running)
  --headed, --slow-mo MS
  --model M, --effort E, --max-cost USD, --max-steps N, --no-browser-toolset, --show-thinking   (Claude players)
  --json                 print the results as JSON on stdout
  -v, --verbose          print every decision`,

  'local-server': `Usage: shoggoth local-server [PORT]

Run a local Pokémon Showdown server (from the pokemon-showdown devDependency) on 127.0.0.1:PORT
(default 8000) until Ctrl-C. Use it with --server-port PORT, or selfplay --port PORT.`,
};

export const LADDER_NOTICE =
  'Notice: laddering is enabled. The official Showdown client marks automated play (it attaches interaction telemetry to every ' +
  'choice), and Showdown lets players opt out of being matched with bots, so this account will be identifiable as a bot. ' +
  'Only ladder with an account you are comfortable having identified as a bot, keep it sportsmanlike, and follow https://pokemonshowdown.com/rules.';
export const PASSWORD_FLAG_WARNING =
  'Warning: --password is visible to other users of this machine in process lists and may end up in your shell history. Prefer the PS_PASSWORD environment variable.';

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type OptSpec = { type: 'string' | 'boolean'; short?: string; multiple?: boolean };

const COMMON: Record<string, OptSpec> = {
  help: { type: 'boolean', short: 'h' },
  verbose: { type: 'boolean', short: 'v' },
};
const BROWSER: Record<string, OptSpec> = { headed: { type: 'boolean' }, 'slow-mo': { type: 'string' } };
const SERVER: Record<string, OptSpec> = { local: { type: 'string' }, 'server-port': { type: 'string' } };
const ACCOUNT: Record<string, OptSpec> = { username: { type: 'string' }, password: { type: 'string' } };
const MODEL: Record<string, OptSpec> = {
  model: { type: 'string' },
  effort: { type: 'string' },
  'max-cost': { type: 'string' },
  'max-steps': { type: 'string' },
  'no-browser-toolset': { type: 'boolean' },
  'show-thinking': { type: 'boolean' },
};

const SPECS: Record<string, Record<string, OptSpec>> = {
  play: {
    ...COMMON,
    ...BROWSER,
    ...SERVER,
    ...ACCOUNT,
    ...MODEL,
    goal: { type: 'string' },
    format: { type: 'string' },
    challenge: { type: 'string' },
    accept: { type: 'string' },
    ladder: { type: 'boolean' },
    games: { type: 'string' },
    'allow-chat': { type: 'boolean' },
    'allow-ladder': { type: 'boolean' },
    json: { type: 'boolean' },
  },
  mcp: { ...COMMON, ...BROWSER, ...SERVER, ...ACCOUNT, 'allow-ladder': { type: 'boolean' }, 'allow-chat': { type: 'boolean' } },
  observe: { ...COMMON, ...BROWSER, ...SERVER, ...ACCOUNT, battle: { type: 'string' }, screenshot: { type: 'string' }, json: { type: 'boolean' } },
  selfplay: {
    ...COMMON,
    ...BROWSER,
    ...MODEL,
    p1: { type: 'string' },
    p2: { type: 'string' },
    games: { type: 'string' },
    format: { type: 'string' },
    port: { type: 'string' },
    json: { type: 'boolean' },
  },
  'local-server': { ...COMMON },
};

/** Options whose value is optional: "--local" / "--local 8000", "--accept" / "--accept USER". */
const OPTIONAL_VALUE: Record<string, (next: string) => boolean> = {
  local: (next) => /^\d+$/.test(next),
  accept: (next) => !next.startsWith('-'),
};

/** Rewrite optional-value options to "--opt=VALUE" / "--opt=" so node:util parseArgs can parse them. */
export function normalizeOptionalValues(argv: string[], optional: Record<string, (next: string) => boolean> = OPTIONAL_VALUE): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      out.push(...argv.slice(i));
      break;
    }
    const test = a.startsWith('--') && !a.includes('=') ? optional[a.slice(2)] : undefined;
    if (!test) {
      out.push(a);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('-') && test(next)) {
      out.push(`${a}=${next}`);
      i++;
    } else out.push(`${a}=`);
  }
  return out;
}

type Values = Record<string, string | boolean | string[] | undefined>;

function parseFlags(command: string, argv: string[]): { values: Values; positionals: string[] } {
  const options = SPECS[command]!;
  try {
    const r = parseArgs({ args: normalizeOptionalValues(argv), options, allowPositionals: true, strict: true });
    return { values: r.values as Values, positionals: r.positionals };
  } catch (err) {
    const msg = (err as Error).message.replace(/\. To specify a positional argument.*$/s, '.');
    throw new CliError(`${command}: ${msg}`);
  }
}

function str(v: Values, key: string): string | undefined {
  const x = v[key];
  return typeof x === 'string' ? x : undefined;
}

function bool(v: Values, key: string): boolean {
  return v[key] === true;
}

function int(v: Values, key: string, min: number, max: number): number | undefined {
  const s = str(v, key);
  if (s === undefined) return undefined;
  if (!/^\d+$/.test(s.trim())) throw new CliError(`--${key} must be a whole number (got "${s}").`);
  const n = Number(s);
  if (n < min || n > max) throw new CliError(`--${key} must be between ${min} and ${max} (got ${n}).`);
  return n;
}

function money(v: Values, key: string): number | undefined {
  const s = str(v, key);
  if (s === undefined) return undefined;
  const n = Number(s.replace(/^\$/, ''));
  if (!Number.isFinite(n) || n <= 0) throw new CliError(`--${key} must be a positive amount in USD (got "${s}").`);
  return n;
}

function port(s: string, flag: string): number {
  if (!/^\d+$/.test(s)) throw new CliError(`${flag} needs a port number (got "${s}").`);
  const n = Number(s);
  if (n < 1 || n > 65535) throw new CliError(`${flag}: ${n} is not a valid port.`);
  return n;
}

function effortOf(v: Values): Effort {
  const e = str(v, 'effort') ?? 'medium';
  if (!(EFFORTS as readonly string[]).includes(e)) throw new CliError(`--effort must be one of ${EFFORTS.join(', ')} (got "${e}").`);
  return e as Effort;
}

function serverOf(v: Values): ServerChoice {
  const local = str(v, 'local');
  const existing = str(v, 'server-port');
  if (local !== undefined && existing !== undefined) throw new CliError('Use either --local (start a local server) or --server-port (use a running one), not both.');
  if (existing !== undefined) return { kind: 'existing', port: port(existing, '--server-port') };
  if (local !== undefined) return local === '' ? { kind: 'local' } : { kind: 'local', port: port(local, '--local') };
  return { kind: 'official' };
}

function formatOf(v: Values): string {
  const f = str(v, 'format')?.trim();
  if (f === undefined) return DEFAULT_FORMAT;
  if (!toID(f)) throw new CliError('--format needs a format such as gen9randombattle.');
  return f;
}

function playerOf(v: Values, key: 'p1' | 'p2'): PlayerKind {
  const p = (str(v, key) ?? 'heuristic').toLowerCase();
  if (p !== 'heuristic' && p !== 'claude') throw new CliError(`--${key} must be "heuristic" or "claude" (got "${p}").`);
  return p;
}

/**
 * Account: flags first, then PS_USERNAME / PS_PASSWORD. PS_PASSWORD is the password of the account
 * in use (PS_USERNAME, or --username when PS_USERNAME is unset); it is not sent for a --username that
 * differs from PS_USERNAME (a notice says so).
 */
export function resolveAccount(
  v: Values,
  env: NodeJS.ProcessEnv,
  notices: string[],
  opts: { useEnvUsername?: boolean } = {},
): { username?: string; password?: string } {
  const flagUser = str(v, 'username')?.trim() || undefined;
  const flagPassword = str(v, 'password');
  if (flagPassword !== undefined) notices.push(PASSWORD_FLAG_WARNING);
  const envUser = env.PS_USERNAME?.trim() || undefined;
  const envPassword = env.PS_PASSWORD || undefined;
  const username = flagUser ?? (opts.useEnvUsername === false ? undefined : envUser);
  let password = flagPassword || undefined;
  if (password === undefined && envPassword && username) {
    if (!flagUser || !envUser || toID(envUser) === toID(flagUser)) password = envPassword;
    else notices.push(`Note: PS_PASSWORD belongs to PS_USERNAME=${envUser}, not to --username ${flagUser}, so it is not used. Set PS_USERNAME=${flagUser} (or unset it) to use it for ${flagUser}.`);
  } else if (password === undefined && envPassword && !username && opts.useEnvUsername !== false) {
    notices.push('Note: PS_PASSWORD is set but no account name is (PS_USERNAME or --username), so it is not used.');
  }
  if (username && username.length > 18) throw new CliError(`Usernames are at most 18 characters ("${username}" is ${username.length}).`);
  if (password && !username) throw new CliError('A password needs a username (--username or PS_USERNAME).');
  return { username, password };
}

/**
 * The agent's goal for `play` (the --goal text, or one built from --challenge / --accept / --ladder).
 * It only names tools the agent is offered: `browserToolset` (default true) says whether that is the
 * browser use toolset (read_page, …) or the generic page tools (look, …).
 */
export function buildGoal(o: { goal?: string; mode?: PlayMode; games: number; format: string; browserToolset?: boolean }): string {
  if (o.goal?.trim()) return o.goal.trim();
  const n = o.games;
  const battles = n === 1 ? '1 battle' : `${n} battles`;
  switch (o.mode?.kind) {
    case 'challenge':
      return (
        `Challenge ${o.mode.user} to ${battles} of ${o.format} and play ${n === 1 ? 'it' : 'them one after another'} to the end` +
        `${n > 1 ? ' (leave each finished battle before challenging again)' : ''}. ` +
        `If ${o.mode.user} is not online or does not accept within about 5 minutes, stop and report it.`
      );
    case 'accept': {
      const from = o.mode.from ? ` from ${o.mode.from}` : '';
      return (
        `Accept the next ${n === 1 ? 'challenge' : `${n} challenges`}${from} in ${o.format} and play ${n === 1 ? 'it' : 'them'} to the end. ` +
        `Reject challenges in other formats${o.mode.from ? ' and from other users' : ''}. ` +
        `Until a challenge arrives, wait (up to 30 s at a time) and check for incoming challenges with ${o.browserToolset === false ? 'look' : 'read_page'} or accept_challenge.`
      );
    }
    case 'ladder':
      return `Play ${n === 1 ? '1 ladder game' : `${n} ladder games`} of ${o.format}: search with find_battle, play each battle to the end, leave the battle room, then search again.`;
    default:
      throw new CliError('Nothing to do: give --goal TEXT, --challenge USER, --accept [USER] or --ladder.');
  }
}

/** Parse and validate the command line (no side effects). `env` supplies PS_USERNAME / PS_PASSWORD. */
export function parseCli(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedCli {
  const args = [...argv];
  const first = args[0];
  if (first === undefined || first === '-h' || first === '--help') return { command: 'help' };
  if (first === '--version' || first === '-V' || first === 'version') return { command: 'version' };
  if (first === 'help') return { command: 'help', topic: args[1] };
  if (first.startsWith('-')) throw new CliError(`Unknown option "${first}" – give a command first (play, mcp, observe, selfplay, local-server).`);
  const command = first;
  if (!SPECS[command]) throw new CliError(`Unknown command "${command}". Commands: play, mcp, observe, selfplay, local-server.`);
  const { values: v, positionals } = parseFlags(command, args.slice(1));
  if (bool(v, 'help')) return { command: 'help', topic: command };
  const notices: string[] = [];
  const verbose = bool(v, 'verbose');
  if (command !== 'local-server' && positionals.length) throw new CliError(`${command}: unexpected argument "${positionals[0]}".`);

  switch (command) {
    case 'play': {
      const modes: PlayMode[] = [];
      const ch = str(v, 'challenge');
      if (ch !== undefined) {
        if (!toID(ch)) throw new CliError('--challenge needs the name of the user to challenge.');
        modes.push({ kind: 'challenge', user: ch.trim() });
      }
      const acc = str(v, 'accept');
      if (acc !== undefined) modes.push(acc.trim() ? { kind: 'accept', from: acc.trim() } : { kind: 'accept' });
      if (bool(v, 'ladder')) modes.push({ kind: 'ladder' });
      if (modes.length > 1) throw new CliError('Use only one of --challenge, --accept and --ladder.');
      const mode = modes[0];
      let allowLadder = bool(v, 'allow-ladder');
      if (mode?.kind === 'ladder' && !allowLadder) {
        allowLadder = true;
        notices.push('--ladder implies --allow-ladder.');
      }
      const server = serverOf(v);
      if (allowLadder && server.kind === 'official') notices.push(LADDER_NOTICE);
      const account = resolveAccount(v, env, notices);
      const goal = str(v, 'goal');
      if (goal !== undefined && !goal.trim()) throw new CliError('--goal needs some text.');
      if (goal !== undefined && str(v, 'games') !== undefined) notices.push('Note: --games is ignored with --goal; say how many games to play in the goal text.');
      const options: PlayOptions = {
        goal: goal?.trim(),
        format: formatOf(v),
        mode,
        games: int(v, 'games', 1, 100) ?? 1,
        ...account,
        model: str(v, 'model')?.trim() || DEFAULT_MODEL,
        effort: effortOf(v),
        maxCostUsd: money(v, 'max-cost'),
        maxSteps: int(v, 'max-steps', 1, 100_000),
        server,
        allowChat: bool(v, 'allow-chat'),
        allowLadder,
        browserToolset: !bool(v, 'no-browser-toolset'),
        showThinking: bool(v, 'show-thinking'),
        json: bool(v, 'json'),
        headed: bool(v, 'headed'),
        slowMo: int(v, 'slow-mo', 0, 10_000),
        verbose,
      };
      buildGoal(options); // validates that there is something to do
      return { command, options, notices };
    }
    case 'mcp': {
      const server = serverOf(v);
      const allowLadder = bool(v, 'allow-ladder');
      if (allowLadder && server.kind === 'official') notices.push(LADDER_NOTICE);
      const options: McpCliOptions = {
        server,
        allowLadder,
        allowChat: bool(v, 'allow-chat'),
        ...resolveAccount(v, env, notices),
        headed: bool(v, 'headed'),
        slowMo: int(v, 'slow-mo', 0, 10_000),
        verbose,
      };
      return { command, options, notices };
    }
    case 'observe': {
      const battle = str(v, 'battle')?.trim();
      if (battle !== undefined && !/battle-[a-z0-9]+-\d+/i.test(battle)) {
        throw new CliError(`--battle needs a battle room id such as battle-gen9randombattle-123 (got "${battle}").`);
      }
      const screenshot = str(v, 'screenshot');
      if (screenshot !== undefined && !screenshot.trim()) throw new CliError('--screenshot needs a file name.');
      const options: ObserveOptions = {
        server: serverOf(v),
        // observe only logs in when asked to (--username), never just because PS_USERNAME is set
        ...resolveAccount(v, env, notices, { useEnvUsername: false }),
        battle: battle ? battle.replace(/^.*\/(?=battle-)/i, '').replace(/[?#].*$/, '').toLowerCase() : undefined,
        screenshot: screenshot?.trim(),
        json: bool(v, 'json'),
        headed: bool(v, 'headed'),
        slowMo: int(v, 'slow-mo', 0, 10_000),
        verbose,
      };
      return { command, options, notices };
    }
    case 'selfplay': {
      const p = str(v, 'port');
      const options: SelfplayOptions = {
        p1: playerOf(v, 'p1'),
        p2: playerOf(v, 'p2'),
        games: int(v, 'games', 1, 100) ?? 1,
        format: formatOf(v),
        port: p === undefined ? undefined : port(p, '--port'),
        model: str(v, 'model')?.trim() || DEFAULT_MODEL,
        effort: effortOf(v),
        maxCostUsd: money(v, 'max-cost'),
        maxSteps: int(v, 'max-steps', 1, 100_000),
        browserToolset: !bool(v, 'no-browser-toolset'),
        showThinking: bool(v, 'show-thinking'),
        json: bool(v, 'json'),
        headed: bool(v, 'headed'),
        slowMo: int(v, 'slow-mo', 0, 10_000),
        verbose,
      };
      return { command, options, notices };
    }
    case 'local-server': {
      if (positionals.length > 1) throw new CliError(`local-server: unexpected argument "${positionals[1]}".`);
      return { command, port: positionals[0] === undefined ? 8000 : port(positionals[0], 'local-server PORT'), verbose, notices };
    }
    default:
      throw new CliError(`Unknown command "${command}".`);
  }
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

const defaultIO: CliIO = {
  out: (t) => void process.stdout.write(t.endsWith('\n') ? t : `${t}\n`),
  err: (t) => void process.stderr.write(t.endsWith('\n') ? t : `${t}\n`),
};

function oneLine(text: string, max = 160): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function compactJson(v: unknown, max = 200): string {
  let s: string;
  try {
    s = JSON.stringify(v) ?? '';
  } catch {
    s = String(v);
  }
  return s === '{}' ? '' : oneLine(s, max);
}

function indent(text: string, pad = '  '): string {
  return text
    .split('\n')
    .map((l) => (l ? pad + l : l))
    .join('\n');
}

/** Never print a configured password. */
function redactor(secret?: string): (text: string) => string {
  if (!secret || secret.length < 3) return (t) => t;
  return (t) => t.split(secret).join('[redacted]');
}

/** Turns AgentEvents into readable stderr lines. */
export function agentEventPrinter(
  io: CliIO,
  opts: { verbose?: boolean; showThinking?: boolean; prefix?: string; localPort?: number; password?: string } = {},
): (e: AgentEvent) => void {
  const p = opts.prefix ? `${opts.prefix} ` : '';
  const red = redactor(opts.password);
  const say = (t: string) => io.err(red(t));
  return (e) => {
    switch (e.type) {
      case 'thinking':
        if (opts.showThinking && e.text.trim()) say(`${p}(thinking) ${opts.verbose ? e.text.trim() : oneLine(e.text, 600)}`);
        break;
      case 'text':
        if (e.text.trim()) say(`${p}Claude: ${e.text.trim()}`);
        break;
      case 'tool_call':
        say(`${p}> ${e.toolset ? `${e.toolset}.` : ''}${e.name} ${compactJson(e.input)}`.trimEnd());
        break;
      case 'tool_result': {
        const head = `${p}  ${e.isError ? 'ERROR' : 'ok'} (${e.ms} ms)${e.hasImage ? ' [image]' : ''}`;
        if (opts.verbose) say(`${head}\n${indent(e.text.split('\n').slice(0, 40).join('\n'), `${p}    `)}`);
        else say(`${head}: ${oneLine(e.text, 160)}`);
        break;
      }
      case 'usage':
        if (opts.verbose) {
          say(
            `${p}  [usage] in ${e.inputTokens}, out ${e.outputTokens}, cache read ${e.cacheReadTokens} / write ${e.cacheWriteTokens} tokens – ` +
              `~$${e.costUsd.toFixed(4)} (run total ~$${e.totalCostUsd.toFixed(4)})`,
          );
        }
        break;
      case 'battle':
        if (e.event === 'started') {
          say(
            opts.localPort !== undefined
              ? `${p}[battle] started ${e.roomId} on the local test server (port ${opts.localPort}; use --headed to watch)`
              : `${p}[battle] started ${e.roomId} – watch: ${e.url}`,
          );
        } else say(`${p}[battle] ended ${e.roomId}${e.summary ? `: ${e.summary}` : ''}`);
        break;
      case 'timer_fallback':
        say(`${p}[timer] the turn timer was about to run out in ${e.roomId}; the heuristic chose: ${e.choice}`);
        break;
      case 'warning':
        say(`${p}[warn] ${e.message}`);
        break;
      case 'error':
        say(`${p}[error] ${e.message}`);
        break;
      default:
        break;
    }
  };
}

/** The result line of a finished battle (as the agent reports it). */
export function battleEndSummary(ended: NonNullable<BattleObservation['ended']>): string {
  if (ended.tie) return 'tie';
  return `${ended.winner ?? 'someone'} won${ended.youWon ? ' (you won)' : ' (you lost)'}`;
}

/**
 * The exit code of `play`: 130 after an interruption; 1 when Claude left a battle unfinished (even if
 * the harness then finished it) – also after a limit was reached; otherwise by the stop reason
 * (exitCodeFor), except that an end_turn only counts as success when Claude did not say "Goal
 * impossible" and, for a goal with a number of games, that many battles have a result.
 */
export function playExitCode(
  result: Pick<AgentRunResult, 'stopReason' | 'finalText' | 'battles'>,
  opts: { aborted?: boolean; leftUnfinished?: number; games?: number } = {},
): number {
  if (opts.aborted || result.stopReason === 'aborted') return 130;
  if ((opts.leftUnfinished ?? 0) > 0) return 1;
  if (result.stopReason !== 'end_turn') return exitCodeFor(result.stopReason);
  if (GOAL_IMPOSSIBLE.test(result.finalText)) return 1;
  if (opts.games !== undefined && result.battles.filter((b) => b.result !== undefined).length < opts.games) return 1;
  return 0;
}

export function exitCodeFor(stop: AgentRunResult['stopReason']): number {
  switch (stop) {
    case 'end_turn':
      return 0;
    case 'max_steps':
    case 'max_cost':
      return 3;
    case 'aborted':
      return 130;
    default:
      return 1;
  }
}

export function renderRunSummary(result: AgentRunResult, opts: { localPort?: number; harnessFinished?: readonly HarnessFinish[] } = {}): string {
  const lines = [`Result: ${result.stopReason} – ${result.steps} API call${result.steps === 1 ? '' : 's'}, ~$${result.totalCostUsd.toFixed(4)}`];
  if (result.error) lines.push(`Error: ${result.error}`);
  const byHarness = new Map((opts.harnessFinished ?? []).map((h) => [h.roomId, h]));
  if (result.battles.length) {
    lines.push('Battles:');
    for (const b of result.battles) {
      const where = opts.localPort !== undefined ? `(local server, port ${opts.localPort})` : b.url;
      const h = byHarness.get(b.roomId);
      const what = h
        ? h.result !== undefined
          ? `${h.result} – Claude left it unfinished; the harness's heuristic player finished it`
          : `unfinished – Claude left it, and the harness's heuristic player could not finish it${h.error ? ` (${oneLine(h.error, 200)})` : ''}`
        : (b.result ?? 'unfinished');
      lines.push(`  ${b.roomId}: ${what}  ${where}`);
    }
  } else lines.push('Battles: none');
  if (result.finalText.trim()) lines.push(`Claude's summary:\n${indent(result.finalText.trim())}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Servers & sites
// ---------------------------------------------------------------------------

interface ServerTarget {
  serverOverride?: ServerOverride;
  localPort?: number;
  describe: string;
  stop(): Promise<void>;
}

async function resolveServer(choice: ServerChoice, io: CliIO, verbose: boolean): Promise<ServerTarget> {
  switch (choice.kind) {
    case 'official':
      return { describe: 'play.pokemonshowdown.com (official server)', stop: async () => {} };
    case 'existing': {
      if (!(await portInUse(choice.port))) {
        throw new CliError(`No server is listening on 127.0.0.1:${choice.port}. Start one with "shoggoth local-server ${choice.port}" or use --local.`, 1);
      }
      return { serverOverride: { host: 'localhost', port: choice.port }, localPort: choice.port, describe: `the local server on port ${choice.port}`, stop: async () => {} };
    }
    case 'local': {
      const server = await startLocal(choice.port, io, verbose);
      return {
        serverOverride: { host: 'localhost', port: server.port },
        localPort: server.port,
        describe: `a local test server on port ${server.port}`,
        stop: () => server.stop(),
      };
    }
  }
}

async function startLocal(p: number | undefined, io: CliIO, verbose: boolean): Promise<LocalServer> {
  io.err(`Starting a local Showdown server${p ? ` on port ${p}` : ''}…`);
  try {
    const server = await startLocalServer({ port: p, log: verbose ? (l) => io.err(`[server] ${l.trimEnd()}`) : undefined });
    io.err(`Local Showdown server ready on 127.0.0.1:${server.port}.`);
    return server;
  } catch (err) {
    const msg = (err as Error).message;
    if (/already in use/i.test(msg)) throw new CliError(`${msg} To use a Showdown server that is already running there, pass --server-port ${p} (selfplay: --port ${p}).`, 1);
    throw new CliError(`Could not start a local Showdown server: ${msg}`, 1);
  }
}

/**
 * Playwright's own signal handlers stay off: they close every browser behind the command's back (and
 * on SIGINT exit the process; on SIGHUP the run would go on with a dead browser). main() handles
 * SIGINT, SIGTERM and SIGHUP itself and stops the command gracefully.
 */
export const CLI_SIGNALS = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false } as const;

/** The signals main() turns into a graceful stop. */
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** Open the client in a browser launched for the CLI; closing the returned site also closes that browser. */
async function openSite(so: SiteOptions): Promise<ShowdownSite> {
  const browser = await launchBrowser(so, CLI_SIGNALS);
  try {
    const site = await ShowdownSite.open(so, browser);
    const close = site.close.bind(site);
    site.close = async () => {
      await close();
      await browser.close().catch(() => {});
    };
    return site;
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

function siteOptionsFor(o: BrowserFlags, target: ServerTarget, logger: Logger): SiteOptions {
  const so: SiteOptions = { headless: !o.headed, logger };
  if (o.slowMo) so.slowMo = o.slowMo;
  if (target.serverOverride) so.serverOverride = target.serverOverride;
  return so;
}

function hasApiKey(env: NodeJS.ProcessEnv): boolean {
  return !!(env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim());
}

const NO_API_KEY =
  'ANTHROPIC_API_KEY is not set. The Claude agent needs an Anthropic API key: export ANTHROPIC_API_KEY=… (or put it in a .env file). ' +
  'Without a key you can still run "shoggoth selfplay" (heuristic players) or "shoggoth mcp" (your MCP client brings the model).';

function logLevel(env: NodeJS.ProcessEnv, verbose: boolean, normal: LogLevel): LogLevel {
  const fromEnv = env.SHOGGOTH_LOG as LogLevel | undefined;
  if (fromEnv && ['debug', 'info', 'warn', 'error', 'silent'].includes(fromEnv)) return fromEnv;
  return verbose ? 'debug' : normal;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

interface Ctx {
  io: CliIO;
  env: NodeJS.ProcessEnv;
  deps: CliDeps;
  signal: AbortSignal;
  logger(prefix: string, normal?: LogLevel): Logger;
  /** The command is already shutting down: the next SIGINT/SIGTERM/SIGHUP exits at once. */
  stopping(): void;
}

async function cmdPlay(o: PlayOptions, c: Ctx): Promise<number> {
  if (!c.deps.client && !c.deps.createAgent && !hasApiKey(c.env)) throw new CliError(NO_API_KEY, 2);
  const goal = buildGoal(o);
  const target = await resolveServer(o.server, c.io, o.verbose);
  let site: ShowdownSite | undefined;
  try {
    c.io.err(`Opening the web client – game server: ${target.describe}${o.headed ? ' (headed)' : ''}…`);
    site = await (c.deps.openSite ?? openSite)(siteOptionsFor(o, target, c.logger('site', 'warn')));
    let username: string | undefined;
    if (o.username) {
      try {
        username = (await login(site, o.username, o.password)).name;
      } catch (err) {
        throw new CliError(`Could not log in as ${o.username}: ${redactor(o.password)((err as Error).message)}`, 1);
      }
      c.io.err(`Logged in as ${username}.`);
    }
    const opponents = o.mode?.kind === 'challenge' ? [o.mode.user] : o.mode?.kind === 'accept' && o.mode.from ? [o.mode.from] : undefined;
    const policy: Partial<ToolPolicy> = { allowChat: o.allowChat, allowLadder: o.allowLadder, ...(opponents ? { allowedOpponents: opponents } : {}) };
    const credentials: CredentialsProvider = o.username ? { username: o.username, password: o.password } : {};
    const agentOptions: ClaudeAgentOptions = {
      site,
      client: c.deps.client,
      model: o.model,
      effort: o.effort,
      maxCostUsd: o.maxCostUsd,
      maxSteps: o.maxSteps,
      policy,
      credentials,
      useBrowserToolset: o.browserToolset,
      showThinking: o.showThinking,
      logger: c.logger('agent', 'info'),
      onEvent: agentEventPrinter(c.io, { verbose: o.verbose, showThinking: o.showThinking, localPort: target.localPort, password: o.password }),
      signal: c.signal,
    };
    const agent = c.deps.createAgent ? c.deps.createAgent(agentOptions) : new ClaudeAgent(agentOptions);
    c.io.err(`Goal: ${goal}`);
    // the number of games only counts for a goal built from --challenge / --accept / --ladder (a --goal text says it itself)
    const games = o.goal?.trim() ? undefined : o.games;
    const run = await agent.run(goal, { format: o.format, username, games });
    // battles Claude left unfinished are played out by the heuristic player – never after Ctrl-C
    const aborted = () => c.signal.aborted || run.stopReason === 'aborted';
    const leftover = aborted() ? { battles: run.battles, left: [] as string[], finished: [] as HarnessFinish[] } : await finishLeftBattles(site, run, c, o.verbose);
    const result: AgentRunResult = { ...run, battles: leftover.battles };
    const summary = renderRunSummary(result, { localPort: target.localPort, harnessFinished: leftover.finished });
    if (o.json) {
      c.io.err(summary);
      c.io.out(JSON.stringify({ goal, username: username ?? null, ...result, harnessFinished: leftover.finished }, null, 2));
    } else c.io.out(summary);
    return playExitCode(result, { aborted: aborted(), leftUnfinished: leftover.left.length, games });
  } finally {
    await site?.close().catch(() => {});
    await target.stop().catch(() => {});
  }
}

/**
 * After the agent stopped: every battle it started that has no result and whose room is still open
 * is looked at; one that has ended meanwhile gets its result, one we are spectating is left alone,
 * and one still in progress is played to the end by the heuristic player (one after another; a
 * notice on stderr says so). Stops at once on Ctrl-C. Returns the battles with the results known
 * now, the rooms Claude left unfinished, and what the heuristic player made of them.
 */
async function finishLeftBattles(
  site: ShowdownSite,
  run: AgentRunResult,
  c: Ctx,
  verbose: boolean,
): Promise<{ battles: AgentRunResult['battles']; left: string[]; finished: HarnessFinish[] }> {
  const battles = run.battles.map((b) => ({ ...b }));
  const left: string[] = [];
  const finished: HarnessFinish[] = [];
  const pending = battles.filter((b) => b.result === undefined);
  if (!pending.length) return { battles, left, finished };
  const gone = browserGoneReason(site);
  if (gone) {
    c.io.err(`[harness] Claude's battles ${pending.map((b) => b.roomId).join(', ')} have no result, but ${gone}, so they cannot be finished.`);
    return { battles, left, finished };
  }
  let open: string[];
  try {
    open = await (c.deps.activeBattles ?? activeBattles)(site);
  } catch (err) {
    c.io.err(`[harness] Could not check whether Claude's unfinished battles (${pending.map((b) => b.roomId).join(', ')}) are still open: ${errorText(err)}`);
    return { battles, left, finished };
  }
  const observe = c.deps.observeBattle ?? ((s: ShowdownSite, roomId: string) => observeBattle(s, roomId, { maxLogLines: 1 }));
  const play = c.deps.playHeuristicBattle ?? playHeuristicBattle;
  let data: SiteData | undefined;
  for (const b of pending) {
    if (c.signal.aborted) break;
    if (!open.includes(b.roomId)) continue;
    const now = await observe(site, b.roomId).catch(() => undefined);
    if (now?.ended) {
      b.result = battleEndSummary(now.ended);
      continue;
    }
    if (now?.controls.state === 'spectating') continue;
    left.push(b.roomId);
    c.io.err(
      `[harness] Claude stopped (${run.stopReason}) while ${b.roomId} was still in progress. The harness is playing it to the end with its ` +
        'built-in heuristic player (not Claude), so that it is not lost on the timer…',
    );
    data ??= new SiteData(site, { logger: c.logger('site', 'warn') });
    try {
      const end = await play(site, data, b.roomId, { signal: c.signal, onDecision: verbose ? (t) => c.io.err(`[harness] ${b.roomId} ${t}`) : undefined });
      if (!end.ended) throw new Error('it stopped before the battle was over (decision limit reached)');
      const result = battleEndSummary(end.ended);
      b.result = result;
      finished.push({ roomId: b.roomId, result });
      c.io.err(`[harness] ${b.roomId} was finished by the harness's heuristic player (not Claude): ${result}.`);
    } catch (err) {
      if (c.signal.aborted) break;
      finished.push({ roomId: b.roomId, error: errorText(err) });
      c.io.err(`[harness] The heuristic player could not finish ${b.roomId}: ${errorText(err)}`);
    }
  }
  return { battles, left, finished };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

async function cmdMcp(o: McpCliOptions, c: Ctx): Promise<number> {
  const target = await resolveServer(o.server, c.io, o.verbose);
  try {
    const logger = c.logger('mcp', 'info');
    await runMcpStdio({
      siteOptions: siteOptionsFor(o, target, c.logger('site', 'warn')),
      policy: { allowLadder: o.allowLadder, allowChat: o.allowChat },
      credentials: o.username ? { username: o.username, password: o.password } : {},
      logger,
      signal: c.signal,
      onReady: () => c.io.err(`shoggoth MCP server ready (stdio). Game server: ${target.describe}. The browser opens on the first tool call${o.headed ? ' (headed)' : ''}.`),
      // MCP clients end stdin, then send SIGTERM, then SIGKILL: a signal during the shutdown exits at once
      // (the exit hooks still stop the local server)
      onShutdown: () => c.stopping(),
    });
    return 0;
  } finally {
    await target.stop().catch(() => {});
  }
}

/**
 * `observe --battle ROOM`: the error for a room that shows no battle at all (no players, turn 0, an
 * empty log), else undefined. The client opens a room for any id at once and only drops it (with a
 * "does not exist" popup) once the server and the replay archive have answered, so a mistyped or
 * expired id would otherwise print as an empty battle.
 */
export function missingBattleMessage(room: string, obs: Pick<BattleObservation, 'you' | 'opponent' | 'turn' | 'newLog'>): string | undefined {
  if (obs.you.player || obs.opponent.player || obs.turn !== 0 || obs.newLog.length) return undefined;
  return (
    `No battle in room ${room}: it may not exist or may have expired (battles expire after 15 minutes of inactivity). ` +
    'Use the id from the battle\'s tab or URL; on a local server, selfplay prints it ("Game 1: battle-… started.").'
  );
}

/**
 * Observe a battle room for `observe --battle`, waiting up to `waitMs` for the server's battle data
 * (a slow join can leave the room empty for a few seconds). Throws the missingBattleMessage CliError
 * when it never shows a battle, or when the client drops the room (it does not exist).
 */
export async function observeExistingBattle(site: ShowdownSite, room: string, waitMs = 15_000): Promise<Awaited<ReturnType<typeof observeBattle>>> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let obs: Awaited<ReturnType<typeof observeBattle>>;
    try {
      obs = await observeBattle(site, room);
    } catch (err) {
      // the client closed the room ("does not exist"): say so in the same words
      if (!(await site.page.locator(`#room-${room}`).count().catch(() => 0))) throw new CliError(missingBattleMessage(room, EMPTY_BATTLE)!, 1);
      throw err;
    }
    const missing = missingBattleMessage(room, obs);
    if (!missing) return obs;
    if (Date.now() >= deadline) throw new CliError(missing, 1);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const EMPTY_BATTLE = { you: {}, opponent: {}, turn: 0, newLog: [] } as unknown as Pick<BattleObservation, 'you' | 'opponent' | 'turn' | 'newLog'>;

async function cmdObserve(o: ObserveOptions, c: Ctx): Promise<number> {
  const target = await resolveServer(o.server, c.io, o.verbose);
  let site: ShowdownSite | undefined;
  try {
    site = await openSite(siteOptionsFor(o, target, c.logger('site', 'warn')));
    if (o.username) {
      try {
        const r = await login(site, o.username, o.password);
        c.io.err(`Logged in as ${r.name}.`);
      } catch (err) {
        throw new CliError(`Could not log in as ${o.username}: ${redactor(o.password)((err as Error).message)}`, 1);
      }
    }
    let text: string;
    let json: unknown;
    if (o.battle) {
      await navigate(site, o.battle);
      const obs = await observeExistingBattle(site, o.battle);
      text = renderBattle(obs, { includeElements: o.verbose });
      json = obs;
    } else {
      const obs = await observeSite(site);
      text = renderSiteObservation(obs);
      json = obs;
    }
    if (o.screenshot) {
      writeFileSync(o.screenshot, await site.screenshot());
      c.io.err(`Saved a screenshot to ${o.screenshot}.`);
    }
    c.io.out(o.json ? JSON.stringify(json, null, 2) : text);
    return 0;
  } finally {
    await site?.close().catch(() => {});
    await target.stop().catch(() => {});
  }
}

interface GameResult {
  game: number;
  roomId: string;
  winner?: string;
  /** 'p1' | 'p2' | 'tie' | 'unknown' */
  winnerSide: 'p1' | 'p2' | 'tie' | 'unknown';
  turns: number;
  costUsd: number;
  notes: string[];
}

async function cmdSelfplay(o: SelfplayOptions, c: Ctx): Promise<number> {
  const usesClaude = o.p1 === 'claude' || o.p2 === 'claude';
  if (usesClaude && !c.deps.client && !hasApiKey(c.env)) throw new CliError(NO_API_KEY.replace(/ Without a key.*$/, ' (Use --p1 heuristic --p2 heuristic to play without a key.)'), 2);
  // ALWAYS a local server: an existing one on --port, else a new one
  let server: LocalServer | undefined;
  let serverPort: number;
  if (o.port !== undefined && (await portInUse(o.port))) {
    serverPort = o.port;
    c.io.err(`Using the local server already running on port ${o.port}.`);
  } else {
    server = await startLocal(o.port, c.io, o.verbose);
    serverPort = server.port;
  }
  const siteLogger = c.logger('site', 'warn');
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  const sites: ShowdownSite[] = [];
  try {
    browser = await launchBrowser({ headless: !o.headed, slowMo: o.slowMo }, CLI_SIGNALS);
    const so: SiteOptions = { serverOverride: { host: 'localhost', port: serverPort }, logger: siteLogger, headless: !o.headed };
    if (o.slowMo) so.slowMo = o.slowMo;
    const opened = await Promise.allSettled([ShowdownSite.open(so, browser), ShowdownSite.open(so, browser)]);
    for (const r of opened) if (r.status === 'fulfilled') sites.push(r.value);
    const failed = opened.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw new CliError(`Could not open the web client against the local server: ${(failed.reason as Error).message}`, 1);
    const suffix = String(Math.floor(Math.random() * 9000) + 1000);
    const names: [string, string] = [`ShoggothA${suffix}`, `ShoggothB${suffix}`];
    const kinds: [PlayerKind, PlayerKind] = [o.p1, o.p2];
    for (let i = 0; i < 2; i++) await login(sites[i]!, names[i]!);
    c.io.err(`P1 ${names[0]} (${kinds[0]}) vs P2 ${names[1]} (${kinds[1]}) – ${o.games} game${o.games === 1 ? '' : 's'} of ${o.format} on the local server (port ${serverPort}).`);
    const datas = sites.map((s) => new SiteData(s, { logger: siteLogger }));
    const results: GameResult[] = [];
    let spent = 0;
    for (let g = 1; g <= o.games; g++) {
      if (c.signal.aborted) break;
      const r = await selfplayGame(g, o, c, sites as [ShowdownSite, ShowdownSite], datas as [SiteData, SiteData], names, kinds, serverPort, o.maxCostUsd === undefined ? undefined : o.maxCostUsd - spent);
      spent += r.costUsd;
      results.push(r);
      const who = (side: 'p1' | 'p2') => `${names[side === 'p1' ? 0 : 1]} (${side.toUpperCase()}, ${kinds[side === 'p1' ? 0 : 1]})`;
      const line =
        r.winnerSide === 'tie'
          ? `Game ${g}/${o.games}: tie after ${r.turns} turns (${r.roomId}).`
          : r.winnerSide === 'unknown'
            ? `Game ${g}/${o.games}: ${c.signal.aborted ? 'interrupted' : 'no result'} (${r.roomId}).`
            : `Game ${g}/${o.games}: winner ${who(r.winnerSide)} – beat ${who(r.winnerSide === 'p1' ? 'p2' : 'p1')} in ${r.turns} turns (${r.roomId}).`;
      if (o.json) c.io.err(line);
      else c.io.out(line);
      for (const n of r.notes) c.io.err(`  ${n}`);
      if (o.maxCostUsd !== undefined && spent >= o.maxCostUsd && g < o.games) {
        c.io.err(`Stopping: the --max-cost budget ($${o.maxCostUsd}) is used up.`);
        break;
      }
    }
    const w1 = results.filter((r) => r.winnerSide === 'p1').length;
    const w2 = results.filter((r) => r.winnerSide === 'p2').length;
    const ties = results.filter((r) => r.winnerSide === 'tie').length;
    const tally = `Result after ${results.length} game${results.length === 1 ? '' : 's'}: P1 ${names[0]} (${kinds[0]}) ${w1} – ${w2} P2 ${names[1]} (${kinds[1]})${ties ? `, ${ties} tie${ties === 1 ? '' : 's'}` : ''}${usesClaude ? ` – Claude cost ~$${spent.toFixed(4)}` : ''}.`;
    if (o.json) {
      c.io.err(tally);
      c.io.out(JSON.stringify({ players: { p1: { name: names[0], kind: kinds[0] }, p2: { name: names[1], kind: kinds[1] } }, format: o.format, games: results, tally: { p1: w1, p2: w2, ties }, costUsd: spent }, null, 2));
    } else c.io.out(tally);
    if (c.signal.aborted) return 130;
    return results.length === o.games || (o.maxCostUsd !== undefined && spent >= o.maxCostUsd) ? 0 : 1;
  } finally {
    for (const s of sites) await s.close().catch(() => {});
    await browser?.close().catch(() => {});
    await server?.stop().catch(() => {});
  }
}

async function selfplayGame(
  game: number,
  o: SelfplayOptions,
  c: Ctx,
  sites: [ShowdownSite, ShowdownSite],
  datas: [SiteData, SiteData],
  names: [string, string],
  kinds: [PlayerKind, PlayerKind],
  serverPort: number,
  budget: number | undefined,
): Promise<GameResult> {
  const notes: string[] = [];
  const before = await Promise.all(sites.map((s) => activeBattles(s)));
  // P1 challenges P2, P2 accepts – through the UI, like two humans
  await challenge(sites[0], names[1], o.format);
  await acceptChallenge(sites[1], names[0], { timeoutMs: 20_000 });
  const rooms = await Promise.all(sites.map((s, i) => waitForBattleStart(s, { timeoutMs: 30_000, signal: c.signal, ignore: before[i] })));
  if (rooms[0] !== rooms[1]) throw new CliError(`The players ended up in different battle rooms (${rooms[0]} vs ${rooms[1]}).`, 1);
  const roomId = rooms[0]!;
  c.io.err(`Game ${game}: ${roomId} started.`);

  const stop = new AbortController();
  const signal = AbortSignal.any([c.signal, stop.signal]);
  let costUsd = 0;
  const play = async (i: 0 | 1): Promise<BattleObservation> => {
    const site = sites[i];
    const tag = `[P${i + 1}]`;
    const other = names[i === 0 ? 1 : 0];
    if (kinds[i] === 'claude') {
      const agent = new ClaudeAgent({
        site,
        data: datas[i],
        client: c.deps.client,
        model: o.model,
        effort: o.effort,
        maxSteps: o.maxSteps,
        maxCostUsd: budget === undefined ? undefined : Math.max(budget / (kinds[0] === kinds[1] ? 2 : 1), 0.01),
        policy: { allowLadder: false, allowChat: false, allowedOpponents: [other] },
        credentials: { username: names[i] },
        useBrowserToolset: o.browserToolset,
        showThinking: o.showThinking,
        logger: c.logger('agent', 'warn'),
        onEvent: agentEventPrinter(c.io, { verbose: o.verbose, showThinking: o.showThinking, prefix: tag, localPort: serverPort }),
        signal,
      });
      const res = await agent.run(
        `The battle ${roomId} (${o.format}) against ${other} has started and is open in your browser. Play it to the end ` +
          '(wait_for_turn → choose_move / switch_pokemon / team_preview → wait_for_turn …). Do not leave the battle, chat or start other battles. ' +
          'When it is over, reply with a one-line summary.',
        { format: o.format, username: names[i] },
      );
      costUsd += res.totalCostUsd;
      notes.push(`${tag} Claude: ${res.stopReason}, ${res.steps} API calls, ~$${res.totalCostUsd.toFixed(4)}${res.error ? ` – ${res.error}` : ''}`);
      const now = await observeBattle(site, roomId, { maxLogLines: 1 });
      if (now.ended || signal.aborted) return now;
      notes.push(`${tag} Claude stopped before the battle ended (${res.stopReason}); the heuristic finished it.`);
    }
    return playHeuristicBattle(site, datas[i], roomId, { signal, onDecision: o.verbose ? (t) => c.io.err(`${tag} ${t}`) : undefined });
  };
  const settled = await Promise.allSettled(
    ([0, 1] as const).map((i) =>
      play(i).catch((err) => {
        stop.abort();
        throw err;
      }),
    ),
  );
  const failure = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) {
    if (c.signal.aborted) {
      return { game, roomId, winnerSide: 'unknown', turns: 0, costUsd, notes };
    }
    throw failure.reason;
  }
  const finals = settled.map((r) => (r as PromiseFulfilledResult<BattleObservation>).value);
  const end = finals[0]!.ended ?? finals[1]!.ended;
  let winnerSide: GameResult['winnerSide'] = 'unknown';
  if (end?.tie) winnerSide = 'tie';
  else if (end?.winner) winnerSide = toID(end.winner) === toID(names[0]) ? 'p1' : toID(end.winner) === toID(names[1]) ? 'p2' : 'unknown';
  // tidy up: close the finished battle rooms
  for (const s of sites) await leaveBattle(s, roomId).catch(() => {});
  return { game, roomId, winner: end?.winner, winnerSide, turns: Math.max(finals[0]!.turn, finals[1]!.turn), costUsd, notes };
}

async function cmdLocalServer(p: number, verbose: boolean, c: Ctx): Promise<number> {
  const server = await startLocal(p, c.io, verbose);
  c.io.err(`WebSocket: ${server.url}`);
  c.io.err(`Use it with: shoggoth play --server-port ${server.port} …, shoggoth mcp --server-port ${server.port}, shoggoth selfplay --port ${server.port}`);
  c.io.err('Press Ctrl-C to stop.');
  let onExit: ((code: number | null) => void) | undefined;
  try {
    await new Promise<void>((resolve) => {
      if (c.signal.aborted) return resolve();
      c.signal.addEventListener('abort', () => resolve(), { once: true });
      onExit = (code) => {
        c.io.err(`The local server exited by itself (code ${code}).`);
        resolve();
      };
      server.process.once('exit', onExit);
    });
  } finally {
    if (onExit) server.process.removeListener('exit', onExit);
    await server.stop();
  }
  c.io.err('Local server stopped.');
  return 0;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function packageVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Run the CLI; returns the process exit code (0 ok, 1 failure, 2 usage or configuration error (e.g. no API
 * key), 3 limit reached, 130 interrupted).
 */
export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIO;
  const env = deps.env ?? process.env;
  let parsed: ParsedCli;
  try {
    parsed = parseCli(argv, env);
  } catch (err) {
    if (err instanceof CliError) {
      io.err(`shoggoth: ${err.message}\nRun "shoggoth help" for usage.`);
      return err.exitCode;
    }
    throw err;
  }
  if (parsed.command === 'help') {
    const text = HELP[parsed.topic ?? 'main'];
    if (!text) {
      io.err(`shoggoth: no help for "${parsed.topic}". Commands: play, mcp, observe, selfplay, local-server.`);
      return 2;
    }
    io.out(text);
    return 0;
  }
  if (parsed.command === 'version') {
    io.out(packageVersion());
    return 0;
  }
  for (const n of parsed.notices) io.err(n);

  const ac = new AbortController();
  const signal = deps.signal ? AbortSignal.any([ac.signal, deps.signal]) : ac.signal;
  const verbose = parsed.command === 'local-server' ? parsed.verbose : parsed.options.verbose;
  let interrupts = 0;
  const c: Ctx = {
    io,
    env,
    deps,
    signal,
    logger: (prefix, normal = 'info') => deps.logger ?? createLogger(logLevel(env, verbose, normal), prefix),
    stopping: () => {
      interrupts = Math.max(interrupts, 1);
    },
  };
  // SIGINT (Ctrl-C), SIGTERM and SIGHUP (the terminal went away) stop the command gracefully: the browser
  // is closed and a local server stopped. A second one exits at once.
  const onSignal = () => {
    interrupts++;
    if (interrupts > 1) {
      io.err(parsed.command === 'mcp' ? 'Signal during shutdown – exiting now.' : 'Interrupted again – exiting now.');
      process.exit(130);
    }
    if (parsed.command !== 'mcp' && parsed.command !== 'local-server') io.err('Stopping… (press Ctrl-C again to quit immediately)');
    ac.abort();
  };
  const handleSignals = deps.handleSignals ?? true;
  if (handleSignals) for (const s of STOP_SIGNALS) process.on(s, onSignal);
  try {
    switch (parsed.command) {
      case 'play':
        return await cmdPlay(parsed.options, c);
      case 'mcp':
        return await cmdMcp(parsed.options, c);
      case 'observe':
        return await cmdObserve(parsed.options, c);
      case 'selfplay':
        return await cmdSelfplay(parsed.options, c);
      case 'local-server':
        return await cmdLocalServer(parsed.port, parsed.verbose, c);
      default:
        return 2;
    }
  } catch (err) {
    if (err instanceof CliError) {
      io.err(`shoggoth: ${err.message}`);
      return err.exitCode;
    }
    if (signal.aborted) {
      io.err('Stopped.');
      return 130;
    }
    io.err(`shoggoth ${parsed.command} failed: ${err instanceof Error ? (verbose ? (err.stack ?? err.message) : err.message) : String(err)}`);
    return 1;
  } finally {
    if (handleSignals) for (const s of STOP_SIGNALS) process.removeListener(s, onSignal);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/** The oldest Node.js major version the CLI supports (package.json "engines"). */
export const MIN_NODE_MAJOR = 22;

/** A warning for a Node.js older than MIN_NODE_MAJOR (`version` like "20.10.0"), else undefined. */
export function nodeVersionWarning(version: string = process.versions.node): string | undefined {
  const major = Number(/^v?(\d+)/.exec(version)?.[1] ?? NaN);
  if (!(major < MIN_NODE_MAJOR)) return undefined;
  return `shoggoth: Node.js ${MIN_NODE_MAJOR} or newer is required (this is v${version.replace(/^v/, '')}); some features will not work.`;
}

/**
 * The .env file the CLI loads: the current directory's, except for `mcp`. An MCP server's working
 * directory is whatever the MCP client picks (an unrelated project, or "/"), so `mcp` reads the .env of
 * the ShoggothShowdown directory instead (next to package.json; MCP configs should rather pass
 * variables through the client's own env settings).
 */
export function dotEnvPath(argv: readonly string[], cwd: string = process.cwd()): string {
  return argv[0] === 'mcp' ? fileURLToPath(new URL('../.env', import.meta.url)) : path.resolve(cwd, '.env');
}

export interface DotEnvOptions {
  cwd?: string;
  /** process.loadEnvFile (tests pass null to stand for a Node.js without it). */
  loadEnvFile?: ((file: string) => void) | null;
}

/**
 * Load the CLI's .env file (see dotEnvPath) into process.env; variables that are already set win,
 * one variable at a time (a blank PS_USERNAME / PS_PASSWORD counts as not set). Two exceptions keep a
 * password with its account, when the two variables come from different places:
 *  - PS_PASSWORD comes from the file, PS_USERNAME was set outside it (the shell, an MCP client's env)
 *    and the file names a different PS_USERNAME: the file's password is not used;
 *  - PS_USERNAME comes from the file, PS_PASSWORD was set outside it, and the file has a PS_PASSWORD
 *    of its own (so the outside one is for some other account): that password is not used either.
 * Returns a message for stderr when there is a .env file that could not be loaded, or a notice when
 * a password was dropped (it never shows the password).
 */
export function loadDotEnv(argv: readonly string[], o: DotEnvOptions = {}): string | undefined {
  const file = dotEnvPath(argv, o.cwd);
  if (!existsSync(file)) return undefined;
  const builtin = (process as { loadEnvFile?: (file: string) => void }).loadEnvFile;
  const load = o.loadEnvFile === undefined ? builtin?.bind(process) : (o.loadEnvFile ?? undefined);
  if (!load) {
    return `shoggoth: ${file} was not loaded: this Node.js (v${process.versions.node}) cannot read .env files (Node.js ${MIN_NODE_MAJOR} or newer is required). Export the variables in your shell instead.`;
  }
  // a blank value set outside the file would block the file's value without naming an account
  for (const k of ['PS_USERNAME', 'PS_PASSWORD'] as const) if (process.env[k] !== undefined && !process.env[k]!.trim()) delete process.env[k];
  const before = { username: process.env.PS_USERNAME?.trim() || undefined, password: process.env.PS_PASSWORD };
  try {
    load(file);
  } catch (err) {
    return `shoggoth: could not read ${file}: ${(err as Error).message}`;
  }
  return dropMismatchedPassword(file, before);
}

/** The .env file's own PS_USERNAME / PS_PASSWORD (util.parseEnv; undefined where it cannot be read). */
function dotEnvAccount(file: string): { username?: string; password?: string } | undefined {
  // a namespace import: a Node.js without parseEnv must still reach the version warning
  const parseEnv = (nodeUtil as { parseEnv?: (content: string) => Record<string, string | undefined> }).parseEnv;
  if (!parseEnv) return undefined;
  try {
    const env = parseEnv(readFileSync(file, 'utf8'));
    return { username: env.PS_USERNAME?.trim() || undefined, password: env.PS_PASSWORD };
  } catch {
    return undefined;
  }
}

/** See loadDotEnv: drop a PS_PASSWORD that would be paired with another account's PS_USERNAME. */
function dropMismatchedPassword(file: string, before: { username?: string; password?: string }): string | undefined {
  const passwordFromFile = before.password === undefined && process.env.PS_PASSWORD !== undefined;
  const usernameFromFile = !before.username && !!process.env.PS_USERNAME?.trim();
  if (passwordFromFile && before.username) {
    const fileUsername = dotEnvAccount(file)?.username;
    // a .env without PS_USERNAME (or with the same account) supplies the password of the one already set
    if (!fileUsername || toID(fileUsername) === toID(before.username)) return undefined;
    delete process.env.PS_PASSWORD;
    return (
      `Note: PS_PASSWORD in ${file} belongs to PS_USERNAME=${fileUsername} there, not to PS_USERNAME=${before.username} ` +
      'from your environment, so it is not used. Put both in the same place to use it.'
    );
  }
  const filePassword = usernameFromFile && before.password !== undefined ? dotEnvAccount(file)?.password : undefined;
  if (filePassword !== undefined && filePassword !== before.password) {
    // the file has its own pair; the outside password was set for some other account
    delete process.env.PS_PASSWORD;
    return (
      `Note: PS_USERNAME=${process.env.PS_USERNAME!.trim()} comes from ${file}, which has its own PS_PASSWORD, but PS_PASSWORD ` +
      'is also set in your environment, so neither password is used. Put PS_USERNAME and PS_PASSWORD in the same place.'
    );
  }
  return undefined;
}

/**
 * Run the CLI as a program, as `shoggoth ARGV…` does: the Node.js version warning, the .env file,
 * main(), then exit with its code. For entry points other than this file (`npm run local-server`);
 * importing this module never runs anything by itself (see isEntryPoint).
 */
export function runAsProgram(argv: string[]): void {
  const versionWarning = nodeVersionWarning();
  if (versionWarning) process.stderr.write(`${versionWarning}\n`);
  const envWarning = loadDotEnv(argv);
  if (envWarning) process.stderr.write(`${envWarning}\n`);
  main(argv).then(
    (code) => {
      process.exitCode = code;
      // don't let idle sockets keep a finished command alive
      setTimeout(() => process.exit(code), 1000).unref();
    },
    (err) => {
      process.stderr.write(`shoggoth: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(1);
    },
  );
}

if (isEntryPoint()) runAsProgram(process.argv.slice(2));
