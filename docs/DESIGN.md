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
  config.ts           site URLs, blocked ad hosts, proxyFromEnv(), toID(), roomUrl()
  util/logger.ts      stderr-only logger (stdout is reserved for MCP JSON-RPC)
  site/
    site.ts           ShowdownSite: launch Chromium (proxy-aware), open the client, optional
                      serverOverride (rewrites config.js to use a local server + local-server
                      compatibility shim), waitConnected, disable animations via Options, close
    refs.ts           element refs (data-shoggoth-ref="e12"), collectElements(), formatElements()
    actions.ts        human primitives: click, typeText, pressKey, hover(+tooltip), selectOption,
                      scroll, navigate, wait, screenshot
    observe.ts        observeSite() → SiteObservation; renderSiteObservation()
    lobby.ts          UI macros outside battles: login, selectFormat, searchBattle, cancelSearch,
                      challenge, accept/reject/cancel challenge, waitForBattleStart, rooms,
                      sendChat, runCommand ("/dt pikachu" → the output it produced), readChat
    battle.ts         observeBattle() → BattleObservation; renderBattle(); waitForTurn();
                      chooseMove/chooseSwitch/chooseTeamPreview/undoChoice; inspect (hover tooltips);
                      setTimer, forfeit, saveReplay, leaveBattle, activeBattles
  browser/
    toolset.ts        BrowserToolsetExecutor: client side of browser_toolset_20260801 (read_page/find
                      refs, clicks, hover with Showdown tooltips, type/key, scroll, screenshot/zoom,
                      tabs), halt rule, navigation allowlist (Showdown sites only)
    page-tree.ts      in-page accessibility-tree snapshot with data-browser-ref refs
    keys.ts           xdotool/web key names → Playwright
  data/
    site-data.ts      SiteData: the client's own dex & type chart, random-battle and Smogon sets,
                      ladder & user JSON (pokemonshowdown.com), replays (replay.pokemonshowdown.com)
  llm/
    tool-types.ts     ToolPolicy, AgentState, ToolContext, ShoggothTool, runTool, AgentEvent …
    tools.ts          tool registry (39 tools: generic page tools, Showdown shortcuts, site data);
                      policy (ladder/chat/opponents/forfeit) enforced in code
    prompt.ts         frozen system prompt + goal message
    agent.ts          ClaudeAgent: manual tool-use loop (append-only history, browser toolset +
                      custom tools, halt rule, context editing, refusal fallback, cost/step limits,
                      turn-timer safety net)
    heuristic.ts      non-LLM player over BattleObservation (selfplay demo, timer safety net)
  mcp/server.ts       MCP stdio server exposing the tool registry (+ status/open_site)
  dev/local-server.ts runs a local Showdown server from the pokemon-showdown devDependency
  cli.ts              `shoggoth play | mcp | observe | selfplay | local-server`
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
to the official server are never modified. The only wire change is for *local* test servers
(`serverOverride` on localhost): the open-source server rejects the telemetry suffix on `/choose`, so
`ShowdownSite` strips it there, and answers `/savereplay` locally so a local server never uploads to
the official replay service. Laddering is off by default (Showdown lets players opt out of being
matched with bots); the CLI prints a notice when it is enabled.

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
* Battle room: `.battle` (scene), `.battle-log .inner` (log; `.battle-history` lines, `h2` "Turn N",
  `.chat` lines, `.message-error` for "[Invalid choice] …"), `.battle-controls` (controls),
  chat textbox in the room's `.chat-log-add textarea` / `form.chatbox textarea`.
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
  Their output appears in that room's log.

## Module contracts

