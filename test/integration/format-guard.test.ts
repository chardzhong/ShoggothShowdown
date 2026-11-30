/**
 * The operator's format rule against a challenger who changes a challenge after it was checked, on a
 * LOCAL server: two real client tabs, the "human" sending its commands with the client's own app.send.
 *
 *  - FMT-1: lobby.acceptChallenge with a check fails closed when the checked challenge is withdrawn
 *    before the re-read, or between the check and the click, and never clicks the newer challenge.
 *  - FMT-2: a battle that started in a format that is not allowed (the server took the accept for a
 *    swapped challenge: Challenge Cup, custom rules, a best-of series) is refused by wait_for_battle's
 *    check of the started room, and the harness forfeits it and closes it.
 *  - FMT-3: the challenge tool reusing a draft whose Best-of box is ticked sends exactly the format it
 *    was asked for; the lobby macro's check runs right before the Challenge button is clicked.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toID } from '../../src/config.js';
import type { SiteData } from '../../src/data/site-data.js';
import { runTool } from '../../src/llm/tool-types.js';
import { createToolContext, createTools, toolByName } from '../../src/llm/tools.js';
import { decideChallenge, type DecisionConfig } from '../../src/serve.js';
import { SiteActionError, acceptChallenge, challenge, focusRoom, listChallenges, login, waitForBattleStart } from '../../src/site/lobby.js';
import type { ChallengeInfo } from '../../src/site/observe.js';
import type { ShowdownSite } from '../../src/site/site.js';
import { openLocalPlayer } from '../helpers/battle-pair.js';
import { startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';

const suffix = String(Math.floor(Math.random() * 9000) + 1000);
const BOT = `FgBot${suffix}`;
const HUM = `FgHum${suffix}`;
const BOT_ID = toID(BOT);
const HUM_ID = toID(HUM);
const tools = createTools();
const RANDOM_ONLY = { allowLadder: false, allowChat: false, allowForfeit: false, allowedOpponents: [HUM], allowedFormats: ['random'] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

/** A command typed by the "human" (the client's own app.send; local server only). */
const send = (s: ShowdownSite, cmd: string, room = '') => s.page.evaluate(([c, r]) => (window as unknown as { app: { send(c: string, r?: string): void } }).app.send(c, r || undefined), [cmd, room] as const);
const incoming = async (s: ShowdownSite, from: string) =>
  ((await listChallenges(s)) as ChallengeInfo[]).find((c) => c.direction === 'incoming' && c.state === 'received' && toID(c.user) === toID(from));
const gameRooms = (s: ShowdownSite) =>
  s.page.evaluate(() => Array.from(document.querySelectorAll('.ps-room[id^="room-battle-"], .ps-room[id^="room-game-"]')).map((e) => e.id.slice(5)));

