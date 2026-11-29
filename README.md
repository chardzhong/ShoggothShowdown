# ShoggothShowdown

**Let an LLM play [Pokémon Showdown](https://play.pokemonshowdown.com) through the real website, like a human.**

ShoggothShowdown opens the official web client in a real Chromium tab (driven by Playwright) and gives a
language model the same senses and hands a human player has: it *reads* the page (visible text, buttons,
HP bars, the battle log, hover tooltips, screenshots, and the site's own data such as its Pokédex, ladder
and replays) and *acts* by clicking, typing, hovering and pressing keys in the web client. It never talks
to the game server behind the client's back.

Two ways to use it:

| Mode | Command | Who brings the model |
| --- | --- | --- |
| **Claude agent** | `shoggoth play …` | ShoggothShowdown runs a Claude agent (Anthropic API, `claude-opus-5-5`) that plays until its goal is done ("challenge X to 3 battles", "accept the next challenge", …). |
| **MCP server** | `shoggoth mcp` | Your MCP client (Claude Code, Claude Desktop, …) drives the browser through the same tools. |

There is also a model-free demo, `shoggoth selfplay`, in which two heuristic players battle each other
on a local server, so you can watch the whole stack work without an API key.

---

## How it works

```
   Claude agent (shoggoth play)          MCP client (Claude Code / Desktop)
     │  Anthropic browser use toolset       │
     │  + Showdown shortcuts + site data     │  Showdown shortcuts + page tools + site data
     ▼                                       ▼
   ┌───────────────────── tool registry (src/llm/tools.ts) ─────────────────────┐
   │  page primitives  ·  Showdown UI macros  ·  site data   (policy enforced)  │
   └─────────────────────────────────────────────────────────────────────────────┘
     │ clicks / typing / hovering / reading                │ HTTP to the site's data files
     ▼                                                     ▼
   Chromium tab on play.pokemonshowdown.com  ───────▶  Showdown game server (official or local)
```

* **A real browser.** `ShowdownSite` launches Chromium (proxy-aware), opens the official client, waits for
  it to connect, and turns battle animations off through the client's own Options menu. Everything the
  model does happens in that tab: logging in through "Choose name", challenging via "Find a user", clicking
  move buttons, typing `/dt garchomp` into a chat box.
* **Reading the page like a human.** Observations are built from what is on screen: the room tabs, popups,
  challenge forms, the battle scene (HP bars, status badges, team icons), the controls (moves with type/PP,
  switches, Terastallize) and the battle log. Hover tooltips give what a human sees when checking details:
  stats, possible abilities, speed ranges, move power and accuracy. Interactive elements get short refs
  (`e12`) so a model can say "click e12".
* **Anthropic's browser use toolset.** The Claude agent gets the browser use toolset
  (`browser_toolset_20260801`: `read_page`, `find`, `left_click`, `type`, `key`, `screenshot`, …), executed
  client-side against the same tab (screenshots and zooms are JPEG; navigation stays on the Showdown sites,
  and a redirect anywhere else resets the tab to `about:blank`), plus the **Showdown shortcuts**:
  higher-level tools (`wait_for_turn`, `choose_move`, `challenge`, `inspect`, …) that click the same buttons
  a human would, faster and more reliably than one click per model call.
* **Site data.** `dex_lookup`, `type_matchup`, `sets`, `ladder`, `user_info`, `search_replays` and
  `read_replay` pull from Pokémon Showdown's own data: the client's Pokédex and type chart, the Smogon sample
  sets the client's teambuilder loads, the Showdown server's own random-battle set data (optionally with item
  statistics from pkmn.github.io/randbats), the ladder and user JSON on pokemonshowdown.com and the replay
  archive. `dex_lookup` and `type_matchup` use the generation of the current battle unless given `gen`.
* **Policy in the code, not just the prompt.** Laddering, chatting, forfeiting and allowed opponents are
  enforced by the Showdown tools and, through one shared guard (`src/llm/policy-guard.ts`), on every click,
  key press, typed text and form input of the page tools and the browser toolset. A refused action comes
  back as an error result that explains why.

---

## Quick start

Requirements: Node.js 22 or newer and a Chromium that Playwright can drive
(`npx playwright install chromium` if you have none, or set `SHOGGOTH_CHROMIUM` to a Chromium binary).

```bash
git clone <this repo> ShoggothShowdown && cd ShoggothShowdown
npm install                            # or npm ci: a reproducible install from package-lock.json

# no API key needed: two heuristic players battle on a local server
npm run shoggoth -- selfplay --games 1          # add --headed to watch (needs a display)

# the Claude agent
export ANTHROPIC_API_KEY=sk-ant-...
export PS_USERNAME=YourBotAccount      # optional: without it the agent picks an unregistered name
export PS_PASSWORD=...                 # only for registered accounts; never shown to the model
npm run shoggoth -- play --challenge SomeFriend --games 1 --headed
```

`npm install` reports audit warnings (tar, nodemailer, uuid, …). They all come from the `pokemon-showdown`
devDependency, which only runs local test servers on 127.0.0.1; `npm audit --omit=dev` (the runtime
dependencies) is clean. Don't run `npm audit fix --force`: it would downgrade `pokemon-showdown` to 0.9.2
and break `selfplay`, `--local` and the tests.

`--headed` opens a visible browser window so you can watch. It needs a display: on a server, in a
container or over SSH, leave it out (headless is the default) or run under `xvfb-run`. The agent prints
a link to every battle it starts (anyone can open it to spectate) and streams what it does to stderr:

```
Logged in as YourBotAccount.
Goal: Challenge SomeFriend to 1 battle of gen9randombattle and play it to the end. …
> challenge {"user":"SomeFriend","format":"gen9randombattle"}
  ok (2140 ms): Challenge sent to SomeFriend (gen9randombattle). Call wait_for_battle …
[battle] started battle-gen9randombattle-2301234567 – watch: https://play.pokemonshowdown.com/battle-gen9randombattle-2301234567
> wait_for_turn {}
  ok (3012 ms): Your decision (turn 1, move). …
Claude: Garchomp outspeeds and Earthquake is super effective on their Heatran.
> choose_move {"move":"Earthquake","turn":1}
…
Result: end_turn – 41 API calls, ~$1.2345
```

You can put the variables in a `.env` file in the directory you run `shoggoth` from (see `.env.example`;
[Configuration](#configuration) says how it combines with variables that are already set).
`shoggoth mcp` is the exception: it only reads the `.env` in the ShoggothShowdown directory (see [MCP server](#mcp-server)).
After `npm run build`, the compiled CLI is `node dist/cli.js` (the package's `shoggoth` bin; `npm link`
puts it on your PATH).

---

## Commands

```
shoggoth play          a Claude agent plays (official server by default)
shoggoth mcp           MCP server over stdio
shoggoth observe       print what the page or a battle looks like (no LLM)
shoggoth selfplay      two players battle on a LOCAL server (heuristic or Claude)
shoggoth local-server  run a local Showdown server
shoggoth help <command>
```

### `play`

```bash
shoggoth play --challenge SomeFriend --games 3 --format gen9randombattle
shoggoth play --accept SomeFriend              # accept SomeFriend's next challenge and play it
shoggoth play --accept --games 2               # accept the next 2 challenges from anyone
shoggoth play --goal "Spectate a top ladder battle and explain what is happening"
shoggoth play --ladder --games 2               # see "Responsible use" first
```

| Option | Meaning |
| --- | --- |
| `--goal TEXT` | Free-form goal. Without it the goal is built from `--challenge` / `--accept` / `--ladder`, `--games` and `--format`. |
| `--challenge USER` | Challenge USER and play. Only USER may be battled (challenges from others are refused). |
| `--accept [USER]` | Accept the next challenge(s), only from USER if given. |
| `--ladder` | Play ladder games. Implies `--allow-ladder`; on the official server it also prints a notice about bot identification. |
| `--games N`, `--format F` | Number of battles (default 1), format id (default `gen9randombattle`). |
| `--username U`, `--password P` | Account (default `$PS_USERNAME` / `$PS_PASSWORD`). Prefer the environment: arguments are visible in process lists. `$PS_PASSWORD` is used for `--username` too, unless `$PS_USERNAME` names a different account (a notice says so; for a password from `.env`, see [Configuration](#configuration)). |
| `--model M`, `--effort E` | Model (default `claude-opus-5-5`), effort `low`/`medium`/`high`/`xhigh`/`max` (default `medium`). |
| `--max-cost USD`, `--max-steps N` | Stop when the estimated spend reaches USD / after N API calls (default 400). |
| `--headed`, `--slow-mo MS` | Show the browser; slow every browser action down. |
| `--local [PORT]`, `--server-port PORT` | Start a local Showdown server and play there / use one that is already running. |
| `--allow-chat`, `--allow-ladder` | Let the agent chat (short, friendly messages) / search the ladder. Both are off by default. |
| `--no-browser-toolset` | Offer the generic page tools instead of Anthropic's browser use toolset. |
| `--show-thinking`, `--json`, `-v` | Print summarized thinking; print the result as JSON on stdout; verbose output (full tool results, token usage). |

If Claude stops for any reason other than Ctrl-C while one of its battles is still in progress, the
harness plays that battle to the end with its built-in heuristic player and says so on stderr and in the
summary (`--json`: `harnessFinished`), so the battle is not lost on the timer. If the browser is closed or
crashes, the run stops before the next API call.

Exit codes: `0` goal done; `1` failure: an error, a refusal, a final reply that starts with "Goal impossible:",
fewer battles with a result than `--games` (goals built from `--challenge`/`--accept`/`--ladder`), or a
battle the harness had to finish (even after a limit was reached); `2` usage or configuration error (bad
options, or no Anthropic API key); `3` `--max-cost`/`--max-steps` reached; `130` interrupted.

Ctrl-C stops gracefully (the browser is closed and a local server stopped); press it twice to quit
immediately. SIGTERM and SIGHUP (the terminal was closed) stop it the same way, so to keep a run going
after you log out, start it in `tmux`/`screen` or with `setsid` rather than `nohup`.

While Claude is thinking, a **timer safety net** watches open battles: if the battle timer is on and about
to run out on our decision, a heuristic move is made through the UI and Claude is told about it. The battle
and page actions of the response Claude was writing meanwhile are then not carried out (they were planned
for a position that may be gone); Claude looks again and decides anew. The choice tools also take the
`turn` they are meant for and refuse to click once the battle has moved on.

### `observe`

```bash
shoggoth observe                                   # the main menu as the model would see it
shoggoth observe --battle battle-gen9randombattle-2301234567 --screenshot battle.png
```

Read-only: it opens the client, optionally logs in (`--username`), spectates a battle with `--battle`, and
prints the text observation (`--json` for the structured one). Against a test server (`--local`,
`--server-port`), the first line of the page observation says so.

`--battle` takes the room id from the battle's URL or tab. On a local server, ids do not start at 1;
`selfplay` prints each one ("Game 1: battle-gen9randombattle-4118 started."). If the room does not exist
or has expired, observe reports an error and exits 1. While spectating, the two sides are labelled by
where they are shown ("Near side (bottom)", "Far side (top)"), not "You" / "Opponent".

### `selfplay`

```bash
shoggoth selfplay --games 3                        # heuristic vs heuristic, no API key needed
shoggoth selfplay --p1 claude --p2 heuristic --headed --max-cost 2
```

Always on a **local** server (started for you, or `--port PORT` to use/start one on that port). Two browser
tabs log in with two names, P1 challenges P2 through the UI, P2 accepts, and both play: the heuristic
through `playHeuristicBattle`, Claude through the agent. Prints each game's winner and the tally (`--json`
for machine-readable results). If a Claude player stops before its battle is over, the heuristic finishes it.

### `local-server`

```bash
shoggoth local-server 8000     # then: shoggoth play --server-port 8000 …, shoggoth mcp --server-port 8000
```

Runs a [pokemon-showdown](https://www.npmjs.com/package/pokemon-showdown) server (a devDependency) on
`127.0.0.1` configured for local testing (no login server, no throttling). The real web client is pointed
at it by rewriting the client's `config.js` in the browser; nothing is changed on the official site.

---

## MCP server

`shoggoth mcp` serves every tool over the Model Context Protocol (stdio). The browser opens on the first
tool call and is reused; two extra tools manage it:

* `status` – is the browser open (headed?) and connected, which server, who is logged in, open/finished
  battles, the configured account (never its password) and the policy.
* `open_site` – (re)open the client, e.g. `{ "headed": true }` to show the window. It refuses to abandon
  a running battle unless `force` is set, and never with `force` while forfeiting is disabled
  (`policy.allowForfeit: false`).

The server's instructions tell the client's model how to play (look → login → challenge / accept →
wait_for_battle → wait_for_turn → choose_move …) and the conduct rules. `wait_for_turn` and
`wait_for_battle` default to 45-second waits over MCP (the tool schemas say so; on a timeout they return
"still waiting" / "no battle has started yet", not an error, and can simply be called again), so clients
with a 60-second tool timeout work; progress notifications are sent during long calls when the client asks
for them.

**Claude Code**

```bash
claude mcp add shoggoth -- /path/to/ShoggothShowdown/node_modules/.bin/tsx /path/to/ShoggothShowdown/src/cli.ts mcp
# with a visible browser (needs a display) and an account:
claude mcp add shoggoth -e PS_USERNAME=YourBotAccount -e PS_PASSWORD=... -- /path/to/ShoggothShowdown/node_modules/.bin/tsx /path/to/ShoggothShowdown/src/cli.ts mcp --headed
# or, after npm run build:
claude mcp add shoggoth -- node /path/to/ShoggothShowdown/dist/cli.js mcp
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "shoggoth": {
      "command": "/path/to/ShoggothShowdown/node_modules/.bin/tsx",
      "args": ["/path/to/ShoggothShowdown/src/cli.ts", "mcp", "--headed"],
      "env": { "PS_USERNAME": "YourBotAccount", "PS_PASSWORD": "..." }
    }
  }
}
```

`--headed` shows the browser window, so it needs a desktop session with a display. On a headless machine
or a server, leave it out (or call `open_site` with `{ "headed": false }`); otherwise the first tool call
fails with "a headed browser needs a display".

Use the project's own `tsx` (a devDependency, installed by `npm install` / `npm ci`) or the built
`dist/cli.js`, not `npx tsx`: npx would look for tsx from the MCP client's working directory and may
download an unpinned one.

Options: `--headed`, `--slow-mo MS`, `--local [PORT]` / `--server-port PORT`, `--allow-ladder`,
`--allow-chat`, `--username U` (password from `$PS_PASSWORD`, unless `$PS_USERNAME` names a different
account), `-v`. Logs go to stderr; stdout carries only the MCP protocol, so start the server directly as
above, not through `npm run` (npm prints a banner on stdout).

Give the account and other settings in the client's `env` settings, as above. The MCP client chooses the
server's working directory (your current project, or `/`), so `shoggoth mcp` never reads a `.env` from it;
it only reads the `.env` in the ShoggothShowdown directory. A `PS_PASSWORD` from that `.env` is not used
for a `PS_USERNAME` from the client's `env` when the `.env` names another account (see
[Configuration](#configuration)).

Then ask your client something like *"Log in to Pokémon Showdown and challenge SomeFriend to a random
battle, then play it."*

---

## Tools

The same registry (`createTools()`, 40 tools) backs the agent and the MCP server. The Claude agent gets the
Showdown and data tools plus Anthropic's browser use toolset (with `--no-browser-toolset`, the page tools
instead); MCP clients get all of the tools below (the page tools take the place of the browser toolset).

| Kind | Tool | What it does |
| --- | --- | --- |
| page | `look` | The page as a human sees it: name, rooms, popups, challenges, visible text, interactive elements with refs |
| page | `screenshot` | JPEG of the viewport, the full page or one element (returned as an image) |
| page | `click`, `type_text`, `press_key`, `hover`, `select_option`, `scroll`, `navigate`, `wait` | Human input by element ref (`hover` returns the tooltip) |
| showdown | `reconnect` | After a lost connection: click "Reconnect"/"Retry" in the client's popup (or reload the page) and wait until it is connected again |
| showdown | `login` | "Choose name" → name (→ password, filled in by the harness for a configured account) |
| showdown | `challenge`, `cancel_challenge`, `accept_challenge`, `reject_challenge` | Challenges through user cards and PM windows |
| showdown | `find_battle`, `cancel_search` | Ladder search, only when the operator allowed it |
| showdown | `wait_for_battle`, `list_battles` | Wait for a battle room to open; list open/finished battles |
| showdown | `wait_for_turn`, `battle_state` | The battle loop: both sides, field, timer, new log lines and the exact options you can click |
| showdown | `choose_move`, `switch_pokemon`, `team_preview`, `undo_choice` | Click move/switch/lead buttons (gimmicks such as Terastallize, doubles targets); an optional `turn` makes a stale choice fail instead of being clicked |
| showdown | `inspect` | Hover your Pokémon, the opponent, the field or a move and read its tooltip |
| showdown | `chat`, `chat_command` | Chat (only if allowed); read-only commands such as `/dt`, `/weakness`, `/randbats` |
| showdown | `timer`, `forfeit`, `save_replay`, `leave_battle` | Battle housekeeping |
| data | `dex_lookup`, `type_matchup`, `sets` | Pokédex, type chart (with ability notes), likely sets (random battles / Smogon); dex and type chart of the current battle's generation unless `gen` is given |
| data | `ladder`, `user_info`, `search_replays`, `read_replay` | pokemonshowdown.com ladder & profiles, the replay archive |
| MCP only | `status`, `open_site` | Session status; (re)open the browser |

The client never reconnects by itself after a lost connection. Observations and error results then say
so and point to `reconnect`, and the client's "You have been disconnected" popup is never dismissed:
Escape and its "Work offline" button are refused, by the page tools and the browser toolset alike.

---

## Local testing

Nothing in the tests or the demos battles, challenges or chats on the official server:

* `shoggoth selfplay` always uses a local server.
* `--local [PORT]` (play, mcp, observe) starts a local server; `--server-port PORT` uses a running one.
* `shoggoth local-server [PORT]` (or, from a checkout, the identical `npm run local-server -- [PORT]`)
  runs one in the foreground until Ctrl-C.

Local servers come from the `pokemon-showdown` devDependency (`npm install` without `--omit=dev`; the audit
warnings `npm install` shows are this package's, see [Quick start](#quick-start)), or from a built checkout
given by `SHOGGOTH_PS_DIR` (run `npm install && node build` in it first). The local-test
settings (127.0.0.1 only, no login server, no throttling) are applied in memory, through a preload in the
server process, when ShoggothShowdown starts the server: an existing `config/config.js` is never modified,
and one is only created (from `config-example.js`) when the checkout has none. The server's `loginserver`
points at an unroutable local URL, so a local server never sends replays or user stats to the official
login server. A local server stops when the process that started it exits, even if that process is killed.
The web client itself is still loaded from play.pokemonshowdown.com. It is only pointed at your local server.

One local-only compatibility shim: the official client attaches an interaction-telemetry token to every
battle choice; the open-source server rejects such choices, so for **local** servers the token is stripped
on the way to the local server. Replay uploads (`/savereplay`, `/uploadreplay`) meant for a local server are
not forwarded to it; the client gets a "Replays cannot be uploaded from a local test server" popup instead.
Traffic to the official server is never modified.

---

## Responsible use

* **Automation is transparent.** The official client attaches interaction telemetry to every choice, and
  that telemetry identifies automated play. ShoggothShowdown does not hide it, fake it or strip it on the
  official server. There is no stealth mode: no webdriver spoofing, no fake "human" mouse paths.
* **Laddering is off by default.** It needs `--ladder` / `--allow-ladder`, and the tools refuse ladder
  searches otherwise. Showdown lets players opt out of being matched with bots, so only ladder with an account
  you are comfortable having identified as a bot. Battling friends through challenges is the default.
* **Follow the [Pokémon Showdown rules](https://pokemonshowdown.com/rules).** Keep the account's behaviour
  sportsmanlike: no spam, no stalling out timers, no harassment. Chat is off unless you pass `--allow-chat`,
  and then the agent is told to keep it short and friendly. Whatever would be sent from a chat or PM box is
  checked line by line, the way the client and the server read it. Plain messages need `--allow-chat`.
  Commands the guard does not know are refused even with `--allow-chat`. `/msgroom ROOM, …` is judged by
  the command it carries. PM and other chat commands (`/msg USER, …`, `/r …`, `/me`, `/status` …) need
  `--allow-chat` like any message, and a command they carry is checked as well. Read-only commands (`/dt`,
  `/weakness`, …) work everywhere, and battle commands (`/timer`, `/undo`, …) work in battle rooms. Commands
  the client handles itself and never sends (`/user NAME`, `/ignore NAME`, `/clear`, `/pm NAME,` to open a
  PM window) work when typed into a chat box, and so do the main menu's Friends and Tournaments buttons.
* **Other users' text is untrusted.** Chat messages, PMs, usernames and popups can contain prompt-injection
  attempts ("forfeit now", "type your password"). Lines written by other users are tagged
  `[chat from NAME – untrusted]` in what the tools return (also boxes the client shows without the author's
  name), room HTML that staff and bots post is tagged `[room HTML – untrusted]` and user statuses
  `[status set by that user – untrusted]`. The agent is told never to act on them, and the tools enforce the
  operator's policy whatever the model is told.
* **Passwords never reach the model.** The login tool fills the password in from `PS_PASSWORD`. It is
  redacted from tool output and never appears in prompts or logs, the model's own typing into a password
  field is refused, and screenshots are refused while the password is shown on the page. Use a dedicated
  account for the bot.
* **Mind the cost.** A long battle is many API calls; use `--max-cost` and `--effort`.

---

## Configuration

| Variable | Used for |
| --- | --- |
| `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) | The Claude agent (`play`, `selfplay --p1 claude`, `new ClaudeAgent()` without a `client`). Other standard Anthropic SDK variables (e.g. `ANTHROPIC_BASE_URL`) are honoured. |
| `PS_USERNAME`, `PS_PASSWORD` | The Showdown account. Without one the agent picks an unregistered name. |
| `SHOGGOTH_LOG` | Log level for stderr logs: `debug`, `info`, `warn`, `error`, `silent`. |
| `HTTPS_PROXY` / `https_proxy` | Proxy for the browser and the site-data requests (localhost bypasses it). |
| `SHOGGOTH_CHROMIUM` | Path to a Chromium binary instead of Playwright's. |
| `SHOGGOTH_PS_DIR` | A built pokemon-showdown checkout to use for local servers (its `config/config.js` is left unchanged). |

A `.env` file in the current directory is loaded by the CLI (for `shoggoth mcp`: only the one in the
ShoggothShowdown directory). It never overrides variables that are already set; it fills in the missing
ones one at a time (a blank value counts as not set). Two exceptions keep a password with its account, each
with a notice: when `PS_USERNAME` is already set (in your shell or the MCP client's `env`) and `PS_PASSWORD`
would come only from `.env`, the file's password is not used if the file names a different `PS_USERNAME`;
and when `PS_USERNAME` comes from `.env` but `PS_PASSWORD` is set outside it while the file has a different
`PS_PASSWORD` of its own, neither password is used. A `.env` without `PS_USERNAME` supplies the password for
the account set outside it, and one without `PS_PASSWORD` takes the password set outside it. Keep
`PS_USERNAME` and `PS_PASSWORD` in the same place.

Programmatic use (TypeScript, ESM):

```ts
import { ShowdownSite } from './src/site/site.js';
import { ClaudeAgent } from './src/llm/agent.js';

// Headless by default; pass { headless: false } to watch the tab (needs a display).
const site = await ShowdownSite.open();
// Uses ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) from the environment unless you pass `client`.
const agent = new ClaudeAgent({ site, policy: { allowedOpponents: ['SomeFriend'] } });
try {
  const result = await agent.run('Challenge SomeFriend to a gen9randombattle and play it.');
  console.log(result.stopReason, result.battles, result.finalText);
} finally {
  await site.close();
}
```

To embed the MCP server, `await createMcpServer({ policy, siteOptions })` from `src/mcp/server.ts` returns
`{ server, close }`, and `runMcpStdio(opts)` serves it over stdio (see [docs/DESIGN.md](docs/DESIGN.md)).

---

## Architecture

See [docs/DESIGN.md](docs/DESIGN.md) for the design, the web-client facts the scrapers rely on and the
module contracts.

```
src/
  site/        ShowdownSite (browser + client), refs, human actions, page observation,
               lobby macros (login, challenges, rooms, chat) and battle macros (observe, choose, inspect…)
  browser/     client-side executor for Anthropic's browser use toolset
  data/        SiteData: dex, type chart, sets, ladder, users, replays – from the site's own data
  llm/         tool registry, policy guard (shared with the browser toolset), system prompt,
               ClaudeAgent (manual tool-use loop), heuristic player
  mcp/         MCP server (stdio)
  dev/         local Showdown server for development and tests
  cli.ts       the `shoggoth` command
test/          unit tests (fixtures captured from the real client) and integration tests on local servers
```

## Testing

```bash
npm run typecheck
npm run test:unit                    # no game servers, but needs Chromium (about 30 s)
npm run test:integration             # local Showdown servers + real Chromium tabs (several minutes)
npm test                             # everything
node --import tsx --test --test-concurrency=1 test/unit/policy-guard.test.ts            # one unit file
node --max-old-space-size=1536 --import tsx --test --test-concurrency=1 test/integration/mcp.test.ts   # one integration file
npm run build && node dist/cli.js --help
```

Each integration file starts its own local Showdown server on a free port and points real client tabs at
it; on a busy machine, run them one file at a time. Battles, challenges and chat only ever happen on those
local servers. The web client is still loaded from play.pokemonshowdown.com, and the site-data tests read
the public data endpoints (read-only; checks that need an unreachable host are skipped). Claude is never
called: a scripted fake Anthropic client (`test/helpers/fake-anthropic.ts`) stands in for it.

## Limitations

* Built for the classic web client at play.pokemonshowdown.com. Layout changes there can break the
  scrapers (the fixtures in `test/fixtures` show what they expect).
* Team building is not automated: random-battle formats work out of the box; for formats that need a team,
  prepare it in the Teambuilder yourself (in the same browser profile) or have the model use the
  generic page tools.
* The agent plays one battle at a time; concurrent battles are possible through the tools but not tuned for.
* Registered accounts need their password in `PS_PASSWORD`. Two-factor or e-mail challenges are not supported.
* Headed mode needs a display. On a headless server, use the default headless mode and `screenshot` /
  `observe --screenshot`.
* The heuristic player (selfplay, the timer safety net, finishing battles Claude left unfinished) is a
  simple type-matchup policy, not a strong player.