### `site/actions.ts`
```ts
export async function click(site: ShowdownSite, ref: string, opts?: { double?: boolean }): Promise<void>;
export async function typeText(site: ShowdownSite, ref: string, text: string, opts?: { submit?: boolean; clear?: boolean }): Promise<void>;
export async function pressKey(site: ShowdownSite, key: string): Promise<void>;            // Playwright key names: Enter, Escape, Tab, ArrowDown…
export async function hover(site: ShowdownSite, ref: string): Promise<string | undefined>;  // returns tooltip text shown, if any
export async function selectOption(site: ShowdownSite, ref: string, value: string): Promise<void>; // <select> or Showdown's popup-backed selects
export async function scroll(site: ShowdownSite, opts: { ref?: string; direction: 'up' | 'down'; amount?: number }): Promise<void>;
export async function navigate(site: ShowdownSite, pathOrUrl: string): Promise<void>;    // stays on the client's origin
export async function screenshot(site: ShowdownSite, opts?: { ref?: string; fullPage?: boolean }): Promise<ToolImage>;
export async function readTooltip(site: ShowdownSite): Promise<string | undefined>;
```
### `site/observe.ts`
```ts
export async function observeSite(site: ShowdownSite, opts?: { maxElements?: number }): Promise<SiteObservation>;
export function renderSiteObservation(obs: SiteObservation): string; // compact text incl. element list
```
### `site/lobby.ts`
```ts
export class SiteActionError extends Error {}
export async function login(site, name: string, password?: string, opts?: { timeoutMs?: number }): Promise<{ name: string }>;
export async function selectFormat(site, format: string): Promise<string>;   // id ("gen9randombattle") or display name; returns the shown name
export async function searchBattle(site, format?: string): Promise<void>;     // "Battle!" button
export async function cancelSearch(site): Promise<void>;
export async function challenge(site, user: string, format?: string): Promise<void>;
export async function cancelChallenge(site, user: string): Promise<void>;
export async function listChallenges(site): Promise<ChallengeObservation[]>;
export async function acceptChallenge(site, from?: string): Promise<string>;  // returns challenger name
export async function rejectChallenge(site, from?: string): Promise<void>;
export async function waitForBattleStart(site, opts?: { timeoutMs?: number; signal?: AbortSignal; ignore?: string[] }): Promise<string>; // new battle roomId
export async function listRooms(site): Promise<RoomTab[]>;
export async function focusRoom(site, roomId: string): Promise<void>;
export async function closeRoom(site, roomId: string): Promise<void>;
export async function sendChat(site, roomId: string, message: string): Promise<void>;
export async function runCommand(site, roomId: string, command: string, opts?: { timeoutMs?: number }): Promise<string>; // new log/chat text produced
export async function readChat(site, roomId: string, opts?: { cursor?: number; limit?: number }): Promise<{ lines: string[]; cursor: number }>;
```
### `site/battle.ts`
```ts
export async function activeBattles(site): Promise<string[]>;                          // open battle room ids (most recent first)
export async function observeBattle(site, roomId?: string, opts?: { logCursor?: number; tooltips?: boolean }): Promise<BattleObservation>;
export function renderBattle(obs: BattleObservation, opts?: { includeElements?: boolean }): string; // compact, < ~1.5k tokens
export async function waitForTurn(site, roomId?: string, opts?: { timeoutMs?: number; signal?: AbortSignal; logCursor?: number }): Promise<BattleObservation>;
export async function chooseMove(site, roomId: string | undefined, move: string | number,
  opts?: { gimmick?: 'terastallize' | 'mega' | 'dynamax' | 'zmove' | 'ultraburst'; target?: string | number }): Promise<string>;
export async function chooseSwitch(site, roomId: string | undefined, pokemon: string | number): Promise<string>;
export async function chooseTeamPreview(site, roomId: string | undefined, lead: string | number): Promise<string>;
export async function undoChoice(site, roomId?: string): Promise<void>;
export async function inspect(site, roomId: string | undefined, target: string): Promise<string>; // "my active", "opponent active", "field", a move name, a team member name
export async function setTimer(site, roomId: string | undefined, on: boolean): Promise<void>;
export async function forfeit(site, roomId?: string): Promise<void>;
export async function saveReplay(site, roomId?: string): Promise<string | undefined>; // replay URL
export async function leaveBattle(site, roomId?: string): Promise<void>;
```
`roomId` omitted = the focused battle (or the most recent one). Choice functions verify the click
registered (status text "will use"/"will switch in"/"Waiting for opponent", or the next request) and
surface any `[Invalid choice]` / `[Unavailable choice]` error from the log.

