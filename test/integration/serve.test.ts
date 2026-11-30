/**
 * `shoggoth serve` end to end on a LOCAL server: the served bot (main(['serve', …]) with a stand-in
 * agent that plays with the heuristic player – no API) and a second real client tab that acts like a
 * human: "Find a user" → the bot → Challenge without the passphrase (rejected, the reply PM shows up),
 * a wrong passphrase (no reply), the right one (reply; the bot's PM log is cleared), a challenge in a
 * non-random format (rejected, reply), then a Random Battle (accepted, played to the end, room left),
 * and the loop goes back to waiting.
 *
 * Then the real loop (runServe over createServeClient) against what a challenger can do: send the
 * passphrase from a name that is not registered (PASS-1: not authorized), challenge while a challenge
 * draft for them is open in the bot's client (FR-1: the draft is dismissed and the challenge answered),
 * and swap the challenge after serve checked it, so that the server starts the swapped one (FMT-2:
 * Challenge Cup and a best-of series are forfeited by the harness, never played).
 *
 * And the real loop around a battle: while it runs, Showdown itself turns other challenges down (F5),
 * the timer is turned on when the opponent does not move (F6), Ctrl-C mid-battle turns it on and says so
 * in the battle without forfeiting (F11), and serve started again with the same name plays that battle to
 * the end first (F1).
 *
 * And what a player of another battle can do: the agent opened that battle to watch during a served game,
 * and the harness leaves it before challenges are allowed again (G1: else /addplayer would seat the bot
 * there at once); the player's /addplayer then reaches the bot as an invitation, which is rejected (G4).
 *
 * And the health check against a crashed tab (S1): its renderer crashes while serve is idle (the page
 * still looks open), and the loop reopens the client and logs in again instead of failing until it gives up.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { battleEndSummary, main, type CliDeps } from '../../src/cli.js';
import { toID } from '../../src/config.js';
import { SiteData } from '../../src/data/site-data.js';
import { playHeuristicBattle } from '../../src/llm/heuristic.js';
import { browserGoneReason } from '../../src/llm/agent.js';
import type { AgentRunResult } from '../../src/llm/tool-types.js';
import { PASSPHRASE_ENV, STOPPED_BATTLE_TEXT, createServeClient, runServe, type GameStart, type ServeConfig } from '../../src/serve.js';
import { activeBattles, chooseMove, observeBattle, waitForTurn } from '../../src/site/battle.js';
import { acceptChallenge, challenge, listChallenges, login, sendChat, waitForBattleStart } from '../../src/site/lobby.js';
import type { ChallengeInfo } from '../../src/site/observe.js';
import type { ShowdownSite } from '../../src/site/site.js';
import { silentLogger } from '../../src/util/logger.js';
import { openLocalPlayer } from '../helpers/battle-pair.js';
import { startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';

const PASS = 'correct-horse-77';
const suffix = String(Math.floor(Math.random() * 9000) + 1000);
const BOT = 'ShoggothBot';
const HUMAN = `Human${suffix}`;
const BOT_ID = toID(BOT);

async function until<T>(what: string, fn: () => Promise<T | undefined | false>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** The bot's lines in the human's PM window with it. */
async function botLines(human: ShowdownSite, botId = BOT_ID): Promise<string[]> {
  return human.page.evaluate(
    (id) => Array.from(document.querySelectorAll(`.pm-window[data-userid="${id}"] .pm-log .inner .chat.chatmessage-${id} em`)).map((e) => (e.textContent ?? '').trim()),
    botId,
  );
}

/** A command typed by the "human" (the client's own app.send; local server only). */
const send = (s: ShowdownSite, cmd: string, room = '') => s.page.evaluate(([c, r]) => (window as unknown as { app: { send(c: string, r?: string): void } }).app.send(c, r || undefined), [cmd, room] as const);

/** Challenge the bot like a human ("Find a user" → Challenge → format → Challenge); the bot may turn it down at once. */
async function humanChallenges(human: ShowdownSite, format: string): Promise<void> {
  try {
    await challenge(human, BOT, format, { timeoutMs: 5000 });
  } catch (err) {
    // rejected before the client showed it as pending
    if (!/not confirmed/.test((err as Error).message)) throw err;
  }
}

