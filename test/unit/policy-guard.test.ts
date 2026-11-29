/**
 * src/llm/policy-guard.ts: the chat-text allow-list (sec-3), the element checks (clickRefusal,
 * keyRefusal, typeRefusal, formInputRefusal) and guardProbe on a real Chromium page.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, Page } from 'playwright';
import {
  CHAT_DISABLED,
  FORFEIT_DISABLED,
  LADDER_DISABLED,
  LOCAL_REPLAY_REFUSED,
  MATCHMAKING_DISABLED,
  PASSWORD_REFUSED,
  activationKey,
  chatTextRefusal,
  clickRefusal,
  formInputRefusal,
  keyRefusal,
  parseCommand,
  probeGuard,
  probePage,
  typeRefusal,
  valueAfterTyping,
  type ElementContext,
} from '../../src/llm/policy-guard.js';
import { DEFAULT_POLICY, type ToolPolicy } from '../../src/llm/tool-types.js';
import { installEvalShim, launchBrowser } from '../../src/site/site.js';

const strict: ToolPolicy = { allowChat: false, allowLadder: false, allowForfeit: false, allowedOpponents: ['Friend'] };
const chatty: ToolPolicy = { ...strict, allowChat: true };

describe('chatTextRefusal: deny by default, wrappers unwrapped', () => {
  it('refuses the bypasses from the review (sec-3)', () => {
    const cases: Array<[string, string | RegExp]> = [
      ['/msgroom lobby, hello everyone', CHAT_DISABLED],
      ['/msgroom battle-gen9randombattle-1, /forfeit', FORFEIT_DISABLED],
      ['/msgroom lobby, /search gen9randombattle', LADDER_DISABLED],
      ['/msgroom lobby, /challenge Stranger, gen9randombattle', /only challenge these users: Friend\. "Stranger" is not one of them/],
      ['/offlinemsg bob, hi', CHAT_DISABLED],
      ['/botmsg somebot, hi', CHAT_DISABLED],
      ['/requestshow https://x', CHAT_DISABLED],
      ['/chal Stranger, gen9randombattle', /only challenge these users: Friend/],
      ['/tour join', MATCHMAKING_DISABLED],
      ['/joingame', MATCHMAKING_DISABLED],
      ['/leavebattle', FORFEIT_DISABLED],
      ['/offertie', FORFEIT_DISABLED],
      ['/accepttie', FORFEIT_DISABLED],
      ['/nick SomeoneElse', /Changing your name with \/nick forfeits/],
      ['/ban someone', /"\/ban" is not a command you may send while chatting is disabled/],
      ['/d-t pikachu', /"\/d-t" is not a command/],
      ['/dt,/search', /"\/dt,\/search" is not a command/],
      ['/dt pikachu\n/msgroom lobby, hi', CHAT_DISABLED],
    ];
    for (const [text, want] of cases) {
      const r = chatTextRefusal(strict, text);
      assert.ok(r, `"${text}" must be refused`);
      if (typeof want === 'string') assert.equal(r, want, text);
      else assert.match(r, want, text);
    }
  });

  it('allows read-only and game commands, and what the operator enabled', () => {
    for (const text of ['/dt pikachu', '/weakness garchomp', '/timer on', '/undo', '/reject stranger', '/cancelsearch', '/join lobby', '/challenge friend, gen9ou', '/accept Friend', '/uploadreplay']) {
      assert.equal(chatTextRefusal(strict, text), undefined, text);
    }
    assert.equal(chatTextRefusal(strict, '/msgroom lobby, /dt pikachu'), undefined, 'a read-only command in another room');
    // replays from a local test server would be posted to the official replay service
    assert.equal(chatTextRefusal(strict, '/savereplay', { localServer: true }), LOCAL_REPLAY_REFUSED);
    assert.equal(chatTextRefusal(strict, '/dt x\n/uploadreplay', { localServer: true }), LOCAL_REPLAY_REFUSED);
    // chat enabled: messages and unknown commands go through, guarded commands inside wrappers do not
    assert.equal(chatTextRefusal(chatty, 'gg'), undefined);
    assert.equal(chatTextRefusal(chatty, '/msgroom lobby, hello'), undefined);
    assert.equal(chatTextRefusal(chatty, '/msg bob, hi'), undefined);
    assert.equal(chatTextRefusal(chatty, '/ignore someone'), undefined);
    assert.equal(chatTextRefusal(chatty, '/msg bob, /search gen9ou'), LADDER_DISABLED);
    assert.equal(chatTextRefusal(chatty, '/r /forfeit'), FORFEIT_DISABLED);
    assert.equal(chatTextRefusal(chatty, '/w bob, /msgroom lobby, /search gen9ou'), LADDER_DISABLED);
    assert.equal(chatTextRefusal(chatty, '/tour join'), MATCHMAKING_DISABLED, 'tournaments pick opponents');
    assert.equal(chatTextRefusal({ ...chatty, allowLadder: true, allowedOpponents: undefined }, '/tour join'), undefined);
    assert.match(chatTextRefusal(chatty, '/msgroom a, /msgroom b, /msgroom c, /msgroom d, /msgroom e, /forfeit') ?? '', /nested this deeply|Forfeiting/);
    assert.equal(chatTextRefusal({ ...DEFAULT_POLICY }, '/forfeit'), undefined, 'forfeiting is allowed by default');
  });

  it('parses commands the way the server splits them', () => {
    assert.deepEqual(parseCommand('/dt pikachu'), { id: 'dt', args: 'pikachu', broadcast: false, kind: 'readonly' });
    assert.equal(parseCommand('/search, gen9ou')?.kind, 'ladder');
    assert.equal(parseCommand('/SEARCH gen9ou')?.kind, 'ladder');
    assert.equal(parseCommand('/msgroom lobby, hi')?.kind, 'wrapper');
    assert.equal(parseCommand('/d-t x')?.kind, 'other');
    assert.equal(parseCommand('!dt x')?.broadcast, true);
    assert.equal(parseCommand('! hello'), undefined, '"!" + punctuation is a plain message');
    assert.equal(parseCommand('!!dt'), undefined);
    assert.equal(parseCommand('//dt'), undefined);
    assert.equal(parseCommand('/')?.kind, 'other');
  });
});

/** An ElementContext with defaults. */
function ctx(over: Partial<ElementContext> = {}): ElementContext {
  return {
    tag: 'button', name: '', type: 'submit', label: '', pmUser: null, popupText: null, chatBox: false, inMainMenu: false,
    textEntry: false, password: false, value: null, selectionStart: null, selectionEnd: null, sendText: null,
    formSendText: null, submits: true, implicitSubmit: null, ...over,
  };
}

