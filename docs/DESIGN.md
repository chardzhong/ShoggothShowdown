# ShoggothShowdown – design

ShoggothShowdown lets a large language model play Pokémon Showdown **through the real website**
(https://play.pokemonshowdown.com) **the way a human does**: it reads what is on the page
(visible text, buttons, HP bars, the battle log, hover tooltips, screenshots, and the site's own
data such as its Pokédex, ladder and replays) and acts by clicking, typing, hovering and pressing
keys in a real Chromium tab driven by Playwright.

Two ways for an LLM to use it:

1. **Claude agent** – `shoggoth play` runs a Claude agent (Anthropic SDK, `claude-opus-5-5`) that
   uses Anthropic's **browser use toolset** (`browser_toolset_20260801`, executed client-side with
   Playwright) plus Showdown shortcut tools and site-data tools until its goal is done.
2. **MCP server** – `shoggoth mcp` exposes the tool registry (page primitives + Showdown shortcuts +
   site data) over the Model Context Protocol so any MCP client can drive the same browser.

```
src/
  types.ts            shared contracts (observations, elements, ToolResult, SiteOptions, …)
  config.ts           site URLs, default format/model, blocked ad hosts, proxyFromEnv(), toID(), roomUrl()
  util/logger.ts      stderr-only logger (stdout is reserved for MCP JSON-RPC)
  site/
    site.ts           ShowdownSite: launch Chromium (proxy-aware), open the client, optional
                      serverOverride (rewrites config.js to use a local server + local-server
                      compatibility shim), waitConnected, disable animations via Options, close
    refs.ts           element refs (data-shoggoth-ref="e12"), collectElements(), formatElements()
    actions.ts        human primitives: click, typeText, pressKey, hover(+tooltip), selectOption,
                      scroll, navigate, wait, screenshot (JPEG); connectionState / reconnect (the
                      client's disconnected popup)
    observe.ts        observeSite() → SiteObservation (+ challenges, popups, ladder search,
                      disconnected); renderSiteObservation()
    lobby.ts          UI macros outside battles: login, selectFormat, searchBattle, cancelSearch,
                      challenge, accept/reject/cancel challenge, waitForBattleStart, rooms,
                      sendChat, runCommand ("/dt pikachu" → the output it produced), readChat
    battle.ts         observeBattle() → BattleObservation; renderBattle(); waitForTurn();
                      chooseMove/chooseSwitch/chooseTeamPreview/undoChoice; inspect (hover tooltips);
                      setTimer, forfeit, saveReplay, leaveBattle, activeBattles
  browser/
    toolset.ts        BrowserToolsetExecutor: client side of browser_toolset_20260801 (read_page/find
                      refs, clicks, hover with Showdown tooltips, type/key, scroll, JPEG screenshot/zoom,
                      tabs), halt rule, the operator's policy (via llm/policy-guard.ts), navigation
                      allowlist (pokemonshowdown.com, smogon.com, the client's host, localhost for a
                      local server)
    page-tree.ts      in-page accessibility-tree snapshot with data-browser-ref refs (other users'
                      chat lines tagged untrusted)
    keys.ts           xdotool/web key names → Playwright
  data/
    site-data.ts      SiteData: the client's own dex & type chart (any generation), Smogon sample sets
                      (play.pokemonshowdown.com/data/sets), the server's random-battle set data,
                      ladder & user JSON (pokemonshowdown.com), replays (replay.pokemonshowdown.com)
  llm/
    tool-types.ts     ToolPolicy, AgentState, ToolContext, ShoggothTool, runTool, AgentEvent …
    policy-guard.ts   the operator's policy for page-level input (chat text and commands, clicks,
                      Enter/Space, typing, form values) – shared by tools.ts and browser/toolset.ts
    tools.ts          tool registry (40 tools: generic page tools, Showdown shortcuts, site data);
                      policy (ladder/chat/opponents/forfeit) enforced in code
    prompt.ts         frozen system prompt + goal message
    agent.ts          ClaudeAgent: manual tool-use loop (append-only history, browser toolset +
                      custom tools, halt rule, context editing, refusal fallback, cost/step limits,
                      turn-timer safety net with stale-action guard, end-of-turn nudges, conversation
                      rollover, stop when the browser is gone)
    heuristic.ts      non-LLM player over BattleObservation (selfplay demo, timer safety net, the CLI
                      finishing battles the agent left unfinished)
  mcp/server.ts       MCP stdio server exposing the tool registry (+ status/open_site)
  dev/local-server.ts runs a local Showdown server (pokemon-showdown devDependency or SHOGGOTH_PS_DIR),
                      local-test settings applied in memory by a preload
  cli.ts              `shoggoth play | mcp | observe | selfplay | local-server`
scripts/local-server.ts  `npm run local-server -- [PORT]`
test/
  helpers/          local-server (re-export), local-site (local server + real client tabs),
                    battle-pair (two logged-in tabs in a battle), fake-anthropic
  fixtures/         real DOM / JSON captured from the client and the site
  unit/ , integration/
```

