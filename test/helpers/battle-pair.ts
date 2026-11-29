/**
 * Test helper: on a local env, log two tabs in and start a battle between them the way a
 * human would – type "/challenge NAME, FORMAT" into a chat box, click the PM window's
 * "Challenge" button, and click "Accept" on the other tab.
 *
 * Deliberately independent of src/site/lobby.ts.
 */
import type { ShowdownSite } from '../../src/site/site.js';
import { stripChoiceToken } from '../../src/site/site.js';
import type { SiteOptions } from '../../src/types.js';
import { toID } from '../../src/config.js';
import { quickLogin, type LocalSiteEnv } from './local-site.js';

export interface BattlePair {
  /** The challenger. */
  a: ShowdownSite;
  /** The challenged player (accepted the challenge). */
  b: ShowdownSite;
  nameA: string;
  nameB: string;
  /** Battle room id, e.g. "battle-gen9randombattle-1". */
  roomId: string;
  format: string;
}

export interface BattlePairOptions {
  /** Format id or "format @@@ rules" (default gen9randombattle). */
  format?: string;
  /** Player names (default random "ShogA1234"/"ShogB1234"). */
  names?: [string, string];
  /** Reuse already-open, logged-in sites (opened with openLocalPlayer) instead of opening new ones. */
  sites?: [ShowdownSite, ShowdownSite];
  /** Options for newly opened sites (e.g. { disableAnimations: false }). */
  siteOptions?: Partial<SiteOptions>;
  timeoutMs?: number;
}

/**
 * LOCAL-TEST COMPATIBILITY SHIM (never used against the official server).
 *
 * On play.pokemonshowdown.com the client wraps `app.send` so that every
 * `/choose …|<rqid>` becomes `/choose …|<rqid>.<16 hex>` (an interaction-telemetry
 * token the official server understands). The open-source server we run locally
 * (npm pokemon-showdown 0.11.11) compares the rqid literally and answers
 * "[Invalid choice] Sorry, too late to make a different move", so no turn would
 * ever resolve. For local tests we strip the token on the wire before it reaches
 * the local server. The page itself is not modified.
 *
 * Installs a WebSocket route on the site's context and reconnects the page
 * (reload) so the route takes effect. Call before logging in.
 */
export async function installLocalChoiceShim(site: ShowdownSite, _port?: number): Promise<void> {
  // ShowdownSite already strips the token for local override servers (see
  // ShowdownSite.installLocalServerCompat); here we only add the test hooks
  // (letNextChoicesThrough / fakeSaveReplayReply) through its wire filter.
  site.localWireFilter = (msg: string) => {
    const reply = replayReplies.get(site);
    if (/^[^|]*\|\/savereplay\b/.test(msg)) {
      return { reply: reply ?? '|popup|Replays cannot be uploaded from a local test server.' };
    }
    const left = passthrough.get(site) ?? 0;
    if (left > 0 && /\|\/choose /.test(msg)) {
      passthrough.set(site, left - 1);
      return msg;
    }
    return stripChoiceToken(msg);
  };
}

const passthrough = new WeakMap<ShowdownSite, number>();
const replayReplies = new WeakMap<ShowdownSite, string>();

/**
 * Test aid: answer this site's `/savereplay` with `reply` (a server message such as
 * `|popup||html|<p>Your replay has been uploaded!…`) instead of sending it to the local
 * server – whose /savereplay would POST the battle log to the official login server.
 */
export function fakeSaveReplayReply(site: ShowdownSite, reply: string): void {
  replayReplies.set(site, reply);
}

/**
 * Test aid: let the next `count` /choose messages of this site reach the local server
 * unmodified, so the server answers "[Invalid choice] Sorry, too late to make a different
 * move" – a real server-side rejection for testing how errors are surfaced.
 */
export function letNextChoicesThrough(site: ShowdownSite, count = 1): void {
  passthrough.set(site, count);
}