describe('element checks', () => {
  it('clickRefusal: ladder, challenges, forfeit and send buttons', () => {
    assert.equal(clickRefusal(strict, ctx({ name: 'search', inMainMenu: true })), LADDER_DISABLED);
    assert.equal(clickRefusal({ ...strict, allowLadder: true }, ctx({ name: 'search', inMainMenu: true })), undefined);
    assert.match(clickRefusal(strict, ctx({ name: 'acceptChallenge', pmUser: 'stranger' })) ?? '', /accept challenges from/);
    assert.equal(clickRefusal(strict, ctx({ name: 'acceptChallenge', pmUser: 'friend' })), undefined);
    assert.equal(clickRefusal(strict, ctx({ popupText: 'Forfeiting makes you lose the battle.', label: 'Forfeit' })), FORFEIT_DISABLED);
    assert.equal(clickRefusal(strict, ctx({ popupText: 'Forfeiting makes you lose the battle.', type: 'button', label: 'Cancel', submits: false })), undefined);
    assert.match(clickRefusal(strict, ctx({ name: 'send', sendText: '/search gen9ou' })) ?? '', /sends "\/search gen9ou" to the server\. Laddering is disabled/);
    assert.equal(clickRefusal(strict, ctx({ name: 'send', sendText: '/dt pikachu' })), undefined);
    assert.match(clickRefusal(strict, ctx({ formSendText: '/msgroom lobby, hi' })) ?? '', /Chatting is disabled/);
    assert.equal(clickRefusal(strict, ctx({ formSendText: '/msgroom lobby, hi', submits: false, type: 'button' })), undefined);
    assert.equal(clickRefusal(strict, null), undefined);
  });

  it('keyRefusal: Enter sends chat boxes and submits forms, Space presses buttons', () => {
    const focus = (target: ElementContext | null, forfeitPopupOpen = false) => ({ target, hit: null, forfeitPopupOpen });
    const chat = ctx({ tag: 'textarea', type: 'textarea', chatBox: true, textEntry: true, submits: false, value: 'hello' });
    assert.equal(keyRefusal(strict, 'Enter', focus(chat)), CHAT_DISABLED);
    assert.equal(keyRefusal(strict, 'Enter', focus({ ...chat, value: '/dt pikachu' })), undefined);
    assert.equal(keyRefusal(strict, 'Space', focus(chat)), undefined, 'a space typed into a box is text');
    const battle = ctx({ name: 'search', inMainMenu: true });
    assert.equal(keyRefusal(strict, 'Enter', focus(battle)), LADDER_DISABLED);
    assert.equal(keyRefusal(strict, 'Space', focus(battle)), LADDER_DISABLED);
    const input = ctx({ tag: 'input', type: 'text', textEntry: true, submits: false, value: '', implicitSubmit: ctx({ popupText: 'Forfeit?', label: 'Forfeit' }) });
    assert.equal(keyRefusal(strict, 'Enter', focus(input)), FORFEIT_DISABLED, 'implicit submission');
    assert.match(keyRefusal(strict, 'Enter', focus({ ...input, implicitSubmit: null, formSendText: '/search x' })) ?? '', /Laddering is disabled/);
    assert.match(keyRefusal(strict, 'Enter', focus(ctx({ tag: 'body', type: '' }), true)) ?? '', /forfeit confirmation is open/);
    assert.equal(keyRefusal(strict, 'Enter', focus(ctx({ tag: 'body', type: '' }), false)), undefined);
    assert.equal(keyRefusal(strict, 'Enter', focus(ctx({ tag: 'textarea', textEntry: true, submits: false, value: 'notes' }))), undefined, 'a new line in a plain textarea');
    assert.equal(activationKey('Return'), 'Enter');
    assert.equal(activationKey('NumpadEnter'), 'Enter');
    assert.equal(activationKey(' '), 'Space');
    assert.equal(activationKey('Tab'), undefined);
  });

  it('typeRefusal and formInputRefusal: chat boxes at the caret, passwords, guarded controls', () => {
    const chat = ctx({ tag: 'textarea', chatBox: true, textEntry: true, submits: false, value: '/dt pika', selectionStart: 0, selectionEnd: 0 });
    assert.equal(valueAfterTyping(chat, 'hi '), 'hi /dt pika');
    assert.equal(typeRefusal(strict, 'hi ', chat), CHAT_DISABLED, 'typed before the command');
    assert.equal(typeRefusal(strict, 'chu', { ...chat, selectionStart: 8, selectionEnd: 8 }), undefined);
    assert.equal(typeRefusal(strict, 'x', ctx({ tag: 'input', type: 'password', password: true, textEntry: true })), PASSWORD_REFUSED);
    assert.equal(typeRefusal(strict, 'x', ctx({ tag: 'input', type: 'text', textEntry: true, value: '' })), undefined);
    assert.equal(formInputRefusal(strict, chat, 'gg'), CHAT_DISABLED);
    assert.equal(formInputRefusal(strict, chat, '/dt x'), undefined);
    assert.equal(formInputRefusal(strict, ctx({ password: true, tag: 'input', textEntry: true }), 'x'), PASSWORD_REFUSED);
    assert.equal(formInputRefusal(strict, ctx({ tag: 'input', type: 'checkbox', popupText: 'Forfeit?', label: 'forfeit now', submits: false }), 'true'), FORFEIT_DISABLED);
  });
});