describe('serve (local server)', { timeout: 420_000 }, () => {
  let env: LocalSiteEnv;
  before(async () => {
    // test users may PM each other, as registered accounts can on the official server
    env = await startLocalSiteEnv({ autoconfirm: true });
  });
  after(async () => {
    await env?.close();
  });

  it('passphrase gate, replies, format rule, one played battle, back to waiting', async () => {
    const ac = new AbortController();
    const out: string[] = [];
    const err: string[] = [];
    let botSite: ShowdownSite | undefined;
    const games: string[] = [];
    const deps: CliDeps = {
      io: { out: (t) => out.push(t), err: (t) => err.push(t) },
      env: { [PASSPHRASE_ENV]: PASS },
      logger: silentLogger,
      handleSignals: false,
      signal: ac.signal,
      openSite: async (so) => {
        botSite = await env.open(so);
        return botSite;
      },
      // a stand-in for Claude: plays the battle with the heuristic player (no API calls)
      createAgent: (opts) => ({
        run: async (goal): Promise<AgentRunResult> => {
          const roomId = /in battle (battle-\S+) \(/.exec(goal)?.[1];
          assert.ok(roomId, goal);
          assert.deepEqual(opts.policy?.allowedOpponents, [HUMAN]);
          assert.deepEqual(opts.policy?.allowedFormats, ['random']);
          assert.deepEqual(opts.credentials?.secrets, [PASS]);
          games.push(roomId);
          const end = await playHeuristicBattle(opts.site, new SiteData(opts.site, { logger: silentLogger }), roomId, { signal: opts.signal });
          return {
            finalText: 'Played it.',
            stopReason: 'end_turn',
            steps: 0,
            totalCostUsd: 0,
            battles: [{ roomId, url: opts.site.roomUrl(roomId), ...(end.ended ? { result: battleEndSummary(end.ended) } : {}) }],
          };
        },
      }),
    };
    const served = main(['serve', '--username', BOT, '--server-port', String(env.server.port)], deps);
    const log = () => err.join('\n');
    try {
      await until('the bot to be online', async () => /Waiting for challenges/.test(log()), 90_000);
      assert.match(log(), new RegExp(`Logged in as ${BOT}\\. Who may play: anyone after sending the passphrase`));

      const human = await openLocalPlayer(env);
      await login(human, HUMAN);

      // 1. a Random Battle challenge without the passphrase: rejected, with the reply
      await humanChallenges(human, 'gen9randombattle');
      const first = await until('the "send me the passphrase" reply', async () => (await botLines(human)).find((l) => /first send me the passphrase/.test(l)));
      assert.equal(first, 'To play me, first send me the passphrase in a private message, then challenge me to a Random Battle.');
      await until('the challenge to be gone', async () => !((await listChallenges(human)) as ChallengeInfo[]).some((c) => toID(c.user) === BOT_ID && c.direction === 'outgoing' && c.state === 'sent'));
      assert.match(log(), new RegExp(`Rejecting ${HUMAN}'s challenge \\(gen9randombattle\\): ${HUMAN} has not sent the passphrase\\.`));

      // 2. a wrong passphrase: no reply
      await sendChat(human, `pm-${BOT_ID}`, 'not-the-passphrase');
      await until('the wrong PM to be seen', async () => log().includes(`${HUMAN} sent a PM that is not the passphrase.`), 15_000);
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal((await botLines(human)).length, 1, 'no reply to a wrong passphrase');

      // 3. the passphrase: the reply, and the bot's PM log no longer shows it
      await sendChat(human, `pm-${BOT_ID}`, PASS);
      const accepted = await until('the "Passphrase accepted" reply', async () => (await botLines(human)).find((l) => /Passphrase accepted/.test(l)));
      assert.equal(accepted, 'Passphrase accepted – challenge me to a Random Battle within 60 minutes.');
      const botPm = await botSite!.page.locator(`.pm-window[data-userid="${toID(HUMAN)}"] .pm-log .inner`).innerText();
      assert.ok(!botPm.includes(PASS), `the passphrase was cleared from the bot's PM window: ${botPm}`);
      assert.match(log(), new RegExp(`${HUMAN} sent the passphrase: they may play for 60 minutes\\.`));

      // 4. a non-random format (random teams, but not a Random Battle): rejected, with the reply
      await humanChallenges(human, 'gen9hackmonscup');
      const fmt = await until('the format reply', async () => (await botLines(human)).find((l) => /I only play/.test(l)));
      assert.equal(fmt, 'I only play two-player Random Battle formats such as [Gen 9] Random Battle or [Gen 9] Random Doubles Battle (not 1v1, Challenge Cup, Free-For-All, Multi or Best-of) – challenge me again in one of those.');
      assert.match(log(), new RegExp(`Rejecting ${HUMAN}'s challenge \\(gen9hackmonscup\\): gen9hackmonscup is not an allowed format\\.`));
      await until('the hackmons challenge to be gone', async () => !((await listChallenges(human)) as ChallengeInfo[]).some((c) => toID(c.user) === BOT_ID && c.direction === 'outgoing' && c.state === 'sent'));

      // 5. a Random Battle: accepted and played to the end by both sides; the bot leaves the room
      const before = await activeBattles(human);
      await humanChallenges(human, 'gen9randombattle');
      const roomId = await waitForBattleStart(human, { timeoutMs: 60_000, ignore: before });
      assert.match(roomId, /^battle-gen9randombattle-\d+$/);
      const end = await playHeuristicBattle(human, new SiteData(human, { logger: silentLogger }), roomId, {});
      assert.ok(end.ended, 'the battle ended');
      const line = await until('the game line', async () => out.find((l) => l.startsWith(`Game 1 vs ${HUMAN} in gen9randombattle: `)), 60_000);
      assert.match(line, / won \(you (won|lost)\) – ~\$0\.00, 0 API calls$|: tie – /);
      assert.deepEqual(games, [roomId]);
      await until('the bot to leave the finished room', async () => !(await activeBattles(botSite!)).includes(roomId), 30_000);

      // 6. back to waiting: the next challenge is decided again (the same reply kind is not repeated within 10 minutes)
      const rejections = () => (log().match(new RegExp(`Rejecting ${HUMAN}'s challenge \\(gen9hackmonscup\\)`, 'g')) ?? []).length;
      await humanChallenges(human, 'gen9hackmonscup');
      await until('the second hackmons rejection', async () => rejections() === 2, 30_000);
      assert.equal((await botLines(human)).filter((l) => /I only play/.test(l)).length, 1, 'rate-limited');
      assert.ok(!log().includes(PASS) && !out.join('\n').includes(PASS), 'the passphrase is never printed');
    } catch (e) {
      // what the bot said, to tell what went wrong
      console.error(`--- serve stderr ---\n${log()}\n--- serve stdout ---\n${out.join('\n')}`);
      throw e;
    } finally {
      ac.abort();
      const code = await served;
      assert.equal(code, 0, log());
    }
    assert.match(out.join('\n'), /Served 1 game – ~\$0\.00 in all \(stopped\)\./);
  });

  it('PASS-1, FR-1, FMT-2 in the real loop: an unregistered sender, a draft left open, a challenge swapped after the check', async () => {
    const BOT2 = `Bot2${suffix}`;
    const BOT2_ID = toID(BOT2);
    const ALT = `Alt${suffix}`;
    const HUM2 = `Hum2${suffix}`;
    const ac = new AbortController();
    const logs: string[] = [];
    const log = () => logs.join('\n');
    let online = false;
    const client = createServeClient({ username: BOT2, openSite: () => env.open() });
    // FMT-2: after serve's own check passed, the challenger swaps the challenge, and the server starts the new one
    let swapTo: string | undefined;
    const accept = client.accept.bind(client);
    client.accept = async (user, check) => {
      const fmt = swapTo;
      if (!fmt) return accept(user, check);
      swapTo = undefined;
      const shown = (await client.challenges()).find((c) => c.state === 'received' && toID(c.user) === toID(user));
      const refused = shown ? check(shown) : 'not shown';
      if (refused) throw new Error(refused);
      await send(human, `/cancelchallenge ${BOT2_ID}`);
      await send(human, `/challenge ${BOT2_ID}, ${fmt}`);
      await until(`the swapped ${fmt} challenge`, async () => (await client.challenges()).find((c) => c.state === 'received' && c.formatId === fmt));
      // what the server does with the bot's "/accept USER": it takes the challenge pending now
      await acceptChallenge(client.site, user);
    };
    const games: GameStart[] = [];
    const served = runServe(
      { username: BOT2, passphrase: PASS, anyone: false, authMinutes: 60, formats: ['random'], maxCostPerGameUsd: 1, quiet: false },
      {
        client,
        // a stand-in for the agent: the human forfeits, the game is over
        playGame: async (g) => {
          games.push(g);
          await send(human, '/forfeit', g.roomId);
          await until('the battle to end', async () => (await client.battle(g.roomId)).ended);
          return { result: `${BOT2} won (you won)`, costUsd: 0, steps: 0, stopReason: 'end_turn' };
        },
        log: (t) => logs.push(t),
        signal: ac.signal,
        onOnline: () => (online = true),
        // PASS-1: on the official server this is the name's public profile; here ALT stands for an unregistered name
        senderRegistered: async (u) => toID(u) !== toID(ALT),
      },
    );
    const human = await openLocalPlayer(env);
    try {
      await until('the second bot to be online', async () => online, 90_000);
      // PASS-1: the passphrase from a name anyone could take later authorizes nobody
      await login(human, ALT);
      await sendChat(human, `pm-${BOT2_ID}`, PASS);
      const unreg = await until('the "not registered" reply', async () => (await botLines(human, BOT2_ID)).find((l) => /not registered/.test(l)));
      assert.equal(unreg, 'Passphrase received, but this name is not registered, so others could use it after you – send it again from a registered name.');
      assert.match(log(), new RegExp(`${ALT} sent the passphrase from an unregistered name \\(anyone could take that name later\\): not authorized\\.`));
      await send(human, `/challenge ${BOT2_ID}, gen9randombattle`);
      await until('the unregistered challenger to be rejected', async () => log().includes(`Rejecting ${ALT}'s challenge (gen9randombattle): ${ALT} has not sent the passphrase.`));

      // a registered name: authorized
      await login(human, HUM2);
      await sendChat(human, `pm-${BOT2_ID}`, PASS);
      await until('the passphrase to be accepted', async () => log().includes(`${HUM2} sent the passphrase: they may play for 60 minutes.`));

      // FR-1: a challenge draft for HUM2 is open in the bot's client (as the battle's Rematch would leave it): her challenge is held back
      // there until the draft goes, and serve dismisses it
      const botSite = client.site;
      await botSite.page.evaluate((n) => (window as unknown as { app: { rooms: Record<string, { challenge(n: string): void }> } }).app.rooms['']!.challenge(n), HUM2);
      await send(human, `/challenge ${BOT2_ID}, gen9randombattle`);
      await until('game 1 to be played', async () => games.length === 1, 60_000);
      assert.match(log(), new RegExp(`Dismissed the challenge draft for ${HUM2} \\(serve does not challenge anyone\\)\\.`));
      assert.match(games[0]!.roomId, /^battle-gen9randombattle-\d+$/);
      await until('the loop to wait again', async () => !(await activeBattles(botSite)).includes(games[0]!.roomId), 30_000);

      // FMT-2: swapped to Challenge Cup, then to a best-of series: forfeited by the harness, never played
      for (const fmt of ['gen9challengecup1v1', 'gen9randombattle@@@Best of = 3']) {
        const forfeits = () => (log().match(/which is not an allowed format \(the challenge was changed after it was checked\): forfeiting it without playing\./g) ?? []).length;
        const n = forfeits();
        swapTo = fmt;
        await send(human, `/challenge ${BOT2_ID}, gen9randombattle`);
        await until(`the ${fmt} battle to be forfeited`, async () => forfeits() === n + 1, 60_000);
        await until(`the bot to have left the ${fmt} rooms`, async () => !(await botSite.page.locator('.ps-room[id^="room-battle-"], .ps-room[id^="room-game-"]').count()), 30_000);
      }
      assert.equal(games.length, 1, 'the swapped battles were never handed to the agent');
      assert.match(log(), /started battle-gen9challengecup1v1-\d+ \(gen9challengecup1v1\), which is not an allowed format/);
      const fmtReply = await until('the format reply', async () => (await botLines(human, BOT2_ID)).find((l) => /I only play/.test(l)));
      assert.equal(fmtReply, 'I only play two-player Random Battle formats such as [Gen 9] Random Battle or [Gen 9] Random Doubles Battle (not 1v1, Challenge Cup, Free-For-All, Multi or Best-of) – challenge me again in one of those.');
      // F3: the best-of swap (custom rules on an allowed format) got the "untick Best-of" reply
      await until('the "untick Best-of" reply', async () => (await botLines(human, BOT2_ID)).some((l) => /^Please untick "Best-of"/.test(l)));
      assert.ok(!log().includes(PASS), 'the passphrase is never logged');
    } catch (e) {
      console.error(`--- serve log ---\n${log()}`);
      throw e;
    } finally {
      ac.abort();
      await served;
    }
  });
  it('F5, F6, F11, F1 in the real loop: challenges blocked during a battle, the timer for an idle opponent, Ctrl-C hands off, a restart plays it to the end', async () => {
    const BOT3 = `Bot3${suffix}`;
    const BOT3_ID = toID(BOT3);
    const HUM3 = `Hum3${suffix}`;
    const OTHER = `Oth3${suffix}`;
    const cfg: ServeConfig = { username: BOT3, passphrase: PASS, anyone: false, authMinutes: 60, formats: ['random'], maxCostPerGameUsd: 1, quiet: false };
    const logs: string[] = [];
    const log = () => logs.join('\n');
    const human = await openLocalPlayer(env);
    const other = await openLocalPlayer(env);
    await login(human, HUM3);
    await login(other, OTHER);
    const notAccepting = () => other.page.locator('.ps-popup').filter({ hasText: `The user '${BOT3}' is not accepting challenges right now.` });
    let room = '';
    // run 1: the bot moves, the human never does; Ctrl-C during the battle
    const ac1 = new AbortController();
    let online = false;
    const client1 = createServeClient({ username: BOT3, openSite: () => env.open() });
    const run1 = runServe(cfg, {
      client: client1,
      log: (t) => logs.push(t),
      signal: ac1.signal,
      onOnline: () => (online = true),
      opponentIdleMs: 3000,
      idleWatchPollMs: 1000,
      playGame: async (g) => {
        room = g.roomId;
        const obs = await waitForTurn(g.site, g.roomId, { timeoutMs: 30_000 });
        await chooseMove(g.site, g.roomId, obs.controls.moves.find((m) => !m.disabled)!.name);
        // F6: our choice is in and the opponent does not move: the harness turns the battle timer on
        await until('the battle timer to be on', async () => (await observeBattle(g.site, g.roomId, { maxLogLines: 1 })).timer.on, 30_000);
        // F5: meanwhile Showdown itself turns another challenge down
        await send(other, `/challenge ${BOT3_ID}, gen9randombattle`);
        await notAccepting().first().waitFor({ timeout: 15_000 });
        await other.page.keyboard.press('Escape');
        // Ctrl-C
        ac1.abort();
        return { costUsd: 0, steps: 0, stopReason: 'aborted' };
      },
    });
    try {
      await until('the third bot to be online', async () => online, 90_000);
      await sendChat(human, `pm-${BOT3_ID}`, PASS);
      await until('the passphrase to be accepted', async () => log().includes(`${HUM3} sent the passphrase: they may play for 60 minutes.`));
      await send(human, `/challenge ${BOT3_ID}, gen9randombattle`);
      const r1 = await run1;
      assert.match(log(), new RegExp(`${HUM3} has not moved in ${room} for 3 s: turning the battle timer on`));
      // F11: never forfeited; the timer is on and one fixed line says so in the battle; the summary names the room
      assert.equal(r1.games[0]?.leftUnfinished, true);
      assert.match(log(), new RegExp(`${room} is left unfinished \\(never forfeited\\): its battle timer is on, so ${HUM3} wins on time unless serve is started again`));
      const humanView = await observeBattle(human, room, { maxLogLines: 1 });
      assert.equal(humanView.ended, null, 'not forfeited');
      assert.equal(humanView.timer.on, true);
      await until('the fixed line in the battle', async () => (await human.page.locator(`#room-${room} .battle-log`).innerText()).includes(STOPPED_BATTLE_TEXT), 15_000);

      // run 2: serve started again with the same name – the server puts it back into the battle, which is played first
      const ac2 = new AbortController();
      const games: GameStart[] = [];
      const client2 = createServeClient({ username: BOT3, openSite: () => env.open() });
      const run2 = runServe(cfg, {
        client: client2,
        log: (t) => logs.push(t),
        signal: ac2.signal,
        playGame: async (g) => {
          games.push(g);
          await send(human, '/forfeit', g.roomId);
          await until('the battle to end', async () => (await client2.battle(g.roomId)).ended);
          return { result: `${BOT3} won (you won)`, costUsd: 0, steps: 0, stopReason: 'end_turn' };
        },
      });
      try {
        await until('the leftover battle to be played', async () => games.length === 1, 90_000);
        assert.equal(games[0]!.roomId, room);
        assert.equal(games[0]!.resumed, true);
        assert.equal(toID(games[0]!.opponent), toID(HUM3));
        assert.match(log(), new RegExp(`${room} vs ${HUM3} is still in progress \\(left over from an earlier run or game\\): playing it to the end before taking new challenges\\.`));
        await until('the bot to leave the finished room', async () => !(await activeBattles(client2.site)).includes(room), 30_000);
        // F5: once the battle is over, challenges reach the bot again (the server no longer turns them down)
        const rejected = () => log().includes(`Rejecting ${OTHER}'s challenge (gen9randombattle): ${OTHER} has not sent the passphrase.`);
        await until('a challenge to reach the bot again', async () => {
          if (rejected()) return true;
          await other.page.keyboard.press('Escape');
          await send(other, `/challenge ${BOT3_ID}, gen9randombattle`);
          await new Promise((r) => setTimeout(r, 2000));
          return rejected();
        }, 30_000);
      } finally {
        ac2.abort();
        await run2;
      }
      assert.ok(!log().includes(PASS), 'the passphrase is never logged');
    } catch (e) {
      console.error(`--- serve log ---\n${log()}`);
      throw e;
    } finally {
      ac1.abort();
      await run1.catch(() => undefined);
    }
  });

  it('G1, G4 in the real loop: a battle the agent opened to watch is left before challenges are allowed again; an invitation to join a battle is rejected', async () => {
    const BOT5 = `Bot5${suffix}`;
    const BOT5_ID = toID(BOT5);
    const ALICE = `Ali5${suffix}`;
    const TOM = `Tom5${suffix}`;
    const ac = new AbortController();
    const logs: string[] = [];
    const log = () => logs.join('\n');
    let online = false;
    const alice = await openLocalPlayer(env);
    const tom = await openLocalPlayer(env);
    const players = [alice, tom];
    try {
      await login(alice, ALICE);
      await login(tom, TOM);
      // a battle of Alice's own, with someone who never sent the passphrase
      const before = await activeBattles(alice);
      await send(alice, `/challenge ${toID(TOM)}, gen9randombattle`);
      await until('Tom to see the challenge', async () => ((await listChallenges(tom)) as ChallengeInfo[]).find((c) => c.state === 'received' && toID(c.user) === toID(ALICE)));
      await send(tom, `/accept ${toID(ALICE)}`);
      const theirs = await waitForBattleStart(alice, { ignore: before, timeoutMs: 60_000 });

      const client = createServeClient({ username: BOT5, openSite: () => env.open() });
      const games: GameStart[] = [];
      const served = runServe(
        { username: BOT5, passphrase: PASS, anyone: false, authMinutes: 60, formats: ['random'], maxCostPerGameUsd: 1, quiet: false },
        {
          client,
          log: (t) => logs.push(t),
          signal: ac.signal,
          onOnline: () => (online = true),
          playGame: async (g) => {
            games.push(g);
            // the agent opens Alice's other battle to watch (its navigate tool, a link in the chat …)
            await send(g.site, `/join ${theirs}`);
            await until('the bot to watch their battle', async () => {
              if (!(await activeBattles(g.site)).includes(theirs)) return false;
              const o = await observeBattle(g.site, theirs, { maxLogLines: 1 });
              return !!o.you.player && !!o.opponent.player;
            });
            await send(alice, '/forfeit', g.roomId);
            await until('the served battle to end', async () => (await client.battle(g.roomId)).ended);
            return { result: `${BOT5} won (you won)`, costUsd: 0, steps: 0, stopReason: 'end_turn' };
          },
        },
      );
      try {
        await until('the fifth bot to be online', async () => online, 90_000);
        await sendChat(alice, `pm-${BOT5_ID}`, PASS);
        await until('the passphrase to be accepted', async () => log().includes(`${ALICE} sent the passphrase: they may play for 60 minutes.`));
        await send(alice, `/challenge ${BOT5_ID}, gen9randombattle`);
        await until('game 1 to be played', async () => games.length === 1, 60_000);
        // G1: the watched room is closed before challenges are allowed again (else /addplayer would seat the bot there at once)
        await until('the bot to leave the battle it watched', async () => !(await activeBattles(client.site)).includes(theirs), 30_000);
        await until('the leave to be logged', async () => log().includes(`Left ${theirs}, a battle the bot was only watching (a player could seat it there).`), 15_000);
        // G4: Alice leaves her seat and puts the bot into it. The bot is not in the room, so the server sends an invitation
        // ("You're invited to join a battle (with …)"), whose Accept would run /acceptbattle: rejected
        await send(alice, '/leavebattle', theirs);
        const rejected = `Rejecting ${ALICE}'s challenge (gen9randombattle): ${ALICE} sent an invitation to join an existing battle, not a challenge.`;
        await until(
          'the invitation to be rejected',
          async () => {
            if (log().includes(rejected)) return true;
            await alice.page.keyboard.press('Escape');
            // (one slot is Tom's: that one only errors; the bot may still be blocking challenges for a moment)
            for (const slot of ['p1', 'p2']) await send(alice, `/addplayer ${BOT5}, ${slot}`, theirs);
            await new Promise((r) => setTimeout(r, 2000));
            return log().includes(rejected);
          },
          45_000,
        );
        const reply = await until('the invitation reply', async () => (await botLines(alice, BOT5_ID)).find((l) => /not invitations/.test(l)));
        assert.equal(reply, 'I only accept challenges, not invitations to join a battle – challenge me to a Random Battle.');
        await new Promise((r) => setTimeout(r, 3000));
        assert.equal(games.length, 1, 'never handed a battle it was invited into');
        assert.ok(!(await activeBattles(client.site)).includes(theirs), 'not seated in their battle');
        assert.ok(!/was not started by this serve run/.test(log()), log());
        assert.ok(!log().includes(PASS), 'the passphrase is never logged');
      } finally {
        ac.abort();
        await served;
      }
    } catch (e) {
      console.error(`--- serve log ---\n${log()}`);
      throw e;
    } finally {
      ac.abort();
      for (const p of players) await p.close().catch(() => {});
    }
  });

  it('L2/E1 in the real loop: with --games 1, a battle whose connection drops is taken up again after the reconnect and finished before serve stops (one game)', async () => {
    const BOT6 = `Bot6${suffix}`;
    const BOT6_ID = toID(BOT6);
    const HUM6 = `Hum6${suffix}`;
    const cfg: ServeConfig = { username: BOT6, passphrase: PASS, anyone: false, authMinutes: 60, formats: ['random'], games: 1, maxCostPerGameUsd: 1, quiet: false };
    const logs: string[] = [];
    const log = () => logs.join('\n');
    const human = await openLocalPlayer(env);
    await login(human, HUM6);
    const ac = new AbortController();
    let online = false;
    const starts: GameStart[] = [];
    const client = createServeClient({ username: BOT6, openSite: () => env.open() });
    const run = runServe(cfg, {
      client,
      log: (t) => logs.push(t),
      signal: ac.signal,
      onOnline: () => (online = true),
      playGame: async (g) => {
        starts.push(g);
        if (starts.length === 1) {
          // part 1: the battle runs, then the bot's connection drops (a network blip)
          await waitForTurn(g.site, g.roomId, { timeoutMs: 30_000 });
          await g.site.page.evaluate(() => (window as unknown as { app: { socket: { close(): void } } }).app.socket.close());
          await g.site.page.locator('.ps-popup').filter({ hasText: 'You have been disconnected' }).first().waitFor({ timeout: 10_000 });
          return { costUsd: 0.1, steps: 1, stopReason: 'error', error: 'Stopped waiting for your turn: the client is disconnected from the game server, so nothing you do in it reaches the server.' };
        }
        // part 2, after serve reconnected: the bot is a player again; the human gives up
        await waitForTurn(g.site, g.roomId, { timeoutMs: 60_000 });
        await send(human, '/forfeit', g.roomId);
        await until('the battle to end', async () => (await client.battle(g.roomId)).ended, 30_000);
        return { result: `${BOT6} won (you won)`, costUsd: 0.2, steps: 2, stopReason: 'end_turn' };
      },
    });
    try {
      await until('the sixth bot to be online', async () => online, 90_000);
      await sendChat(human, `pm-${BOT6_ID}`, PASS);
      await until('the passphrase to be accepted', async () => log().includes(`${HUM6} sent the passphrase: they may play for 60 minutes.`));
      await send(human, `/challenge ${BOT6_ID}, gen9randombattle`);
      const r = await Promise.race([run, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('serve did not stop within 180 s')), 180_000))]);
      // the old loop stopped for --games right after part 1, with the battle unfinished and its timer off
      assert.equal(r.stopReason, 'games');
      assert.equal(starts.length, 2, 'taken up again before --games stopped serve');
      const room = starts[0]!.roomId;
      assert.deepEqual(starts.map((g) => [g.roomId, g.game, !!g.resumed]), [
        [room, 1, false],
        [room, 1, true],
      ]);
      assert.deepEqual(r.games.map((g) => [g.game, !!g.continued, g.result ?? null]), [
        [1, true, null],
        [1, false, `${BOT6} won (you won)`],
      ]);
      assert.match(log(), new RegExp(`${room} is not over yet, but the client lost its connection: it is played to the end once the client is back online\\.`));
      assert.match(log(), /The client lost its connection to the server; reconnecting…/);
      assert.ok(!/left unfinished|timer is off/.test(log()), log());
      assert.ok((await observeBattle(human, room, { maxLogLines: 1 })).ended, 'the battle was played to its end');
      assert.ok(!log().includes(PASS), 'the passphrase is never logged');
    } catch (e) {
      console.error(`--- serve log ---\n${log()}`);
      throw e;
    } finally {
      ac.abort();
      await run.catch(() => undefined);
      await human.close().catch(() => {});
    }
  });

  it('S1: a tab whose renderer crashed while idle is reopened (it still looks open, but nothing works in it)', async () => {
    const BOT4 = `Bot4${suffix}`;
    const ac = new AbortController();
    const logs: string[] = [];
    const log = () => logs.join('\n');
    let online = false;
    const sites: ShowdownSite[] = [];
    const client = createServeClient({
      username: BOT4,
      openSite: async () => {
        const site = await env.open();
        sites.push(site);
        return site;
      },
    });
    const served = runServe(
      { username: BOT4, passphrase: PASS, anyone: false, authMinutes: 60, formats: ['random'], maxCostPerGameUsd: 1, quiet: false },
      {
        client,
        playGame: async () => ({ costUsd: 0, steps: 0, stopReason: 'end_turn' }),
        log: (t) => logs.push(t),
        signal: ac.signal,
        onOnline: () => (online = true),
        // a crash that is not noticed fails every round: it must not get anywhere near this
        maxFailures: 4,
      },
    );
    try {
      await until('the fourth bot to be online', async () => online, 90_000);
      const first = sites[0]!;
      const crashed = first.page.waitForEvent('crash', { timeout: 15_000 });
      await first.page.goto('chrome://crash').catch(() => {});
      await crashed;
      assert.equal(first.page.isClosed(), false, 'a crashed tab still looks open');
      assert.equal(first.crashed, true);
      assert.equal(browserGoneReason(first), 'the Pokémon Showdown tab crashed');
      await until('the client to be reopened', async () => log().includes(`Back online as ${BOT4}.`), 90_000);
      assert.match(log(), new RegExp(`The web client is gone \\(the Pokémon Showdown tab crashed\\); opening it again and logging in as ${BOT4}…`));
      assert.equal(sites.length, 2, 'a fresh tab');
      assert.equal(toID(await client.currentName()), toID(BOT4));
      assert.ok(!/Problem: .*Target crashed/.test(log()), 'no failing rounds before the reopen');
    } catch (e) {
      console.error(`--- serve log ---\n${log()}`);
      throw e;
    } finally {
      ac.abort();
    }
    const r = await served;
    assert.equal(r.stopReason, 'signal');
  });
});