### Automation is transparent

The official client attaches interaction telemetry to every battle choice (it encodes, among other
things, `navigator.webdriver`, pointer movement and how the button was pressed), so the server can
tell that choices made through this project are automated. **We do not hide that**: no stealth
plugins, no spoofed `navigator.webdriver`, no fake mouse paths, and the official client's messages
to the official server are never modified. The only wire changes are for *local* test servers
(`serverOverride` on localhost): the open-source server rejects the telemetry suffix on `/choose`, so
`ShowdownSite` strips it there, and it answers replay uploads locally – `/savereplay` and
`/uploadreplay` (with `/` or `!`), on any line of a multi-line message, also wrapped in
`/msgroom ROOM, …` (or after a comma, e.g. inside `/pm USER, …`) – so a local server never uploads to
the official replay service. On top of that, a local server started by `dev/local-server.ts` has its
`loginserver` pointed at an unroutable local URL. Laddering is off by default (Showdown lets players
opt out of being matched with bots); the CLI prints a notice when it is enabled.

## Ground rules for all code

* ESM TypeScript, NodeNext resolution: import local files with a `.js` suffix. No `__dirname`.
* Library code logs through the `Logger` interface to **stderr**; never `console.log` (stdout is the
  MCP channel).
* **Human-like interaction.** All game actions are performed through the web UI (clicking buttons,
  typing into the chat box / popups, pressing keys). Never send protocol messages directly
  (`app.send(...)`, `app.socket.send`, raw websockets) to play. Reading the page's JS state
  (`window.app`, `room.battle`, `room.request`) is allowed only as a *synchronisation/robustness aid*
  (e.g. "are the controls ready?", "which room is focused?"), never to give the LLM information a
  human could not see on screen or in a tooltip. The site's public data files/JSON endpoints and the
  client's loaded dex data are fair game ("pulling data from the site").
* Functions passed to `page.evaluate` run in the browser. Under tsx, esbuild's keepNames wraps
  nested functions in `__name()`; `ShowdownSite` installs a shim (`installEvalShim`) – for raw
  Playwright pages in tests call `installEvalShim(page)` first.
* Every function takes a `ShowdownSite` (or `Page`) as its first argument. Prefer free functions in
  separate files over adding methods to `ShowdownSite`.
* Robustness: wait for UI state with `locator.waitFor` / `page.waitForFunction` with timeouts, not
  fixed sleeps (small settle delays ≤ 300 ms are fine). Throw `Error`s with messages that tell an LLM
  what went wrong and what to try next ("No move named 'Thunder' – available: Thunderbolt, …").
* **Never dismiss the disconnected popup.** It is the client's only way back to the server: code
  that closes popups or presses Escape on the model's behalf must refuse (with the reconnect
  instructions, see `assertNoReconnectPopup`) while it is shown.
* **Safety:** tests and development must never battle, chat or challenge on the official server.
  Use `test/helpers/local-site.ts` (local server + the real client with `serverOverride`).
* **No anti-detection.** Never add stealth/evasion of the site's bot detection (see above). Loading
  the client page and reading public JSON/data endpoints on the official sites is fine.
* Resource hygiene: the machine has 4 CPUs / 16 GB. Always stop servers/browsers you start
  (`env.close()` in `finally`). Never `pkill` broadly – other work may be running.

## The Showdown web client (classic client at play.pokemonshowdown.com)