describe('guardProbe (real page)', () => {
  let browser: Browser;
  let page: Page;
  before(async () => {
    browser = await launchBrowser({ proxy: null });
    page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    await installEvalShim(page);
    await page.setContent(`<!doctype html><body style="margin:0">
      <div class="mainmenu"><div id="box" style="display:inline-block"><button name="search" id="search" style="width:200px;height:50px"><strong id="inner">Battle!</strong></button></div></div>
      <div class="pm-window" data-userid="stranger"><button type="button" name="acceptChallenge" id="acc">Accept</button>
        <div class="pm-log-add"><form class="chatbox"><textarea class="textbox" id="pm">hello</textarea></form></div></div>
      <div class="ps-popup"><form><p>Forfeiting makes you lose the battle.</p><input id="pin"><button type="submit" id="ff">Forfeit</button></form></div>
      <label id="lab"><input type="checkbox" id="cb"> Check me</label>
      <button name="send" value="/search gen9ou" id="send">Search</button>
    </body>`);
  });
  after(async () => {
    await browser?.close();
  });

  it('reads the activated control for elements, points and focus', async () => {
    // an inner element resolves to its button
    const inner = await probeGuard(page.locator('#inner'), { kind: 'self' });
    assert.equal(inner.target?.tag, 'button');
    assert.equal(inner.target?.name, 'search');
    assert.equal(inner.target?.inMainMenu, true);
    // a container's click point hits the button inside it
    const box = await probeGuard(page.locator('#box'), { kind: 'self-hit' });
    assert.equal(box.target?.tag, 'div');
    assert.equal(box.hit?.name, 'search');
    const b = (await page.locator('#search').boundingBox())!;
    const pt = await probePage(page, { kind: 'point', x: b.x + 10, y: b.y + 10 });
    assert.equal(pt.target?.name, 'search');
    const acc = await probeGuard(page.locator('#acc'), { kind: 'self' });
    assert.equal(acc.target?.pmUser, 'stranger');
    // a label resolves to its control
    assert.equal((await probeGuard(page.locator('#lab'), { kind: 'self' })).target?.type, 'checkbox');
    // a chat box with its value and caret
    await page.focus('#pm');
    const pm = await probePage(page, { kind: 'focus' });
    assert.equal(pm.target?.chatBox, true);
    assert.equal(pm.target?.value, 'hello');
    // a single-line input in the forfeit popup: Enter submits the popup's form
    await page.focus('#pin');
    const pin = await probePage(page, { kind: 'focus' });
    assert.equal(pin.forfeitPopupOpen, true);
    assert.equal(pin.target?.implicitSubmit?.label, 'Forfeit');
    assert.equal(keyRefusal(strict, 'Enter', pin), FORFEIT_DISABLED);
    const send = await probeGuard(page.locator('#send'), { kind: 'self' });
    assert.equal(send.target?.sendText, '/search gen9ou');
  });
});
