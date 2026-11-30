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

`shoggoth serve` (src/serve.ts) keeps the Claude agent online under one name: a harness loop that makes
no API calls while idle lets people who sent it a passphrase in a private message challenge it (Random
Battles by default) and runs a fresh agent for each accepted battle.

```
src/
  types.ts            shared contracts (observations, elements, ToolResult, SiteOptions, …)
  config.ts           site URLs, default format/model, client popup selectors (CLIENT_POPUPS / POPUP),
                      blocked ad hosts, proxyFromEnv(), toID(), roomUrl()
  util/logger.ts      stderr-only logger (stdout is reserved for MCP JSON-RPC)
  site/
    site.ts           ShowdownSite: launch Chromium (proxy-aware), open the client, optional
                      serverOverride (rewrites config.js to use a local server + local-server
                      compatibility shim), waitConnected (a name from the server, then up to 10 s
                      for app.user.loaded), disable animations via Options, close; a headed
                      launch without a display fails with one line (NO_DISPLAY_MESSAGE); `crashed`:
                      the tab's renderer crashed (its 'crash' event; the page still looks open)
    refs.ts           element refs (data-shoggoth-ref="e12"), collectElements(), formatElements()
    actions.ts        human primitives: click, typeText, pressKey, hover(+tooltip), selectOption,
                      scroll, navigate, wait, screenshot (JPEG); connectionState / reconnect (the
                      client's disconnected popup)
    observe.ts        observeSite() → SiteObservation (+ challenges, popups, ladder search,
                      disconnected); renderSiteObservation()
    lobby.ts          UI macros outside battles: login, selectFormat, searchBattle, cancelSearch,
                      challenge, accept/reject/cancel challenge, waitForBattleStart, rooms,
                      sendChat, runCommand ("/dt pikachu" → the output it produced), readChat;
                      for harness code: readPrivateMessages, pmWindowsMatching, clearPrivateMessages
                      ("/clear"), sendPrivateMessage, dismissCancelledChallenges, setBlockChallenges
    battle.ts         observeBattle() → BattleObservation; renderBattle(); waitForTurn();
                      chooseMove/chooseSwitch/chooseTeamPreview/undoChoice; inspect (hover tooltips);
                      setTimer, forfeit, saveReplay, leaveBattle, activeBattles, expiredBattles
  browser/
    toolset.ts        BrowserToolsetExecutor: client side of browser_toolset_20260801 (read_page/find
                      refs, clicks, hover with Showdown tooltips, type/key, scroll, JPEG screenshot/zoom,
                      tabs), halt rule, the operator's policy (via llm/policy-guard.ts), navigation
                      allowlist (pokemonshowdown.com, smogon.com, the client's host, localhost for a
                      local server)
    page-tree.ts      in-page accessibility-tree snapshot with data-browser-ref refs (other users'
                      lines, room HTML and statuses tagged untrusted; only client popups are dialogs)
    keys.ts           xdotool/web key names → Playwright
  data/
    site-data.ts      SiteData: the client's own dex & type chart (any generation), Smogon sample sets
                      (play.pokemonshowdown.com/data/sets), the server's random-battle set data,
                      ladder & user JSON (pokemonshowdown.com), replays (replay.pokemonshowdown.com)
  llm/
    tool-types.ts     ToolPolicy, AgentState, ToolContext, ShoggothTool, runTool, AgentEvent,
                      CredentialsProvider (+ secretsOf / redactSecrets) …
    policy-guard.ts   the operator's policy for page-level input (chat text and commands, clicks,
                      Enter/Space, typing, form values) – shared by tools.ts and browser/toolset.ts;
                      formatAllowed / formatRefusal (allowedFormats)
    tools.ts          tool registry (40 tools: generic page tools, Showdown shortcuts, site data);
                      policy (ladder/chat/opponents/formats/forfeit) enforced in code
    prompt.ts         frozen system prompt + goal message
    agent.ts          ClaudeAgent: manual tool-use loop (append-only history, browser toolset +
                      custom tools, halt rule, context editing, refusal fallback, cost/step limits,
                      turn-timer safety net with stale-action guard, end-of-turn nudges, conversation
                      rollover, stop when the browser is gone: browserGoneReason, a crashed tab
                      included; AgentRunResult.apiStatus, persistentApiError)
    heuristic.ts      non-LLM player over BattleObservation (selfplay demo, timer safety net, the CLI
                      finishing battles the agent left unfinished); no optional switch while the
                      client warns "You might be trapped"; when a whole wait (turnTimeoutMs, 3 min)
                      brings no turn it turns the battle timer on once, then gives up after 5 more
  mcp/server.ts       MCP stdio server exposing the tool registry (+ status/open_site)
  dev/local-server.ts runs a local Showdown server (pokemon-showdown devDependency or SHOGGOTH_PS_DIR),
                      local-test settings applied in memory by a preload (optionally: every named user
                      autoconfirmed, so test users can PM each other)
  serve.ts            `shoggoth serve`: passphrase gate (PassphraseGate), decideChallenge, fixed replies,
                      ServeClient over the lobby macros, the idle loop runServe (health, backoff)
  cli.ts              `shoggoth play | serve | mcp | observe | selfplay | local-server`
scripts/local-server.ts  `npm run local-server -- [PORT]` (runs cli.ts local-server)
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
opt out of being matched with bots); the CLI prints a notice when it is enabled for the official server.
`serve` never ladders, and its startup notice says that the name is identifiable as a bot.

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
`battle-tooltips.ts` the tooltips). To read the source locally, clone that repo
(`git clone --depth 1 https://github.com/smogon/pokemon-showdown-client`) somewhere outside this checkout.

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
* Popups: only `body > .ps-popup` and `body > .ps-overlay > .ps-popup` (`CLIENT_POPUPS` / `POPUP` in
  `src/config.ts`) are client popups; a `.ps-popup` anywhere else is room HTML (anyone who may post
  HTML can style a box that way).
