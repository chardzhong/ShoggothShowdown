/**
 * src/llm/policy-guard.ts: the chat-text allow-list (sec-3), the element checks (clickRefusal,
 * keyRefusal, typeRefusal, formInputRefusal) and guardProbe on a real Chromium page.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import type { Browser, Page } from 'playwright';
import {
  CHAT_DISABLED,
  COMMAND_KINDS,
  FORFEIT_DISABLED,
  LADDER_DISABLED,
  LOCAL_REPLAY_REFUSED,
  MATCHMAKING_DISABLED,
  LEAVE_FORFEITS,
  PASSWORD_REFUSED,
  RENAME_FORFEITS,
  VALUE_TOO_LONG,
  READ_ONLY_COMMANDS,
  WORK_OFFLINE_REFUSED,
  activationKey,
  chatTextRefusal,
  commandKind,
  clickRefusal,
  formInputRefusal,
  isWorkOffline,
  keyInsertsText,
  keyRefusal,
  keyTextRefusal,
  parseCommand,
  probeGuard,
  probePage,
  typeRefusal,
  valueAfterTyping,
  workOfflineRefusal,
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
      ['/nick SomeoneElse', /Changing your name or logging out .*forfeits/],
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

describe('chatTextRefusal: red-team bypasses (round 3)', () => {
  const friendOnly: ToolPolicy = { allowChat: false, allowLadder: false, allowForfeit: false, allowedOpponents: ['Friend'] };
  const chatOn: ToolPolicy = { ...friendOnly, allowChat: true };

  it('RT-CHAT-1: a line that starts with whitespace is a plain message (the server posts " /dt x" as "//dt x")', () => {
    for (const text of [' /dt hello lobby', '\t/dt hi', '\u3000/dt hi', '\u00a0/dt hi', '/dt x\n /dt hi all']) {
      assert.equal(chatTextRefusal(friendOnly, text), CHAT_DISABLED, JSON.stringify(text));
    }
    assert.equal(parseCommand(' /dt x'), undefined);
    assert.equal(chatTextRefusal(friendOnly, '/dt pikachu'), undefined);
    // a PM box trims (the server trims after "/pm user,"): there it is the command
    assert.equal(chatTextRefusal(friendOnly, '  /dt pikachu', {}, { pmUser: 'friend' }), undefined);
  });

  it('RT-CHAT-2: /accept is checked the way the client reads it (toID of the whole rest, other lines included)', () => {
    assert.match(chatTextRefusal(friendOnly, '/accept Friend,x') ?? '', /"friendx" is not one of them/);
    assert.match(chatTextRefusal(friendOnly, '/accept Friend\n/dt x') ?? '', /"frienddtx" is not one of them/);
    assert.equal(chatTextRefusal(friendOnly, '/accept Friend'), undefined);
  });

  it('RT-CHAT-3: in a PM box, /accept falls back to the PM partner; /challenge there challenges the partner', () => {
    assert.match(chatTextRefusal(friendOnly, '/accept Friend', {}, { pmUser: 'stranger', room: '' }) ?? '', /"stranger" is not one of them/);
    assert.match(chatTextRefusal(friendOnly, '/accept', {}, { pmUser: 'stranger' }) ?? '', /"stranger" is not one of them/);
    assert.equal(chatTextRefusal(friendOnly, '/accept', {}, { pmUser: 'friend' }), undefined);
    assert.match(chatTextRefusal(friendOnly, '/chal gen9ou', {}, { pmUser: 'stranger' }) ?? '', /only challenge these users/);
    // /msg names the PM partner too
    assert.match(chatTextRefusal(chatOn, '/msg stranger, /accept Friend') ?? '', /"stranger" is not one of them/);
    assert.match(chatTextRefusal(chatOn, '/r /accept Friend') ?? '', /whoever you last messaged/);
  });

  it('RT-CHAT-4 / RT-EXEC-6: with chatting allowed, unknown commands are still refused and wrappers/aliases are checked', () => {
    const cases: Array<[string, string | RegExp]> = [
      ['/battle! gen9randombattle', LADDER_DISABLED],
      ['/battle gen9randombattle', LADDER_DISABLED],
      ['/noreply /search gen9randombattle', LADDER_DISABLED],
      ['/roomsettings search gen9randombattle', LADDER_DISABLED],
      ['!rebroadcast !search gen9randombattle', LADDER_DISABLED],
      ['/noreply /accept Stranger', /accept challenges from these users: Friend\. "Stranger"/],
      ['/noreply /msgroom battle-gen9randombattle-3282, /forfeit', FORFEIT_DISABLED],
      ['/noreply /challenge Stranger, gen9randombattle', /only challenge these users/],
      ['/makecustomchallenge format=gen9randombattle | user=Stranger', /only challenge these users: Friend\. "Stranger"/],
      ['/makecustomchallenge format=gen9randombattle', /needs a user name/],
      ['/invitebattle Stranger, p2', /only challenge these users/],
      ['/acceptbattle Stranger', /"Stranger" is not one of them/],
      // the client clicks Accept for "/acc-ept" itself (toID matching)
      ['/acc-ept Stranger', /"stranger" is not one of them/],
      ['/a.ccept Stranger', /"stranger" is not one of them/],
      ['/ban someone', /not a command this harness sends/],
    ];
    for (const [text, want] of cases) {
      const r = chatTextRefusal(chatOn, text);
      assert.ok(r, `"${text}" must be refused`);
      if (typeof want === 'string') assert.equal(r, want, text);
      else assert.match(r, want, text);
    }
    assert.equal(chatTextRefusal(chatOn, '/noreply /dt pikachu'), undefined);
    assert.equal(chatTextRefusal(chatOn, '/me waves'), undefined);
    assert.equal(chatTextRefusal(chatOn, '/status around'), undefined);
    assert.equal(chatTextRefusal(chatOn, '/makecustomchallenge format=gen9ou | user=Friend'), undefined);
  });

  it('RT-CHAT-5: the client matches its own commands by toID ("/acc-ept" accepts)', () => {
    // the client clicks Accept itself, so the user it would accept is checked even when chat is on
    assert.match(chatTextRefusal(chatOn, '/acc-ept Stranger') ?? '', /"stranger" is not one of them/);
    assert.match(chatTextRefusal(chatOn, '/ACC-EPT Stranger') ?? '', /"stranger" is not one of them/);
    assert.equal(chatTextRefusal({ ...chatOn, allowedOpponents: undefined }, '/acc-ept Stranger')?.includes('not a command'), true, 'the server reads "acc-ept": unknown');
    assert.equal(chatTextRefusal(chatOn, '/n-ick NewName'), RENAME_FORFEITS);
    assert.equal(chatTextRefusal(chatOn, '/log-out'), RENAME_FORFEITS);
  });

  it('RT-CHAT-6 / RT-EXEC-10: leaving a battle room abandons the battle (needs allowForfeit)', () => {
    assert.equal(chatTextRefusal(friendOnly, '/leave battle-gen9randombattle-3337', {}, { room: 'lobby' }), LEAVE_FORFEITS);
    assert.equal(chatTextRefusal(friendOnly, '/part battle-gen9randombattle-3337', {}, { room: 'lobby' }), LEAVE_FORFEITS);
    assert.equal(chatTextRefusal(friendOnly, '/dt x\n/part', {}, { room: 'battle-gen9randombattle-1' }), LEAVE_FORFEITS);
    assert.equal(chatTextRefusal(chatOn, '/msgroom battle-gen9randombattle-1, /part'), LEAVE_FORFEITS);
    assert.equal(chatTextRefusal(friendOnly, '/leave lobby', {}, { room: 'lobby' }), undefined);
    assert.equal(chatTextRefusal(friendOnly, '/part', {}, { room: 'lobby' }), undefined);
    assert.equal(chatTextRefusal({ ...friendOnly, allowForfeit: true }, '/leave battle-gen9randombattle-3337'), undefined);
  });

  it('RT-CHAT-7: /trn, /logout and /signout rename (forfeiting rated battles) – refused without allowForfeit', () => {
    const ladder: ToolPolicy = { allowChat: true, allowLadder: true, allowForfeit: false };
    for (const text of ['/trn OtherName', '/logout', '/signout', '/nick X']) assert.equal(chatTextRefusal(ladder, text), RENAME_FORFEITS, text);
    assert.equal(chatTextRefusal({ ...ladder, allowForfeit: true }, '/logout'), undefined);
  });

  it('RT-CHAT-8: battle commands outside battle rooms play room games and post to everyone', () => {
    assert.match(chatTextRefusal(friendOnly, '/choose some words', {}, { room: 'lobby' }) ?? '', /battle command; outside a battle room/);
    assert.match(chatTextRefusal(friendOnly, '/msgroom lobby, /choose words') ?? '', /battle command/);
    assert.equal(chatTextRefusal(friendOnly, '/choose move 1', {}, { room: 'battle-gen9randombattle-1' }), undefined);
    assert.equal(chatTextRefusal(friendOnly, '/timer on', {}, { room: 'battle-gen9randombattle-1' }), undefined);
    assert.equal(chatTextRefusal(chatOn, '/choose words', {}, { room: 'lobby' }), undefined, 'chatting allowed');
  });
});

describe('chatTextRefusal: the classification against the server\'s own command code (RT-CHAT-4)', () => {
  it('no command this guard lets through (read-only, chat, game, battle, reject) searches, challenges, accepts, forfeits or runs user text unchecked', (t) => {
    const base = new URL('../../node_modules/pokemon-showdown/dist/server/', import.meta.url);
    let files: string[];
    try {
      files = [
        ...readdirSync(new URL('chat-commands/', base)).filter((f) => f.endsWith('.js')).map((f) => new URL(`chat-commands/${f}`, base).pathname),
        ...readdirSync(new URL('chat-plugins/', base)).filter((f) => f.endsWith('.js')).map((f) => new URL(`chat-plugins/${f}`, base).pathname),
      ];
    } catch {
      t.skip('the pokemon-showdown devDependency is not installed');
      return;
    }
    // command handlers ("  name(target, …) {" … "  },") and aliases ("  alias: \"name\",") as the server defines them
    const bodies = new Map<string, string>();
    const aliases = new Map<string, string>();
    for (const f of files) {
      const lines = readFileSync(f, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const def = /^ {2}(?:async )?(?:"([^"]+)"|([a-z0-9]+))\(target[^)]*\) \{$/.exec(lines[i]!);
        if (def) {
          let j = i + 1;
          while (j < lines.length && !/^ {2}\},?$/.test(lines[j]!)) j++;
          const name = def[1] ?? def[2]!;
          if (!bodies.has(name)) bodies.set(name, lines.slice(i + 1, j).join('\n'));
          continue;
        }
        const alias = /^ {2}(?:"([^"]+)"|([a-z0-9]+)): "([a-z0-9!]+)",?$/.exec(lines[i]!);
        if (alias && !aliases.has(alias[1] ?? alias[2]!)) aliases.set(alias[1] ?? alias[2]!, alias[3]!);
      }
    }
    assert.ok(bodies.size > 200, `found ${bodies.size} command handlers`);
    assert.equal(aliases.get('battle!'), 'battle');
    const DANGER = /this\.parse\(|this\.run\(|Ladders\b|joinGame|forfeit|leaveGame|\.rename\(|resetName|makeChallenge|acceptChallenge|searchBattle/;
    // what the flagged lines of the allowed commands really do: fixed commands, help, read-only lookups, or a
    // PM text that the guard checks itself (msg / offlinemsg are PM wrappers)
    const SAFE = [
      /this\.parse\(\s*["'`]\/(help|offlinemsg|pm|msg|choose|blockpms|blockchallenges|unblockpms|unblockchallenges|forceclearstatus|formathelp|tier|offlinewhois|altsnorecurse|regtime|roomvoice)\b/,
      /this\.parse\(message\)/,
      /this\.run\(\s*(["'][a-z]+["']|help)\s*\)/,
      /Ladders\.challenges\.(search|remove)\(|Ladders\(toID\(target\)\)\.cancelSearch\(user\)|Ladders\.cancelSearches\(user\)|Ladders\.visualizeAll\(/,
      /sendReply\(.*BATTLE ROOM COMMANDS/,
    ];
    const allowed = new Set(['readonly', 'chat', 'game', 'battle', 'reject']);
    const flagged: string[] = [];
    for (const id of new Set([...Object.keys(COMMAND_KINDS), ...READ_ONLY_COMMANDS])) {
      const kind = commandKind(id);
      if (!allowed.has(kind)) continue;
      const body = bodies.get(aliases.get(id) ?? id);
      if (body === undefined) continue;
      for (const line of body.split('\n')) {
        if (DANGER.test(line) && !SAFE.some((re) => re.test(line))) flagged.push(`${kind} /${id}: ${line.trim()}`);
      }
    }
    assert.deepEqual(flagged, []);
    // and the server's wrappers and aliases the review found are classified as what they run
    for (const [id, kind] of [['battle!', 'ladder'], ['battle', 'ladder'], ['noreply', 'wrapper'], ['rebroadcast', 'wrapper'], ['roomsettings', 'wrapper'],
      ['makecustomchallenge', 'challenge'], ['invitebattle', 'challenge'], ['addplayer', 'challenge'], ['acceptbattle', 'accept'], ['trn', 'rename'], ['logout', 'rename'], ['signout', 'rename']] as const) {
      assert.equal(commandKind(id), kind, id);
    }
  });
});

/** An ElementContext with defaults. */
function ctx(over: Partial<ElementContext> = {}): ElementContext {
  return {
    tag: 'button', name: '', type: 'submit', label: '', pmUser: null, room: null, popupText: null, chatBox: false, inMainMenu: false,
    inLog: false, tournament: null, textEntry: false, password: false, value: null, valueTruncated: false, selectionStart: null,
    selectionEnd: null, sendText: null, formSendText: null, submits: true, implicitSubmits: [], workOffline: false, ...over,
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

  it('the disconnected popup\'s "Work offline" is refused by click, Enter, Space and form_input, whatever the policy', () => {
    const offline = ctx({ name: 'close', type: 'button', label: 'Work offline', popupText: 'You have been disconnected [Reconnect] [Work offline]', submits: false, workOffline: true });
    const open: ToolPolicy = { allowChat: true, allowLadder: true, allowForfeit: true };
    const focus = (target: ElementContext) => ({ target, hit: null, forfeitPopupOpen: false });
    for (const p of [strict, open]) {
      assert.equal(clickRefusal(p, offline), WORK_OFFLINE_REFUSED);
      assert.equal(keyRefusal(p, 'Enter', focus(offline)), WORK_OFFLINE_REFUSED);
      assert.equal(keyRefusal(p, 'Space', focus(offline)), WORK_OFFLINE_REFUSED);
      assert.equal(formInputRefusal(p, offline, 'true'), WORK_OFFLINE_REFUSED);
    }
    assert.match(WORK_OFFLINE_REFUSED, /reconnect/);
    assert.equal(isWorkOffline(null, ctx(), offline), true);
    assert.equal(isWorkOffline(ctx(), undefined), false);
    // the popup's Reconnect button is fine
    assert.equal(clickRefusal(strict, ctx({ label: 'Reconnect', popupText: offline.popupText })), undefined);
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
    const input = ctx({ tag: 'input', type: 'text', textEntry: true, submits: false, value: '', implicitSubmits: [ctx({ popupText: 'Forfeit?', label: 'Forfeit' })] });
    assert.equal(keyRefusal(strict, 'Enter', focus(input)), FORFEIT_DISABLED, 'implicit submission');
    assert.match(keyRefusal(strict, 'Enter', focus({ ...input, implicitSubmits: [], formSendText: '/search x' })) ?? '', /Laddering is disabled/);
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
    assert.equal(pin.target?.implicitSubmits[0]?.label, 'Forfeit');
    assert.equal(keyRefusal(strict, 'Enter', pin), FORFEIT_DISABLED);
    const send = await probeGuard(page.locator('#send'), { kind: 'self' });
    assert.equal(send.target?.sendText, '/search gen9ou');
    assert.equal(send.target?.workOffline, false);
  });

  it('RT-EXEC-1/2/3/4/5: full chat-box values, every submit button, tournament and named buttons in logs, Log out', async () => {
    const p2 = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    try {
      await installEvalShim(p2);
      const challenge = readFileSync(new URL('../fixtures/dom-probe/challenge-pm-receiver.html', import.meta.url), 'utf8');
      await p2.setContent(`<!doctype html><body>
        <div class="ps-room" id="room-"><div class="mainmenu"></div>${challenge}
          <div class="pmbox"><div class="pm-window" data-userid="prizebot"><div class="pm-log"><div class="inner">
            <div class="chat chatmessage-prizebot"><form><button name="format" value="gen9randombattle">Format</button><button name="search" id="botsearch">Claim your daily prize</button></form></div>
          </div></div></div></div></div>
        <div class="ps-room" id="room-lobby"><div class="chat-log"><div class="inner message-log">
          <div class="notice"><div class="tournament-box"><button class="button tournament-join" id="tjoin">Join</button><button class="button tournament-challenge-accept" id="tacc"><strong>Ready!</strong></button></div></div>
          <div class="notice"><div class="infobox"><button name="close" id="logclose">OK</button><button name="send" value="/dt pikachu" id="logsend">dt</button></div></div>
          <div class="notice"><form data-submitsend="/msg bob, {msg}"><input name="msg" id="sendmsg" value="/search gen9randombattle"><button type="submit" id="sendsubmit">Send</button></form></div>
        </div></div>
        <div class="chat-log-add"><form class="chatbox"><textarea class="textbox" id="lobbybox"></textarea></form></div></div>
        <div class="ps-room" id="room-battle-gen9randombattle-1"><div class="battle-log"><div class="inner message-log">
          <div class="chat"><button name="forfeit" id="bforfeit">Claim</button></div></div></div></div>
        <div class="ps-popup"><p class="buttonbar"><button name="login" class="button">Change name</button> <button name="logout" id="logout" class="button">Log out</button></p></div>
      </body>`);
      // RT-EXEC-1: the whole value is checked (a /search after 20,000 characters)
      await p2.locator('#lobbybox').evaluate((el, v) => ((el as HTMLTextAreaElement).value = v), '/dt pikachu' + ' '.repeat(20000) + '\n/search gen9randombattle');
      await p2.focus('#lobbybox');
      const box = await probePage(p2, { kind: 'focus' });
      assert.equal(box.target?.room, 'lobby');
      assert.equal(box.target?.valueTruncated, false);
      assert.equal(box.target?.value?.length, 20036);
      assert.equal(keyRefusal(strict, 'Enter', box), LADDER_DISABLED);
      const end = box.target!.value!.length;
      assert.equal(typeRefusal(strict, ' x', { ...box.target!, selectionStart: end, selectionEnd: end }), LADDER_DISABLED, 'typing at the end of a long value');
      assert.equal(keyRefusal(strict, 'Enter', { ...box, target: { ...box.target!, valueTruncated: true } }), VALUE_TOO_LONG);
      // RT-EXEC-2: Enter on the "Don't allow spectators" checkbox submits the form with Accept (the format button is disabled)
      await p2.focus('.pm-window[data-userid=probealpha] input[name=private]');
      const cb = await probePage(p2, { kind: 'focus' });
      assert.deepEqual(cb.target?.implicitSubmits.map((b) => b.name), ['format', 'team', 'acceptChallenge']);
      assert.match(keyRefusal(strict, 'Enter', cb) ?? '', /accept challenges from these users: Friend\. "probealpha"/);
      assert.equal(keyRefusal({ ...strict, allowedOpponents: ['ProbeAlpha'] }, 'Enter', cb), undefined);
      // RT-EXEC-3: the tournament box's Join / Ready! buttons
      for (const id of ['#tjoin', '#tacc strong']) assert.equal(clickRefusal(strict, (await probeGuard(p2.locator(id), { kind: 'self' })).target), MATCHMAKING_DISABLED, id);
      assert.equal(clickRefusal({ allowLadder: true, allowChat: false, allowForfeit: false }, (await probeGuard(p2.locator('#tjoin'), { kind: 'self' })).target), undefined);
      // RT-EXEC-4: a bot's <button name="search"> outside the main menu, name dispatch in logs
      assert.equal(clickRefusal(strict, (await probeGuard(p2.locator('#botsearch'), { kind: 'self' })).target), LADDER_DISABLED);
      assert.equal(clickRefusal(strict, (await probeGuard(p2.locator('#bforfeit'), { kind: 'self' })).target), FORFEIT_DISABLED);
      assert.match(clickRefusal(strict, (await probeGuard(p2.locator('#logclose'), { kind: 'self' })).target) ?? '', /run the client's "close" action/);
      assert.equal(clickRefusal(strict, (await probeGuard(p2.locator('#logsend'), { kind: 'self' })).target), undefined, 'a send button is checked by what it sends');
      // data-submitsend with the field values filled in, as the client sends it
      const sub = (await probeGuard(p2.locator('#sendsubmit'), { kind: 'self' })).target!;
      assert.equal(sub.formSendText, '/msg bob, /search gen9randombattle');
      assert.match(clickRefusal(chatty, sub) ?? '', /Laddering is disabled/);
      // RT-EXEC-5: "Log out" renames (forfeiting rated battles)
      const logout = (await probeGuard(p2.locator('#logout'), { kind: 'self' })).target;
      assert.equal(clickRefusal(strict, logout), RENAME_FORFEITS);
      assert.equal(clickRefusal({ ...strict, allowForfeit: true }, logout), undefined);
    } finally {
      await p2.close();
    }
  });

  it('RT-EXEC-8: printable keys and pastes into a password field are refused', () => {
    const pw = ctx({ tag: 'input', type: 'password', password: true, textEntry: true });
    for (const [k, m] of [['h', []], ['2', []], ['Space', []], ['v', ['Control']], ['Insert', ['Shift']], ['KeyA', []]] as Array<[string, string[]]>) {
      assert.equal(keyTextRefusal(pw, k, m), PASSWORD_REFUSED, `${m.join('+')}+${k}`);
    }
    for (const [k, m] of [['Tab', []], ['Enter', []], ['a', ['Control']], ['Backspace', []]] as Array<[string, string[]]>) assert.equal(keyTextRefusal(pw, k, m), undefined, k);
    assert.equal(keyTextRefusal(ctx({ tag: 'input', type: 'text', textEntry: true }), 'h'), undefined);
    assert.equal(keyInsertsText('é'), true);
  });

  it('recognizes the disconnected popup\'s "Work offline" button (by element, point and focus) and explains how to reconnect', async () => {
    const p2 = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    try {
      await installEvalShim(p2);
      const popup = readFileSync(new URL('../fixtures/lobby/reconnect-popup.html', import.meta.url), 'utf8');
      // the "Couldn't connect" variant: its Work offline button has no type (a submit button)
      await p2.setContent(`<!doctype html><body style="margin:0"><div class="ps-room" id="room-">home</div>
        <div class="ps-popup" id="cant" style="display:none"><form><p class="error">Couldn't connect to server!</p>
        <p class="buttonbar"><button type="submit" class="button"><strong>Retry</strong></button> <button name="close" class="button" id="cant-offline">Work offline</button></p></form></div>${popup}</body>`);
      const offline = p2.locator('.ps-overlay .ps-popup button[name=close]');
      assert.equal((await probeGuard(offline, { kind: 'self' })).target?.workOffline, true);
      const b = (await offline.boundingBox())!;
      assert.equal((await probePage(p2, { kind: 'point', x: b.x + b.width / 2, y: b.y + b.height / 2 })).target?.workOffline, true);
      await offline.focus();
      const focus = await probePage(p2, { kind: 'focus' });
      assert.equal(focus.target?.workOffline, true);
      assert.equal(keyRefusal({ ...DEFAULT_POLICY }, 'Enter', focus), WORK_OFFLINE_REFUSED);
      assert.equal((await probeGuard(p2.locator('.ps-overlay .ps-popup button[type=submit]'), { kind: 'self' })).target?.workOffline, false, 'Reconnect');
      assert.equal((await probeGuard(p2.locator('#cant-offline'), { kind: 'self' })).target?.workOffline, true, 'submit-type Work offline');
      // the full refusal: the disconnected popup's text and how to get back
      const why = await workOfflineRefusal(p2);
      assert.match(why, /^Not clicking "Work offline": .*disconnected.*You have been disconnected.*Reconnect/);
      // without the client's popup on the page: the static explanation
      await p2.setContent('<p>nothing</p>');
      assert.equal(await workOfflineRefusal(p2), WORK_OFFLINE_REFUSED);
    } finally {
      await p2.close();
    }
  });
});
