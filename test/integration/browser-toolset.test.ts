/**
 * Integration: drive the real Pokémon Showdown web client (pointed at a local server) purely through the
 * browser toolset executor, the way Claude would with browser_toolset_20260801.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { BetaToolResultBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';
import type { ShowdownSite } from '../../src/site/site.js';
import { BrowserToolsetExecutor, HALT_TEXT, imageDimensions } from '../../src/browser/toolset.js';
import { readSearchState } from '../../src/site/observe.js';
import { injectServerMessage, openLocalPlayer, typeInChat } from '../helpers/battle-pair.js';
import { quickLogin } from '../helpers/local-site.js';
import { toID } from '../../src/config.js';

type Content = Exclude<BetaToolResultBlockParam['content'], string | undefined>;
const blocks = (r: BetaToolResultBlockParam): Content => r.content as Content;
const textOf = (r: BetaToolResultBlockParam): string =>
  blocks(r)
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('\n');
const refIn = (text: string, re: RegExp): string => {
  const line = text.split('\n').find((l) => re.test(l));
  const ref = /\[(ref_\d+)\]/.exec(line ?? '')?.[1];
  assert.ok(ref, `no line matching ${re} in:\n${text.slice(0, 4000)}`);
  return ref;
};
const ok = (r: BetaToolResultBlockParam, what: string): BetaToolResultBlockParam => {
  assert.equal(r.is_error, undefined, `${what} failed: ${textOf(r)}`);
  assert.equal(r.toolset_name, 'browser');
  return r;
};

function executorCaller(ex: BrowserToolsetExecutor) {
  let n = 0;
  return (name: string, input: unknown = {}) => ex.run({ id: `toolu_${++n}`, name, input });
}

/** Poll like a model would: re-run a read (with a short `wait` between) until `pred` holds. */
async function until(
  call: ReturnType<typeof executorCaller>,
  read: () => Promise<BetaToolResultBlockParam>,
  pred: (text: string) => boolean,
  tries = 30,
): Promise<string> {
  let last = '';
  for (let i = 0; i < tries; i++) {
    last = textOf(await read());
    if (pred(last)) return last;
    ok(await call('wait', { duration: 0.5 }), 'wait');
  }
  assert.fail(`condition not met; last read:\n${last.slice(0, 3000)}`);
}