Facts verified against the live client (see `test/fixtures/dom-probe/*.html`). The client source
is at https://github.com/smogon/pokemon-showdown-client (`play.pokemonshowdown.com/src/oldclient/*.js`
is what play.pokemonshowdown.com serves; `client-battle.js` builds the battle controls,
`client-topbar.js` the popups/options, `client-mainmenu.js` the main menu & challenges,
`battle-tooltips.ts` the tooltips). A clone may exist at
`/tmp/claude-0/-home-user-ShoggothShowdown/9f3018aa-cc5b-5733-91db-35a4fc382952/scratchpad/psclient`.

* Rooms are `div.ps-room` with `id="room-<roomid>"`; hidden rooms have `display:none`. Tabs:
  `.tabbar a.roomtab[href="/<roomid>"]` (`.cur` = focused). Close: `button[name=closeRoom][value=<roomid>]`.
* Topbar: `button[name=login]` ("Choose name") opens a popup with `input[name=username]`;
  registered names then get a password popup (`input[name=password]`). Options gear:
  `button[name=openOptions]` → popup with `input[name=noanim]` ("Disable animations").
* Main menu: format `button[name=format]` (opens a format list popup), team `button[name=team]`,
  `button[name=search]` ("Battle! Find a random opponent"; while searching it becomes a Cancel),
  `button[name=finduser]` → popup `input[name=data]` → user popup with `button[name=challenge]`.
* Challenges appear in PM windows (`.pmbox .pm-window[data-userid]`) with a `.challenge form.battleform`:
  outgoing has `button[name=makeChallenge]` (and format/team selectors); incoming has
  `button[name=acceptChallenge]` / `button[name=rejectChallenge]`.
