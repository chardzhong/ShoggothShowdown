/**
 * UI macros outside battles, done the way a human does them in the web client:
 * choosing a name, picking a format, searching the ladder, challenging users
 * through "Find a user", accepting/rejecting challenges in PM windows, waiting
 * for the battle room, moving between rooms, chatting, and running chat
 * commands ("/dt pikachu") to pull data from the server.
 */
import type { Locator, Page } from 'playwright';
import { POPUP, toID } from '../config.js';
import type { ChallengeObservation, RoomTab } from '../types.js';
import type { ShowdownSite } from './site.js';
import {
  SiteActionError,
  assertNoReconnectPopup,
  clickRoomTab,
  connectionState,
  disconnectedMessage,
  ensurePageHelpers,
  markPopups,
  newPopups,
  normalizeRoomId,
  pickInPopup,
  roomSelector,
  roomState,
  settle,
  tabSelector,
  type PageHelpers,
} from './actions.js';
import { listRoomTabs, readSearchState, scanPopups, scrapeChallenges, type ChallengeInfo, type PopupInfo } from './observe.js';
import { refSelector } from './refs.js';

export { SiteActionError } from './actions.js';

const POLL_MS = 200;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' ? reason : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

async function currentUser(site: ShowdownSite): Promise<{ name: string; named: boolean }> {
  if (typeof site.currentUser === 'function') return site.currentUser();
  return site.page.evaluate(() => {
    const app = (window as unknown as { app?: { user?: { get(k: string): unknown } } }).app;
    return { name: String(app?.user?.get('name') ?? ''), named: !!app?.user?.get('named') };
  });
}

async function requireNamed(site: ShowdownSite, what: string): Promise<string> {
  const u = await currentUser(site);
  if (!u.named) throw new SiteActionError(`You must choose a name before you can ${what}. Log in first (login with a username).`);
  return u.name;
}

/** Make sure the main menu (Home) is shown – PM windows and the Battle! button live there. */
async function ensureHome(site: ShowdownSite): Promise<void> {
  const st = await roomState(site.page, '');
  if (!st.visible) await clickRoomTab(site, '');
}

/** Throws the disconnected message (how to reconnect) when the client is disconnected, with or without its popup. */
async function assertConnected(page: ShowdownSite['page'], what: string): Promise<void> {
  const st = await connectionState(page);
  if (st.disconnected) throw new SiteActionError(disconnectedMessage(st, what));
}

/**
 * Close the popups that are open (topmost first) with Escape / their Cancel button. Never the
 * client's "You have been disconnected" popup (Escape = "Work offline": no way back): while the
 * client is disconnected nothing is closed, and a SiteActionError says how to reconnect. (When the
 * connection drops while another popup is open, the client only shows its reconnect popup once
 * that popup is closed – in its place, so closing "the top popup" again would hit "Work offline".)
 */