describe('the format rule against swapped challenges (local server)', { timeout: 420_000 }, () => {
  let env: LocalSiteEnv;
  let bot: ShowdownSite;
  let hum: ShowdownSite;
  before(async () => {
    env = await startLocalSiteEnv();
    bot = await openLocalPlayer(env);
    hum = await openLocalPlayer(env);
    await login(bot, BOT);
    await login(hum, HUM);
  });
  after(async () => {
    await env?.close();
  });

  /** No challenge between the two any more (and no challenge forms left on either side). */
  async function reset(): Promise<void> {
    await send(hum, `/cancelchallenge ${BOT_ID}`).catch(() => {});
    await send(bot, `/cancelchallenge ${HUM_ID}`).catch(() => {});
    await sleep(500);
    for (const s of [bot, hum]) await s.page.evaluate(() => document.querySelectorAll('.pm-window .challenge').forEach((e) => e.remove()));
  }

  it('FMT-1: acceptChallenge with a check fails closed when the checked challenge is withdrawn, and never clicks a newer one', async () => {
    const decision: DecisionConfig = { passphraseRequired: false, formats: ['random'], authorizedUntil: () => undefined };
    const page = bot.page as unknown as { evaluate: (fn: unknown, arg?: unknown) => Promise<unknown> };
    const orig = page.evaluate.bind(page);
    for (const variant of ['withdrawn before the re-read', 'withdrawn after the check, before the click'] as const) {
      await reset();
      await send(hum, `/challenge ${BOT_ID}, gen9randombattle`);
      await until('the bot to see the Random Battle challenge', async () => (await incoming(bot, HUM))?.formatId === 'gen9randombattle');
      const before = await gameRooms(bot);
      /** The human withdraws it (the bot's Accept button goes), then challenges in a format nobody checked. */
      const swap = async () => {
        await send(hum, `/cancelchallenge ${BOT_ID}`);
        await until('the Accept button to go', async () => !(await orig(() => !!document.querySelector('.pm-window .challenge button[name=acceptChallenge]'))), 5000);
        setTimeout(() => void send(hum, `/challenge ${BOT_ID}, gen9hackmonscup`).catch(() => {}), 1000);
      };
      let pending: Promise<void> | undefined;
      let reads = 0;
      page.evaluate = async (fn, arg) => {
        if (pending) {
          const p = pending;
          pending = undefined;
          await p;
        }
        const out = await orig(fn, arg);
        const a = arg as { logTail?: number; sideTail?: number; text?: boolean } | undefined;
        const isRead = !!a && typeof a === 'object' && a.logTail === 0 && a.sideTail === 0 && a.text === false;
        // the first read is the one that finds the challenge; the swap lands before the read right before the click
        if (variant === 'withdrawn before the re-read' && isRead && ++reads === 1) await swap();
        return out;
      };
      const seen: string[] = [];
      const check = (c: ChallengeInfo) => {
        seen.push(c.formatId ?? c.format);
        const d = decideChallenge(decision, c, Date.now(), false);
        if (d.accept && variant !== 'withdrawn before the re-read') pending = swap();
        return d.accept ? undefined : d.detail;
      };
      try {
        await assert.rejects(acceptChallenge(bot, HUM, { check }), (e: unknown) => {
          assert.ok(e instanceof SiteActionError, String(e));
          assert.match(e.message, /nothing was accepted/);
          return true;
        });
      } finally {
        page.evaluate = orig;
      }
      assert.deepEqual(seen, variant === 'withdrawn before the re-read' ? [] : ['gen9randombattle'], `${variant}: only the Random Battle was ever checked`);
      // the newer challenge is shown, but nobody clicked its Accept button
      await until('the Hackmons Cup challenge to be shown', async () => (await incoming(bot, HUM))?.formatId === 'gen9hackmonscup');
      await assert.rejects(waitForBattleStart(bot, { timeoutMs: 4000, ignore: before }), /No new battle started/);
      assert.ok(!(await gameRooms(bot)).some((r) => r.includes('hackmonscup')), variant);
    }
    await reset();
  });

  it('FMT-2: a battle that started in a format that is not allowed is refused by wait_for_battle and forfeited by the harness', async () => {
    const wait = toolByName(tools, 'wait_for_battle')!;
    for (const fmt of ['gen9challengecup1v1', 'gen9randombattle@@@Item Clause = 1', 'gen9randombattle@@@Best of = 3']) {
      await reset();
      const ctx = createToolContext({ site: bot, data: {} as SiteData, policy: RANDOM_ONLY });
      const before = await gameRooms(bot);
      await send(hum, `/challenge ${BOT_ID}, ${fmt}`);
      await until(`the ${fmt} challenge`, async () => (await incoming(bot, HUM))?.formatId === fmt);
      // what the server does when the challenge was swapped right before the bot's "/accept USER" arrived
      await acceptChallenge(bot, HUM);
      const r = await runTool(wait, ctx, { timeout_seconds: 30 });
      assert.equal(r.isError, true, `${fmt}: ${r.text}`);
      assert.match(r.text, /is not in a format the operator allows \(any two-player Random Battle format.*\): the challenge was changed after it was checked\. Do not play in that room; the harness forfeited it and closed the room\./, fmt);
      assert.equal(ctx.state.currentBattle, undefined, 'not made the current battle');
      await until(`the bot to have left the ${fmt} rooms`, async () => (await gameRooms(bot)).every((x) => before.includes(x)), 20_000);
    }
    // an allowed Random Battle is still fine (no custom rules); the human forfeits it
    await reset();
    const ctx = createToolContext({ site: bot, data: {} as SiteData, policy: RANDOM_ONLY });
    const before = await gameRooms(bot);
    await send(hum, `/challenge ${BOT_ID}, gen9randombattle`);
    await until('the Random Battle challenge', async () => (await incoming(bot, HUM))?.formatId === 'gen9randombattle');
    await acceptChallenge(bot, HUM);
    const ok = await runTool(wait, ctx, { timeout_seconds: 30 });
    assert.equal(ok.isError, undefined, ok.text);
    const roomId = ctx.state.currentBattle!;
    assert.match(roomId, /^battle-gen9randombattle-\d+$/);
    assert.ok(!before.includes(roomId));
    await send(hum, '/forfeit', roomId);
  });

  it('FMT-3: the challenge tool reusing a draft with Best-of ticked sends exactly the format asked for; the check runs at the button', async () => {
    await reset();
    const openDraft = async () => {
      // a draft the model left open (e.g. the PM window's Challenge button), with the Best-of box ticked
      await focusRoom(bot, 'home');
      await bot.page.evaluate((n) => (window as unknown as { app: { rooms: Record<string, { challenge(n: string, f?: string): void }> } }).app.rooms['']!.challenge(n, 'gen9randombattle'), HUM);
      const pm = bot.page.locator(`.pm-window[data-userid="${HUM_ID}"]`);
      await pm.locator('.challenge button[name=makeChallenge]').waitFor({ state: 'visible', timeout: 10_000 });
      const bestof = pm.locator('.challenge input[name=bestof]');
      await until('the Best-of box', async () => bestof.isVisible());
      await bestof.check();
      assert.equal(await bestof.isChecked(), true);
    };
    // the lobby macro asks its check about the Challenge button right before clicking it: a refusal sends nothing
    await openDraft();
    await assert.rejects(challenge(bot, HUM, 'gen9randombattle', { check: async () => 'Refused at the button.' }), /Refused at the button\./);
    await sleep(1500);
    assert.equal(await incoming(hum, BOT), undefined, 'nothing was sent');
    // the tool: the stale box is unticked, the guard's check passes, exactly gen9randombattle is sent
    const ctx = createToolContext({ site: bot, data: {} as SiteData, policy: RANDOM_ONLY });
    const r = await runTool(toolByName(tools, 'challenge')!, ctx, { user: HUM, format: 'gen9randombattle' });
    assert.equal(r.isError, undefined, r.text);
    const got = await until('the human to receive the challenge', async () => incoming(hum, BOT));
    assert.equal(got.formatId, 'gen9randombattle', `no custom rules were sent: ${got.formatId}`);
    await reset();
  });
});