* Lost connection: the client never reconnects by itself. It sets `app.isDisconnected` and shows a
  modal popup ("You have been disconnected – … [Reconnect] [Work offline]", or "Couldn't connect to
  server! [Retry] [Work offline]"; see `test/fixtures/lobby/reconnect-popup.html`). "Reconnect"/"Retry"
  (`button[type=submit]`) reloads the page; Escape or "Work offline" (`button[name=close]`) removes the
  popup for good.
* Battle room: `.battle` (scene), `.battle-log .inner` (log; `.battle-history` lines, `h2` "Turn N",
  `.chat` lines, `.message-error` for "[Invalid choice] …"), `.battle-controls` (controls),
  chat textbox in the room's `.chat-log-add textarea` / `form.chatbox textarea`. What users type is
  `.chat.chatmessage-<userid>`.
  * Statbars: `.statbar.rstatbar` = your active Pokémon, `.statbar.lstatbar` = opponent's;
    `strong` = name + `small` level, `.hpbar .hptext` = "100%", `.status` = status/boost/volatile
    badges (`span.good` / `span.bad` / `span.neutral`, status like `span.par`).
  * Team icons: `.leftbar .teamicons .picon` (yours) / `.rightbar …` (opponent), `aria-label`
    e.g. "Bellibolt (active)", "Not revealed", "(fainted)"; `data-tooltip="pokemon|side|index"`.
  * Hover targets: `.tooltips [data-id=p1a]` (your active), `[data-id=p2a]` (foe active),
    `.turn[data-tooltip=field]`; tooltip appears in `#tooltipwrapper .tooltipinner`.
  * Controls (`.battle-controls`): moves `button[name=chooseMove]` (text: move name, type, PP;
    class `disabled` when unusable), switches `button[name=chooseSwitch]` (disabled/fainted
    variants), team preview `button[name=chooseTeamPreview]`, gimmicks `input[name=terastallize]`,
    `input[name=megaevo]`, `input[name=dynamax]`, `input[name=zmove]`, `input[name=ultraburst]`,
    `button[name=undoChoice]` ("Cancel"), `button[name=openTimer]`. While a turn is animating the
    controls show `button[name=skipTurn]` / `button[name=goToEnd]`; with animations disabled this is
    brief. After choosing: "<Pokémon> will use <Move>. Waiting for opponent... [Cancel]".
    At the end: `button[name=instantReplay]`, `button[name=saveReplay]` (upload), `button[name=closeAndMainMenu]`.
  * The client logs protocol traffic to the console (`<<` / `>>`); `ShowdownSite.consoleLines`
    keeps the latest lines (debugging only).
* Chat commands typed in a room's chat box are executed by the server like a human's:
  `/dt <thing>` (dex data), `/weakness <pokemon>`, `/forfeit`, `/timer on`, `/savereplay`, …
  Their output appears in that room's log. `/msgroom ROOM, TEXT` runs TEXT in another room, and
  `/msg USER, /cmd` runs `/cmd`; a multi-line message runs every line.

## Module contracts

### `site/actions.ts`
```ts
export class SiteActionError extends Error {}
export async function click(site: ShowdownSite, ref: string, opts?: { double?: boolean }): Promise<void>;
export async function typeText(site: ShowdownSite, ref: string, text: string, opts?: { submit?: boolean; clear?: boolean }): Promise<void>;
export async function pressKey(site: ShowdownSite, key: string): Promise<void>;            // Playwright key names: Enter, Escape, Tab, ArrowDown…
export async function hover(site: ShowdownSite, ref: string): Promise<string | undefined>;  // returns tooltip text shown, if any
export async function selectOption(site: ShowdownSite, ref: string, value: string): Promise<string>; // <select>, checkbox or Showdown's popup-backed pickers; the option picked
export async function scroll(site: ShowdownSite, opts: { ref?: string; direction: 'up' | 'down'; amount?: number }): Promise<void>;
export async function navigate(site: ShowdownSite, pathOrUrl: string): Promise<void>;    // stays on the client's origin
export async function screenshot(site: ShowdownSite, opts?: { ref?: string; fullPage?: boolean }): Promise<ToolImage>; // JPEG, CSS-pixel scale
export async function readTooltip(site: ShowdownSite): Promise<string | undefined>;
export async function connectionState(page: Page): Promise<ConnectionState>;  // { disconnected, popup?: { text, selector, reconnectRef? } }
export async function reconnect(site: ShowdownSite, opts?: { timeoutMs?: number; force?: boolean }): Promise<string>;
export async function assertNoReconnectPopup(page: Page, what: string): Promise<void>;     // throws SiteActionError while the popup is shown
export async function dismissBlockingPopups(page: Page, max?: number): Promise<string[]>;  // Escape on overlays; never the disconnected popup
```
`reconnect` does what a human does: it clicks the popup's "Reconnect"/"Retry" (the client then reloads
the page), reloads the page itself when there is no such button or the click did not reload it, and
waits (default 45 s) until the client is connected again, a chosen name is restored and the open
battles are back. It returns a summary of what happened (or "nothing to do" when connected) and throws
a SiteActionError when the client is still not connected. Helpers that close popups or press Escape
(`dismissBlockingPopups`, `navigate`, `pressKey`, the lobby macros) never close the disconnected popup:
they throw a SiteActionError with the reconnect instructions instead.

### `site/observe.ts`
```ts
export async function observeSite(site: ShowdownSite, opts?: { maxElements?: number; maxTextChars?: number }): Promise<SiteObservationEx>;
// SiteObservationEx = SiteObservation + { challenges, popups, search, sideRoomId?, disconnected?: ConnectionState }
export function renderSiteObservation(obs: SiteObservation): string; // compact text incl. element list
```
Chat lines written by other users are prefixed `[chat from NAME – untrusted]`.

### `site/lobby.ts`
```ts
export class SiteActionError extends Error {}   // re-exported from actions.ts
export async function login(site, name: string, password?: string, opts?: { timeoutMs?: number }): Promise<{ name: string }>;
export async function selectFormat(site, format: string): Promise<string>;   // id ("gen9randombattle") or display name; returns the shown name
export async function searchBattle(site, format?: string, opts?: { timeoutMs?: number }): Promise<void>; // "Battle!" button
export async function cancelSearch(site): Promise<void>;
export async function challenge(site, user: string, format?: string, opts?: { timeoutMs?: number }): Promise<void>;
export async function cancelChallenge(site, user: string): Promise<void>;
export async function listChallenges(site): Promise<ChallengeObservation[]>;
export async function acceptChallenge(site, from?: string, opts?: { timeoutMs?: number }): Promise<string>;  // returns challenger name
export async function rejectChallenge(site, from?: string, opts?: { timeoutMs?: number }): Promise<void>;
export async function waitForBattleStart(site, opts?: { timeoutMs?: number; signal?: AbortSignal; ignore?: string[] }): Promise<string>; // new battle roomId
export async function listRooms(site): Promise<RoomTab[]>;
export async function focusRoom(site, roomId: string): Promise<void>;
export async function closeRoom(site, roomId: string, opts?: { forfeit?: boolean }): Promise<void>;
export async function sendChat(site, roomId: string, message: string): Promise<void>;
export async function runCommand(site, roomId: string, command: string, opts?: { timeoutMs?: number; quietMs?: number }): Promise<string>; // new log/chat text produced
export async function readChat(site, roomId: string, opts?: { cursor?: number; limit?: number }): Promise<{ lines: string[]; cursor: number }>;
export async function waitForRoom(site, roomId: string, timeoutMs?: number): Promise<void>;
```