async function closePopups(site: ShowdownSite, max = 4): Promise<void> {
  const { page } = site;
  for (let i = 0; i < max; i++) {
    const n = await page.locator(POPUP).count();
    if (!n) return;
    await assertConnected(page, 'Stopped');
    const text = await page.locator(POPUP).last().innerText().catch(() => '');
    site.logger.debug(`closing popup before the next step: ${text.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    if ((await page.locator(POPUP).count()) >= n) {
      // not dismissible with Escape (or the reconnect popup took its place): try its Cancel/OK button
      await assertNoReconnectPopup(page, 'Stopped');
      const btn = page.locator(POPUP).last().locator('button[name=close]').first();
      if (await btn.count()) await btn.click({ timeout: 2000 }).catch(() => {});
      else return;
    }
  }
}

/** Close one specific popup (its close button, else Escape) – never the disconnected popup. */
async function closePopup(site: ShowdownSite, popup: PopupInfo): Promise<void> {
  const { page } = site;
  const loc = page.locator(popup.selector);
  if (!(await loc.count())) return;
  const conn = await connectionState(page);
  // the popup that appeared is the client's disconnected popup, or closing it would make the client
  // show that one: say so (and leave it open)
  if (conn.disconnected) throw new SiteActionError(disconnectedMessage(conn, 'Stopped'));
  const btn = loc.locator('button[name=close]').first();
  if (await btn.count()) await btn.click({ timeout: 2000 }).catch(() => {});
  if (await loc.count()) await page.keyboard.press('Escape').catch(() => {});
}

/** The newest popup opened since the last markPopups(). */
async function newestPopup(site: ShowdownSite): Promise<PopupInfo | undefined> {
  const pops = (await scanPopups(site)).filter((p) => p.isNew);
  return pops[pops.length - 1];
}

function popupMessage(p: PopupInfo): string {
  return (p.error || p.text).replace(/\s*\[(OK|Cancel)\]\s*/g, ' ').replace(/\s+/g, ' ').trim();
}

/** "Some sentence." → "Some sentence" (so it can be followed by more text). */
function sentence(s: string): string {
  return s.trim().replace(/[.!\s]+$/, '');
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

/**
 * Choose a name: "Choose name" (or your name → "Change name") → type it → Enter.
 * Registered names get a password popup; errors shown by the client ("Someone is
 * already using the name", "Wrong password.") are thrown as SiteActionError.
 */
export async function login(site: ShowdownSite, name: string, password?: string, opts: { timeoutMs?: number } = {}): Promise<{ name: string }> {
  const { page } = site;
  const target = String(name ?? '').trim();
  if (!toID(target)) throw new SiteActionError('A username must contain at least one letter or digit.');
  if (target.length > 18) throw new SiteActionError(`"${target}" is too long: usernames must be 18 characters or shorter.`);
  const timeoutMs = opts.timeoutMs ?? 25_000;

  const before = await currentUser(site);
  if (before.named && before.name === target) return { name: before.name };

  await closePopups(site);
  await markPopups(page);
  if (before.named) {
    // your name in the top bar → user popup → "Change name"
    await page.locator('.userbar .username').first().click({ timeout: 5000 });
    const change = newPopups(page).locator('button[name=login]').first();
    await change.waitFor({ state: 'visible', timeout: 5000 });
    await change.click();
  } else {
    const btn = page.locator('.userbar button[name=login]').first();
    try {
      await btn.waitFor({ state: 'visible', timeout: 10_000 });
    } catch {
      throw new SiteActionError('The "Choose name" button is not available (the client may still be loading or is disconnected). Wait a moment and try again.');
    }
    await btn.click();
  }
  const popup = page.locator(POPUP).filter({ has: page.locator('input[name=username]') }).last();
  try {
    await popup.waitFor({ state: 'visible', timeout: 5000 });
  } catch {
    const p = await newestPopup(site);
    if (p) {
      await closePopup(site, p);
      throw new SiteActionError(`Cannot change name right now: ${popupMessage(p)}`);
    }
    throw new SiteActionError('The name popup did not open. Take a fresh observation and try again.');
  }
  if (await popup.locator('button[name=force]').count()) {
    const text = (await popup.innerText()).replace(/\s+/g, ' ').trim();
    await page.keyboard.press('Escape');
    throw new SiteActionError(`Cannot change name in the middle of a game: ${text.slice(0, 200)}. Finish or forfeit the battle first.`);
  }
  const input = popup.locator('input[name=username]');
  await input.fill('');
  await input.pressSequentially(target, { delay: 0 });
  await markPopups(page);
  await input.press('Enter');

  const deadline = Date.now() + timeoutMs;
  let passwordSent = false;
  let resubmitted = false;
  const t0 = Date.now();
  for (;;) {
    const u = await currentUser(site);
    if (u.named && toID(u.name) === toID(target)) {
      await page
        .waitForFunction((n) => (document.querySelector('.userbar .usernametext')?.textContent ?? '').trim() === n, u.name, { timeout: 3000 })
        .catch(() => {});
      return { name: u.name };
    }
    const p = await newestPopup(site);
    if (p) {
      if (p.inputs.includes('password')) {
        if (password === undefined || password === '') {
          await closePopup(site, p);
          throw new SiteActionError(
            `"${target}" is a registered name (${popupMessage(p).slice(0, 120)}). Call login again with its password, or choose a different name.`,
          );
        }
        if (passwordSent) {
          await closePopup(site, p);
          throw new SiteActionError(`Logging in as "${target}" failed: ${sentence(p.error || popupMessage(p))}. Check the password, or choose a different name.`);
        }
        // only ever into the client's own password prompt for this name (never a look-alike box in room HTML,
        // and never a form that sends its fields as a chat command)
        const genuine = await page
          .locator(p.selector)
          .evaluate((el, name) => {
            const id = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
            const user = el.querySelector('input[name=username]') as HTMLInputElement | null;
            const pwField = el.querySelector('input[name=password]') as HTMLInputElement | null;
            return (
              el.matches('body > .ps-popup, body > .ps-overlay > .ps-popup') &&
              !el.querySelector('form[data-submitsend], [data-submitsend]') &&
              !!pwField &&
              pwField.type === 'password' &&
              !!user &&
              id(user.value) === id(name)
            );
          }, target)
          .catch(() => false);
        if (!genuine) {
          throw new SiteActionError(
            `A popup asks for a password, but it is not the client's password prompt for "${target}", so the password was not entered. Take a fresh observation.`,
          );
        }
        const pw = page.locator(p.selector).locator('input[name=password]');
        await pw.fill(password);
        await markPopups(page);
        await pw.press('Enter');
        passwordSent = true;
        continue;
      }
      await closePopup(site, p);
      if (p.inputs.includes('username')) {
        throw new SiteActionError(`Could not use the name "${target}": ${sentence(p.error || popupMessage(p))}. Choose a different name.`);
      }
      // a room the client tries to rejoin after a reconnect (an expired battle) says so in a popup: that is not
      // about the name, so it is closed and the wait goes on
      if (!p.inputs.length && /^The room "[^"]*" does not exist/.test(popupMessage(p))) {
        await markPopups(page);
        continue;
      }
      throw new SiteActionError(`Changing name to "${target}" failed: ${popupMessage(p)}`);
    }
    // Enter did not submit (focus lost?) → press the "Choose name" button once
    if (!resubmitted && Date.now() - t0 > 2000 && (await popup.count()) && (await popup.isVisible())) {
      resubmitted = true;
      await popup.locator('button[type=submit]').first().click({ timeout: 2000 }).catch(() => {});
    }
    if (Date.now() > deadline) {
      throw new SiteActionError(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the name to change to "${target}" (still "${u.name}"). The login server may be slow or unreachable; try again.`,
      );
    }
    await sleep(POLL_MS);
  }
}

// ---------------------------------------------------------------------------
// Formats & ladder search
// ---------------------------------------------------------------------------

/**
 * The main menu's search form (format, team, "Battle!"). While you are in a game the
 * client replaces it with a "Games:" list and an "Add game" button – click that.
 */
async function ensureSearchForm(site: ShowdownSite): Promise<void> {
  const { page } = site;
  await ensureHome(site);
  const big = page.locator('[id="room-"] .mainmenu button[name=search]').first();
  if ((await big.count()) && (await big.isVisible())) return;
  const add = page.locator('[id="room-"] .mainmenu button[name=showSearchGroup]').first();
  if ((await add.count()) && (await add.isVisible())) {
    await add.click({ timeout: 5000 });
    await big.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
  }
}

function mainFormatButton(page: Page): Locator {
  return page.locator('[id="room-"] .mainmenu form[data-search] button[name=format]').first();
}

function formatIs(shown: { id: string; name: string }, wanted: string): boolean {
  const w = toID(wanted);
  return !!w && (shown.id === w || toID(shown.name) === w || (!/^gen\d/.test(w) && shown.id === `gen9${w}`) || shown.name.trim().toLowerCase() === wanted.trim().toLowerCase());
}

async function readFormatButton(btn: Locator): Promise<{ id: string; name: string; disabled: boolean }> {
  return btn.evaluate((el) => ({
    id: (el as HTMLButtonElement).value,
    name: ((el as HTMLElement).innerText || el.textContent || '').replace(/\s+/g, ' ').trim(),
    disabled: (el as HTMLButtonElement).disabled,
  }));
}

/** Pick a format through a format button's popup list; returns the shown name. */
async function chooseFormatWith(site: ShowdownSite, btn: Locator, format: string, where: string): Promise<string> {
  const { page } = site;
  const deadline = Date.now() + 10_000;
  let shown = await readFormatButton(btn);
  // "Loading..." until the server's format list arrives
  while ((!shown.id || /loading/i.test(shown.name)) && Date.now() < deadline) {
    await sleep(250);
    shown = await readFormatButton(btn);
  }
  if (formatIs(shown, format)) return shown.name;
  if (shown.disabled) {
    throw new SiteActionError(`The format of ${where} is locked right now (${shown.name}). ${where === 'the main menu' ? 'Cancel the search first.' : ''}`.trim());
  }
  await closePopups(site);
  await markPopups(page);
  await btn.click({ timeout: 5000 });
  const popup = newPopups(page).last();
  await popup.waitFor({ state: 'visible', timeout: 5000 });
  const picked = await pickInPopup(site, popup, format, { describe: `the format list of ${where}` });
  await page
    .waitForFunction(
      ({ id }) => !document.querySelector('body > .ps-popup input[name=search], body > .ps-overlay > .ps-popup input[name=search]') && !!id,
      { id: picked.value },
      { timeout: 3000 },
    )
    .catch(() => {});
  shown = await readFormatButton(btn);
  if (shown.id !== picked.value) {
    throw new SiteActionError(`Picked "${picked.label}" but ${where} still shows "${shown.name}". Try selectFormat again.`);
  }
  return shown.name;
}

/** Choose the main-menu format (id such as "gen9randombattle" or a shown name such as "Random Battle"). */
export async function selectFormat(site: ShowdownSite, format: string): Promise<string> {
  if (!String(format ?? '').trim()) throw new SiteActionError('selectFormat needs a format, e.g. "gen9randombattle" or "Random Battle".');
  await ensureSearchForm(site);
  const btn = mainFormatButton(site.page);
  if (!(await btn.count())) throw new SiteActionError('The main menu has no format selector right now (the client may still be connecting).');
  return chooseFormatWith(site, btn, format, 'the main menu');
}

/** Click "Battle! Find a random opponent" (after choosing `format`, if given). Resolves once searching. */
export async function searchBattle(site: ShowdownSite, format?: string, opts: { timeoutMs?: number } = {}): Promise<void> {
  const { page } = site;
  await requireNamed(site, 'search for a battle');
  await ensureSearchForm(site);
  const state = await readSearchState(site);
  if (state.searching) {
    if (!format || (state.selectedFormat && formatIs(state.selectedFormat, format))) return;
    throw new SiteActionError(`Already searching for ${state.formats.join(', ') || state.selectedFormat?.name}. Cancel the search first to search a different format.`);
  }
  if (format) await selectFormat(site, format);
  const big = page.locator('[id="room-"] .mainmenu button[name=search]').first();
  if (!(await big.count())) throw new SiteActionError('The "Battle!" button is not on the main menu (the client may be disconnected).');
  const cls = (await big.getAttribute('class')) ?? '';
  if (/\bdisabled\b/.test(cls)) {
    const text = (await big.innerText()).replace(/\s+/g, ' ').trim();
    throw new SiteActionError(`The "Battle!" button is disabled right now ("${text}"). Wait until the client is connected and try again.`);
  }
  await closePopups(site);
  await markPopups(page);
  await big.click({ timeout: 5000 });
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  for (;;) {
    const p = await newestPopup(site);
    if (p) {
      await closePopup(site, p);
      throw new SiteActionError(`Could not start the search: ${popupMessage(p)}`);
    }
    const s = await readSearchState(site);
    if (s.searching && /searching/i.test(s.status ?? '')) return;
    if (!s.searching && (await page.locator('.ps-room[id^="room-battle-"]').count())) {
      // matched instantly; the battle room is open
      const status = s.status ?? '';
      if (!/connecting/i.test(status)) return;
    }
    if (Date.now() > deadline) {
      if (s.searching) return; // "Connecting..." for a long time – still a valid search
      throw new SiteActionError(`Clicked "Battle!" but the search did not start within ${Math.round((opts.timeoutMs ?? 15_000) / 1000)}s (button shows "${s.status}").`);
    }
    await sleep(POLL_MS);
  }
}

/** Click "Cancel" under the searching button. No-op if not searching. */
export async function cancelSearch(site: ShowdownSite): Promise<void> {
  const { page } = site;
  await ensureHome(site);
  const cancel = page.locator('[id="room-"] .mainmenu button[name=cancelSearch]').first();
  if (!(await cancel.count())) return;
  await cancel.click({ timeout: 5000 });
  const deadline = Date.now() + 8000;
  for (;;) {
    const s = await readSearchState(site);
    if (!s.searching && !/searching|connecting/i.test(s.status ?? '')) return;
    if (Date.now() > deadline) throw new SiteActionError(`Clicked Cancel but the main menu still shows "${s.status}". Take a fresh observation.`);
    await sleep(POLL_MS);
  }
}

// ---------------------------------------------------------------------------
// Challenges
// ---------------------------------------------------------------------------

function pmWindow(page: Page, userid: string): Locator {
  return page.locator(`[id="room-"] .pmbox .pm-window[data-userid="${userid}"]`).first();
}

function describeChallenges(list: ChallengeInfo[]): string {
  if (!list.length) return 'There are no challenges right now.';
  return `Current challenges: ${list.map((c) => `${c.state} ${c.direction === 'incoming' ? 'from' : 'to'} ${c.user} (${c.format})`).join('; ')}.`;
}

/** Open "Find a user" → name → user popup. Returns the popup locator. */
async function openUserPopup(site: ShowdownSite, user: string): Promise<Locator> {
  const { page } = site;
  await ensureHome(site);
  await closePopups(site);
  const find = page.locator('[id="room-"] button[name=finduser]').first();
  if (!(await find.count())) throw new SiteActionError('The "Find a user" button is not on the main menu.');
  await markPopups(page);
  await find.click({ timeout: 5000 });
  const prompt = newPopups(page).filter({ has: page.locator('input[name=data]') }).last();
  await prompt.waitFor({ state: 'visible', timeout: 5000 });
  const input = page.locator(await popupSelector(prompt)).locator('input[name=data]');
  await input.fill(user);
  await markPopups(page);
  await input.press('Enter');
  const popup = newPopups(page).last();
  await popup.waitFor({ state: 'visible', timeout: 5000 });
  if (!(await popup.locator('.userdetails').count())) {
    const text = (await popup.innerText()).replace(/\s+/g, ' ').trim();
    await page.keyboard.press('Escape');
    throw new SiteActionError(`Looking up "${user}" did not show a user card: ${text.slice(0, 200)}`);
  }
  // wait for the server's answer (online: room list / group; offline: "(Offline)")
  await page
    .waitForFunction(
      (sel) => {
        const p = document.querySelector(sel);
        return !!p && !!p.querySelector('.userstatus, small.rooms, .usergroup');
      },
      await popupSelector(popup),
      { timeout: 2500 },
    )
    .catch(() => {});
  return popup;
}

async function popupSelector(popup: Locator): Promise<string> {
  const id = await popup.evaluate((el) => {
    const c = window as unknown as { __shoggothPopupCounter?: number };
    c.__shoggothPopupCounter ??= 0;
    let pid = el.getAttribute('data-shoggoth-popup');
    if (!pid) {
      pid = String(++c.__shoggothPopupCounter);
      el.setAttribute('data-shoggoth-popup', pid);
    }
    return pid;
  });
  return `.ps-popup[data-shoggoth-popup="${id}"]`;
}

async function battleRoomIds(page: Page): Promise<Array<{ id: string; ended: boolean; title: string }>> {
  return page.evaluate(() =>
    (Array.from(document.querySelectorAll('.ps-room[id^="room-battle-"], .ps-room[id^="room-game-"]')) as HTMLElement[]).map((room) => {
      const id = room.id.slice(5);
      const ended = !!room.querySelector('.battle-controls button[name=instantReplay], .battle-controls button[name=closeAndMainMenu]');
      const tab = document.querySelector(`.maintabbar a.roomtab[href="/${id}"]`);
      return { id, ended, title: (tab?.textContent ?? '').replace(/\s+/g, ' ').trim() };
    }),
  );
}

/** The challenge form's checkboxes that add custom rules ("@@@Best of = 3", Tera Type Preview, Item Clause). */
const DRAFT_RULE_BOXES = ['bestof', 'terapreview', 'itemclause'];

/**
 * Challenge a user: "Find a user" → name → "Challenge" → pick the format in the
 * PM window's challenge form → "Challenge". Resolves when the server shows the
 * challenge as pending ("Waiting for <user>...").
 *
 * A draft that is already open is reused; its rule checkboxes (Best-of, Tera Type Preview, Item
 * Clause) are unticked first, so exactly `format` is sent. `check` (e.g. the operator's guard) is asked
 * about the form's Challenge button right before it is clicked; a reason refuses (SiteActionError).
 */
export async function challenge(
  site: ShowdownSite,
  user: string,
  format?: string,
  opts: { timeoutMs?: number; check?: (makeChallenge: Locator) => Promise<string | undefined> } = {},
): Promise<void> {
  const { page } = site;
  const me = await requireNamed(site, 'challenge someone');
  const uid = toID(user);
  if (!uid) throw new SiteActionError('challenge needs the name of the user to challenge.');
  if (uid === toID(me)) throw new SiteActionError('You cannot challenge yourself.');
  await ensureHome(site);

  let ch = (await scrapeChallenges(site)).find((c) => toID(c.user) === uid);
  if (ch?.state === 'received') {
    throw new SiteActionError(`${ch.user} is already challenging you (${ch.format}). Accept it with acceptChallenge (or reject it) instead.`);
  }
  if (ch?.state === 'sent') {
    if (!format || formatIs({ id: ch.formatId ?? '', name: ch.format }, format)) return;
    throw new SiteActionError(`You already challenged ${ch.user} to ${ch.format}. Cancel that challenge first to send one in ${format}.`);
  }
  if (ch?.state === 'cancelled' && ch.dismissRef) {
    await pmWindow(page, uid).locator('.challenge button[name=dismissChallenge]').first().click({ timeout: 3000 }).catch(() => {});
    ch = undefined;
  }
  if (ch?.state !== 'draft') {
    const popup = await openUserPopup(site, user);
    if (await popup.locator('.userstatus.offline').count()) {
      await page.keyboard.press('Escape');
      throw new SiteActionError(`${user} is offline (not connected to this server). Check the spelling, or wait until they are online.`);
    }
    const btn = popup.locator('button[name=challenge]').first();
    if (!(await btn.count())) {
      await page.keyboard.press('Escape');
      throw new SiteActionError(`The user card of ${user} has no usable Challenge button (you cannot challenge yourself or while you are a guest).`);
    }
    await btn.click({ timeout: 5000 });
  }
  const pm = pmWindow(page, uid);
  const make = pm.locator('.challenge button[name=makeChallenge]').first();
  try {
    await make.waitFor({ state: 'visible', timeout: 5000 });
  } catch {
    throw new SiteActionError(`The challenge form for ${user} did not appear. ${describeChallenges(await scrapeChallenges(site))}`);
  }
  if (format) await chooseFormatWith(site, pm.locator('.challenge button[name=format]').first(), format, `the challenge to ${user}`);
  // a reused draft may have rule boxes ticked (the client adds them to the format as custom rules)
  for (const n of DRAFT_RULE_BOXES) {
    const box = pm.locator(`.challenge input[name=${n}]`).first();
    if ((await box.count()) && (await box.isVisible().catch(() => false)) && (await box.isChecked().catch(() => false))) await box.uncheck({ timeout: 3000 });
  }

  await closePopups(site);
  await markPopups(page);
  if (opts.check) {
    const refused = await opts.check(make);
    if (refused) throw new SiteActionError(refused);
  }
  const battlesBefore = new Set((await battleRoomIds(page)).map((b) => b.id));
  await make.click({ timeout: 5000 });
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = await newestPopup(site);
    if (p) {
      await closePopup(site, p);
      throw new SiteActionError(`Challenging ${user} failed: ${popupMessage(p)}`);
    }
    const now = (await scrapeChallenges(site)).find((c) => toID(c.user) === uid);
    if (now?.state === 'sent' && /^waiting/i.test(now.message)) return;
    if (!now && (await battleRoomIds(page)).some((b) => !battlesBefore.has(b.id))) return; // accepted already
    if (Date.now() > deadline) {
      if (now?.state === 'sent') return; // sent but not yet confirmed by the server
      throw new SiteActionError(`Sent the challenge to ${user} but it was not confirmed within ${Math.round(timeoutMs / 1000)}s. ${describeChallenges(await scrapeChallenges(site))}`);
    }
    await sleep(POLL_MS);
  }
}

/** Cancel the challenge you sent to (or are drafting for) `user`. */
export async function cancelChallenge(site: ShowdownSite, user: string): Promise<void> {
  const { page } = site;
  const uid = toID(user);
  const list = await scrapeChallenges(site);
  const ch = list.find((c) => c.direction === 'outgoing' && toID(c.user) === uid);
  if (!ch) throw new SiteActionError(`You have no outgoing challenge to ${user}. ${describeChallenges(list)}`);
  await ensureHome(site);
  const pm = pmWindow(page, uid);
  const btn = pm.locator('.challenge button[name=cancelChallenge], .challenge button[name=dismissChallenge]').first();
  await btn.click({ timeout: 5000 });
  const deadline = Date.now() + 5000;
  for (;;) {
    const now = (await scrapeChallenges(site)).find((c) => c.direction === 'outgoing' && toID(c.user) === uid);
    if (!now) return;
    if (Date.now() > deadline) throw new SiteActionError(`Clicked Cancel but the challenge to ${user} is still shown (${now.state}).`);
    await sleep(POLL_MS);
  }
}

/** Challenges shown in PM windows (incoming and outgoing). */
export async function listChallenges(site: ShowdownSite): Promise<ChallengeObservation[]> {
  return scrapeChallenges(site);
}

async function findIncoming(site: ShowdownSite, from: string | undefined, timeoutMs: number): Promise<ChallengeInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = await scrapeChallenges(site);
    const hit = list.find((c) => c.state === 'received' && (!from || toID(c.user) === toID(from)));
    if (hit) return hit;
    if (Date.now() > deadline) {
      throw new SiteActionError(`No incoming challenge${from ? ` from ${from}` : ''}. ${describeChallenges(list)} Wait for one (or ask the other player to challenge you) and try again.`);
    }
    await sleep(250);
  }
}

/**
 * Click Accept on an incoming challenge (from `from`, else the first). Returns the challenger's name.
 * `check` (e.g. the operator's format rule) is asked about the challenge as it is shown right before
 * the click; when it returns a reason, nothing is clicked and a SiteActionError with that reason is thrown.
 * With a check, it fails closed: when that challenge is no longer shown, or it changed before the click,
 * nothing is accepted. The click goes to the very Accept button whose challenge was checked (its ref:
 * the client renders every challenge update as a new form, so a newer challenge's button never carries
 * it) and never waits for a newly shown one. The server still accepts whatever that user has pending
 * when its "/accept USER" arrives, so callers check the battle that started as well.
 */
export async function acceptChallenge(
  site: ShowdownSite,
  from?: string,
  opts: { timeoutMs?: number; check?: (challenge: ChallengeInfo) => string | undefined } = {},
): Promise<string> {
  const { page } = site;
  await requireNamed(site, 'accept a challenge');
  let ch = await findIncoming(site, from, opts.timeoutMs ?? 5000);
  await ensureHome(site);
  await closePopups(site);
  if (opts.check) {
    // read it again right before clicking: the challenger may have replaced or withdrawn it meanwhile
    const now = (await scrapeChallenges(site)).find((c) => c.state === 'received' && toID(c.user) === toID(ch.user));
    if (!now?.acceptRef) throw new SiteActionError(`${ch.user}'s challenge is no longer shown (cancelled or replaced), so nothing was accepted.`);
    ch = now;
    const refused = opts.check(ch);
    if (refused) throw new SiteActionError(refused);
  }
  const uid = toID(ch.user);
  const checkedRef = opts.check ? ch.acceptRef : undefined;
  // with a check: the Accept button of the challenge that was checked, else the PM window's Accept button
  const btn = checkedRef ? page.locator(refSelector(checkedRef)) : pmWindow(page, uid).locator('.challenge button[name=acceptChallenge]').first();
  await markPopups(page);
  const battlesBefore = new Set((await battleRoomIds(page)).map((b) => b.id));
  if (checkedRef) {
    const changed = `${ch.user}'s challenge changed before Accept could be clicked, so nothing was accepted.`;
    if ((await btn.count()) !== 1) throw new SiteActionError(changed);
    try {
      await btn.click({ timeout: 1000 });
    } catch (err) {
      if ((await btn.count().catch(() => 0)) !== 1) throw new SiteActionError(changed);
      throw err;
    }
  } else await btn.click({ timeout: 5000 });
  const deadline = Date.now() + 10_000;
  for (;;) {
    const p = await newestPopup(site);
    if (p) {
      await closePopup(site, p);
      throw new SiteActionError(`Accepting ${ch.user}'s challenge failed: ${popupMessage(p)}`);
    }
    const now = (await scrapeChallenges(site)).find((c) => toID(c.user) === uid && c.direction === 'incoming');
    if (!now || now.state === 'accepted') return ch.user;
    if ((await battleRoomIds(page)).some((b) => !battlesBefore.has(b.id))) return ch.user;
    if (now.state === 'cancelled') throw new SiteActionError(`${ch.user} cancelled the challenge before it could be accepted.`);
    if (Date.now() > deadline) throw new SiteActionError(`Clicked Accept on ${ch.user}'s challenge but nothing happened within 10s. Take a fresh observation.`);
    await sleep(POLL_MS);
  }
}