* Lost connection: the client never reconnects by itself. It sets `app.isDisconnected` and shows a
  modal popup ("You have been disconnected – … [Reconnect] [Work offline]", or "Couldn't connect to
  server! [Retry] [Work offline]"; see `test/fixtures/lobby/reconnect-popup.html`). "Reconnect"/"Retry"
  (`button[type=submit]`) reloads the page; Escape or "Work offline" (`button[name=close]`) removes the
  popup for good.
* Battle room: `.battle` (scene), `.battle-log .inner` (log; `.battle-history` lines, `h2` "Turn N",
  `.chat` lines, `.message-error` for "[Invalid choice] …"), `.battle-controls` (controls),
  chat textbox in the room's `.chat-log-add textarea` / `form.chatbox textarea`. What users type is
  `.chat.chatmessage-<userid>`. Messages sent as `/raw`, `/html`, `/text`, `/nonotify`, `/uhtml` or
  `/invite` (also `/subtlenotify`, `/uhtmlchange`) show up in battle logs without an author; `app.rooms[id].battle.stepQueue` keeps the
  `|c|USER|/raw …` line, and `PageHelpers.authorOf` (site/actions.ts) attributes the node from it.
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
* PM windows (`[id="room-"] .pmbox .pm-window[data-userid]`, log `.pm-log > .inner`): a plain message is
  `<div class="chat chatmessage-<sender id>">[<small>time</small>]<strong>…<span class="username"
  data-name="NAME">NAME</span>:</strong> <em>TEXT</em></div>` (your own lines also have `mine`); "/me"
  lines have a bullet in `<strong>`, the server's "/log" lines ("X wants to battle!") a `span.message-log`,
  "/raw" and "/uhtml" boxes no `<strong>`. "/clear" typed into a PM box empties that window's log
  (`MainMenuRoom.submitPM`, nothing is sent). Closing a PM window only hides it.
* Private messages need registered names: the server only lets registered (or autoconfirmed) users send
  them ("You must be registered to send private messages"), and refuses them to an unregistered name ("That
  user is unregistered and cannot be PMed"); unregistered users cannot chat in battle rooms either.
  An autoconfirmed user keeps that status on an unregistered alt (`server/chat.ts`: "autoconfirmed on
  another alt, but not registered"), so a PM can come from an unregistered name, which anyone may take
  once its holder leaves it. Challenges work between unregistered names. A local server has no login
  server, so all its users are unregistered (see `autoconfirm` under `dev/local-server.ts`).
* Accepting cannot pin the format: the client sends `/accept USERID`, and the server accepts whatever
  challenge that user has pending when it arrives (`chat-commands/core.ts` accept → `Ladders.challenges.search`).
  Every challenge update re-renders the PM window's challenge form, so a newer challenge's Accept button is
  a new element. A battle in a format with custom rules shows them in a `|raw|` box the simulator adds at
  its start, right after `|tier|` and the `|rule|` lines ("1 custom rule: Best of = 3", `sim/battle.ts`);
  users cannot send `|raw|` lines. A best-of challenge starts a `game-bestofN-FORMAT-N` room plus one battle
  room per game, whose `|uhtml|bestof|` header links the series; `/forfeit` in the series' room ends the
  series and its game in progress.
* While the PM window with a user shows a challenge draft (a `makeChallenge` form: the battle's Rematch,
  a user card's or the PM window's Challenge, `/challenge USER`), the client holds back that user's
  challenges in the draft's dismiss button (`data-pendingchallenge`) and shows them once it is dismissed.
* An incoming challenge's format is the challenge form's `button[name=format]` value (custom rules stay in it
  after `@@@`); `acceptChallenge` / `makeChallenge` read `$pmWindow.find('button[name=format]').val()`, and a
  draft adds "Best of", "Tera Type Preview" and "Item Clause" as custom rules when ticked. The main menu's
  `search` reads the format button of the button's own form.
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
they throw a SiteActionError with the reconnect instructions instead (`pressKey` refuses Escape with any
modifiers, e.g. `Shift+Escape`, while it is shown: the client reacts to keyCode 27 whatever is held).
When the connection drops while another popup is open, the client shows its reconnect popup only once
that popup is closed – in its place – so the lobby macros close no popup at all while the client is
disconnected (`connectionState().disconnected`), popup shown or not.

### `site/observe.ts`
```ts
export async function observeSite(site: ShowdownSite, opts?: { maxElements?: number; maxTextChars?: number }): Promise<SiteObservationEx>;
// SiteObservationEx = SiteObservation + { challenges, popups, search, sideRoomId?, disconnected?: ConnectionState,
//   server?: { host, port } (set from the site's serverOverride: a test server) }
export function renderSiteObservation(obs: SiteObservation): string; // compact text incl. element list
```
On a test server the header names it ("…, on the test server localhost:8000, not the official server"):
the page itself is always the official client.
Untrusted text is tagged by who wrote it (`PageHelpers.authorOf` / `untrustedTag`), never by its text:
* other users' lines are prefixed `[chat from NAME – untrusted]`, also lines the client shows without
  the name (battle-log `/raw` boxes, a PM partner's `/invite`);
* room HTML that staff, bots and the server post (intro, `/addhtmlbox`, `/declare` …) is tagged
  `[room HTML – untrusted]`;
* a user's status (user popups) is tagged `[status set by that user – untrusted]`;
* only client popups (`CLIENT_POPUPS`) are listed as popups: an in-room `.ps-popup` is never listed,
  closed, filled or clicked as one;
* `lobby.readChat` tags other users' lines the same way, and `runCommand` drops them from a command's
  output and tags room HTML.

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
export async function acceptChallenge(site, from?: string, opts?: { timeoutMs?: number; check?: (c: ChallengeInfo) => string | undefined }): Promise<string>;  // returns challenger name
export async function rejectChallenge(site, from?: string, opts?: { timeoutMs?: number }): Promise<void>;
export async function waitForBattleStart(site, opts?: { timeoutMs?: number; signal?: AbortSignal; ignore?: string[] }): Promise<string>; // new battle roomId
export async function listRooms(site): Promise<RoomTab[]>;
export async function focusRoom(site, roomId: string): Promise<void>;
export async function closeRoom(site, roomId: string, opts?: { forfeit?: boolean }): Promise<void>;
export async function sendChat(site, roomId: string, message: string): Promise<void>;
export async function runCommand(site, roomId: string, command: string, opts?: { timeoutMs?: number; quietMs?: number }): Promise<string>; // new log/chat text produced
export async function readChat(site, roomId: string, opts?: { cursor?: number; limit?: number }): Promise<{ lines: string[]; cursor: number }>;
export async function waitForRoom(site, roomId: string, timeoutMs?: number): Promise<void>;
// for harness code (serve), not offered to the model as tools:
export async function readPrivateMessages(site): Promise<PrivateMessage[]>;   // { userid, name, text } written by the PM partner since the last call
export async function pmWindowsMatching(site, pattern: RegExp): Promise<string[]>; // user ids of the PM windows (hidden ones too) whose whole
  // log text (whitespace collapsed) matches: "/me" lines, nested lines and links included; ids only, never text
export async function clearPrivateMessages(site, user: string): Promise<void>; // types the client's own "/clear" into that PM box
  // (closes popups and shows the main menu first; a hidden window is shown again through the user's card; no window: nothing to do;
  // done once the lines shown before are gone – a line that arrives meanwhile may stay)
export async function sendPrivateMessage(site, user: string, text: string): Promise<void>; // a message (never a command) through sendChat
export async function dismissCancelledChallenges(site): Promise<number>;
export async function setBlockChallenges(site, on: boolean, opts?: { timeoutMs?: number }): Promise<void>;
  // Options (gear) → "Block Challenges" → close; waits until the server's settings (|updateuser|) say so
```
`login` fills the password only into the client's own password popup for that name (a child of
`<body>`, with no `data-submitsend` form), never into a look-alike box in room HTML; a popup that only says
'The room "…" does not exist' (a room the client tries to rejoin after a reconnect) is closed and the
wait for the name goes on, instead of being reported as the name change failing. `acceptChallenge`'s
`check` is asked about the challenge as it is shown right before the click (re-read); a reason it returns
is thrown as a SiteActionError and nothing is clicked. `readPrivateMessages` returns only plain messages
(see above) that are direct children of a window's log and attributed to that window's partner by
`PageHelpers.chatAuthor` (the client's `chatmessage-<id>` class, never the text); every line it looked at is
marked (`data-shoggoth-pm-read`) and never returned again.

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
rejection that arrives after the choice was shown as made. After a rejection the controls' Cancel is
clicked (its `/undo` is answered "There's nothing to cancel"); the server's answers to an `/undo` are
never read as the rejection of a later choice. A click on a ref that is gone (the controls re-rendered)
fails at once with "observe the battle again". The result (`ended`) is read only from the
server's `.battle-history` lines, never from chat; chat lines are tagged as untrusted. While the
client is disconnected, `BattleObservationDetail.disconnected` says what is wrong and how to reconnect.
`BattleObservationDetail.spectator` is true when this browser is not a player in the battle (the
client set no `room.side`, and the logged-in name is neither player's): `you` / `opponent` are then
the near (bottom) and far (top) sides, `renderBattle` labels them "Near side (bottom)" / "Far side
(top)" with no "(you won)" / "(you lost)", and both players' chat is tagged "(player)". A player's
observation is unchanged (the name check covers the moment before the client sets `room.side`).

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
the browser). Ladder, user and replay-search responses are cached for `dynamicCacheTtlMs`, and single
replays (which never change) until evicted; at most `maxCachedResponses` of these in all (least
recently used dropped first). Static data files are kept and do not count.
`replay()` keeps only battle events from the uploaded log: chat and HTML lines are dropped, `-message`
only for the server's "NAME forfeited." / "NAME lost due to inactivity." about a player, a move name
only when it is shaped like one, a winner only when it is one of the players; the summary says that
names, nicknames and log text are data, not instructions.

### `llm/tool-types.ts` and `llm/tools.ts`
```ts
export interface ToolPolicy { allowLadder: boolean; allowChat: boolean; allowedOpponents?: string[]; allowedFormats?: string[]; allowForfeit: boolean;
  allowNewBattles?: boolean }   // false: only battles already running may be played (no challenge, accept or search)
export const DEFAULT_POLICY: ToolPolicy;   // no ladder, no chat, forfeit allowed, any opponent, any format
export interface CredentialsProvider { username?: string; password?: string; secrets?: string[] }  // secrets: e.g. serve's passphrase
export function secretsOf(c: CredentialsProvider | undefined): string[];          // password + secrets, longest first
export function redactSecrets(text: string, secrets: readonly string[]): string;  // → "[redacted]"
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
Handlers never throw: errors become `{ isError: true, text }`; an error of a tool that uses the page
while the client is disconnected names the `reconnect` tool (the data tools and `wait` never get that
hint: an HTTP error that says "socket disconnected" is no reason to reconnect the client). `choose_move`, `switch_pokemon` and `team_preview` take an
optional `turn` (the turn battle_state / wait_for_turn showed; 0 at team preview): when the battle is
on another turn by then, nothing is clicked. `dex_lookup` and `type_matchup` use the generation of the
current battle's format unless given `gen`. `chat_command` only runs read-only information commands.
`screenshot` is refused while the configured password or another secret (`credentials.secrets`) is shown on
the page (`secretOnScreen`), and every secret is redacted from every tool result. With `allowedFormats`,
`challenge` needs a `format` that is allowed and checks the form's Challenge button with the click guard
right before clicking it (`challenge`'s `check`; a reused draft's Best-of / Tera Type Preview / Item Clause
boxes are unticked first, so exactly that format is sent), `accept_challenge` accepts only a challenge in
an allowed format (checked again right before the click, through `acceptChallenge`'s `check`, which fails
closed and clicks only the Accept button whose challenge was checked) and `find_battle` checks the format
it is given or, without one, the one selected on the main menu. Because the server accepts whatever is
pending, `accept_challenge` and `wait_for_battle` also check the battle that started
(`startedBattleRefusal`: the room id's format, its custom rules from `battleCustomRules`, best-of rooms);
one that is not allowed is forfeited and closed by the harness (`forfeitAndLeave`) and the tool fails,
telling the model not to play there. The agent runs the same check on every battle that appears during a
run (`BattleProbe.refuseStarted`, e.g. after an Accept click), before the turn's tool results go back, and
adds the refusal as a harness note. With `allowNewBattles: false` (serve's agents) `challenge`,
`accept_challenge` and `find_battle` are refused (NEW_BATTLES_DISABLED), and so are the page routes: the
Accept / Challenge / search buttons, the battle's Rematch, `/challenge`, `/accept`, `/search FORMAT`.

### `llm/policy-guard.ts`
The operator's policy for page-level input, shared by the generic tools (`click`, `type_text`,
`press_key`, `select_option`) and `BrowserToolsetExecutor` (clicks of every kind, mouse down/up,
drags, `key`/`hold_key`, `type`, `form_input`), so every way of acting on the page is checked alike:
```ts
export function parseCommand(text: string): ParsedCommand | undefined;   // one line as the server reads it ("/dt x", "!dt x")
export function commandKind(id: string, args?: string): CommandKind;  // readonly | chat | wrapper | ladder | matchmaking | forfeit | rename | leave
                                                       // | battle | challenge | accept | reject | replay | game | other
export function chatTextRefusal(policy: ToolPolicy, text: string, opts?: GuardOptions, box?: ChatBox): string | undefined;
export function clickRefusal(policy: ToolPolicy, e: ElementContext | null | undefined, opts?: GuardOptions): string | undefined;
export function keyRefusal(policy: ToolPolicy, key: 'Enter' | 'Space', focus: GuardProbeResult | null | undefined, opts?: GuardOptions): string | undefined;
export function keyInsertsText(key: string, modifiers?: readonly string[]): boolean;   // a printable key or a paste (Ctrl/Meta+V, Shift+Insert)
export function keyTextRefusal(focus: ElementContext | null | undefined, key: string, modifiers?: readonly string[]): string | undefined;
export function typeRefusal(policy: ToolPolicy, text: string, focus: ElementContext | null | undefined, opts?: GuardOptions): string | undefined;
export function formInputRefusal(policy: ToolPolicy, e: ElementContext | null | undefined, value: string, opts?: GuardOptions): string | undefined;
export function opponentRefusal(policy: ToolPolicy, user: string, verb: string): string | undefined;
export function formatAllowed(policy: Pick<ToolPolicy, 'allowedFormats'>, format: string | null | undefined): boolean;
export function formatRefusal(policy: Pick<ToolPolicy, 'allowedFormats'>, format: string | null | undefined, verb: string): string | undefined;
export function describeAllowedFormats(allowed: readonly string[]): string;
export async function probeGuard(target: Locator, req: GuardProbeRequest): Promise<GuardProbeResult>; // runs guardProbe in the page
export async function secretOnScreen(page: Page, secret: string | readonly (string | undefined)[] | undefined): Promise<boolean>;  // a secret as a field value or text
export async function workOfflineRefusal(page: Page, what?: string): Promise<string>;
// GuardOptions = { localServer?: boolean }  (replay uploads are refused on a local test server)
// ChatBox = { pmUser?, room?, direct? }  (an ElementContext can be passed as it is; direct: a "send" button or
//   data-submitsend form, whose text goes to the server as it is)
// ROOM_BOX_LOCAL_COMMANDS, PM_BOX_LOCAL_COMMANDS, PAGE_COMMANDS: see below
// ElementContext: tag, name, type, label, pmUser, room, popupText, chatBox, inMainMenu, inLog, tournament, textEntry,
//   password, value, valueTruncated, selectionStart/End, sendText, formSendText, submits, implicitSubmits[], workOffline,
//   challengeFormat (the format an Accept / Challenge / search button would use, read as the client does; null if none)
// refusal texts: LADDER_DISABLED, CHAT_DISABLED, FORFEIT_DISABLED, MATCHMAKING_DISABLED, RENAME_FORFEITS, LEAVE_FORFEITS,
//   PASSWORD_REFUSED, VALUE_TOO_LONG, SECRET_ON_SCREEN, LOCAL_REPLAY_REFUSED, WORK_OFFLINE_REFUSED
```
Text is read as the client and then the server would read it:
* First the client's own commands, matched by `toID` with the whole rest of the text as target, other
  lines included (`/acc-ept bob` accepts bob; `/accept Friend,x` accepts `friendx`).
* Then each `\n`-separated line. A line whose first character is not `/` or `!` is a plain message,
  leading whitespace included (`" /dt x"` is posted as text), and the command name runs to the first space.
* A PM box trims the text and sends each line as `/pm USER, LINE`. So `/accept` and `/acceptbattle`
  there also count the PM partner, and `/challenge` challenges the partner.

Which policy flag governs what:
* Plain messages and chat commands (`/me`, `/msg`, `/status` …) need `allowChat`, and so does `!cmd`
  (it broadcasts). Unknown commands are always refused, even with `allowChat`: server aliases and
  wrappers can search, challenge, accept or forfeit.
* Read-only information commands (`/dt`, `/weakness`, `/learn` …) always pass. So do `PAGE_COMMANDS`
  (`/friends`, `/friend`, `/friendslist`, `/smogtours`: the main menu's Friends and Tournaments
  buttons), but only without an argument – then the server only opens a `view-…` page; `/friends NAME`
  is a friend request (and `/friends  list` becomes `/friend add list`), so any argument is "other".
* Commands the classic client handles itself and never sends pass in chat boxes only, as a single
  `/`-prefixed line: `ROOM_BOX_LOCAL_COMMANDS` in room and battle boxes (`/user`, `/open`, `/ignore`,
  `/unignore`, `/ignorelist`, `/clear`, and `/pm NAME,` with nothing after the comma, which just opens
  the PM window) and `PM_BOX_LOCAL_COMMANDS` in PM boxes (`/ignore`, `/clear`, `/rank`, `/part` …,
  matched as `MainMenuRoom.submitPM` does). "send" buttons and `data-submitsend` forms never get this
  exemption (`ChatBox.direct`): they send their text to the server as it is. Battle commands
  (`/timer`, `/choose`, `/undo` …) pass in battle rooms (and where the room is not known) and need
  `allowChat` elsewhere, where they play room games and post to everyone.
* `/search` and `/battle!` need `allowLadder`. Tournaments and open games need `allowLadder` and no
  opponent restriction.
* `/challenge`, `/makecustomchallenge`, `/invitebattle`, `/addplayer`, `/accept` and `/acceptbattle`
  follow `allowedOpponents`.
* `allowedFormats` (format ids compared by toID, an id without a generation read as gen 9, and/or the token
  `random`: any format whose id contains "random" and is one battle between two players – not
  `NOT_ONE_VS_ONE_FORMAT` (`freeforall`, `multi`: a challenge battle there waits for more players; a
  built-in best-of `…boN`: its later games), `isOneVsOneRandomFormat`; unset = any format): `/challenge USER, FORMAT` (and
  `/chal`, `/chall`, in a PM box `/challenge FORMAT`) checks FORMAT – without one it only opens the draft
  form, whose sending is a guarded click; `/makecustomchallenge` checks its `format=` and counts any other
  argument as custom rules; `/search FORMAT` and `/battle! FORMAT` check FORMAT; `/accept` and
  `/acceptbattle` cannot tell which format they accept, so they are refused (with a hint to accept_challenge
  or the Accept button); tournaments and open games are refused (matchmaking needs no restriction at all).
  Custom rules (`FORMAT@@@rules`) and an empty or unreadable format are never allowed under a restriction.
* `/forfeit`, tie offers, `/nick`, `/trn`, `/logout` and leaving a battle room (`/part`, `/leave`)
  follow `allowForfeit`. `/savereplay` is refused on a local test server.

Wrappers are unwrapped and judged by what they run: `/msgroom ROOM, TEXT` (TEXT in ROOM), `/noreply`,
`!rebroadcast`, `/roomsettings X` (runs `/X`), and a command inside `/msg USER, …` (with USER as the PM
partner) or `/r …`; nesting is bounded. A unit test (`test/unit/policy-guard.test.ts`) checks the
classification against the server's own command code (the `pokemon-showdown` devDependency's
`chat-commands/` and `chat-plugins/`): nothing the guard lets through searches, challenges, accepts,
forfeits or runs user text unchecked.

Clicks are refused on:
* any button named `search` without `allowLadder` (the client runs the room's method of the button's
  name, wherever the button is);
* `forfeit`, `leaveBattle`, `replacePlayer` and `logout` without `allowForfeit`;
* `joinBattle` and the tournament box's Join / Ready! buttons without matchmaking (`allowLadder` and
  no opponent restriction);
* Accept/Challenge for a user who is not allowed (outside a PM window: whenever `allowedOpponents` is set),
  and – with `allowedFormats` – for a `challengeFormat` that is not allowed or cannot be read; the `search`
  button for a main-menu format that is not allowed;
* forfeit confirmations without `allowForfeit`: in a popup whose text mentions forfeiting, only the
  controls that may confirm it – unnamed submit buttons, forfeit-labelled controls, submit inputs,
  buttons named `submit`, and Enter on any field of it. A named popup button runs the popup's own
  method of that name (`Popup.dispatchClickButton`), so e.g. Challenge in the user popup of a user
  called "IForfeit…" is allowed;
* buttons and forms that send a refused command (`send` / `parseCommand` buttons, `data-submitsend`
  forms), and `saveReplay` on a local test server;
* other named buttons inside chat/PM/battle logs (HTML from users, bots and staff).

Enter on an input checks its form's `data-submitsend` and every submit button of the form
(`implicitSubmits`); callers check this at the moment Enter is pressed, with the typed text in place
(`type_text` with `submit` types first, then checks the form's template filled in with the new
values, then presses Enter). The whole chat-box value is checked; beyond 200,000 characters
(`valueTruncated`), Enter and typing are refused (`VALUE_TOO_LONG`). Typing, printable keys and pastes
into password fields are refused. The disconnected popup's "Work offline" button is refused the same
way (with the reconnect instructions).

### `browser/toolset.ts`
```ts
export class BrowserToolsetExecutor {
  constructor(opts: { site: ShowdownSite; logger?: Logger; allowJavascript?: boolean; allowedHosts?: string[];
    enableDiagnostics?: boolean; secret?: () => string | undefined; secrets?: () => readonly string[]; policy?: Partial<ToolPolicy> });
  definition(): BetaBrowserToolset20260801;
  run(block: { id: string; name: string; input: unknown }, signal?: AbortSignal): Promise<BetaToolResultBlockParam>;
  runBatch(blocks: Array<{ id: string; name: string; input: unknown }>, signal?: AbortSignal): Promise<BetaToolResultBlockParam[]>; // halt rule
  dispose(): Promise<void>;
}
```
Every call gets one `tool_result` (`toolset_name: "browser"`); a batch stops at the first failure
(the rest get `HALT_TEXT`). The policy is enforced through `policy-guard.ts` (default: DEFAULT_POLICY);
a refusal is an ordinary error result. A refused Enter in a chat box ends with `CHAT_BOX_NOT_SENT`
(nothing was sent, the text is still in the box, how to clear it). A line break typed with `type` is
Enter: the text is checked piece by piece, and the box's real value again at every Enter. Double and
triple clicks are checked press by press (the first press may put a different control under the pointer). Escape is refused while the disconnected popup
is shown, and so is every way of activating its "Work offline" button; other errors while the client
is disconnected name the reconnect tool. Main-frame navigation is limited to the allowlist: request
interception refuses the first URL, and every committed main-frame navigation is checked too (route
handlers do not see redirect hops), so a tab that ends up elsewhere is reset to `about:blank`; an
iframe that a redirect takes off the allowlist is removed from its page. A frame that is still
loading (no committed document yet: its URL is "") is left alone and checked once it commits. Known limitation: the
redirect hop's request itself is still made. New tabs get the same server override and ad blocking.
`read_page`, `find` and `get_page_text` tag untrusted text as `observe.ts` does (`get_page_text` tags
every line of a multi-line message); your own chat lines (`chatmessage-<your id>`) are not tagged. With `secret` (the configured password) or
`secrets` (every secret of the session, e.g. serve's passphrase), `screenshot` and `zoom` are refused while one is shown on the page, and
every secret is masked ("[redacted]") in text results (the agent masks them again). Screenshots and zooms are JPEG, at viewport / region scale
(so coordinates read off a screenshot are viewport coordinates). `javascript_exec` is off unless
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
  Claude is told in its next user message. That `[harness]` note names only harness-owned facts
  (`TimerFallback.summary`, from the heuristic's `playHeuristicTurnResult` / `harnessDescription`: the
  move, gimmick and foe slot, or the own Pokémon), never page text such as foe nicknames. While the
  controls say "Waiting for opponent..." with the timer low, `TimerSafetyNetOptions.probeWaiting`
  (default: `waitForTurn` for ~1.5 s) surfaces a late `[Invalid choice]`, and the net then chooses
  again. The battle and page actions of the response that was being generated meanwhile are not run
  (a "Not executed: …" result) – Claude decides again.
* **End of turn**: an `end_turn` while one of the run's battles is still in progress, or with fewer
  battles than `RunExtra.games` finished, gets a `[harness]` nudge to keep going (at most 2 in a row
  and 8 per run), unless the reply starts with "Goal impossible:".
* **Harness notes** (`[harness] …`: timer fallbacks, nudges, max_tokens, the rollover summary) are
  text blocks of a user message, after any tool results – never inside a `tool_result`.
* **Conversation rollover**: the history is never edited; once the next request would exceed
  `maxRequestBytes` (default 16 MiB) or `maxRequestImages` (default 400, 90 on 200k-context models),
  the run continues in a fresh conversation that starts from a harness-written summary (goal, battles,
  recent calls and their results, the last tool results). Every tool result in it is quoted in
  `<tool_output>` (with `<tool_output` inside escaped), so page text cannot pose as harness text.
* **Cost**: `PRICING` (USD per million tokens, per normalized model id; some models with a long-context
  rate card) prices each response; when `usage.iterations` is present every iteration is priced at
  its own model's rates. Unknown models are priced at the highest known rates (with a warning), so
  `maxCostUsd` never underestimates.
* **Browser gone**: before every request the browser is probed; once it is disconnected or its
  context or tab is closed, the run stops with `stopReason: 'error'`.

### `serve.ts`
```ts
export function passphraseMatches(text: string, passphrase: string): boolean;   // trimmed, exact, SHA-256 digests + timingSafeEqual
export function passphraseProblem(p: string): string | undefined;              // ≥ 12 characters, one line, no chat formatting, tabs,
                                                                                //   runs of spaces or invisible characters …; no "." / "@"
                                                                                //   between letters or digits (the client links web and
                                                                                //   e-mail addresses: a separate element, masking misses it);
                                                                                //   letters and a digit, no "gen9" / "battle" / "random" (never
                                                                                //   page text: it is masked and blocks screenshots while on screen)
export class PassphraseGate { onMessage(user, text, now): 'accepted' | 'wrong' | 'not-an-attempt' | 'chat' | 'locked-now' | 'ignored'
  | 'paused-now' | 'paused' | 'no-passphrase'; authorizedUntil(user); isAuthorized(user, now); lockedOut(user, now);
  lockedUntil(user, now); paused(now); pausedUntil(now); revoke(user) }
  // 5 wrong from one user within 15 min → their PMs ignored for 15 min; 20 wrong from all users within 15 min → no PM compared
  // for 15 min ('paused'; authorized users are still compared: they renew, and still play); chat shorter than 12 characters or
  // on several lines is not an attempt, and nothing a user authorized right now writes is ('chat'); all of it lives in memory
  // only: a restarted serve has forgotten every authorization and lockout
export function servePlayable(format: string): boolean;   // not a 4-player or best-of format (NOT_ONE_VS_ONE_FORMAT), whatever --formats says
export function decideChallenge(config: DecisionConfig, challenge: IncomingChallenge, now: number, busy: boolean): ChallengeDecision;
  // accept, or reject with reason 'not-listed' | 'locked' | 'paused' | 'not-authorized' | 'invite' | 'format' | 'rules' | 'busy'
  // (checked in that order; 'paused': not authorized while every check is paused; 'invite': the form's first line is not
  // "<user> wants to battle!" – an invitation to join a running battle (/addplayer), whose Accept runs /acceptbattle;
  // 'format': not allowed, unknown, or not servePlayable; 'rules': an allowed format with "@@@" custom rules, e.g. a ticked Best-of)
export function replyText(kind: 'accepted' | 'not-authorized' | 'locked' | 'paused' | 'unregistered' | 'invite' | 'format' | 'rules' | 'busy'
  | 'failed', config, opts?: { minutes?: number }): string;   // fixed texts ('locked' / 'paused': the minutes it still lasts;
                                                              //   'failed': an accept that failed twice)
export class ReplyLimiter { take(user, kind, now): boolean }                    // one per user and kind per 10 min
export interface ServeClient { site; open(); reopen(); close(); gone(); disconnected(); reconnect(); currentName(); login(); closePopups();
  readPrivateMessages(); pmWindowsShowing(pattern) /* user ids only */; clearPrivateMessages(user); sendPrivateMessage(user, text);
  challenges(); accept(user, check); reject(user);
  dismissCancelled(); cancelOutgoing(user); blockChallenges(on); openBattles() /* not expired ones */; expiredBattles();
  waitForBattle(ignore, timeoutMs, signal);
  battle(roomId) /* ended, controls, you, opponent, format, timer, logCursor */; setTimer(roomId, on); sendBattleMessage(roomId, text);
  leaveBattle(roomId); customRules(roomId); forfeitBattle(roomId); closePrivateWindow(user) }
export function createServeClient(o: { username; password?; openSite(): Promise<ShowdownSite> }): ServeClient;   // the lobby / battle macros
export function otherPlayer(view: { you?, opponent }, username: string): string | undefined;   // the side whose name is not the bot's
  // (before the bot's first request the client draws p1 near and p2 far, and an accepted challenge seats the bot as p2:
  // the far side is then the bot itself); undefined while a name is missing or neither side is the bot
export function battleCount(games): number;   // distinct game numbers: the parts of a battle taken up again share one
export async function runServe(config: ServeConfig, deps: ServeDeps): Promise<ServeResult>;   // throws ServeFatalError
export class ServeFatalError extends Error { result?: ServeResult }   // the games so far (stopReason 'fatal', error); none if open() failed
```
`runServe` opens the client (a failure is a ServeFatalError), then loops about once a second until the
signal aborts, `games` battles were played or `maxCostUsd` is used up (checked between battles): health
(reopen a dead browser – `gone()` is `browserGoneReason`, which also reports a tab whose renderer crashed
(`ShowdownSite.crashed`): it still looks open, but every evaluate fails until it is reopened –, reconnect,
log in again when the name was lost; then `closePopups` – stray popups
such as "The room … does not exist" after a server restart would take every click in the PM windows – and,
after the start or a reconnect, or when it failed after a battle, the battle rooms the bot only watches are
left (the observation's `spectator`, else `controls.state` "spectating", and neither side shows its
name – waited for up to 2 s –: a player there could seat it with `/addplayer` once challenges are not
blocked) and then `blockChallenges(false)`; a recovery after a "Problem:" line is
logged as "Back to normal"; operator log lines carry only an error's first line, without ANSI codes or the
site layer's hints for the model, `operatorText` – also disconnectedMessage's popup advice; the CLI uses it for
the heuristic finish's errors and `GameOutcome.error` –), new PMs (PassphraseGate; every PM that shows the
passphrase – whatever its verdict: locked out, paused, not in `--from` – and every PM window whose log shows
it anywhere (`pmWindowsShowing` / `pmWindowsMatching`: the log's whole text, so "/me" lines, nested lines
and links that readPrivateMessages skips or splits count too, never judged as attempts) is cleared from its
window with "/clear" after the batch was judged and before the replies; a failed clear is retried every
round, and no battle is accepted or resumed while one is pending; `clearPrivateMessages` closes popups and
shows the main menu first; a locked-out user gets the `locked` reply with the minutes left, also for a PM
sent while locked out, and also when the wrong PM that locked them out was the one that started the pause
('paused-now'); a PM during a pause gets the `paused` reply with the minutes left (logged once per
user and pause); a reply refused because the user is unregistered ("cannot be PMed") is logged once in words;
with `--from`, PMs from other users are only checked for the passphrase to clear it, never counted; with
`ServeDeps.senderRegistered` – the CLI sets it on the official server, from the public profile
`users/NAME.json` – a passphrase from an unregistered name, or one whose lookup failed, authorizes nobody,
since the authorization belongs to the name), the incoming challenges (first a challenge draft or a sent
challenge of the bot is dismissed / cancelled with `cancelOutgoing`: serve challenges nobody, and a draft
makes the client hold back that user's challenges; then decideChallenge each, one whose accept failed
before last; all but the one to accept are rejected with a rate-limited reply, none for `not-listed`,
except the others that were acceptable: they wait until the chosen one's battle has started (then they are
rejected as `busy`), so that one of them is next if the accept fails or the battle is forfeited), then
accepting the chosen one (decided again on the challenge as shown right before the click, failing closed;
once the signal has aborted, the check refuses it) and `waitForBattleStart` ignoring the rooms already
open. A challenge whose accept fails `ACCEPT_ATTEMPTS` (2) times in a row while it is still shown (by user
and format) is rejected with the `failed` reply. A battle that starts as the signal aborts (the click went
through) is found among the new rooms, recorded as an `aborted` game (`interrupted`) and handed off, never
played. The battle that started is checked again
(the server accepts whatever is pending): a room without a readable format (a best-of series' room), with
custom rules, with unreadable custom rules or in a format that is not allowed (or not `servePlayable`) is
forfeited by the harness (`forfeitBattle`), answered with the `rules` reply (an allowed format with custom
rules) or the `format` reply, and never handed to `playGame`. Then the battle's opponent (`otherPlayer`: the
side whose name is not the bot's – right after the accept, before the bot's first request, the bot is still
drawn on the far side –, read until it shows, ≤ 15 s) must be the challenger: otherwise – an invitation swapped in after the
check would seat the bot in someone else's battle – it is forfeited the same way, with the `invite` reply
(an unreadable name: the `failed` reply). `GameStart.opponent` is the name the battle shows, and the room
becomes one this run may play (`adoptable`). An accept whose room does not show within `battleStartMs`
(30 s; `waitForBattleStart` skips a room that still shows the pre-request spectator controls) keeps its claim
for `LATE_ACCEPT_MS` (5 min, `lateAccepts`: the challenger and the rooms open before the accept): a new room
whose `otherPlayer` is that challenger is adopted (checked like an accepted battle: a format that is not
allowed is forfeited) and played as a new game, not treated as another client's; while such a room is
still before its first request it counts as busy, and the leftover check runs every round.
Before the challenges, in the round after a reopen, reconnect or login (and 5 s later again, while the
server is still putting the name back into its rooms; else every 30 s, and in the next round when the busy
check finds such a room) the loop looks for a battle the bot is still a player in that
nobody plays, and plays it first (`GameStart.resumed`, the same `playGame`, counted for `--games`) – but
only one this run has a claim to (`adoptable`): a battle it accepted, or one found within `REJOIN_GRACE_MS`
(30 s) after the client was opened, reopened, reconnected or logged in (after a restart the server puts the
name back into its battles). Any other battle the name is a player in (another client of the name – the
server joins every connection of a user to its battles –, or a player who seated the bot with `/addplayer`)
is never played or forfeited: it is logged once, its timer is turned on and it keeps the loop busy until it
ends; so is an adoptable one in a format that is not allowed (it may be another client's: no forfeit). A
leftover waits while a PM window still shows the passphrase (looked for again every round).
`ServeDeps.playGame` plays the battle. Right before it, `blockChallenges(true)` (Showdown's "Block
Challenges" option: the server itself answers new challenges with "The user 'NAME' is not accepting
challenges right now."); while it runs, a watch reads the room every 10 s and turns the battle timer on
when the opponent has not moved for 2 minutes while our choice is in (`controls.state` "waiting" and the
same `logCursor`). Afterwards (unless stopped) the battle rooms the bot only watches are left (the agent
may have opened one), then `blockChallenges(false)` at once, then the room – if it is
still open: the agent may have closed it – is left only if it has ended (never a running battle); one still
running while the client is disconnected (or gone) is taken up again once the next round has reconnected
(`MAX_RESUMES_PER_BATTLE`, 3, times per room; nobody could move for the bot meanwhile). It keeps its game
number (`GameRecord.continued` on the part that was cut off; `battleCount` counts battles for `--games` and
the summary), and while it waits (`pendingResume`, until it is taken up, has ended, is no longer open after
the rejoin grace, or `RESUME_WAIT_MS`, 10 min) the `--games` / `--max-cost` stops wait, the leftover check
runs every round and challenges are busy; any other one still
running gets its timer turned on and keeps the loop busy until it ends (never adopted again), and cancelled
challenges are dismissed. A `GameOutcome.fatal` (the CLI sets it for `persistentApiError`), or `API_FAILURE_GAMES` (3) games in a row
whose agent stopped on an Anthropic API error before its first request (`stopReason` 'error', 0 steps), is a
ServeFatalError after these steps – also when the signal aborted meanwhile (then right away): every later
game would only be played by the heuristic player. Apart from that watch, the loop does not touch the page while a battle runs (PM
windows and Reject buttons live on the main menu: using them would switch away from the battle room);
challenges and PMs still waiting afterwards are handled then. While idle, PM windows without activity for 10
minutes are closed (not one that still shows the passphrase: closing only hides it), finished battle
rooms that are still open are left, and so are watched ones (every 30 s), and rooms the server has expired (`expiredBattles`: destroyed after a
long time without activity; the client keeps them, and closing one forfeits nothing) are closed – they
never count as busy (none of this runs once the signal has aborted). Errors back off (2 s, doubling,
≤ 5 min) and 30 in a row are a ServeFatalError; every ServeFatalError after the client was opened carries
the games played so far (`result`, stopReason 'fatal', `error`; the CLI reports them and exits 1 even
when Ctrl-C came while serve was stopping). When the loop stops for any reason, a battle the bot still plays
(one this run played, accepted or would adopt, or a late accept's battle against its challenger) is never
forfeited or left: a client that is disconnected while such a battle may still run (one waiting to be
resumed, or the game that was being played) reconnects and logs in first (bounded), the room's pre-request
spectator controls are waited out (≤ 10 s), its timer is turned on, `STOPPED_BATTLE_TEXT` is posted in it (not with `--quiet`, and
only if the timer is on), and its `GameRecord.leftUnfinished` is set (`timerOff` too if the timer could not
be turned on; each step bounded, 10 s); then the client closes. With `ServeDeps.serverStopsWithServe` (the CLI
sets it for `serve --local`, whose test server stops with it) no timer is turned on: `SERVER_STOPPED_BATTLE_TEXT`
is posted instead and the record gets `serverStopped` ("ended with the local test server"). The browser closing makes the server count
the name as disconnected, so such a battle is normally lost on time (a challenge's 300 s disconnection
bank, counted while a choice is due) unless serve is back in time. The passphrase is
never logged and never given to the model: the CLI passes it as `credentials.secrets` (agent, tools,
browser toolset) and to its own redactor.

### `mcp/server.ts` and `cli.ts`
`createMcpServer(opts)` / `runMcpStdio(opts)` register every registry tool plus `status` and
`open_site`; every registry tool call (data tools and `wait` included) and `open_site` run one at a
time through a single queue, so a lookup sent in parallel waits behind a running `wait_for_turn`;
only `status` never waits. The browser opens on the first registry call (a data tool's too) and is
reopened if it crashed (a tab whose renderer crashed too: `ShowdownSite.crashed`). A failed browser launch comes back as a short error (no ANSI codes, no
Playwright call log); a headed one without a display says so and suggests `open_site` with
`headed: false`. `open_site` refuses while a battle is running unless `force` is set, and `force` is
refused too unless `allowForfeit` (abandoning a battle to the timer is forfeiting it).
`waitTimeoutSeconds` (default 45) is the `timeout_seconds` default of `wait_for_turn` /
`wait_for_battle`: it is passed to `createTools({ defaultWaitSeconds })`, named in the server
instructions and filled in when a call omits it.

`cli.ts`: `main(argv, deps?)` returns the exit code; `parseCli(argv, env?)` parses without side
effects; `runAsProgram(argv)` is what running the file does (Node.js version warning, `loadDotEnv`,
`main`, exit) – `scripts/local-server.ts` calls it with `local-server`, and importing `cli.ts` never
runs anything (`isEntryPoint`). `loadDotEnv` fills unset (or blank) variables from `.env` one at a
time, but never pairs a password with another account (with a notice): it drops the file's
`PS_PASSWORD` when `PS_USERNAME` was set outside the file and the file names another account, and the
outside `PS_PASSWORD` when `PS_USERNAME` comes from the file and the file has a different password of
its own. It reads the file's pair with `util.parseEnv` through a namespace import, so an old Node.js
still reaches the version warning. `observe --battle` exits 1 when the room still shows no battle
(no players, turn 0, empty log) after waiting up to 15 s for the server: a wrong or expired id. After the agent stops, `play` looks at every battle it
started that has no result: one that ended meanwhile gets its result, one only spectated is left
alone, and one still in progress is played to the end by the heuristic player (never after Ctrl-C);
such a run exits 1.

`serve` (`cmdServe`): `--username` (or `PS_USERNAME`) is required; the passphrase comes only from
`$SHOGGOTH_PASSPHRASE` or `--passphrase-env VAR` (a `--passphrase` flag is refused); without a passphrase,
`--from` or `--anyone` it is a usage error, and so is a passphrase for a name without a password on the
official server (nobody could PM it). `--formats` defaults to `random` and may only name Random Battle
formats (ids containing "random"): serve's browser is a fresh profile without teams, and the client
refuses to accept a challenge in a format that needs one. The startup text (`howToPlay`)
names `http://localhost:PORT/` as the client to open for a local test server. Each accepted battle gets a fresh
agent built like `play`'s (model, effort, browser toolset, the event printer, the signal) with the policy
`{ allowLadder: false, allowChat: --allow-chat, allowForfeit: false, allowNewBattles: false,
allowedOpponents: [challenger], allowedFormats }`, `maxCostUsd` = `--max-cost-per-game` (default 5), the
goal from `serveGoal` (`resumed` for a battle found in progress) and `RunExtra` `{ format, username, games: 1 }`,
and a signal that also aborts after `--max-game-minutes` (default 60, `CliDeps.serveMaxGameMs` in tests;
reported as stop reason `max_time`); a battle it leaves in progress goes through `finishLeftBattles` (never
after Ctrl-C; after the time cap it does). A run that stopped on a `persistentApiError` (`AgentRunResult.apiStatus`
401, 403 or 404, or a credit-balance error) gives the outcome `fatal`, so serve stops after that game.
`--formats` naming a 4-player or best-of format is a usage error. On the official server it passes `senderRegistered`
(`SiteData.registered`, or `CliDeps.senderRegistered` in tests); not for a local server, which has no
accounts. `serve --local` starts its local server with `autoconfirm` and passes `serverStopsWithServe` (that
server stops with serve). The heuristic finish's errors and `GameOutcome.error` go through `operatorText`. Exit codes: 0 stopped (signal,
`--games`, `--max-cost`), 1 fatal (ServeFatalError: the summary of its `result`, or the JSON with
`stopReason` "fatal" and `error`, is printed first), 2 usage or configuration. Tests inject
`CliDeps.createServeClient` / `servePollMs` / `serveMaxFailures` (and `createAgent`, `openSite` …).

### `dev/local-server.ts`
`startLocalServer({ port?, log?, timeoutMs?, root? })` → `{ port, url, process, stop() }`. The server
(the `pokemon-showdown` devDependency, or `SHOGGOTH_PS_DIR`) is started with a `node --import`
preload that applies `LOCAL_CONFIG_OVERRIDES` (127.0.0.1, `noguestsecurity`, `nothrottle`,
`loginserver: 'http://127.0.0.1:9/'`, …) to `config/config.js`'s exports in memory – the file is
never modified, and only created from `config-example.js` when missing – and that exits the server
when its parent goes away (its stdin pipe closes, backed by a parent-pid check), even after a
SIGKILL. With `autoconfirm: true` (off by default; `serve --local`, `local-server --autoconfirm`, the serve
integration test) the preload also wraps the server's `User.prototype.handleRename` so that every named
user is autoconfirmed, like a registered account: the server only lets registered or autoconfirmed users
send and receive PMs, and a local server has no accounts.

## Testing

* `npm test` → `node --test` via tsx. Unit tests in `test/unit`, integration in `test/integration`
  (run with `--test-concurrency=1`). One file:
  `node --import tsx --test --test-concurrency=1 test/unit/<file>.test.ts`; integration files one at
  a time: `node --max-old-space-size=1536 --import tsx --test --test-concurrency=1 test/integration/<file>.test.ts`.
* Integration tests use `startLocalSiteEnv()` (local server on a free port + real client tabs) –
  e.g. two tabs log in with different names, one challenges the other, both play a full random battle
  by clicking. The client itself loads from play.pokemonshowdown.com; site-data tests read the public
  JSON read-only and skip checks whose host is unreachable. Tests that need private messages between
  test users (`test/integration/serve.test.ts`) start their server with `startLocalSiteEnv({ autoconfirm: true })`.
* Unit tests for scrapers can load `test/fixtures/dom-probe/*.html` (or freshly captured fixtures)
  into a page with `page.setContent()`. Unit tests launch headless Chromium too (no Showdown server);
  without it, their browser suites are cancelled.
* Claude is never called in tests: inject a fake `AnthropicLike` (`test/helpers/fake-anthropic.ts`).