### `data/site-data.ts`
```ts
export class SiteData {
  constructor(site: ShowdownSite);
  pokemon(name: string, gen?: number): Promise<string>;         // human-readable dex entry; throws if unknown
  move(name: string, gen?: number): Promise<string>;
  item(name: string): Promise<string>;
  ability(name: string): Promise<string>;
  lookup(name: string, kind?: 'pokemon' | 'move' | 'item' | 'ability' | 'type' | 'auto'): Promise<string>;
  typeEffectiveness(attackType: string, defender: string | string[]): Promise<number>; // defender: species or types
  matchup(attacker: string, defender: string): Promise<string>;  // summary of type matchups both ways
  sets(species: string, format?: string): Promise<string>;       // Smogon/random-battle sets from the site's data files
  ladder(format: string, limit?: number): Promise<string>;
  user(name: string): Promise<string>;
  searchReplays(opts: { user?: string; format?: string; page?: number }): Promise<string>;
  replay(id: string): Promise<string>;                           // summarized log of a replay
}
```
HTTP requests use `site.context.request` (same proxy as the browser).

### `llm/tools.ts`
```ts
export interface AgentState { logCursors: Record<string, number>; currentBattle?: string; }
export interface ToolContext { site: ShowdownSite; data: SiteData; logger: Logger; state: AgentState; signal?: AbortSignal;
  policy: { allowLadder: boolean; allowChat: boolean; allowedOpponents?: string[] } }
export interface ShoggothTool<S extends z.ZodType = z.ZodType> {
  name: string; description: string; schema: S; run(ctx: ToolContext, input: z.infer<S>): Promise<ToolResult>; }
export function createTools(): ShoggothTool[];
export function toolInputJsonSchema(tool: ShoggothTool): Record<string, unknown>;   // z.toJSONSchema
```
Tools: `look`, `screenshot`, `click`, `type_text`, `press_key`, `hover`, `select_option`, `scroll`,
`navigate`, `wait`, `login`, `find_battle`, `cancel_search`, `challenge`, `accept_challenge`,
`reject_challenge`, `wait_for_battle`, `battle_state`, `wait_for_turn`, `inspect`, `choose_move`,
`switch_pokemon`, `team_preview`, `undo_choice`, `chat`, `chat_command`, `forfeit`, `timer`,
`save_replay`, `leave_battle`, `dex_lookup`, `type_matchup`, `sets`, `ladder`, `user_info`,
`search_replays`, `read_replay`. Handlers never throw: errors become `{ isError: true, text }`.

### `llm/agent.ts`
Manual loop over `client.beta.messages.create` (model `claude-opus-5-5`, adaptive thinking,
`output_config.effort`, `betas: ['server-side-fallback-2026-07-01', 'context-management-2025-06-27']`,
`fallbacks: 'default'`, `context_management` clearing old tool results, top-level
`cache_control: {type:'ephemeral'}`, frozen system prompt, static tool list; no forced `tool_choice`).
Appends `response.content` unchanged; handles `refusal`, `max_tokens`, `pause_turn`; aborts via
`AbortSignal`; logs reasoning summaries and actions; a timer safety net may pick a heuristic move
when the battle timer is about to run out.

## Testing

* `npm test` → `node --test` via tsx. Unit tests in `test/unit`, integration in `test/integration`
  (run with `--test-concurrency=1`).
* Integration tests use `startLocalSiteEnv()` (local server + real client tabs) – e.g. two tabs log
  in with different names, one challenges the other, both play a full random battle by clicking.
* Unit tests for scrapers can load `test/fixtures/dom-probe/*.html` (or freshly captured fixtures)
  into a page with `page.setContent()`.
* Claude is never called in tests: inject a fake `AnthropicLike`.