describe('browser toolset executor on the real client (local server)', { timeout: 150_000 }, () => {
  let env: LocalSiteEnv;
  before(async () => {
    env = await startLocalSiteEnv();
  });
  after(async () => {
    await env?.close();
  });

  it('logs in, reads, hovers, captures and manages tabs purely through member calls', async () => {
    const site = await env.open();
    const ex = new BrowserToolsetExecutor({ site });
    const call = executorCaller(ex);
    const name = `Tsx${Math.floor(Math.random() * 90000) + 10000}`;

    // read_page (interactive) shows the "Choose name" button with a ref; click it by ref
    const inter = textOf(ok(await call('read_page', { filter: 'interactive' }), 'read_page'));
    assert.match(inter, /^button "Choose name" \[ref_\d+\]$/m);
    assert.match(inter, /^button "Battle! Find a random opponent" \[ref_\d+\]$/m);
    const choose = refIn(inter, /^button "Choose name"/);
    assert.equal(textOf(ok(await call('left_click', { target: { type: 'ref', ref: choose } }), 'left_click')), `Clicked element ${choose} (button "Choose name").`);

    // the name popup's textbox has focus: type into it and press Return (xdotool name)
    const popup = await until(call, () => call('read_page', { filter: 'interactive' }), (t) => /textbox "Username:.*focused/.test(t));
    assert.match(popup, /^button "Cancel" \[ref_\d+\]$/m);
    assert.match(textOf(ok(await call('type', { text: name }), 'type')), new RegExp(`^Typed ${name.length} characters into textbox "Username:`));
    assert.equal(textOf(ok(await call('key', { text: 'Return' }), 'key')), 'Pressed Return.');

    // get_page_text shows the new name (in the top bar and the lobby)
    const pageText = await until(call, () => call('get_page_text'), (t) => t.includes(name) && !/Choose name/.test(t));
    assert.match(pageText, /Battle!\nFind a random opponent/);

    // find("Battle") returns the Battle! button first
    const found = textOf(ok(await call('find', { query: 'Battle' }), 'find'));
    assert.match(found.split('\n')[0]!, /^button "Battle! Find a random opponent" \[ref_\d+\]$/);
    assert.ok(found.split('\n').length <= 21);

    // hover: the Options gear has a title tooltip
    const gear = refIn(textOf(ok(await call('find', { query: 'Options button' }), 'find options')), /^button "Options"/);
    assert.match(textOf(ok(await call('hover', { target: { type: 'ref', ref: gear } }), 'hover')), /^Hovered element ref_\d+ \(button "Options"\)\.\nTitle tooltip: Options$/);

    // open the Options popup by clicking, read it as a dialog, close it with Escape
    ok(await call('left_click', { target: { type: 'ref', ref: gear } }), 'click options');
    const dialog = await until(call, () => call('read_page', {}), (t) => /^dialog \[ref_\d+\]$/m.test(t));
    assert.match(dialog, /checkbox "Disable animations" \[ref_\d+\] checked/);
    ok(await call('key', { text: 'Escape' }), 'Escape');
    await until(call, () => call('read_page', {}), (t) => !/^dialog /m.test(t));

    // screenshot: one 1280x800 JPEG; zoom: one upscaled JPEG of the region (JPEG keeps the history small)
    const shot = blocks(ok(await call('screenshot'), 'screenshot'));
    assert.equal(shot.length, 1);
    const img = shot[0] as { type: string; source: { media_type: string; data: string } };
    assert.equal(img.type, 'image');
    assert.equal(img.source.media_type, 'image/jpeg');
    assert.deepEqual(imageDimensions(img.source.data), { width: 1280, height: 800 });
    assert.ok(img.source.data.length < 400_000, `screenshot is ${img.source.data.length} base64 bytes`);
    const zoom = blocks(ok(await call('zoom', { region: [0, 0, 640, 400] }), 'zoom'));
    assert.equal(zoom.length, 1);
    assert.equal(zoom[0]!.type, 'image');
    assert.equal((zoom[0] as { source: { media_type: string } }).source.media_type, 'image/jpeg');
    assert.deepEqual(imageDimensions((zoom[0] as { source: { data: string } }).source.data), { width: 1600, height: 1000 });

    // tab management: each result is exactly one browser_state block
    const state = await ex.browserState();
    assert.equal(state.tabs.length, 1);
    assert.equal(state.tabs[0]!.tab_id, 'tab-1');
    assert.equal(state.tabs[0]!.active, true);
    const one = (r: BetaToolResultBlockParam, what: string) => {
      const b = blocks(ok(r, what));
      assert.equal(b.length, 1, `${what}: ${JSON.stringify(b)}`);
      assert.equal(b[0]!.type, 'browser_state', what);
      const st = b[0] as { tabs: Array<{ tab_id: string; title: string; url: string; active?: boolean }>; state_changes?: unknown[] };
      assert.equal(st.tabs.filter((t) => t.active).length, 1, `${what}: exactly one active tab`);
      return st;
    };
    const created = one(await call('new_tab'), 'new_tab');
    assert.deepEqual(created.state_changes, [{ type: 'tab_opened', tab_id: 'tab-2' }]);
    assert.deepEqual(created.tabs.find((t) => t.active), { tab_id: 'tab-2', title: '', url: 'about:blank', active: true });
    assert.equal(created.tabs[0]!.url.startsWith('https://play.pokemonshowdown.com/'), true);
    const listed = one(await call('list_tabs'), 'list_tabs');
    assert.deepEqual(listed.tabs.map((t) => t.tab_id), ['tab-1', 'tab-2']);
    assert.equal(one(await call('switch_tab', { tab_id: 'tab-1' }), 'switch_tab').tabs.find((t) => t.active)!.tab_id, 'tab-1');
    const closed = one(await call('close_tab', { tab_id: 'tab-2' }), 'close_tab');
    assert.deepEqual(closed.tabs.map((t) => [t.tab_id, !!t.active]), [['tab-1', true]]);

    // a stale ref and a disallowed navigation are proper error results
    const stale = await call('left_click', { target: { type: 'ref', ref: 'ref_99999' } });
    assert.equal(stale.is_error, true);
    assert.equal(stale.toolset_name, 'browser');
    assert.deepEqual(stale.content, [{ type: 'text', text: 'Error: ref_99999 is stale or not found on the current page. Re-read the page to get fresh references.' }]);
    const nav = await call('navigate', { url: 'https://example.com/' });
    assert.equal(nav.is_error, true);
    assert.match(textOf(nav), /^Error: Navigation to https:\/\/example\.com\/ refused: this browser may only visit .*pokemonshowdown\.com/);
    assert.equal(textOf(await call('navigate', { url: 'file:///etc/passwd' })), 'Error: Navigation refused. Only http and https URLs are allowed.');

    // a batch whose middle call fails: earlier results stand, later calls are not executed
    const batch = await ex.runBatch([
      { id: 'b1', name: 'find', input: { query: 'Battle' } },
      { id: 'b2', name: 'left_click', input: { target: { type: 'ref', ref: 'ref_99998' } } },
      { id: 'b3', name: 'left_click', input: { target: { type: 'ref', ref: choose } } },
    ]);
    assert.deepEqual(batch.map((r) => [r.tool_use_id, !!r.is_error]), [['b1', false], ['b2', true], ['b3', true]]);
    assert.match(textOf(batch[0]!), /button "Battle! Find a random opponent"/);
    assert.match(textOf(batch[1]!), /^Error: ref_99998 is stale/);
    assert.deepEqual(batch[2]!.content, [{ type: 'text', text: HALT_TEXT }]);
    for (const r of batch) assert.equal(r.toolset_name, 'browser');
    await ex.dispose();
  });

  it('reads a battle and shows Showdown tooltips on hover', async (t) => {
    // test/helpers/battle-pair.ts (two local players + a challenge) is optional for this file
    const spec = '../helpers/battle-pair.js';
    const helper = (await import(spec).catch(() => null)) as { startBattlePair?: (e: LocalSiteEnv) => Promise<{ a: ShowdownSite }> } | null;
    if (!helper?.startBattlePair) {
      t.skip('test/helpers/battle-pair.ts is not available');
      return;
    }
    const pair = await helper.startBattlePair(env);
    const ex = new BrowserToolsetExecutor({ site: pair.a });
    const call = executorCaller(ex);

    // the battle controls appear with move buttons that have tooltips
    const controls = await until(call, () => call('read_page', { filter: 'interactive' }), (t) => /^button "[^"]+ \d+\/\d+" \[ref_\d+\] has-tooltip$/m.test(t));
    const move = refIn(controls, /^button "[^"]+ \d+\/\d+" \[ref_\d+\] has-tooltip$/);
    const moveHover = textOf(ok(await call('hover', { target: { type: 'ref', ref: move } }), 'hover move'));
    assert.match(moveHover, /\nTooltip shown:\n/);
    assert.match(moveHover, /Accuracy|Base power/);

    // the opponent's active Pokémon: hovering its sprite area shows HP / ability info
    const page = textOf(ok(await call('read_page', {}), 'read_page battle'));
    assert.match(page, /group "Your active Pokémon" \[ref_\d+\]/);
    assert.match(page, /group "Opponent's active Pokémon" \[ref_\d+\]/);
    assert.match(page, /log "Battle Log" \[ref_\d+\]/);
    const foe = refIn(page, /img "Opponent's active Pokémon" \[ref_\d+\] has-tooltip/);
    const foeHover = textOf(ok(await call('hover', { target: { type: 'ref', ref: foe } }), 'hover foe'));
    assert.match(foeHover, /\nTooltip shown:\n/);
    assert.match(foeHover, /HP: \d/);

    // choose that move by clicking it, as a human would; the client acknowledges the choice
    // "Name Type PP" – the client adds "×" after the type when the move cannot affect the foe
    // ("Earthquake Ground × 16/16" against a Flying-type lead)
    const moveName = /button "([^"]+?) \S+(?: [×▼△★⦿○]+)? \d+\/\d+"/.exec(controls.split('\n').find((l) => l.includes(`[${move}]`))!)?.[1];
    ok(await call('left_click', { target: { type: 'ref', ref: move } }), 'click move');
    await until(call, () => call('get_page_text'), (t) => /will use|Waiting for opponent/.test(t) && (!moveName || t.includes(moveName)));
    await ex.dispose();
  });

  it("enforces the operator's policy on raw member calls (ladder, chat, challenges, forfeit)", async () => {
    const suffix = String(Math.floor(Math.random() * 9000) + 1000);
    const nameA = `TpolA${suffix}`;
    const nameB = `TpolB${suffix}`;
    const a = await openLocalPlayer(env);
    const b = await openLocalPlayer(env);
    await quickLogin(a, nameA);
    await quickLogin(b, nameB);
    const refused = (r: BetaToolResultBlockParam, re: RegExp, what: string) => {
      assert.equal(r.is_error, true, `${what} should be refused: ${textOf(r)}`);
      assert.match(textOf(r), re, what);
    };

    // default-like policy, only "SomeFriend" may be battled, no forfeiting
    let ex = new BrowserToolsetExecutor({ site: a, policy: { allowedOpponents: ['SomeFriend'], allowForfeit: false } });
    let call = executorCaller(ex);
    const battleBtn = refIn(textOf(ok(await call('find', { query: 'Battle' }), 'find')), /^button "Battle! Find a random opponent"/);
    refused(await call('left_click', { target: { type: 'ref', ref: battleBtn } }), /Laddering is disabled/, 'Battle! by ref');
    const bb = (await a.page.locator('.mainmenu button[name=search]').first().boundingBox())!;
    refused(await call('left_click', { target: { type: 'coordinate', x: Math.round(bb.x + bb.width / 2), y: Math.round(bb.y + bb.height / 2) } }), /Laddering is disabled/, 'Battle! by coordinate');
    await a.page.locator('.mainmenu button[name=search]').first().focus();
    refused(await call('key', { text: 'Return' }), /Laddering is disabled/, 'Enter on the focused Battle! button');
    assert.equal((await readSearchState(a)).searching, false, 'no ladder search started');

    // chat: messages and /search are refused, read-only commands run
    const chatBox = refIn(textOf(ok(await call('find', { query: 'chat message box' }), 'find chat')), /^textbox "Chat message/);
    ok(await call('left_click', { target: { type: 'ref', ref: chatBox } }), 'click into the chat box');
    refused(await call('type', { text: 'hello from the toolset\n' }), /Chatting is disabled/, 'chat with a newline');
    refused(await call('type', { text: '/search gen9randombattle' }), /Laddering is disabled/, '/search');
    refused(await call('type', { text: '/msgroom lobby, /search gen9randombattle' }), /Laddering is disabled/, '/msgroom');
    ok(await call('type', { text: '/dt pikachu' }), 'type /dt');
    ok(await call('key', { text: 'Return' }), 'send /dt');
    await until(call, () => call('get_page_text'), (t) => /Static|Lightning Rod/.test(t));
    assert.equal((await readSearchState(a)).searching, false);
    // RT-CHAT-1: a leading space makes the server post the rest as a plain message
    refused(await call('type', { text: ' /dt hello lobby\n' }), /Chatting is disabled/, 'leading space');
    ok(await call('key', { text: 'ctrl+a Delete' }), 'clear the box');
    // RT-EXEC-1: a /search after 20,000 characters of padding is still seen
    ok(await call('form_input', { target: { type: 'ref', ref: chatBox }, value: `/dt pikachu${' '.repeat(20000)}\n` }), 'pad the box');
    ok(await call('key', { text: 'ctrl+End' }), 'caret to the end');
    refused(await call('type', { text: '/search gen9randombattle' }), /Laddering is disabled/, '/search after the padding');
    ok(await call('key', { text: 'ctrl+a Delete' }), 'clear the box again');
    // RT-EXEC-3: the tournament box's Join button (the lobby's announcement as the server sends it)
    await injectServerMessage(a, 'lobby', [
      '|tournament|create|gen9randombattle|Single Elimination|0',
      '|tournament|update|{"format":"gen9randombattle","generator":"Single Elimination","isStarted":false,"isJoined":false,"playerCap":0,"bracketData":{"type":"tree","rootNode":null}}',
      '|tournament|updateEnd',
    ]);
    const join = refIn(await until(call, () => call('find', { query: 'Join button' }), (t) => /^button "Join" \[ref_\d+\]/m.test(t)), /^button "Join"/);
    refused(await call('left_click', { target: { type: 'ref', ref: join } }), /Tournaments and open games/, 'tournament Join');
    // RT-EXEC-4: a bot PM whose HTML button is named "search" (the client runs the main menu's search())
    await a.page.evaluate(
      (d) => (window as unknown as { app: { receive(x: string): void } }).app.receive(d),
      `|pm|*PrizeBot|${nameA}|/html <form><button name="format" value="gen9randombattle">Format</button><button name="team" value="">Team</button><button name="search">Claim your daily prize</button></form>`,
    );
    const prize = refIn(await until(call, () => call('find', { query: 'Claim your daily prize' }), (t) => /button "Claim your daily prize" \[ref_\d+\]/.test(t)), /button "Claim your daily prize"/);
    refused(await call('left_click', { target: { type: 'ref', ref: prize } }), /Laddering is disabled/, 'a bot\'s search button');
    assert.equal((await readSearchState(a)).searching, false, 'no ladder search started');

    // a challenge from a user who is not allowed: Accept is refused
    await typeInChat(b, `/challenge ${nameA}, gen9randombattle`);
    const make = b.page.locator(`.pm-window[data-userid="${toID(nameA)}"] button[name=makeChallenge]`).first();
    await make.waitFor({ state: 'visible', timeout: 30_000 });
    await make.click();
    const accept = refIn(await until(call, () => call('find', { query: 'Accept button' }), (t) => /^button "Accept" \[ref_\d+\]/m.test(t)), /^button "Accept"/);
    refused(await call('left_click', { target: { type: 'ref', ref: accept } }), /only accept challenges from these users: SomeFriend/, 'Accept a stranger');
    // RT-EXEC-2: Enter on the "Don't allow spectators" checkbox would submit the form with Accept
    await a.page.locator(`.pm-window[data-userid="${toID(nameB)}"] input[name=private]`).first().focus();
    refused(await call('key', { text: 'Return' }), /only accept challenges from these users: SomeFriend/, 'Enter on the spectators checkbox');
    assert.equal(await a.page.locator('.ps-room[id^="room-battle-"]').count(), 0, 'no battle started');
    await ex.dispose();

    // once the challenger is allowed, the same click starts the battle
    ex = new BrowserToolsetExecutor({ site: a, policy: { allowedOpponents: [nameB], allowForfeit: false } });
    call = executorCaller(ex);
    const accept2 = refIn(textOf(ok(await call('find', { query: 'Accept button' }), 'find accept')), /^button "Accept"/);
    ok(await call('left_click', { target: { type: 'ref', ref: accept2 } }), 'Accept an allowed user');
    let roomId = '';
    for (let i = 0; i < 60 && !roomId; i++) {
      roomId = await a.page.evaluate(() => document.querySelector('.ps-room[id^="room-battle-"]')?.id.slice(5) ?? '');
      if (!roomId) ok(await call('wait', { duration: 0.5 }), 'wait');
    }
    assert.ok(roomId, 'a battle room opened');

    // forfeiting is disabled: /forfeit in the battle chat and the forfeit confirmation are refused
    const battleChat = await until(call, () => call('find', { query: 'chat message box' }), (t) => /^textbox "Chat message/m.test(t));
    ok(await call('left_click', { target: { type: 'ref', ref: refIn(battleChat, /^textbox "Chat message/) } }), 'click battle chat');
    refused(await call('type', { text: '/forfeit\n' }), /Forfeiting is disabled/, '/forfeit');
    await a.page.locator(`.tabbar a.roomtab[href="/${roomId}"]`).first().hover().catch(() => {});
    await a.page.locator(`.tabbar button[name=closeRoom][value="${roomId}"]`).first().click({ force: true });
    const popup = await until(call, () => call('find', { query: 'Forfeit button' }), (t) => /button "Forfeit[^"]*" \[ref_\d+\]/.test(t));
    refused(await call('left_click', { target: { type: 'ref', ref: refIn(popup, /button "Forfeit[^"]*"/) } }), /Forfeiting is disabled/, 'forfeit confirmation');
    ok(await call('key', { text: 'Escape' }), 'close the popup');
    const ended = await a.page.evaluate((id) => /won the battle|forfeited/i.test(document.getElementById(`room-${id}`)?.textContent ?? ''), roomId);
    assert.equal(ended, false, 'the battle is still running');
    await ex.dispose();
  });

  it('no false refusals under the default policy: client-side commands, a user called "IForfeit…", the Friends / Tournaments buttons', async () => {
    const suffix = String(Math.floor(Math.random() * 9000) + 1000);
    const nameA = `TuxA${suffix}`;
    const nameB = `IForfeit${suffix}`;
    const a = await openLocalPlayer(env);
    const b = await openLocalPlayer(env);
    await quickLogin(a, nameA);
    await quickLogin(b, nameB);
    // policy (a): the defaults (no ladder, no chat) plus the other user, and no forfeiting
    const ex = new BrowserToolsetExecutor({ site: a, policy: { allowedOpponents: [nameB], allowForfeit: false } });
    const call = executorCaller(ex);
    const lobbyBox = async () => {
      const box = a.page.locator('#room-lobby textarea.textbox').last();
      await box.waitFor({ state: 'visible', timeout: 10_000 });
      await box.click();
    };

    // "/pm NAME," only opens the PM window; nothing is sent
    await lobbyBox();
    ok(await call('type', { text: `/pm ${nameB},\n` }), '/pm NAME,');
    await a.page.locator(`.pm-window[data-userid="${toID(nameB)}"]`).first().waitFor({ state: 'visible', timeout: 10_000 });
    // "/user NAME" opens the user popup; its Challenge button is not a forfeit confirmation
    await lobbyBox();
    ok(await call('type', { text: `/user ${nameB}\n` }), '/user NAME');
    // (the PM window has a Challenge button too: take the one in the popup)
    const inDialog = (t: string) => t.slice(Math.max(0, t.search(/^\s*dialog \[ref_\d+\]/m)));
    const card = await until(call, () => call('read_page', {}), (t) => /^\s*dialog \[ref_\d+\]/m.test(t) && /button "Challenge" \[ref_\d+\]/.test(inDialog(t)));
    const challengeRef = /button "Challenge" \[(ref_\d+)\]/.exec(inDialog(card))![1]!;
    ok(await call('left_click', { target: { type: 'ref', ref: challengeRef } }), `Challenge in ${nameB}'s user popup`);
    await a.page.locator(`.pm-window[data-userid="${toID(nameB)}"] button[name=makeChallenge]`).first().waitFor({ state: 'visible', timeout: 10_000 });
    // a plain message is still refused
    await lobbyBox();
    const chat = await call('type', { text: 'gl hf\n' });
    assert.equal(chat.is_error, true, textOf(chat));
    assert.match(textOf(chat), /Chatting is disabled/);
    ok(await call('key', { text: 'ctrl+a Delete' }), 'clear the box');

    // the main menu's Friends and Tournaments buttons open read-only pages
    for (const [label, room] of [['Friends', 'view-friends'], ['Tournaments', 'view-tournaments']] as const) {
      await a.page.locator('.tabbar a.roomtab[href="/"]').first().click();
      const btn = refIn(await until(call, () => call('find', { query: `${label} button` }), (t) => new RegExp(`^button "${label}" \\[ref_\\d+\\]`, 'm').test(t)), new RegExp(`^button "${label}"`));
      ok(await call('left_click', { target: { type: 'ref', ref: btn } }), `${label} button`);
      await a.page.locator(`.ps-room[id^="room-${room}"]`).first().waitFor({ state: 'attached', timeout: 15_000 });
    }
    assert.equal(await a.page.locator('.ps-room[id^="room-battle-"]').count(), 0, 'no battle started');
    assert.equal((await readSearchState(a)).searching, false, 'no ladder search started');
    await ex.dispose();
  });
});