/** Click Reject on an incoming challenge (from `from`, else the first). */
export async function rejectChallenge(site: ShowdownSite, from?: string, opts: { timeoutMs?: number } = {}): Promise<void> {
  const { page } = site;
  const ch = await findIncoming(site, from, opts.timeoutMs ?? 3000);
  await ensureHome(site);
  await closePopups(site);
  const uid = toID(ch.user);
  await pmWindow(page, uid).locator('.challenge button[name=rejectChallenge]').first().click({ timeout: 5000 });
  const deadline = Date.now() + 5000;
  for (;;) {
    const now = (await scrapeChallenges(site)).find((c) => toID(c.user) === uid && c.state === 'received');
    if (!now) return;
    if (Date.now() > deadline) throw new SiteActionError(`Clicked Reject but ${ch.user}'s challenge is still shown.`);
    await sleep(POLL_MS);
  }
}

/**
 * Wait until a battle room is open that is not in `ignore` and has not ended
 * (a challenge was accepted / the ladder found a match). Returns its room id.
 */
export async function waitForBattleStart(site: ShowdownSite, opts: { timeoutMs?: number; signal?: AbortSignal; ignore?: string[] } = {}): Promise<string> {
  const { page } = site;
  const ignore = new Set((opts.ignore ?? []).map(normalizeRoomId));
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  const me = toID((await currentUser(site)).name);
  for (;;) {
    if (opts.signal?.aborted) throw abortError(opts.signal);
    // no battle can start while the client is disconnected (it never reconnects by itself)
    const conn = await connectionState(page);
    if (conn.disconnected) throw new SiteActionError(disconnectedMessage(conn, 'Stopped waiting for a battle'));
    const rooms = (await battleRoomIds(page)).filter((b) => !ignore.has(b.id) && !b.ended);
    if (rooms.length) {
      const mine = rooms.filter((b) => me && toID(b.title).includes(me));
      const pick = (mine.length ? mine : rooms)[(mine.length ? mine : rooms).length - 1]!;
      await page.locator(tabSelector(pick.id)).first().waitFor({ state: 'attached', timeout: 3000 }).catch(() => {});
      return pick.id;
    }
    if (Date.now() > deadline) {
      const [ch, s] = await Promise.all([scrapeChallenges(site), readSearchState(site)]);
      throw new SiteActionError(
        `No new battle started within ${Math.round(timeoutMs / 1000)}s. ${describeChallenges(ch)} Ladder search: ${s.searching ? `searching (${s.status})` : 'not searching'}.` +
          ' Challenge someone, accept a challenge or search for a battle first, then wait again.',
      );
    }
    await sleep(250, opts.signal);
  }
}

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