### `site/battle.ts`
```ts
export async function activeBattles(site): Promise<string[]>;                          // open battle room ids (most recent first)
export async function observeBattle(site, roomId?: string,
  opts?: { logCursor?: number; tooltips?: boolean; switchTooltips?: boolean; maxLogLines?: number }): Promise<BattleObservationDetail>;
export function renderBattle(obs: BattleObservation, opts?: { includeElements?: boolean; maxLogLines?: number; maxChars?: number }): string; // compact, < ~1.5k tokens
export async function waitForTurn(site, roomId?: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal; logCursor?: number; tooltips?: boolean }): Promise<BattleObservationDetail>;
export async function chooseMove(site, roomId: string | undefined, move: string | number,
  opts?: { gimmick?: 'terastallize' | 'mega' | 'dynamax' | 'zmove' | 'ultraburst'; target?: string | number } & ChooseOptions): Promise<string>;
export async function chooseSwitch(site, roomId: string | undefined, pokemon: string | number, opts?: ChooseOptions): Promise<string>;
export async function chooseTeamPreview(site, roomId: string | undefined, lead: string | number,
  opts?: { order?: Array<string | number> } & ChooseOptions): Promise<string>;
export async function undoChoice(site, roomId?: string): Promise<void>;
export async function inspect(site, roomId: string | undefined, target: string): Promise<string>; // "my active", "opponent active", "field", a move name, a team member name
export async function setTimer(site, roomId: string | undefined, on: boolean): Promise<void>;
export async function forfeit(site, roomId?: string): Promise<void>;
export async function saveReplay(site, roomId?: string, opts?: { timeoutMs?: number }): Promise<string | undefined>; // replay URL
export async function leaveBattle(site, roomId?: string, opts?: { forfeit?: boolean }): Promise<void>;
```
`roomId` omitted = the focused battle (or the most recent one). Choice functions verify the click
registered (status text "will use"/"will switch in"/"Waiting for opponent", or the next request) and
surface any `[Invalid choice]` / `[Unavailable choice]` error from the log; `waitForTurn` reports a
rejection that arrives after the choice was shown as made. The result (`ended`) is read only from the
server's `.battle-history` lines, never from chat; chat lines are tagged as untrusted. While the
client is disconnected, `BattleObservationDetail.disconnected` says what is wrong and how to reconnect.

### `data/site-data.ts`
```ts
export class SiteDataError extends Error {}
export class NetworkError extends SiteDataError {}       // host unreachable / timeout
export class DexNotFoundError extends SiteDataError {}   // definitive: no such entry in the client's dex
export class SiteData {
  constructor(site: ShowdownSite, opts?: SiteDataOptions); // requestTimeoutMs, dynamicCacheTtlMs (2 min), maxCachedResponses (48, LRU), maxReplayLines, logger, urls
  pokemon(name: string, gen?: number): Promise<string>;         // human-readable dex entry; throws if unknown
  move(name: string, gen?: number): Promise<string>;
  item(name: string, gen?: number): Promise<string>;
  ability(name: string, gen?: number): Promise<string>;
  lookup(name: string, kind?: 'pokemon' | 'move' | 'item' | 'ability' | 'type' | 'auto', gen?: number): Promise<string>;
  typeEffectiveness(attackType: string, defender: string | string[], gen?: number): Promise<number>; // defender: species or types
  matchup(attacker: string, defender: string, gen?: number): Promise<string>;  // summary of type matchups both ways
  typeMatchup(attacker: string, defender: string, gen?: number): Promise<string>; // attacker: type, move or Pokémon; ability notes
  sets(species: string, format?: string): Promise<string>;       // random-battle sets or Smogon sample sets
  ladder(format: string, limit?: number): Promise<string>;
  user(name: string): Promise<string>;
  searchReplays(opts: { user?: string; format?: string; page?: number; sort?: 'date' | 'rating'; limit?: number }): Promise<string>;
  replay(id: string): Promise<string>;                           // summarized log of a replay
}
```
The dex and type chart come from the client loaded in the tab (`Dex.forGen(n)` for older generations).
Sample sets come from `play.pokemonshowdown.com/data/sets/`; random-battle sets from the Showdown
server's own generator data (github.com/smogon/pokemon-showdown `data/random-battles/`), optionally
with item lists from pkmn.github.io/randbats. HTTP requests use `site.context.request` (same proxy as
the browser). Ladder, user and replay responses are cached for `dynamicCacheTtlMs`, at most
`maxCachedResponses` of them (least recently used dropped first); static data files are kept.

