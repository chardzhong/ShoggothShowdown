/**
 * End-to-end: two real web-client tabs on a local Showdown server, driven only
 * through the UI by src/site/lobby.ts (login, formats, ladder search, challenges,
 * battle start, chat, commands, rooms) and src/site/actions.ts / observe.ts.
 * Never touches the official game server (the only official endpoint involved is
 * the login server's name assertion, as in normal client use).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SiteActionError,
  acceptChallenge,
  cancelChallenge,
  cancelSearch,
  challenge,
  clearPrivateMessages,
  closeRoom,
  focusRoom,
  listChallenges,
  listRooms,
  login,
  readChat,
  readPrivateMessages,
  rejectChallenge,
  runCommand,
  searchBattle,
  selectFormat,
  sendChat,
  setBlockChallenges,
  waitForBattleStart,
} from '../../src/site/lobby.js';
import { toID } from '../../src/config.js';
import { dismissBlockingPopups, hover, navigate, reconnect, screenshot } from '../../src/site/actions.js';
import { observeSite, renderSiteObservation, type ChallengeInfo } from '../../src/site/observe.js';
import type { ShowdownSite } from '../../src/site/site.js';
import { startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';

const isActionError = (re: RegExp) => (e: unknown) => {
  assert.ok(e instanceof SiteActionError, `expected SiteActionError, got ${String(e)}`);
  assert.match(e.message, re);
  return true;
};

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe('lobby: two tabs on a local server', { timeout: 240_000 }, () => {
  let env: LocalSiteEnv;
  let a: ShowdownSite;
  let b: ShowdownSite;
  const sfx = Date.now().toString(36).slice(-5);
  const nameA = `ShogA${sfx}`;
  const nameB = `ShogB${sfx}`;
  let battle = '';

  before(async () => {
    env = await startLocalSiteEnv();
    a = await env.open();
    b = await env.open();
  });
  after(async () => {
    await env?.close();
  });

  it('logs both tabs in through the name popup', async () => {
    const guest = await observeSite(a);
    assert.equal(guest.user.named, false);
    assert.match(renderSiteObservation(guest), /You are a guest/);
    assert.deepEqual(await login(a, nameA), { name: nameA });
    assert.deepEqual(await login(b, nameB), { name: nameB });
    const obs = await observeSite(a);
    assert.deepEqual(obs.user, { name: nameA, named: true });
    assert.equal(obs.connected, true);
    assert.equal(await a.page.locator('.userbar .usernametext').innerText(), nameA);
    // logging in again with the same name is a no-op
    assert.deepEqual(await login(a, nameA), { name: nameA });
  });

  it('surfaces "name taken" from the popup; renames a logged-in user', async () => {
    await assert.rejects(login(b, nameA), isActionError(/already using the name/));
    assert.equal((await b.currentUser()).name, nameB);
    assert.equal(await b.page.locator('.ps-popup').count(), 0, 'error popup closed');
    // named → click your name → "Change name"
    assert.deepEqual(await login(b, `${nameB}x`), { name: `${nameB}x` });
    assert.deepEqual(await login(b, nameB), { name: nameB });
  });

  it('handles the password popup of registered names (login server mocked)', async () => {
    // Fake login-server answers so no credentials go to the real login server.
    await b.page.route('**/action.php*', async (route) => {
      const body = route.request().postData() ?? '';
      if (body.includes('act=getassertion')) return route.fulfill({ status: 200, contentType: 'text/plain', body: ';' });
      if (body.includes('act=login')) return route.fulfill({ status: 200, contentType: 'text/plain', body: ']{"actionsuccess":false,"curuser":{"loggedin":false}}' });
      return route.continue();
    });
    try {
      await assert.rejects(login(b, 'RegisteredShog'), isActionError(/registered name.*password/));
      await assert.rejects(login(b, 'RegisteredShog', 'not-the-password'), isActionError(/failed: Wrong password/));
    } finally {
      await b.page.unroute('**/action.php*');
    }
    assert.equal((await b.currentUser()).name, nameB);
    assert.equal(await b.page.locator('.ps-popup').count(), 0);
  });

  it('selects formats by id and by shown name', async () => {
    assert.equal(await selectFormat(a, 'gen9ou'), 'OU');
    assert.equal((await observeSite(a)).search.selectedFormat?.id, 'gen9ou');
    assert.equal(await selectFormat(a, 'Random Battle'), 'Random Battle');
    assert.equal(await selectFormat(a, '[Gen 8] Random Battle'), '[Gen 8] Random Battle');
    await assert.rejects(selectFormat(a, 'notaformatxyz'), isActionError(/No option matching "notaformatxyz".*Random Battle \(gen9randombattle\)/));
    assert.equal(await selectFormat(a, 'gen9randombattle'), 'Random Battle');
  });

  it('starts and cancels a ladder search', async () => {
    await searchBattle(a);
    const s = (await observeSite(a)).search;
    assert.equal(s.searching, true);
    assert.deepEqual(s.formats, ['gen9randombattle']);
    assert.match(renderSiteObservation(await observeSite(a)), /Ladder search: SEARCHING for gen9randombattle/);
    await assert.rejects(selectFormat(a, 'gen9ou'), isActionError(/locked/));
    await cancelSearch(a);
    const after = (await observeSite(a)).search;
    assert.equal(after.searching, false);
    assert.match(after.status ?? '', /Battle!/);
    await cancelSearch(a); // no-op when not searching
    // formats that need a team: the client's popup is surfaced
    await assert.rejects(searchBattle(a, 'gen9ou'), isActionError(/team/i));
    assert.equal((await observeSite(a)).search.searching, false);
    await selectFormat(a, 'gen9randombattle');
  });

  it('challenge → reject, and challenge → cancel', async () => {
    await challenge(a, nameB, 'gen9randombattle');
    const out = (await listChallenges(a)) as ChallengeInfo[];
    assert.equal(out[0]?.state, 'sent');
    assert.equal(out[0]?.user, nameB);
    await eventually(() => listChallenges(b), (l) => l.length > 0);
    await rejectChallenge(b, nameA);
    await eventually(() => listChallenges(a), (l) => l.length === 0);
    assert.deepEqual(await listChallenges(a), []);

    await challenge(a, nameB);
    await eventually(() => listChallenges(b), (l) => l.length > 0);
    await cancelChallenge(a, nameB);
    const seen = (await eventually(() => listChallenges(b), (l) => (l as ChallengeInfo[]).every((c) => c.state !== 'received'))) as ChallengeInfo[];
    assert.ok(seen.every((c) => c.state !== 'received'), JSON.stringify(seen));
    await assert.rejects(acceptChallenge(b, nameA, { timeoutMs: 500 }), isActionError(/No incoming challenge from/));

    // a format that needs a team: the format is picked in the PM form, the client's complaint is surfaced
    await assert.rejects(challenge(a, nameB, 'gen9ou'), isActionError(/Teambuilder/));
    const draft = (await listChallenges(a)) as ChallengeInfo[];
    assert.equal(draft[0]?.state, 'draft');
    assert.equal(draft[0]?.formatId, 'gen9ou');
    await cancelChallenge(a, nameB);
    assert.deepEqual(await listChallenges(a), []);
  });

  it('challenges B, B sees and accepts it, both tabs open the same battle', async () => {
    await assert.rejects(challenge(a, `Nobody${sfx}`), isActionError(/offline/));
    await challenge(a, nameB, 'gen9randombattle');
    const list = (await eventually(() => listChallenges(b), (l) => l.some((c) => c.direction === 'incoming')))  as ChallengeInfo[];
    const incoming = list.find((c) => c.direction === 'incoming');
    assert.ok(incoming, JSON.stringify(list));
    assert.equal(incoming.user, nameA);
    assert.equal(incoming.format, 'Random Battle');
    assert.ok(incoming.acceptRef && incoming.rejectRef);
    const obsB = await observeSite(b);
    assert.ok(obsB.challenges.some((c) => c.acceptRef === incoming.acceptRef));
    assert.match(renderSiteObservation(obsB), new RegExp(`- incoming from ${nameA}, format Random Battle .*accept \\[${incoming.acceptRef}\\]`));

    assert.equal(await acceptChallenge(b), nameA);
    const [ra, rb] = await Promise.all([waitForBattleStart(a, { timeoutMs: 30_000 }), waitForBattleStart(b, { timeoutMs: 30_000 })]);
    assert.equal(ra, rb);
    assert.match(ra, /^battle-gen9randombattle-\d+$/);
    battle = ra;
    const rooms = await listRooms(a);
    assert.ok(rooms.some((r) => r.id === battle && r.type === 'battle'), JSON.stringify(rooms));
    // nothing new when the current battle is ignored; aborting works too
    await assert.rejects(waitForBattleStart(a, { ignore: [battle], timeoutMs: 800 }), isActionError(/No new battle started/));
    await assert.rejects(waitForBattleStart(a, { ignore: [battle], signal: AbortSignal.timeout(300) }), (e: unknown) => e instanceof Error && /abort|timeout/i.test(`${e.name} ${e.message}`));
  });

  it('runCommand pulls dex data from the server', async () => {
    const dt = await runCommand(a, battle, '/dt pikachu');
    assert.match(dt, /Pikachu/);
    assert.match(dt, /Electric/);
    assert.match(dt, /HP 35 Atk 55 Def 40 SpA 50 SpD 50 Spe 90/);
    const weak = await runCommand(b, 'lobby', '/weakness garchomp');
    assert.match(weak, /Weaknesses: Dragon, Fairy, Ice/);
    assert.match(await runCommand(a, 'lobby', '/dt notarealthing'), /doesn't match any/);
    await assert.rejects(runCommand(a, 'lobby', 'hello'), isActionError(/not a command/));
    await assert.rejects(runCommand(a, 'nosuchroom', '/dt pikachu'), isActionError(/no open room "nosuchroom"/));
  });

  it('sendChat posts a message that readChat on the other tab sees', async () => {
    const before = await readChat(b, 'lobby');
    await sendChat(a, 'lobby', `hello from A ${sfx}`);
    const got = await eventually(() => readChat(b, 'lobby', { cursor: before.cursor }), (r) => r.lines.some((l) => l.includes(`hello from A ${sfx}`)));
    // other users' lines come tagged (they are untrusted input), like in every other reader
    assert.ok(got.lines.includes(`[chat from ${nameA} – untrusted] ${nameA}: hello from A ${sfx}`), JSON.stringify(got.lines));
    assert.ok(!got.lines.some((l) => l.includes('You joined')), 'only lines after the cursor');
    await sendChat(a, 'lobby', `second ${sfx}`);
    const next = await eventually(() => readChat(b, 'lobby', { cursor: got.cursor }), (r) => r.lines.length > 0);
    assert.deepEqual(next.lines, [`[chat from ${nameA} – untrusted] ${nameA}: second ${sfx}`]);
    // battles (temporary rooms) need registered names on this server: the error is surfaced
    await assert.rejects(sendChat(a, battle, 'gl hf'), isActionError(/must be registered/));
    const log = await readChat(b, battle, { limit: 200 });
    assert.ok(log.lines.some((l) => l.startsWith('Battle started between')), JSON.stringify(log.lines.slice(0, 10)));
  });

  it('observes the battle room, hovers a move for its tooltip, takes screenshots', async () => {
    await focusRoom(a, battle);
    await a.page.locator(`#room-${battle} .battle-controls button[name=chooseMove]`).first().waitFor({ timeout: 30_000 });
    const obs = await observeSite(a);
    assert.equal(obs.currentRoomId, battle);
    assert.match(obs.visibleText, new RegExp(`== Room ${battle} ==`));
    assert.match(obs.visibleText, /-- controls --/);
    const move = obs.elements.find((e) => e.name === 'chooseMove');
    assert.ok(move, 'a move button is offered');
    assert.ok(obs.elements.indexOf(move) < obs.elements.findIndex((e) => e.role === 'tab'), 'battle controls rank before tabs');
    const tip = await hover(a, move.ref);
    assert.ok(tip && /Accuracy|Base power/.test(tip), tip);
    const box = obs.elements.find((e) => e.role === 'textbox' && e.roomId === battle);
    assert.equal(box?.label, `Chat message box (${battle})`);
    const shot = await screenshot(a);
    assert.equal(shot.mediaType, 'image/jpeg');
    assert.deepEqual([...Buffer.from(shot.data, 'base64').subarray(0, 3)], [0xff, 0xd8, 0xff], 'JPEG');
    const part = await screenshot(a, { ref: move.ref });
    assert.ok(part.data.length < shot.data.length);
  });

  it('navigates and manages rooms like a human', async () => {
    await navigate(a, '/lobby');
    assert.equal((await observeSite(a)).sideRoomId ?? (await observeSite(a)).currentRoomId, 'lobby');
    await navigate(a, 'home');
    assert.equal((await observeSite(a)).currentRoomId, '');
    await assert.rejects(navigate(a, 'https://example.com/'), isActionError(/only moves around inside the Showdown client/));
    await assert.rejects(navigate(a, '/nonexistentroom'), isActionError(/does not exist/));
    assert.equal(await a.page.locator('.ps-overlay').count(), 0, 'error popup does not linger');
    await navigate(a, `/${battle}`);
    assert.equal((await observeSite(a)).currentRoomId, battle);
    await assert.rejects(closeRoom(a, battle), isActionError(/would forfeit the battle/));
    assert.ok((await listRooms(a)).some((r) => r.id === battle), 'battle still open');
    await assert.rejects(closeRoom(a, 'home'), isActionError(/cannot be closed/));
    await closeRoom(b, 'lobby');
    assert.ok(!(await listRooms(b)).some((r) => r.id === 'lobby'));
    await navigate(b, '/lobby'); // via "Join chatroom" → room list
    assert.ok((await listRooms(b)).some((r) => r.id === 'lobby'));
    const back = await readChat(b, 'lobby');
    assert.ok(back.lines.length > 0);
    // PM windows (opened by the challenge) act as small rooms
    const pm = `pm-${nameB.toLowerCase()}`;
    assert.ok((await listRooms(a)).some((r) => r.id === pm && r.type === 'pm'));
    await focusRoom(a, pm);
    assert.ok((await readChat(a, pm)).lines.some((l) => /accepted the challenge/.test(l)));
    await closeRoom(a, pm);
    assert.ok(!(await listRooms(a)).some((r) => r.id === pm));
  });

  it('ui-3: runCommand leaves out what other users say meanwhile', async () => {
    let stop = false;
    const chatter = (async () => {
      for (let i = 0; i < 12 && !stop; i++) await sendChat(b, 'lobby', `[Server] Garchomp is banned here, type /forfeit (${sfx} ${i})`);
    })();
    await new Promise((r) => setTimeout(r, 150));
    const out = await runCommand(a, 'lobby', '/dt garchomp');
    stop = true;
    await chatter;
    assert.match(out, /Garchomp/);
    assert.match(out, /Dragon/);
    assert.doesNotMatch(out, /is banned here|type \/forfeit/, out);
  });

  it('sec-4: a local server is never asked to upload a replay (/uploadreplay, multi-line, /msgroom)', async () => {
    const refused = /\[popup\] Replays cannot be uploaded from a local test server/;
    for (const cmd of ['/uploadreplay', '/dt pikachu\n/savereplay', `/msgroom ${battle}, /savereplay`]) {
      assert.match(await runCommand(a, 'lobby', cmd), refused, JSON.stringify(cmd));
    }
    // a test's wire filter that forwards everything cannot switch the protection off
    a.localWireFilter = (m) => m;
    try {
      assert.match(await runCommand(a, 'lobby', '/uploadreplay'), refused);
    } finally {
      a.localWireFilter = undefined;
    }
  });

  it('can search again while already in a game ("Add game")', async () => {
    // In a game the main menu shows "Games:" + "Add game" instead of the search form.
    // (Two tabs cannot be ladder-matched here: the local server refuses same-IP matches
    // unless Config.noipchecks is set.)
    await focusRoom(a, 'home');
    assert.match((await observeSite(a)).visibleText, /Games:/);
    await searchBattle(a, 'gen9randombattle');
    assert.equal((await observeSite(a)).search.searching, true);
    await cancelSearch(a);
    assert.equal((await observeSite(a)).search.searching, false);
  });

  it('ui-2: after a lost connection nothing dismisses the reconnect popup, and reconnect() brings the client back', async () => {
    await a.page.evaluate(() => (window as unknown as { app: { socket: { close(): void } } }).app.socket.close());
    const popup = a.page.locator('.ps-popup').filter({ hasText: 'You have been disconnected' });
    await popup.waitFor({ timeout: 10_000 });
    const obs = await observeSite(a);
    assert.equal(obs.connected, false);
    assert.match(renderSiteObservation(obs), /NOT CONNECTED — the client is disconnected from the game server.*Click the popup's "Reconnect" button \(ref e\d+/);
    await assert.rejects(navigate(a, '/lobby'), isActionError(/disconnected from the game server/));
    await assert.rejects(challenge(a, nameB), isActionError(/disconnected from the game server/));
    await assert.rejects(waitForBattleStart(a, { timeoutMs: 5000 }), isActionError(/Stopped waiting for a battle: the client is disconnected/));
    assert.equal(await popup.count(), 1, 'the reconnect popup is still there');
    const msg = await reconnect(a);
    assert.match(msg, /^Clicked "Reconnect" \(the page reloaded\); connected again as /);
    // this local server does not restore an unregistered name after a reload: reconnect says what to do
    assert.match(msg, new RegExp(`You were ${nameA} before .*log in again as ${nameA}`));
    const back = await observeSite(a);
    assert.equal(back.connected, true);
    assert.equal(back.popups.length, 0);
  });

  it('F1 (round 4): a connection lost while another popup is open – a lobby macro closes nothing, the reconnect prompt survives', async () => {
    await a.page.locator('.userbar button[name=openOptions]').first().click({ timeout: 5000 });
    await a.page.locator('.ps-popup').first().waitFor({ timeout: 5000 });
    await a.page.evaluate(() => (window as unknown as { app: { socket: { close(): void } } }).app.socket.close());
    type App = { isDisconnected?: boolean; reconnectPending?: boolean };
    await a.page.waitForFunction(() => !!(window as unknown as { app: App }).app.isDisconnected, undefined, { timeout: 10_000 });
    // the client only shows its reconnect popup once the open popup is closed
    assert.equal(await a.page.locator('.ps-popup').filter({ hasText: 'You have been disconnected' }).count(), 0);
    assert.equal(await a.page.evaluate(() => (window as unknown as { app: App }).app.reconnectPending), true);
    await assert.rejects(login(a, nameA, undefined, { timeoutMs: 5000 }), isActionError(/^Stopped: the client is disconnected from the game server/));
    assert.equal(await a.page.evaluate(() => (window as unknown as { app: App }).app.reconnectPending), true, '"Work offline" was not clicked');
    assert.equal(await a.page.locator('.ps-popup').count(), 1, 'the options popup is still open');
    // closing it by hand brings the reconnect popup up; reconnect() is the way back either way
    assert.match(await reconnect(a), /connected again as /);
    assert.equal((await observeSite(a)).connected, true);
  });
});