export async function listRooms(site: ShowdownSite): Promise<RoomTab[]> {
  return listRoomTabs(site);
}

/** Bring a room to the front by clicking its tab ("home" for the main menu; "pm-<user>" for a PM window). */
export async function focusRoom(site: ShowdownSite, roomId: string): Promise<void> {
  const id = normalizeRoomId(roomId);
  if (id.startsWith('pm-')) {
    const pm = await requirePmWindow(site, id.slice(3));
    await pm.locator('.pm-log-add textarea:not([aria-hidden=true])').first().click({ timeout: 5000 }).catch(async () => {
      await pm.locator('h3').first().click({ timeout: 5000 });
    });
    return;
  }
  await clickRoomTab(site, id);
}

async function requirePmWindow(site: ShowdownSite, userid: string): Promise<Locator> {
  await ensureHome(site);
  const pm = pmWindow(site.page, toID(userid));
  if (!(await pm.count()) || !(await pm.isVisible())) {
    throw new SiteActionError(`There is no open PM window with "${userid}". Use sendChat("pm-${toID(userid)}", ...) to open one.`);
  }
  return pm;
}

/**
 * Close a room with its tab's × button. Closing a battle you are playing asks to
 * forfeit: with `forfeit: true` that is confirmed, otherwise this throws.
 */