### `llm/tool-types.ts` and `llm/tools.ts`
```ts
export interface ToolPolicy { allowLadder: boolean; allowChat: boolean; allowedOpponents?: string[]; allowForfeit: boolean }
export const DEFAULT_POLICY: ToolPolicy;   // no ladder, no chat, forfeit allowed, any opponent
export interface AgentState { logCursors: Record<string, number>; currentBattle?: string; finishedBattles: Record<string, string> }
export interface ToolContext { site: ShowdownSite; data: SiteData; logger: Logger; state: AgentState; policy: ToolPolicy;
  credentials: CredentialsProvider; signal?: AbortSignal }
export interface ShoggothTool<S extends z.ZodObject = z.ZodObject> {
  name: string; kind: 'generic' | 'showdown' | 'data'; description: string; schema: S;
  run(ctx: ToolContext, input: z.infer<S>): Promise<ToolResult>; }
export function toolInputJsonSchema(tool: ShoggothTool): Record<string, unknown>;   // z.toJSONSchema
export async function runTool(tool: ShoggothTool, ctx: ToolContext, rawInput: unknown): Promise<ToolResult>;

export function createTools(opts?: { defaultWaitSeconds?: number }): ShoggothTool[];  // wait default 120 s (MCP: 45 s)
export function createToolContext(opts: { site; data?; logger?; policy?: Partial<ToolPolicy>; credentials?; state?; signal? }): ToolContext;
```
Tools (40): generic `look`, `screenshot`, `click`, `type_text`, `press_key`, `hover`, `select_option`,
`scroll`, `navigate`, `wait`; showdown `reconnect`, `login`, `find_battle`, `cancel_search`, `challenge`,
`cancel_challenge`, `accept_challenge`, `reject_challenge`, `wait_for_battle`, `list_battles`,
`battle_state`, `wait_for_turn`, `inspect`, `choose_move`, `switch_pokemon`, `team_preview`,
`undo_choice`, `chat`, `chat_command`, `forfeit`, `timer`, `save_replay`, `leave_battle`; data
`dex_lookup`, `type_matchup`, `sets`, `ladder`, `user_info`, `search_replays`, `read_replay`.
Handlers never throw: errors become `{ isError: true, text }`; an error while the client is
disconnected names the `reconnect` tool. `choose_move`, `switch_pokemon` and `team_preview` take an
optional `turn` (the turn battle_state / wait_for_turn showed; 0 at team preview): when the battle is
on another turn by then, nothing is clicked. `dex_lookup` and `type_matchup` use the generation of the
current battle's format unless given `gen`. `chat_command` only runs read-only information commands.