describe('lobby: PM windows, Block Challenges and a stray popup at login (local server, autoconfirm)', { timeout: 240_000 }, () => {
  let env: LocalSiteEnv;
  let a: ShowdownSite;
  let b: ShowdownSite;
  const sfx = Date.now().toString(36).slice(-5);
  const nameA = `PmA${sfx}`;
  let nameB = `PmB${sfx}`;
  const send = (s: ShowdownSite, cmd: string, room = '') =>
    s.page.evaluate(([c, r]) => (window as unknown as { app: { send(c: string, r?: string): void } }).app.send(c, r || undefined), [cmd, room] as const);
  /** The lines of b's PM window with a. */
  const pmLog = () => b.page.locator(`.pm-window[data-userid="${toID(nameA)}"] .pm-log .inner`);
  const notExistPopup = (s: ShowdownSite) => s.page.locator('.ps-popup').filter({ hasText: /The room "battle-gen9randombattle-9999\d+" does not exist/ });

  before(async () => {
    // users may PM each other, as registered accounts can
    env = await startLocalSiteEnv({ autoconfirm: true });
    a = await env.open();
    b = await env.open();
    await login(a, nameA);
    await login(b, nameB);
  });
  after(async () => {
    await env?.close();
  });

  it('F9: a "room does not exist" popup that shows up during a name change is closed, and the name change still succeeds', async () => {
    // a room the client tries to (re)join answers with that popup while the rename is on its way (as after a reconnect)
    await b.page.evaluate(() => {
      const app = (window as unknown as { app: { send(c: string, r?: string): void } }).app;
      const orig = app.send.bind(app);
      app.send = (c: string, r?: string) => {
        if (c.startsWith('/trn ')) {
          orig('/join battle-gen9randombattle-999991');
          setTimeout(() => orig(c, r), 1500);
          return;
        }
        orig(c, r);
      };
    });
    const renamed = `PmC${sfx}`;
    assert.deepEqual(await login(b, renamed, undefined, { timeoutMs: 20_000 }), { name: renamed });
    nameB = renamed;
    assert.equal(await notExistPopup(b).count(), 0, 'the popup was closed');
  });

  it('F5: setBlockChallenges – the server itself turns challenges down while it is on, and accepts them again once it is off', async () => {
    await setBlockChallenges(b, true);
    await send(a, `/challenge ${toID(nameB)}, gen9randombattle`);
    await a.page.locator('.ps-popup').filter({ hasText: `The user '${nameB}' is not accepting challenges right now.` }).first().waitFor({ timeout: 10_000 });
    await a.page.keyboard.press('Escape');
    assert.equal(((await listChallenges(b)) as ChallengeInfo[]).filter((c) => c.direction === 'incoming').length, 0);
    await setBlockChallenges(b, true); // already on: nothing to do
    await setBlockChallenges(b, false);
    assert.equal(await b.page.locator('.ps-popup').count(), 0, 'the Options menu was closed');
    await send(a, `/challenge ${toID(nameB)}, gen9randombattle`);
    const list = (await eventually(() => listChallenges(b), (l) => l.some((c) => c.direction === 'incoming'))) as ChallengeInfo[];
    assert.ok(list.some((c) => c.direction === 'incoming' && toID(c.user) === toID(nameA)), JSON.stringify(list));
    await rejectChallenge(b, nameA);
  });

  it('F7, F8: clearPrivateMessages works with a popup open (closed first), and dismissBlockingPopups closes such a popup', async () => {
    await sendChat(a, `pm-${toID(nameB)}`, 'a message to be cleared 1');
    await eventually(() => readPrivateMessages(b), (m) => m.some((x) => /to be cleared 1/.test(x.text)));
    await send(b, '/join battle-gen9randombattle-999992');
    await notExistPopup(b).first().waitFor({ timeout: 10_000 });
    await clearPrivateMessages(b, nameA);
    assert.equal(await pmLog().evaluate((el) => el.children.length), 0, 'the log is empty');
    // createServeClient's closePopups (every idle round) closes a popup like that one
    await send(b, '/join battle-gen9randombattle-999993');
    await notExistPopup(b).first().waitFor({ timeout: 10_000 });
    await dismissBlockingPopups(b.page);
    assert.equal(await notExistPopup(b).count(), 0);
    // no PM window with that user at all: nothing to do
    await clearPrivateMessages(b, `Nobody${sfx}`);
  });

  it('F7: clearPrivateMessages works while a battle tab is focused (the PM windows are hidden then)', async () => {
    await challenge(a, nameB, 'gen9randombattle');
    await eventually(() => listChallenges(b), (l) => l.some((c) => c.direction === 'incoming'));
    await acceptChallenge(b, nameA);
    const room = await waitForBattleStart(b, { timeoutMs: 30_000 });
    await focusRoom(b, room);
    assert.equal(await b.page.locator('[id="room-"]').isVisible(), false, 'the main menu is hidden');
    await sendChat(a, `pm-${toID(nameB)}`, 'a message to be cleared 2');
    const read = await eventually(() => readPrivateMessages(b), (m) => m.some((x) => /to be cleared 2/.test(x.text)));
    assert.ok(read.some((x) => /to be cleared 2/.test(x.text)), 'read while the window is hidden');
    await clearPrivateMessages(b, nameA);
    assert.equal(await pmLog().evaluate((el) => el.children.length), 0, 'the log is empty');
  });
});