export async function closeRoom(site: ShowdownSite, roomId: string, opts: { forfeit?: boolean } = {}): Promise<void> {
  const { page } = site;
  const id = normalizeRoomId(roomId);
  if (id === '') throw new SiteActionError('The Home tab cannot be closed.');
  if (id.startsWith('pm-')) {
    const pm = await requirePmWindow(site, id.slice(3));
    await pm.locator('h3 .closebutton').first().click({ timeout: 5000 });
    await page.waitForTimeout(150);
    return;
  }
  const tab = page.locator(tabSelector(id)).first();
  if (!(await tab.count())) {
    const ids = (await listRoomTabs(site)).map((r) => r.id || 'home');
    throw new SiteActionError(`There is no open room "${roomId}". Open rooms: ${ids.join(', ')}.`);
  }
  const close = page.locator(`.maintabbar button[name=closeRoom][value="${id}"]`).first();
  await closePopups(site);
  await markPopups(page);
  if (await tab.isVisible()) await tab.hover().catch(() => {});
  if (await close.isVisible()) await close.click({ timeout: 5000 });
  else await close.dispatchEvent('click');
  const deadline = Date.now() + 8000;
  let confirmed = false;
  for (;;) {
    if (!(await page.locator(tabSelector(id)).count()) && !(await roomState(page, id)).exists) return;
    const p = await newestPopup(site);
    if (p && !confirmed) {
      const pop = page.locator(p.selector);
      if (/forfeit/i.test(p.text)) {
        if (!opts.forfeit) {
          await closePopup(site, p);
          throw new SiteActionError(
            `Closing ${id} would forfeit the battle in progress ("${popupMessage(p).slice(0, 120)}"). Forfeit first, or call closeRoom with forfeit: true if you really want to give up.`,
          );
        }
        await pop.locator('button[type=submit]').first().click({ timeout: 3000 });
        confirmed = true;
      } else if (await pop.locator('button[name=leaveRoom], button[type=submit]').count()) {
        await pop.locator('button[name=leaveRoom], button[type=submit]').first().click({ timeout: 3000 });
        confirmed = true;
      } else {
        await closePopup(site, p);
        throw new SiteActionError(`Closing ${id} failed: ${popupMessage(p)}`);
      }
    }
    if (Date.now() > deadline) throw new SiteActionError(`Clicked × on the ${id} tab but the room is still open.`);
    await sleep(POLL_MS);
  }
}

// ---------------------------------------------------------------------------
// Chat, commands, logs
// ---------------------------------------------------------------------------

interface ChatTarget {
  id: string;
  kind: 'room' | 'pm';
  /** The log container (.inner). */
  logSel: string;
  /** The real chat textbox (not autoResize's hidden clone). */
  boxSel: string;
  isBattle: boolean;
}

function roomTarget(id: string, isBattle: boolean): ChatTarget {
  const room = roomSelector(id);
  return {
    id,
    kind: 'room',
    logSel: `${room} .inner.message-log`,
    boxSel: `${room} form.chatbox textarea:not([aria-hidden=true])`,
    isBattle,
  };
}

function pmTarget(userid: string): ChatTarget {
  const pm = `[id="room-"] .pmbox .pm-window[data-userid="${userid}"]`;
  return { id: `pm-${userid}`, kind: 'pm', logSel: `${pm} .pm-log .inner`, boxSel: `${pm} .pm-log-add textarea:not([aria-hidden=true])`, isBattle: false };
}

/**
 * Which room's log/chat box to use. "" / "home" means: the focused room if it has
 * a chat box, else the side room (e.g. Lobby), else the first open chat room.
 */
