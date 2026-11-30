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

`shoggoth serve` keeps the Claude agent online under one name, so people can challenge it themselves
(passphrase-gated, Random Battles by default; see [Let people challenge it: serve](#let-people-challenge-it-serve)).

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
* **Policy in the code, not just the prompt.** Laddering, chatting, forfeiting, allowed opponents and allowed
  formats are enforced by the Showdown tools and, through one shared guard (`src/llm/policy-guard.ts`), on every click,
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
shoggoth serve         stay online under one name; Claude plays whoever challenges it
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
| `--formats LIST` | Only play these formats: comma-separated format ids and/or `random` (any two-player, single-game format whose id contains "random": gen9randombattle, gen9randomdoublesbattle, gen8randombattle, …; not the 4-player Free-For-All and Multi formats or best-of "…boN" ones). Challenges in other formats or with custom rules are refused by the tools and the page guard; `--format` must be one of them. Default: any format. |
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
summary (`--json`: `harnessFinished`), so the battle is not lost on the timer. If the browser or its tab is
closed or crashes, the run stops before the next API call.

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
shoggoth local-server 8000 --autoconfirm   # test users can send each other PMs (for serve --server-port 8000)
```

Runs a [pokemon-showdown](https://www.npmjs.com/package/pokemon-showdown) server (a devDependency) on
`127.0.0.1` configured for local testing (no login server, no throttling). Showdown only lets registered
(or autoconfirmed) users send and receive private messages, and a local server has no accounts, so PMs
between test users only work with `--autoconfirm` (every named user then counts as autoconfirmed, like a
registered account; `serve --local` does this itself). The real web client is pointed
at it by rewriting the client's `config.js` in the browser; nothing is changed on the official site.

---

## Let people challenge it: serve

`shoggoth serve` logs in under one name and waits. People find that name in the client, send it the
passphrase in a private message and challenge it to a Random Battle; Claude plays each battle it accepts,
one at a time. While it waits only the harness runs: it reads private messages and challenges about once
a second and makes **no API calls**. The bot is online only while the process runs.
`--formats`, default `random`, means any two-player Random Battle format, singles or doubles ([Gen 9]
Random Battle, [Gen 9] Random Doubles Battle, older generations …): Free-For-All and Multi (4 players)
and best-of series are not played, and neither are Showdown's "1v1" and "Challenge Cup" formats (they are
not Random Battle formats). Only Random Battle formats can be named there: serve's browser has no
teams, so the client could not accept a challenge in a format that needs one.

```bash
export ANTHROPIC_API_KEY=sk-ant-...           # the Claude agent's key
export SHOGGOTH_PASSPHRASE='purple-teapot-42' # who may play: people send this in a PM first
export PS_USERNAME=ShoggothBot                # must match --username, or PS_PASSWORD is not used
export PS_PASSWORD=...                        # the bot's account password (see "registered name" below)
npm run shoggoth -- serve --username ShoggothBot
npm run shoggoth -- serve --username ShoggothBot --games 10 --max-cost 20 --max-cost-per-game 3
npm run shoggoth -- serve --username ShoggothBot --local     # try it on a local test server first
```

The variables can also go in the `.env` file (see [Configuration](#configuration)). The passphrase is only
ever read from the environment (`SHOGGOTH_PASSPHRASE`, or the variable `--passphrase-env VAR` names), never
from a command-line value: other users of the machine can read command lines in process lists.

**How people play it** (it prints this when it starts): on play.pokemonshowdown.com, log in with a
registered name ("Choose name" → the name, then its password; only registered names can send the
passphrase: to register one, choose a name, then Options (the gear) → "Register", free), click "Find a user",
type the bot's name, click "Chat" and send the passphrase as a private message (the bot answers
"Passphrase accepted – challenge me to a Random Battle within 60 minutes."), then click "Challenge", choose
a two-player Random Battle format (e.g. [Gen 9] Random Battle or [Gen 9] Random Doubles Battle; not "[Gen 9]
1v1" or "Challenge Cup 1v1"), leave "Best-of" unticked and click "Challenge".
While the bot is in a battle, Showdown answers a challenge with "The user 'ShoggothBot' is not accepting
challenges right now.": challenge it again when that battle is over. On a local test server (`--local`,
`--server-port`), step 1 is: in a browser on the same machine, open `http://localhost:PORT/` (it opens the
Showdown client connected to that server; allow access to devices on the local network if the browser
asks) and choose a name.

**The bot's name must be registered for the passphrase.** Showdown only delivers private messages to
registered (or autoconfirmed) names ("That user is unregistered and cannot be PMed"), and only registered
users can send them. So nobody could PM an unregistered name such as a fresh `ShoggothBot`: register it
once in the client (Options → Register; free) and put its password in `PS_PASSWORD` (with `PS_USERNAME`
unset or set to the same name: a `PS_PASSWORD` that belongs to another `PS_USERNAME` is not used, and serve
says so). Registering logs that browser in as ShoggothBot, and the client stays logged in on later visits.
Log out of it there (user card → Log out) before you start serve, and do not log in as the bot elsewhere
while it runs: such a tab shares the bot's PMs, challenges and battles, and logging out from it logs the
bot out too. To play the bot yourself, use your own registered account, for example in another browser or
a private window: the bot's own name cannot challenge it, and only registered names can send the
passphrase. On the official server, `serve` refuses a passphrase for a name without a password (exit 2).
The people who play it must send the passphrase from a registered name, too: Showdown lets autoconfirmed users PM from unregistered
alts, but the authorization belongs to the name the passphrase came from (for `--auth-minutes`), and an
unregistered name is free for anyone once its holder leaves it. So on the official server the harness looks
the sender up (the read-only public profile `pokemonshowdown.com/users/NAME.json`) and ignores a passphrase
from an unregistered name, with the reply "Passphrase received, but this name is not registered, so others
could use it after you – send it again from a registered name." (a failed lookup counts as unregistered).
Without a passphrase, an unregistered bot name still works with `--from` (only those users; registered
names cannot be taken by others) or `--anyone`, but it cannot send replies (they are turned off, as with
`--quiet`).

**Who may play** (one is required):

* A passphrase: a user may play once they send the bot a private message whose text, trimmed, is exactly
  the passphrase (case-sensitive, compared in constant time). It lets them play for `--auth-minutes`
  (default 60) from their last correct passphrase; a battle that started in time is always played to its
  end. Authorizations (and lockouts) live only in the running process: when serve is restarted, everyone
  has to send the passphrase again (a battle the restarted serve resumes is still played to its end).
  Every PM of 12 or more characters on one line that is not the passphrase, from a user who is not
  authorized at the moment, counts as a wrong one, chat included; shorter chat or several lines do not
  count, and neither does anything a user who is authorized right now writes ("good luck, have fun!", "gg,
  that was fun"): they know the passphrase. After 5 wrong ones within 15 minutes, that user's
  PMs are ignored for 15 minutes, the passphrase included (they are told at once "Too many messages that
  were not the passphrase – I'm ignoring your private messages for 15 minutes. After that, send me the
  passphrase on its own.", and when they write or challenge again later, once more with the minutes left);
  20 wrong ones from all users together within 15 minutes pause every passphrase check for 15 minutes
  (logged as a warning; users already authorized can still play and renew their time). A passphrase sent
  during the pause is not checked, and its sender is told so: "Passphrase checks are paused for N minutes
  because of too many wrong guesses – send it again on its own after that."; their challenge is turned down
  with that reason, too. With `--from`, PMs from other users are not compared at all.
  The passphrase needs at least 12 characters with letters and at least one digit, and must never be text
  the page shows: no Pokémon, move, item or format name, and no `gen9`, `battle` or `random`. It is masked
  in everything the model sees and screenshots are refused while it is on screen, so page text would blind
  the agent. Avoid Showdown's chat formatting in it (`**`, `__`, `~~`, `||` …), tabs, runs of spaces and
  invisible characters, too: it is compared, shown and masked the way the PM window shows it. No "." or
  "@" between letters or digits either (`kiwi7.net`, `a@b.cc`): the client shows web and e-mail addresses
  as links, a separate part of the page that the masking would miss.
  Such passphrases are refused at startup (exit 2).
* `--from USER[,USER…]`: only these users (with a passphrase, they must also have sent it).
* `--anyone`: neither. It prints a notice: anyone who finds the name can make Claude play at your API cost.

**What the harness does with a challenge**: it accepts it only from an authorized user (and one in `--from`),
as a plain challenge (an invitation to join a battle that is already running – a player's `/addplayer` for
the bot – is rejected with "I only accept challenges, not invitations to join a battle – challenge me to a
Random Battle."), in an allowed format (`--formats`, default `random`: any two-player Random Battle format; unknown formats,
4-player formats (Free-For-All, Multi) and best-of formats are rejected, even when `--formats` names one,
and so are custom rules such as a ticked "Best-of"), while no other battle runs. Otherwise it clicks Reject
and answers once per user and reason every 10 minutes (never with `--quiet`): "To play me, first send me
the passphrase in a private message, then challenge me to a Random Battle.", "Too many messages that were
not the passphrase – I'm ignoring your private messages for 15 minutes. After that, send me the passphrase
on its own.", "I only play two-player Random Battle formats such as [Gen 9] Random Battle or [Gen 9] Random
Doubles Battle (not 1v1, Challenge Cup, Free-For-All, Multi or Best-of) – challenge me again in one of
those.", "Please untick "Best-of" and any other extra rules – I only play single games with
the standard rules. Challenge me again without them." or "I'm in a battle right now – challenge me again
when it is over.". Users not in `--from` and wrong passphrases get no answer. These replies are fixed texts
the harness types into the PM box, not model output; chat stays off for the model (unless `--allow-chat`).
Every decision is logged on stderr. When two acceptable challenges are waiting, the first is accepted and
the other is turned down as busy only once that battle has started; if the accept fails (the challenger
cancelled it, say), the other one is next. A challenge whose Accept fails twice in a row while it is still
shown is rejected with "Sorry – I could not accept that challenge. Please challenge me again to a Random
Battle.", instead of being clicked again every second.

**While a battle runs** the harness leaves the page to the agent: Showdown's own "Block Challenges" option
(Options menu) is on, so the server itself turns new challenges down ("The user 'NAME' is not accepting
challenges right now."), and it is switched off again right after. Another acceptable challenge that was
already waiting when the battle started gets the "I'm in a battle right now" reply, and so does every
challenge while a battle that was still not over after it was played keeps running. A PM sent during a
battle (a passphrase too) is read and answered when the battle is over. When the opponent has not moved for 2 minutes
while Claude's choice is in, the harness turns the battle timer on, so an opponent who left loses on time
instead of keeping the bot in the battle. Claude plays one battle for at most `--max-game-minutes` (default
60); the heuristic player then finishes it. If the connection drops during a battle, the harness reconnects
and a fresh agent plays it to the end (up to 3 times per battle). That is still one game: its parts share
the game number ("Game 1 … not over yet (… connection lost – the battle goes on …)", then "Game 1 …
(resumed …)"), `--games` and `--max-cost` wait for it, and challenges are turned down as busy meanwhile;
each part gets a fresh agent, so `--max-cost-per-game` and `--max-game-minutes` start over (`--max-cost`
still counts every part). If the battle room of an accepted challenge does not open within 30 s (a slow
server), the challenge's claim is kept: a battle against that challenger that starts within the next 5
minutes is still played (and challenges are turned down as busy once it shows). A battle the bot is still
a player in right after the client logged in (within 30 s: after a restart the server puts the name back
into its battles) is played to the end first by a fresh agent, the same way; one still not over after that gets its
timer turned on, and challenges are turned down as busy until it ends. Any other battle the name is a
player in – one in a format that is not allowed, one that shows up later (another client of the name, or a
player who seated the bot with `/addplayer`) – is never played and never forfeited: its timer is turned on
and challenges are turned down as busy until it ends. So **do not use the bot's account in another client**
(a browser, `shoggoth play` / `mcp`) while serve runs: Showdown joins every client of a name to its
battles. Battle rooms the bot only watches (the agent may open one) are closed after every game and before
challenges are allowed again, so that nobody can seat the bot in their battle.

The challenge is read again right before Accept is clicked, and the click goes to the very Accept button
whose challenge was checked: if it was withdrawn or replaced meanwhile, nothing is accepted. Showdown's
accept takes whatever challenge the user has pending when it arrives (there is no accept that names the
format), so the battle that starts is checked too: its format (from the room id), its custom rules (the
"N custom rules" box the server adds when it starts) and best-of series. One that is not allowed is
forfeited by the harness and closed, never played, with the "I only play …" reply. So is one whose opponent
is not the challenger (an invitation swapped in after the check). Serve challenges
nobody: a challenge draft left open in its client (which makes the client hold back that user's
challenges) is dismissed, and a challenge it sent is cancelled.

**Each battle** is played by a fresh Claude agent that may only play that battle: it may not challenge,
accept or search for another one (refused by the tools and the page guard, Rematch included), and it plays
no ladder, never forfeits and does not chat unless `--allow-chat`, with the cost cap `--max-cost-per-game`
(default $5). If it stops before the battle is over (an error, the cost cap, a refusal …), the harness's heuristic
player finishes it, as with `play` (never after Ctrl-C). Then it prints one line, leaves the room (unless
the agent already closed it) and waits again:

```
Game 2 vs SomeUser in gen9randombattle: SomeUser won (you lost) – ~$1.84, 63 API calls
```

When the Anthropic API refuses a request in a way every later game would hit as well (a bad or revoked
`ANTHROPIC_API_KEY` (401), no permission (403), an unknown `--model` (404), or no credit left), the
heuristic player still finishes that battle, the game line names the error ("Claude stopped (error:
Anthropic API error 401: …); the harness's heuristic player finished it"), and serve stops with exit 1:
"Stopping: the Anthropic API refuses every request (…): check ANTHROPIC_API_KEY, the account's credit and
--model." It also stops after 3 games in a row in which Claude could not make a single API request (e.g.
the API host cannot be reached). Otherwise every challenger would play the heuristic player instead of
Claude.

**The passphrase never reaches the model or the logs.** A PM window whose log shows it (a PM from anyone:
locked-out users and users not in `--from` included; a `/me` line or a link too) is cleared as soon as the
idle loop reads it (the client's own `/clear`, which the client handles itself and never sends); a failed
clear is retried every second, and no battle is accepted or resumed while the passphrase is still shown. One sent during a battle stays
in the PM window until that battle is over. It is treated as a secret like the account password: redacted
from tool output and the printed events, and screenshots are refused while it is on screen. The logs say "X sent the passphrase" / "X sent a PM that is not the
passphrase", never the text. PM text is untrusted data: the harness only compares it with the passphrase.

While idle, the harness keeps the client healthy for hours: it reconnects after a lost connection, logs in
again when the name was lost, reopens a crashed browser or tab (a tab whose renderer crashed still looks
open, but nothing works in it), closes stray popups (such as "The room … does not
exist" after a server restart), PM windows nobody used for 10 minutes and battle rooms the server has
expired, and backs off on repeated errors
(a "Problem: …" line; "Back to normal: online as NAME." once it works again; it gives up after 30 failures
in a row). Laddering stays off, and the name is
identifiable as a bot: the official client's interaction telemetry is left untouched.

| Option | Meaning |
| --- | --- |
| `--username NAME` | The name to play under (default `$PS_USERNAME`; required). Its password comes from `$PS_PASSWORD`, as for `play`. |
| `--passphrase-env VAR` | Read the passphrase from `$VAR` instead of `$SHOGGOTH_PASSPHRASE`. |
| `--from USER[,USER…]`, `--anyone`, `--auth-minutes N` | Who may play (see above). |
| `--formats LIST` | Allowed formats: Random Battle format ids (they contain `random`) and/or `random` (default `random`: any two-player Random Battle format). Other formats (serve's browser has no teams), 4-player and best-of formats are refused (exit 2). |
| `--games N` | Stop after N battles (default: no limit). A battle taken up again after a lost connection counts once, and is finished first. |
| `--max-cost-per-game USD`, `--max-cost USD` | The agent's cost cap per battle (default 5; each part of a battle taken up again after a lost connection gets its own); stop once all games together cost USD (the battle in progress is finished first). |
| `--max-game-minutes N` | The longest Claude plays one battle (default 60); the heuristic player then finishes it. |
| `--quiet` | Send no replies. |
| `--model M`, `--effort E`, `--max-steps N`, `--no-browser-toolset`, `--show-thinking` | The agent, as for `play`. |
| `--allow-chat` | Let the agent send short, friendly chat messages (off by default). |
| `--headed`, `--slow-mo MS`, `--local [PORT]`, `--server-port PORT` | Browser and server, as for `play`. |
| `--json`, `-v` | Print the summary of all games as JSON on stdout; more detail. |

It stops on Ctrl-C or SIGTERM, after `--games` battles, or once `--max-cost` is used up, and prints a summary
of all games. Stopping during a battle does not forfeit it, but the browser closes, so the server counts
the name as disconnected, and the battle is **normally lost on time**: the abort reaches the agent, the
harness turns the battle's timer on and posts one fixed line in it ("Sorry – I'm being stopped and cannot
finish this battle now. The battle timer is on: if I'm not back within a few minutes, you win on time.",
none with `--quiet`), and the name loses once its disconnection time runs out (300 s in a challenge,
counted only while it owes a choice). `serve` started again with the same name before that plays the
battle to the end (the server puts the name back into it). If the timer cannot be turned on, the server
forfeits the battle after an hour offline. The summary lists such a game as `interrupted` and names the
room as left unfinished. To keep a battle, stop between battles (for example with `--games`). With
`--local` the test server stops together with serve, so a battle in progress ends with it: the line posted
is "Sorry – this test server stops together with me, so the battle ends here.", no timer is turned on, and
the summary says the battle "ended with the local test server"; to try a restart, start the server
separately (`shoggoth local-server PORT --autoconfirm`) and serve with `--server-port PORT`. A restart
forgets every authorization: the players send the passphrase again. A challenge
whose Accept is being clicked when the stop comes is not accepted; one accepted a moment before is
reported as `interrupted` and handed over the same way.
Exit codes: `0` stopped (a signal, `--games` or `--max-cost`); `1` fatal error (the browser cannot be
opened, the name cannot be logged in or kept online, or the Anthropic API refuses every request); unless
the client could not even be opened, the summary of the games so far (with `--json`: `stopReason`
`"fatal"` and `error`) is still printed first, also when Ctrl-C comes while serve stops; `2` usage or
configuration error (no API key, no passphrase / `--from` / `--anyone`, a passphrase for an unregistered
name on the official server, bad options). Through `npm run`, a Ctrl-C makes npm itself exit 130 even
though serve stopped cleanly: use `node dist/cli.js serve …` when the exit status matters. A second
Ctrl-C quits at once (130), without the summary or the battle hand-off.

**Running it in the background** with a log file, so it stays online after you log out (with `setsid` it
gets no SIGHUP when the terminal closes; `nohup` would not help, since the CLI turns SIGHUP into a stop):

```bash
npm run build
setsid sh -c 'echo $$ > serve.pid; exec node dist/cli.js serve --username ShoggothBot >> serve.log 2>&1 < /dev/null' &
# later: kill "$(cat serve.pid)"   (SIGTERM: a graceful stop; exec keeps the PID)
tail -f serve.log
```

The process writes its own PID: `echo $! > serve.pid` would record the wrong one in an interactive shell
(`setsid` forks when it is started as a job, and the PID `$!` names is gone at once). If `serve.pid` is
lost, `pkill -TERM -f 'dist/cli.js serve'` stops it as well. The environment variables must be set
(exported, or in `.env` in that directory) in the shell you start it from. A `tmux` or `screen` session
works as well.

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
`--allow-chat`, `--formats LIST` (only these formats: ids and/or `random`), `--username U` (password from `$PS_PASSWORD`, unless `$PS_USERNAME` names a different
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
  searches otherwise (`serve` never ladders). Showdown lets players opt out of being matched with bots, so only ladder with an account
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
* **Mind the cost.** A long battle is many API calls; use `--max-cost` and `--effort`. `serve` only spends
  while it plays a battle: gate it with a passphrase or `--from`, and cap it with `--max-cost-per-game` and
  `--max-cost`.
* **Formats in the code.** `--formats` (play, mcp; serve defaults to `random`) is enforced by `challenge`,
  `accept_challenge` and `find_battle`, by the Accept / Challenge / Battle! buttons (the format is read from
  the challenge form or the main menu as the client sends it; one that cannot be read is refused) and by chat
  commands (`/challenge USER, FORMAT`, `/search FORMAT`; a typed `/accept` cannot tell its format and is
  refused then).

---

## Configuration

| Variable | Used for |
| --- | --- |
| `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) | The Claude agent (`play`, `selfplay --p1 claude`, `new ClaudeAgent()` without a `client`). Other standard Anthropic SDK variables (e.g. `ANTHROPIC_BASE_URL`) are honoured. |
| `PS_USERNAME`, `PS_PASSWORD` | The Showdown account. Without one the agent picks an unregistered name. |
| `SHOGGOTH_PASSPHRASE` | `serve`: the passphrase people send the bot in a PM before they challenge it (never a command-line value). |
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
  serve.ts     `shoggoth serve`: passphrase gate, challenge decisions, idle loop, one agent per battle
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
called: a scripted fake Anthropic client (`test/helpers/fake-anthropic.ts`) stands in for it, and in
`test/integration/serve.test.ts` a stand-in agent plays the served battle with the heuristic player while a
second client tab acts as the challenger (its local server lets test users PM each other: `autoconfirm`).

## Limitations

* Built for the classic web client at play.pokemonshowdown.com. Layout changes there can break the
  scrapers (the fixtures in `test/fixtures` show what they expect).
* Team building is not automated: random-battle formats work out of the box; for formats that need a team,
  prepare it in the Teambuilder yourself (in the same browser profile) or have the model use the
  generic page tools.
* The agent plays one battle at a time; concurrent battles are possible through the tools but not tuned for.
  `serve` plays one battle at a time too; while it plays it does not look at PMs or challenges (challenges
  that are still waiting afterwards are decided then).
* `serve`'s passphrase needs a registered name for the bot, and the people who send it must send it from a
  registered name: Showdown does not deliver private messages to unregistered names (only autoconfirmed
  users may PM from unregistered alts), and serve ignores a passphrase from an unregistered name because
  anyone could take that name afterwards.
* Registered accounts need their password in `PS_PASSWORD`. Two-factor or e-mail challenges are not supported.
* Headed mode needs a display. On a headless server, use the default headless mode and `screenshot` /
  `observe --screenshot`.
* The heuristic player (selfplay, the timer safety net, finishing battles Claude left unfinished) is a
  simple type-matchup policy, not a strong player.
