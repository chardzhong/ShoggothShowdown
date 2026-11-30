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
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { battleEndSummary, main, type CliDeps } from '../../src/cli.js';
import { toID } from '../../src/config.js';
import { SiteData } from '../../src/data/site-data.js';
import { playHeuristicBattle } from '../../src/llm/heuristic.js';
import type { AgentRunResult } from '../../src/llm/tool-types.js';
import { PASSPHRASE_ENV, createServeClient, runServe, type GameStart } from '../../src/serve.js';
import { activeBattles } from '../../src/site/battle.js';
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
      assert.equal(fmt, 'I only play Random Battle formats – challenge me again in one of those.');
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
      assert.equal(fmtReply, 'I only play Random Battle formats – challenge me again in one of those.');
      assert.ok(!log().includes(PASS), 'the passphrase is never logged');
    } catch (e) {
      console.error(`--- serve log ---\n${log()}`);
      throw e;
    } finally {
      ac.abort();
      await served;
    }
  });
});