async function resolveChatTarget(site: ShowdownSite, roomId: string | undefined, opts: { openPm?: boolean } = {}): Promise<ChatTarget> {
  const { page } = site;
  const id = normalizeRoomId(roomId);
  if (id.startsWith('pm-')) {
    const uid = toID(id.slice(3));
    const pm = pmWindow(page, uid);
    if (!(await pm.count()) || !(await pm.isVisible())) {
      if (!opts.openPm) throw new SiteActionError(`There is no open PM window with "${uid}". Send a message with sendChat("pm-${uid}", ...) to open one.`);
      await requireNamed(site, 'send private messages');
      const popup = await openUserPopup(site, uid);
      if (await popup.locator('.userstatus.offline').count()) {
        await page.keyboard.press('Escape');
        throw new SiteActionError(`${uid} is offline, so you cannot send them a private message.`);
      }
      const chat = popup.locator('button[name=pm]').first();
      if (!(await chat.count())) {
        await page.keyboard.press('Escape');
        throw new SiteActionError(`The user card of ${uid} has no Chat button (guests cannot send PMs).`);
      }
      await chat.click({ timeout: 5000 });
      await pm.waitFor({ state: 'visible', timeout: 5000 });
    }
    return pmTarget(uid);
  }
  const tabs = await listRoomTabs(site);
  const isBattle = (rid: string) => rid.startsWith('battle-') || rid.startsWith('game-');
  if (id) {
    if (!(await roomState(page, id)).exists) {
      throw new SiteActionError(
        `There is no open room "${roomId}". Open rooms: ${tabs.map((t) => t.id || 'home').join(', ')}. Join it first (navigate("/${id}")).`,
      );
    }
    return roomTarget(id, isBattle(id));
  }
  const hasLog = async (rid: string) => !!rid && (await page.locator(`${roomSelector(rid)} .inner.message-log`).count()) > 0;
  const cur = tabs.find((t) => t.active && t.type !== 'pm' && t.id !== '' && t.id !== 'rooms');
  const candidates = [
    ...tabs.filter((t) => t.active && t.type !== 'pm'),
    ...tabs.filter((t) => t.type === 'chat' || t.type === 'battle'),
  ];
  if (cur && (await hasLog(cur.id))) return roomTarget(cur.id, isBattle(cur.id));
  for (const t of candidates) if (await hasLog(t.id)) return roomTarget(t.id, isBattle(t.id));
  throw new SiteActionError('No open room has a chat box. Join a chat room first, e.g. navigate("/lobby").');
}

/** Make the target's chat box visible (focus its room / the main menu for PMs). */
async function focusChatTarget(site: ShowdownSite, t: ChatTarget): Promise<void> {
  if (t.kind === 'pm') {
    await ensureHome(site);
    return;
  }
  const st = await roomState(site.page, t.id);
  if (!st.visible) await clickRoomTab(site, t.id);
}

async function chatBox(site: ShowdownSite, t: ChatTarget): Promise<Locator> {
  const { page } = site;
  const box = page.locator(t.boxSel).first();
  if (await box.count()) return box;
  const loginBtn = t.kind === 'room' ? page.locator(`${roomSelector(t.id)} .chat-log-add button[name=login], ${roomSelector(t.id)} .battle-log-add button[name=login]`) : null;
  if (loginBtn && (await loginBtn.count())) throw new SiteActionError('Guests cannot chat: choose a name first (login).');
  const add = await page
    .locator(t.kind === 'pm' ? `${t.logSel.replace(' .pm-log .inner', '')} .pm-log-add` : `${roomSelector(t.id)} .chat-log-add, ${roomSelector(t.id)} .battle-log-add`)
    .first()
    .innerText()
    .catch(() => '');
  throw new SiteActionError(`The chat box of ${t.id || 'this room'} is not available${add.trim() ? ` ("${add.trim().slice(0, 100)}")` : ''}.`);
}

interface LogRead {
  entries: Array<{ seq: number; lines: string[] }>;
  max: number;
  reset: boolean;
}

async function readLog(
  page: Page,
  t: ChatTarget,
  cursor: number,
  exclude?: string,
  opts: { excludeOthers?: boolean; tag?: 'untrusted' | 'html' } = {},
): Promise<LogRead> {
  await ensurePageHelpers(page);
  return page.evaluate(
    ({ sel, cursor, exclude, opts }) => {
      const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
      const inner = document.querySelector(sel);
      if (!inner) return { entries: [], max: cursor, reset: false };
      return h.logEntries(inner, cursor, { exclude, ...opts });
    },
    { sel: t.logSel, cursor, exclude, opts },
  );
}

/**
 * CSS selector for chat lines written by other users (`.chat.chatmessage-<userid>`), keeping the
 * server's lines (`chatmessage-` with an empty id) and your own (`chatmessage-<myid>`, which is
 * also how the server attributes some command replies such as /dt).
 */
export function otherUsersChatSelector(myUserid: string): string {
  const me = toID(myUserid);
  return `.chat[class*="chatmessage-"]:not(.chatmessage-)${me ? `:not(.chatmessage-${me})` : ''}`;
}

async function typeIntoChat(box: Locator, text: string): Promise<void> {
  await box.click({ timeout: 5000 });
  await box.fill('');
  if (text.includes('\n') || text.length > 300) await box.fill(text);
  else await box.pressSequentially(text, { delay: 0 });
  await box.press('Enter');
}

async function ownMessageCount(page: Page, t: ChatTarget, userid: string): Promise<number> {
  return page.evaluate(({ sel, cls }) => document.querySelectorAll(`${sel} .${cls}`).length, { sel: t.logSel, cls: `chatmessage-${userid}` });
}

/**
 * Type a message into a room's chat box and press Enter ("pm-<user>" sends a
 * private message, opening the PM window via Find a user if needed). Verifies the
 * message shows up in the log and surfaces errors the room shows.
 */
export async function sendChat(site: ShowdownSite, roomId: string, message: string): Promise<void> {
  const { page } = site;
  const text = String(message ?? '');
  if (!text.trim()) throw new SiteActionError('sendChat needs a non-empty message.');
  const me = await requireNamed(site, 'chat');
  const t = await resolveChatTarget(site, roomId, { openPm: true });
  await focusChatTarget(site, t);
  const box = await chatBox(site, t);
  const { max: cursor } = await readLog(page, t, Number.MAX_SAFE_INTEGER);
  const uid = toID(me);
  const mineBefore = await ownMessageCount(page, t, uid);
  await markPopups(page);
  await typeIntoChat(box, text);

  const isCommand = text.startsWith('/') && !text.startsWith('//') && !/^\/(me|mee|announce)\s/i.test(text);
  const deadline = Date.now() + (isCommand ? 1500 : 6000);
  for (;;) {
    const p = await newestPopup(site);
    if (p) {
      await closePopup(site, p);
      throw new SiteActionError(`Sending the message failed: ${popupMessage(p)}`);
    }
    const { entries } = await readLog(page, t, cursor);
    const errorLine = await page.evaluate(
      ({ sel, cursor }) => {
        const errs = (Array.from(document.querySelectorAll(`${sel} > *`)) as HTMLElement[]).filter(
          (e) => Number(e.getAttribute('data-shoggoth-line') ?? 0) > cursor && (e.matches('.message-error') || !!e.querySelector('.message-error')),
        );
        return errs.length ? errs[errs.length - 1]!.innerText.replace(/\s+/g, ' ').trim() : '';
      },
      { sel: t.logSel, cursor },
    );
    if (errorLine) throw new SiteActionError(`The message was not sent – ${t.id || 'the room'} says: ${errorLine}`);
    if ((await ownMessageCount(page, t, uid)) > mineBefore) return;
    if (isCommand && Date.now() > deadline) return;
    if (Date.now() > deadline) {
      const said = entries.flatMap((e) => e.lines).join(' / ');
      throw new SiteActionError(
        `Typed the message into ${t.id} but it did not appear in the chat within 6s.${said ? ` The room showed: ${said.slice(0, 300)}` : ''} Take a fresh observation.`,
      );
    }
    await sleep(POLL_MS);
  }
}