### `llm/policy-guard.ts`
The operator's policy for page-level input, shared by the generic tools (`click`, `type_text`,
`press_key`, `select_option`) and `BrowserToolsetExecutor` (clicks of every kind, mouse down/up,
drags, `key`/`hold_key`, `type`, `form_input`), so every way of acting on the page is checked alike:
```ts
export function parseCommand(text: string): ParsedCommand | undefined;   // "/dt x" / "!dt x" as the server reads it
export function chatTextRefusal(policy: ToolPolicy, text: string, opts?: GuardOptions): string | undefined;
export function clickRefusal(policy: ToolPolicy, e: ElementContext | null | undefined, opts?: GuardOptions): string | undefined;
export function keyRefusal(policy: ToolPolicy, key: 'Enter' | 'Space', focus: GuardProbeResult | null | undefined, opts?: GuardOptions): string | undefined;
export function typeRefusal(policy: ToolPolicy, text: string, focus: ElementContext | null | undefined, opts?: GuardOptions): string | undefined;
export function formInputRefusal(policy: ToolPolicy, e: ElementContext | null | undefined, value: string, opts?: GuardOptions): string | undefined;
export function opponentRefusal(policy: ToolPolicy, user: string, verb: string): string | undefined;
export async function probeGuard(target: Locator, req: GuardProbeRequest): Promise<GuardProbeResult>; // runs guardProbe in the page
export async function workOfflineRefusal(page: Page, what?: string): Promise<string>;
// GuardOptions = { localServer?: boolean }  (replay uploads are refused on a local test server)
```
Chat text is denied by default: every line is checked; plain messages and unknown commands need
`allowChat`; read-only information commands (`/dt`, `/weakness`, …) and game commands (`/timer`,
`/undo`, `/choose` …) pass; `/search` needs `allowLadder`; tournaments and open games need
`allowLadder` and no opponent restriction; `/challenge` and `/accept` follow `allowedOpponents`;
`/forfeit`, tie offers and `/nick` follow `allowForfeit`. Wrappers are unwrapped: `/msgroom ROOM, TEXT`
is judged as TEXT, and a command inside `/msg USER, …` or `/r …` as that command (nesting is bounded).
Clicks are refused on the main menu's Battle! button without `allowLadder`, on Accept/Challenge in a PM
window with a user that is not allowed, on a forfeit confirmation without `allowForfeit`, and on
buttons and forms that send a refused command. Typing into password fields is always refused. The
disconnected popup's "Work offline" button is refused the same way (with the reconnect instructions).

### `browser/toolset.ts`
```ts
export class BrowserToolsetExecutor {
  constructor(opts: { site: ShowdownSite; logger?: Logger; allowJavascript?: boolean; allowedHosts?: string[];
    enableDiagnostics?: boolean; policy?: Partial<ToolPolicy> });
  definition(): BetaBrowserToolset20260801;
  run(block: { id: string; name: string; input: unknown }, signal?: AbortSignal): Promise<BetaToolResultBlockParam>;
  runBatch(blocks: Array<{ id: string; name: string; input: unknown }>, signal?: AbortSignal): Promise<BetaToolResultBlockParam[]>; // halt rule
  dispose(): Promise<void>;
}
```
Every call gets one `tool_result` (`toolset_name: "browser"`); a batch stops at the first failure
(the rest get `HALT_TEXT`). The policy is enforced through `policy-guard.ts` (default: DEFAULT_POLICY);
a refusal is an ordinary error result. Escape is refused while the disconnected popup is shown, and so
is every way of activating its "Work offline" button; other errors while the client is disconnected
name the reconnect tool. Main-frame navigation is limited to the allowlist: request interception
refuses the first URL, and every committed main-frame navigation is checked too (route handlers do not
see redirect hops), so a tab that ends up elsewhere is reset to `about:blank`. New tabs get the same
server override and ad blocking. Screenshots and zooms are JPEG, at viewport / region scale (so
coordinates read off a screenshot are viewport coordinates). `javascript_exec` is off unless
`allowJavascript`; `file_upload` is never offered; `read_console` / `read_network` only with
`enableDiagnostics`.

### `llm/agent.ts`
Manual loop over `client.beta.messages.create` (model `claude-opus-5-5`, adaptive thinking,
`output_config.effort`, `betas: ['server-side-fallback-2026-07-01', 'context-management-2025-06-27']`
plus `thinking-display-updates-2026-08-18` when thinking display `updates` is used,
`fallbacks: 'default'`, `context_management` clearing old tool results, top-level
`cache_control: {type:'ephemeral'}`, frozen system prompt, static tool list; no forced `tool_choice`).
Appends `response.content` unchanged; handles `refusal`, `max_tokens`, `pause_turn`; aborts via
`AbortSignal`; logs reasoning summaries and actions.