/** "room|/choose move 1|2.40a717e18f56ab5c" → "room|/choose move 1|2" (other messages unchanged). */
export { stripChoiceToken };

/** Open a local-env site with the choice shim installed. */
export async function openLocalPlayer(env: LocalSiteEnv, opts: Partial<SiteOptions> = {}): Promise<ShowdownSite> {
  const site = await env.open(opts);
  await installLocalChoiceShim(site, env.server.port);
  return site;
}

/** Visible, real (not the autoresize clone) chat textarea of the visible room(s). */
const CHATBOX = '.ps-room .chat-log-add textarea.textbox:not([aria-hidden=true]), .ps-room .battle-log-add textarea.textbox:not([aria-hidden=true])';

async function battleRoomIds(site: ShowdownSite): Promise<string[]> {
  return site.page.evaluate(() =>
    Array.from(document.querySelectorAll('.ps-room[id^="room-battle-"]')).map((el) => el.id.slice(5)),
  );
}

/** Type a line into the first visible chat box like a human and press Enter. */
export async function typeInChat(site: ShowdownSite, text: string): Promise<void> {
  const box = site.page.locator(CHATBOX).filter({ visible: true }).first();
  await box.waitFor({ state: 'visible', timeout: 15_000 });
  await box.click();
  await box.fill(text);
  await box.press('Enter');
}

export async function startBattlePair(env: LocalSiteEnv, opts: BattlePairOptions = {}): Promise<BattlePair> {
  const format = opts.format ?? 'gen9randombattle';
  const timeout = opts.timeoutMs ?? 30_000;
  const suffix = String(Math.floor(Math.random() * 9000) + 1000);
  let [nameA, nameB] = opts.names ?? [`ShogA${suffix}`, `ShogB${suffix}`];
  let a: ShowdownSite;
  let b: ShowdownSite;
  if (opts.sites) {
    [a, b] = opts.sites;
    for (const s of [a, b]) {
      if (!(s as unknown as { __shoggothChoiceShim?: boolean }).__shoggothChoiceShim) {
        throw new Error('startBattlePair({sites}) needs sites opened with openLocalPlayer() (choice shim must be installed before login)');
      }
    }
    nameA = (await a.currentUser()).name;
    nameB = (await b.currentUser()).name;
  } else {
    [a, b] = await Promise.all([openLocalPlayer(env, opts.siteOptions), openLocalPlayer(env, opts.siteOptions)]);
    await quickLogin(a, nameA);
    await quickLogin(b, nameB);
  }
  const beforeA = new Set(await battleRoomIds(a));
  const beforeB = new Set(await battleRoomIds(b));

  // A: "/challenge NameB, format" in the lobby chat → challenge form in the PM window → "Challenge"
  await typeInChat(a, `/challenge ${nameB}, ${format}`);
  const make = a.page.locator(`.pm-window[data-userid="${toID(nameB)}"] button[name=makeChallenge]`).first();
  await make.waitFor({ state: 'visible', timeout });
  await make.click();

  // B: "Accept" in the incoming challenge
  const accept = b.page.locator(`.pm-window[data-userid="${toID(nameA)}"] button[name=acceptChallenge]`).first();
  await accept.waitFor({ state: 'visible', timeout });
  await accept.click();

  // Both tabs get the new battle room
  const waitNewRoom = async (site: ShowdownSite, before: Set<string>) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const ids = (await battleRoomIds(site)).filter((id) => !before.has(id));
      if (ids.length) return ids[ids.length - 1];
      await site.page.waitForTimeout(200);
    }
    throw new Error(`no battle room appeared within ${timeout}ms`);
  };
  const [roomA, roomB] = await Promise.all([waitNewRoom(a, beforeA), waitNewRoom(b, beforeB)]);
  if (roomA !== roomB) throw new Error(`players ended up in different rooms: ${roomA} vs ${roomB}`);
  return { a, b, nameA, nameB, roomId: roomA, format };
}