/**
 * Run a chat command (e.g. "/dt pikachu", "/weakness garchomp", "/rank") in a
 * room's chat box and return the new text it produced in that room's log (and any
 * popup it opened). This is how an LLM pulls data from the game server.
 */
export async function runCommand(site: ShowdownSite, roomId: string, command: string, opts: { timeoutMs?: number; quietMs?: number } = {}): Promise<string> {
  const { page } = site;
  const cmd = String(command ?? '').trim();
  if (!/^[/!]/.test(cmd)) {
    throw new SiteActionError(`"${command}" is not a command: commands start with "/" or "!" (e.g. "/dt pikachu"). Use sendChat to post a normal message.`);
  }
  const me = toID(await requireNamed(site, 'use chat commands'));
  const t = await resolveChatTarget(site, roomId);
  await focusChatTarget(site, t);
  const box = await chatBox(site, t);
  // Other users' chat (`chatmessage-<their id>`) is never command output: it is untrusted and, in
  // a busy room, would keep the log from ever going quiet. The server's replies are
  // `chatmessage-` (empty id), `chatmessage-<your id>`, notices, raw boxes and errors.
  const othersChat = otherUsersChatSelector(me);
  const exclude = t.isBattle ? `${othersChat}, .battle-history, .spacer` : othersChat;
  const outputOpts = { excludeOthers: true, tag: 'html' as const, me };
  const { max: cursor } = await readLog(page, t, Number.MAX_SAFE_INTEGER);
  const tabsBefore = new Set((await listRoomTabs(site)).map((r) => r.id));
  await markPopups(page);
  await typeIntoChat(box, cmd);

  const timeoutMs = opts.timeoutMs ?? 8000;
  const quietMs = opts.quietMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  let lastSig = '';
  let lastChange = Date.now();
  let lines: string[] = [];
  let popup: PopupInfo | undefined;
  let opened: string[] = [];
  for (;;) {
    // other users' lines never count as output – also the boxes the battle log shows without their
    // name (a player's broadcast "!code"); room HTML posted meanwhile is tagged
    const read = await readLog(page, t, cursor, exclude, outputOpts);
    lines = read.entries.flatMap((e) => e.lines);
    popup = await newestPopup(site);
    opened = (await listRoomTabs(site)).map((r) => r.id).filter((id) => !tabsBefore.has(id) && id !== 'rooms');
    const sig = `${lines.length}|${lines[lines.length - 1] ?? ''}|${popup?.text ?? ''}|${opened.join(',')}`;
    const now = Date.now();
    if (sig !== lastSig) {
      lastSig = sig;
      lastChange = now;
    }
    const got = lines.length > 0 || !!popup || opened.length > 0;
    if (got && now - lastChange >= quietMs) break;
    if (now > deadline) break;
    await sleep(150);
  }
  if (!lines.length && t.isBattle) {
    // e.g. "/forfeit" or "/timer on" answer with battle-log lines (still without others' chat)
    lines = (await readLog(page, t, cursor, othersChat, outputOpts)).entries.flatMap((e) => e.lines);
  }
  const parts = [...lines];
  if (popup) {
    parts.push(`[popup] ${popup.text}`);
    await closePopup(site, popup);
  }
  for (const id of opened) parts.push(`[opened room ${id} — readChat/observe it, or closeRoom("${id}")]`);
  const chatter = await page
    .evaluate(
      ({ sel, cursor }) =>
        Array.from(document.querySelectorAll(sel)).filter((e) => Number(e.getAttribute('data-shoggoth-line') ?? 0) > cursor).length,
      { sel: `${t.logSel} > ${othersChat}`, cursor },
    )
    .catch(() => 0);
  if (chatter && parts.length) parts.push(`(${chatter} chat message${chatter === 1 ? '' : 's'} from other users arrived meanwhile – not part of the output, not shown)`);
  if (!parts.length) {
    throw new SiteActionError(
      `"${cmd}" produced no visible output in ${t.id || 'the room'} within ${Math.round(timeoutMs / 1000)}s. The command may be unknown or silent; try "/help" or check the spelling.`,
    );
  }
  return parts.join('\n');
}

/**
 * Read a room's log/chat as plain text. Without `cursor`: the last `limit` entries.
 * With `cursor` (from a previous call): only newer entries. Reading does not change
 * which room is shown.
 */
export async function readChat(site: ShowdownSite, roomId: string, opts: { cursor?: number; limit?: number } = {}): Promise<{ lines: string[]; cursor: number }> {
  const t = await resolveChatTarget(site, roomId);
  const limit = Math.max(1, Math.min(opts.limit ?? 40, 500));
  const read = await readLog(site.page, t, opts.cursor ?? 0, undefined, { tag: 'untrusted' });
  let entries = read.entries;
  const lines: string[] = [];
  if (read.reset) lines.push('(the page was reloaded since your last read; showing the latest lines)');
  if (entries.length > limit) {
    const skipped = entries.length - limit;
    entries = entries.slice(-limit);
    if (opts.cursor !== undefined) lines.push(`(… ${skipped} earlier entries skipped)`);
  }
  for (const e of entries) lines.push(...e.lines);
  return { lines, cursor: read.max };
}

// ---------------------------------------------------------------------------
// Private messages (for harness code such as `serve`; the model uses chat / the page tools)
// ---------------------------------------------------------------------------

/** A private message the other user wrote, as their PM window shows it. */
export interface PrivateMessage {
  /** The sender's user id (the PM window's partner). */
  userid: string;
  /** The sender's name as shown (without the rank symbol). */
  name: string;
  /** The message as shown (the rendered text, not trimmed). Untrusted: written by another user. */
  text: string;
}

/** Attribute that marks PM log lines readPrivateMessages has already returned (or skipped). */
export const PM_READ_ATTR = 'data-shoggoth-pm-read';

/**
 * The private messages other users wrote since the last call, read from the client's PM windows the
 * way a human sees them (oldest first). Only plain messages written by the window's partner count –
 * `<div class="chat chatmessage-<partner id>"><strong>…<span class="username">NAME</span>:</strong>
 * <em>TEXT</em></div>`, a direct child of the window's log, attributed by the client from the server's
 * protocol (PageHelpers.chatAuthor), never by the text: your own lines, server and client lines, the
 * server's "/log" lines ("X wants to battle!"), "/me", "/raw" and "/uhtml" boxes and anything nested
 * inside a message are skipped. Every line looked at is marked (PM_READ_ATTR), so each is returned once.
 */