* **Thinking display**: `summarized` with `showThinking`; otherwise `updates` on models that return
  their between-tool commentary as progress-update thinking blocks (they become `text` events, the
  reasoning stays hidden), else `omitted`.
* **Timer safety net**: while a request is in flight, open battles are polled (every 3 s); when it is
  our decision, the turn timer is on and ≤ 20 s are left, the heuristic chooses through the UI and
  Claude is told in its next user message. The battle and page actions of the response that was being
  generated meanwhile are not run (a "Not executed: …" result) – Claude decides again.
* **End of turn**: an `end_turn` while one of the run's battles is still in progress, or with fewer
  battles than `RunExtra.games` finished, gets a `[harness]` nudge to keep going (at most 2 in a row
  and 8 per run), unless the reply starts with "Goal impossible:".
* **Harness notes** (`[harness] …`: timer fallbacks, nudges, max_tokens, the rollover summary) are
  text blocks of a user message, after any tool results – never inside a `tool_result`.
* **Conversation rollover**: the history is never edited; once the next request would exceed
  `maxRequestBytes` (default 16 MiB) or `maxRequestImages` (default 400, 90 on 200k-context models),
  the run continues in a fresh conversation that starts from a harness-written summary (goal, battles,
  recent calls, the last tool results, quoted so page text cannot pose as harness text).
* **Cost**: `PRICING` (USD per million tokens, per normalized model id; some models with a long-context
  rate card) prices each response; when `usage.iterations` is present every iteration is priced at
  its own model's rates. Unknown models are priced at the highest known rates (with a warning), so
  `maxCostUsd` never underestimates.
* **Browser gone**: before every request the browser is probed; once it is disconnected or its
  context or tab is closed, the run stops with `stopReason: 'error'`.

### `mcp/server.ts` and `cli.ts`
`createMcpServer(opts)` / `runMcpStdio(opts)` register every registry tool plus `status` and
`open_site`; page tools run one at a time; the browser opens on the first call and is reopened if it
crashed. `waitTimeoutSeconds` (default 45) is the `timeout_seconds` default of `wait_for_turn` /
`wait_for_battle`: it is passed to `createTools({ defaultWaitSeconds })`, named in the server
instructions and filled in when a call omits it.

`cli.ts`: `main(argv, deps?)` returns the exit code; `parseCli(argv, env?)` parses without side
effects. After the agent stops, `play` looks at every battle it started that has no result: one that
ended meanwhile gets its result, one only spectated is left alone, and one still in progress is
played to the end by the heuristic player (never after Ctrl-C); such a run exits 1.

### `dev/local-server.ts`
`startLocalServer({ port?, log?, timeoutMs?, root? })` → `{ port, url, process, stop() }`. The server
(the `pokemon-showdown` devDependency, or `SHOGGOTH_PS_DIR`) is started with a `node --import`
preload that applies `LOCAL_CONFIG_OVERRIDES` (127.0.0.1, `noguestsecurity`, `nothrottle`,
`loginserver: 'http://127.0.0.1:9/'`, …) to `config/config.js`'s exports in memory – the file is
never modified, and only created from `config-example.js` when missing – and that exits the server
when its parent goes away (its stdin pipe closes, backed by a parent-pid check), even after a
SIGKILL.

## Testing

* `npm test` → `node --test` via tsx. Unit tests in `test/unit`, integration in `test/integration`
  (run with `--test-concurrency=1`). One file:
  `node --import tsx --test --test-concurrency=1 test/unit/<file>.test.ts`; integration files one at
  a time: `node --max-old-space-size=1536 --import tsx --test --test-concurrency=1 test/integration/<file>.test.ts`.
* Integration tests use `startLocalSiteEnv()` (local server on a free port + real client tabs) –
  e.g. two tabs log in with different names, one challenges the other, both play a full random battle
  by clicking. The client itself loads from play.pokemonshowdown.com; site-data tests read the public
  JSON read-only and skip checks whose host is unreachable.
* Unit tests for scrapers can load `test/fixtures/dom-probe/*.html` (or freshly captured fixtures)
  into a page with `page.setContent()`.
* Claude is never called in tests: inject a fake `AnthropicLike` (`test/helpers/fake-anthropic.ts`).