export async function readPrivateMessages(site: ShowdownSite): Promise<PrivateMessage[]> {
  await ensurePageHelpers(site.page);
  return site.page.evaluate((attr) => {
    const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
    const app = (window as unknown as { app?: { user?: { get(k: string): unknown } } }).app;
    const me = String(app?.user?.get('userid') ?? '');
    const out: Array<{ userid: string; name: string; text: string }> = [];
    for (const pm of Array.from(document.querySelectorAll('[id="room-"] .pmbox .pm-window[data-userid]'))) {
      const partner = pm.getAttribute('data-userid') ?? '';
      const inner = pm.querySelector(':scope > .pm-log > .inner');
      if (!partner || !inner) continue;
      for (const el of Array.from(inner.children)) {
        if (el.hasAttribute(attr)) continue;
        el.setAttribute(attr, '1');
        const a = h.chatAuthor(el);
        if (!a || a.mine || a.userid !== partner || (me && a.userid === me)) continue;
        const kids = Array.from(el.children);
        const strong = kids.find((k) => k.tagName === 'STRONG');
        const em = kids.find((k) => k.tagName === 'EM');
        // a plain message: the sender's name in <strong> (a "/me" line has a bullet there), the text in <em>
        if (!strong || !em || !strong.querySelector('.username')) continue;
        out.push({ userid: a.userid, name: a.name, text: em.textContent ?? '' });
      }
    }
    return out;
  }, PM_READ_ATTR);
}

/**
 * The user ids of the PM windows (hidden ones too) whose log, as one text with whitespace collapsed,
 * matches `pattern` – whatever kind of line shows it: "/me" lines, lines nested in others and links, which
 * readPrivateMessages skips or splits. Returns ids only, never text (for clearing a secret off the page).
 */
export async function pmWindowsMatching(site: ShowdownSite, pattern: RegExp): Promise<string[]> {
  return site.page.evaluate(
    ({ source, flags }) => {
      const re = new RegExp(source, flags);
      return Array.from(document.querySelectorAll('[id="room-"] .pmbox .pm-window[data-userid]'))
        .filter((pm) => re.test((pm.querySelector(':scope > .pm-log > .inner')?.textContent ?? '').replace(/\s+/g, ' ')))
        .map((pm) => pm.getAttribute('data-userid') ?? '')
        .filter(Boolean);
    },
    { source: pattern.source, flags: pattern.flags.replace(/[gy]/g, '') },
  );
}

/**
 * Clear the log of the PM window with `user` the way a human does: type the client's own "/clear" into
 * that window's box (the client empties the log itself and sends nothing to the server). Popups are
 * closed and the main menu is shown first (PM windows live there: they are hidden while a battle tab is
 * focused, and a popup's overlay would take the click). Nothing to do when there is no such window.
 */
export async function clearPrivateMessages(site: ShowdownSite, user: string): Promise<void> {
  const uid = toID(user);
  if (!uid) throw new SiteActionError('clearPrivateMessages needs a user.');
  await closePopups(site);
  await ensureHome(site);
  if (!(await pmWindow(site.page, uid).count())) return;
  // (a window its × hid keeps its log: it is shown again through the user's card)
  const t = await resolveChatTarget(site, `pm-${uid}`, { openPm: true });
  await focusChatTarget(site, t);
  const box = await chatBox(site, t);
  // the lines shown now must go (a line that arrives meanwhile, e.g. "X wants to battle!", may stay)
  const mark = 'data-shoggoth-clearing';
  await site.page.evaluate(({ sel, mark }) => {
    for (const el of Array.from(document.querySelector(sel)?.children ?? [])) el.setAttribute(mark, '1');
  }, { sel: t.logSel, mark });
  await typeIntoChat(box, '/clear');
  const deadline = Date.now() + 3000;
  for (;;) {
    const left = await site.page.evaluate(({ sel, mark }) => document.querySelector(sel)?.querySelectorAll(`:scope > [${mark}]`).length ?? 0, { sel: t.logSel, mark });
    if (!left) return;
    if (Date.now() > deadline) throw new SiteActionError(`Typed /clear into the PM window with ${uid}, but its log still shows ${left} of the line${left === 1 ? '' : 's'} it had.`);
    await sleep(POLL_MS);
  }
}

/**
 * Send a private message to `user` through their PM window (opened through "Find a user" if needed),
 * as a human types it. For fixed harness messages: the text may not be a command (start with "/" or "!").
 */
export async function sendPrivateMessage(site: ShowdownSite, user: string, text: string): Promise<void> {
  const msg = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!msg) throw new SiteActionError('sendPrivateMessage needs a message.');
  if (/^[/!]/.test(msg)) throw new SiteActionError('sendPrivateMessage sends messages, not commands.');
  await sendChat(site, `pm-${toID(user)}`, msg);
}

/** Click OK on every challenge its challenger cancelled ("X cancelled the challenge."). Returns how many. */
export async function dismissCancelledChallenges(site: ShowdownSite): Promise<number> {
  const cancelled = (await scrapeChallenges(site)).filter((c) => c.state === 'cancelled');
  if (!cancelled.length) return 0;
  await ensureHome(site);
  let n = 0;
  for (const c of cancelled) {
    const btn = pmWindow(site.page, toID(c.user)).locator('.challenge button[name=dismissChallenge]').first();
    if (!(await btn.count())) continue;
    await btn.click({ timeout: 3000 }).catch(() => {});
    n++;
  }
  return n;
}

/**
 * Showdown's own "Block Challenges" option, set the way a human does: Options (the gear in the top bar)
 * → "Block Challenges" → close the menu. While it is on, the server turns every challenge down itself
 * (the challenger sees "The user 'NAME' is not accepting challenges right now."). Waits until the
 * server confirmed the setting. Needs a name (the client only shows the option then).
 */
export async function setBlockChallenges(site: ShowdownSite, on: boolean, opts: { timeoutMs?: number } = {}): Promise<void> {
  const { page } = site;
  await requireNamed(site, 'block challenges');
  const confirmed = () =>
    page.evaluate(() => {
      const app = (window as unknown as { app?: { user?: { get(k: string): unknown } } }).app;
      const s = app?.user?.get('settings') as { blockChallenges?: unknown } | undefined;
      return !!s?.blockChallenges;
    });
  if ((await confirmed()) === on) return;
  await closePopups(site);
  const gear = page.locator('button[name=openOptions]').first();
  if (!(await gear.count())) throw new SiteActionError('The Options button (the gear in the top bar) is not on the page.');
  await gear.click({ timeout: 5000 });
  const box = page.locator(`${POPUP} input[name=blockchallenges]`).first();
  try {
    try {
      await box.waitFor({ state: 'visible', timeout: 5000 });
    } catch {
      throw new SiteActionError('The Options menu shows no "Block Challenges" box.');
    }
    if ((await box.isChecked()) !== on) await box.click({ timeout: 5000 });
    // the client sends /blockchallenges or /unblockchallenges; the server answers with the new settings
    const deadline = Date.now() + (opts.timeoutMs ?? 8000);
    while ((await confirmed()) !== on) {
      if (Date.now() > deadline) {
        throw new SiteActionError(`Clicked "Block Challenges", but the server did not confirm it: challenges are still ${on ? 'accepted' : 'blocked'}.`);
      }
      await sleep(POLL_MS);
    }
  } finally {
    await page.keyboard.press('Escape').catch(() => {});
    await page
      .locator(POPUP)
      .filter({ has: page.locator('input[name=blockchallenges]') })
      .first()
      .waitFor({ state: 'detached', timeout: 2000 })
      .catch(() => {});
  }
}

/** Wait (without clicking anything) until the client shows the given room. */
export async function waitForRoom(site: ShowdownSite, roomId: string, timeoutMs = 10_000): Promise<void> {
  const id = normalizeRoomId(roomId);
  const deadline = Date.now() + timeoutMs;
  while (!(await roomState(site.page, id)).exists) {
    if (Date.now() > deadline) throw new SiteActionError(`Room "${roomId}" did not open within ${Math.round(timeoutMs / 1000)}s.`);
    await settle(site.page, POLL_MS);
  }
}

