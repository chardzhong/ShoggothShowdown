import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright';
import {
  SiteActionError,
  click,
  connectionState,
  dismissBlockingPopups,
  ensurePageHelpers,
  hover,
  matchOption,
  navigate,
  normalizeKey,
  normalizeRoomId,
  parseClientTarget,
  popupCovering,
  pressKey,
  readTooltip,
  reconnect,
  screenshot,
  scroll,
  selectOption,
  typeText,
  type PageHelpers,
} from '../../src/site/actions.js';
import { login } from '../../src/site/lobby.js';
import { collectElements } from '../../src/site/refs.js';
import { installEvalShim, launchBrowser, type ShowdownSite } from '../../src/site/site.js';
import { silentLogger } from '../../src/util/logger.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

function fakeSite(page: Page): ShowdownSite {
  return { page, context: page.context(), logger: silentLogger, clientUrl: 'https://play.pokemonshowdown.com/' } as unknown as ShowdownSite;
}

/** ref of the first element matching a CSS selector (assigned through collectElements, like observeSite does). */
async function refOf(page: Page, selector: string): Promise<string> {
  await collectElements(page, { limit: 500 });
  const ref = await page.locator(selector).first().getAttribute('data-shoggoth-ref');
  if (!ref) {
    // not an "interactive" element for collectElements: give it a ref the same way
    await ensurePageHelpers(page);
    return page.locator(selector).first().evaluate((el) => (window as unknown as { __shoggoth: PageHelpers }).__shoggoth.ref(el));
  }
  return ref;
}

/** Width/height from a JPEG's start-of-frame marker. */
function jpegSize(buf: Buffer): { width: number; height: number } {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) throw new Error(`not a JPEG marker at ${i}`);
    const marker = buf[i + 1]!;
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  throw new Error('no SOF marker');
}

describe('actions: pure helpers', () => {
  it('normalizes room ids', () => {
    assert.equal(normalizeRoomId('/Battle-Gen9RandomBattle-12'), 'battle-gen9randombattle-12');
    assert.equal(normalizeRoomId('home'), '');
    assert.equal(normalizeRoomId('/'), '');
    assert.equal(normalizeRoomId('lobby?x=1#y'), 'lobby');
    assert.equal(normalizeRoomId(undefined), '');
  });

  it('keeps navigation on the client origin', () => {
    const base = 'https://play.pokemonshowdown.com/';
    assert.deepEqual(parseClientTarget(base, '/lobby'), { roomId: 'lobby', url: 'https://play.pokemonshowdown.com/lobby' });
    assert.equal(parseClientTarget(base, 'https://play.pokemonshowdown.com/battle-gen9ou-5').roomId, 'battle-gen9ou-5');
    assert.equal(parseClientTarget(base, '//play.pokemonshowdown.com/teambuilder').roomId, 'teambuilder');
    assert.equal(parseClientTarget(base, '').roomId, '');
    assert.throws(() => parseClientTarget(base, 'https://evil.example.com/lobby'), (e: unknown) => e instanceof SiteActionError && /only moves around inside/.test(e.message));
    assert.throws(() => parseClientTarget(base, 'http://play.pokemonshowdown.com/lobby'), SiteActionError);
    assert.throws(() => parseClientTarget(base, 'javascript:alert(1)'), SiteActionError);
  });

  it('normalizes key names', () => {
    assert.equal(normalizeKey('enter'), 'Enter');
    assert.equal(normalizeKey('esc'), 'Escape');
    assert.equal(normalizeKey('down'), 'ArrowDown');
    assert.equal(normalizeKey('ctrl+a'), 'Control+a');
    assert.equal(normalizeKey('shift+tab'), 'Shift+Tab');
    assert.equal(normalizeKey('F5'), 'F5');
    // round 4 (F4): " " is the space bar, and "+" after a separator is the plus key (no empty parts)
    assert.equal(normalizeKey(' '), 'Space');
    assert.equal(normalizeKey('Control++'), 'Control++');
    assert.equal(normalizeKey('ctrl++'), 'Control++');
    assert.equal(normalizeKey('ctrl+ '), 'Control+Space');
    assert.equal(normalizeKey('Control + a'), 'Control+a');
    assert.equal(normalizeKey('+'), '+');
  });

  it('matches options by value, label, id and current-gen shorthand', () => {
    const opts = [
      { value: 'gen9randombattle', label: 'Random Battle' },
      { value: 'gen9ou', label: 'OU' },
      { value: 'gen8ou', label: '[Gen 8] OU' },
      { value: 'gen9randombattleblitz', label: 'Random Battle (Blitz)' },
    ];
    assert.equal(matchOption(opts, 'gen9ou')?.value, 'gen9ou');
    assert.equal(matchOption(opts, 'ou')?.value, 'gen9ou');
    assert.equal(matchOption(opts, 'Random Battle')?.value, 'gen9randombattle');
    assert.equal(matchOption(opts, '[Gen 8] OU')?.value, 'gen8ou');
    assert.equal(matchOption(opts, 'gen 8 ou')?.value, 'gen8ou');
    assert.equal(matchOption(opts, 'randombattleblitz', { genPrefix: 'gen9' })?.value, 'gen9randombattleblitz');
    assert.equal(matchOption(opts, 'Blitz')?.value, 'gen9randombattleblitz');
    assert.equal(matchOption(opts, 'ubers'), undefined);
  });
});

describe('actions: in the browser', () => {
  let browser: Browser;
  let page: Page;
  let site: ShowdownSite;

  before(async () => {
    browser = await launchBrowser({ proxy: null });
    page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    await installEvalShim(page);
    site = fakeSite(page);
  });
  after(async () => {
    await browser?.close();
  });

  it('renders DOM as plain text (img alt, floated columns, hidden parts)', async () => {
    await page.setContent(
      `<style>.utilichart .col{float:left}</style>${fixture('lobby/lobby-log-commands.html')}<div id="hidden" style="display:none">secret</div>`,
    );
    await ensurePageHelpers(page);
    const lines = await page.evaluate(() => {
      const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
      return h.lines(document.body);
    });
    assert.ok(lines.includes('ZU Pikachu Electric Static Lightning Rod HP 35 Atk 55 Def 40 SpA 50 SpD 50 Spe 90 BST 320'), lines.join('\n'));
    assert.ok(lines.some((l) => l.startsWith('Dex#: 25 | Gen: 1')), lines.join('\n'));
    assert.ok(lines.includes('Weaknesses: Ground'));
    assert.ok(lines.some((l) => /doesn't match any Pokémon/.test(l)));
    assert.ok(!lines.some((l) => l.includes('secret')));
  });

  it('numbers log entries and returns only newer ones after a cursor', async () => {
    await page.setContent('<div class="inner message-log"><div>one</div><div class="spacer"><br></div><div>two</div></div>');
    await ensurePageHelpers(page);
    const first = await page.evaluate(() => {
      const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
      return h.logEntries(document.querySelector('.inner')!, 0);
    });
    assert.deepEqual(first.entries.map((e) => e.lines.join('/')), ['one', 'two']);
    await page.evaluate(() => {
      const inner = document.querySelector('.inner')!;
      inner.firstElementChild!.remove(); // the client trims old lines
      inner.insertAdjacentHTML('beforeend', '<div>three</div>');
    });
    const next = await page.evaluate((cursor) => {
      const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
      return h.logEntries(document.querySelector('.inner')!, cursor);
    }, first.max);
    assert.deepEqual(next.entries.map((e) => e.lines.join('/')), ['three']);
    assert.ok(next.max > first.max);
    const stale = await page.evaluate(() => {
      const h = (window as unknown as { __shoggoth: PageHelpers }).__shoggoth;
      return h.logEntries(document.querySelector('.inner')!, 1e9);
    });
    assert.equal(stale.reset, true);
  });

  it('click: clicks by ref, refuses disabled elements, explains stale refs', async () => {
    await page.setContent(`
      <button id="b" onclick="this.textContent='clicked ' + (this.dataset.n = (+this.dataset.n||0)+1)">Press</button>
      <button id="d" disabled>Nope</button>`);
    const ref = await refOf(page, '#b');
    await click(site, ref);
    assert.equal(await page.textContent('#b'), 'clicked 1');
    await click(site, ref, { double: true });
    assert.equal(await page.textContent('#b'), 'clicked 3');
    const dref = await refOf(page, '#d');
    await assert.rejects(click(site, dref), (e: unknown) => e instanceof SiteActionError && /disabled/.test(e.message));
    await assert.rejects(click(site, 'e99999'), (e: unknown) => e instanceof SiteActionError && /fresh observation/.test(e.message));
    await assert.rejects(click(site, 'not-a-ref'), SiteActionError);
  });

  it('click: reports a popup covering the page', async () => {
    await page.setContent(`
      <button id="under">Under</button>
      <div class="ps-overlay" style="position:fixed;inset:0;background:rgba(0,0,0,.3)">
        <div class="ps-popup" style="position:absolute;top:200px;left:200px;background:#fff"><p>Wrong password.</p><button name="close">Cancel</button></div>
      </div>`);
    const ref = await refOf(page, '#under');
    await assert.rejects(click(site, ref), (e: unknown) => e instanceof SiteActionError && /popup is covering the page \("Wrong password\. Cancel"\)/.test(e.message));
  });

  it('typeText: types like a human (key events), clears, submits', async () => {
    await page.setContent(`
      <textarea id="t"></textarea><div id="log"></div><button id="notbox">x</button>
      <script>
        const t = document.getElementById('t'), log = document.getElementById('log');
        let keyups = 0;
        t.addEventListener('keyup', () => { keyups++; log.dataset.keyups = keyups; });
        t.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); log.textContent += '[sent:' + t.value + ']'; } });
      </script>`);
    const ref = await refOf(page, '#t');
    await typeText(site, ref, '/dt pikachu', { submit: true });
    assert.equal(await page.textContent('#log'), '[sent:/dt pikachu]');
    assert.ok(Number(await page.getAttribute('#log', 'data-keyups')) >= 11, 'keyup fired per character');
    await typeText(site, ref, ' more', { clear: false });
    assert.equal(await page.inputValue('#t'), '/dt pikachu more');
    await typeText(site, ref, 'line1\nline2');
    assert.equal(await page.inputValue('#t'), 'line1\nline2');
    await assert.rejects(typeText(site, await refOf(page, '#notbox'), 'x'), (e: unknown) => e instanceof SiteActionError && /not a text box/.test(e.message));
  });

  it('pressKey: accepts aliases and explains unknown keys', async () => {
    await page.setContent(`<input id="i" autofocus><div id="k"></div>
      <script>document.addEventListener('keydown', (e) => { document.getElementById('k').textContent += e.key + ','; });</script>`);
    await page.focus('#i');
    await pressKey(site, 'esc');
    await pressKey(site, 'Down');
    assert.equal(await page.textContent('#k'), 'Escape,ArrowDown,');
    await assert.rejects(pressKey(site, 'NotAKey'), (e: unknown) => e instanceof SiteActionError && /key names/.test(e.message));
  });

  it('hover: returns the battle tooltip, else the title tooltip, else undefined', async () => {
    const tooltip = fixture('dom-probe/tooltip-move.html');
    await page.setContent(`
      <button id="mv" class="has-tooltip">Slack Off</button>
      <span id="titled" title="Hello there">t</span>
      <span id="plain">p</span>
      <script>
        const tip = ${JSON.stringify(tooltip)};
        document.getElementById('mv').addEventListener('mouseover', () => {
          document.getElementById('tooltipwrapper')?.remove();
          document.body.insertAdjacentHTML('beforeend', tip);
        });
        document.getElementById('mv').addEventListener('mouseout', () => {
          document.querySelector('#tooltipwrapper .tooltip')?.remove();
        });
      </script>`);
    const tip = await hover(site, await refOf(page, '#mv'));
    assert.ok(tip, 'tooltip text');
    assert.match(tip!, /^Slack Off\nNormal Status\nAccuracy: can't miss\nThe user restores 1\/2 of its maximum HP/);
    assert.equal(await readTooltip(site), tip);
    assert.equal(await hover(site, await refOf(page, '#titled')), 'Hello there');
    assert.equal(await readTooltip(site), undefined, 'tooltip hidden after mouseout');
    assert.equal(await hover(site, await refOf(page, '#plain')), undefined);
  });

  it('selectOption: native selects, checkboxes and Showdown popup selects', async () => {
    const popup = fixture('lobby/format-popup.html');
    await page.setContent(`
      <select id="s"><option value="a">Alpha</option><option value="b">Beta</option></select>
      <label><input type="checkbox" id="c"> Don't allow spectators</label>
      <form><button class="select formatselect" name="format" id="fmt" value="gen9randombattle" type="button">Random Battle</button></form>
      <script>
        const popupHtml = ${JSON.stringify(popup)};
        const fmt = document.getElementById('fmt');
        fmt.addEventListener('click', () => {
          const overlay = document.createElement('div');
          overlay.className = 'ps-overlay';
          overlay.innerHTML = popupHtml;
          document.body.appendChild(overlay);
          const search = overlay.querySelector('input[name=search]');
          search.addEventListener('keyup', () => {
            const q = search.value.toLowerCase().replace(/[^a-z0-9]/g, '');
            overlay.querySelectorAll('button[name=selectFormat]').forEach((b) => { b.parentElement.style.display = b.value.includes(q) ? '' : 'none'; });
          });
          overlay.querySelectorAll('button[name=selectFormat]').forEach((b) => b.addEventListener('click', () => {
            fmt.value = b.value; fmt.textContent = b.textContent; overlay.remove();
          }));
        });
      </script>`);
    assert.equal(await selectOption(site, await refOf(page, '#s'), 'Beta'), 'Beta');
    assert.equal(await page.inputValue('#s'), 'b');
    assert.equal(await selectOption(site, await refOf(page, '#s'), 'a'), 'Alpha');
    await assert.rejects(selectOption(site, await refOf(page, '#s'), 'Gamma'), (e: unknown) => e instanceof SiteActionError && /Options: Alpha, Beta/.test(e.message));
    await selectOption(site, await refOf(page, '#c'), 'on');
    assert.equal(await page.isChecked('#c'), true);
    await selectOption(site, await refOf(page, '#c'), 'off');
    assert.equal(await page.isChecked('#c'), false);
    assert.equal(await selectOption(site, await refOf(page, '#fmt'), 'gen9ou'), 'OU');
    assert.equal(await page.getAttribute('#fmt', 'value'), 'gen9ou');
    assert.equal(await page.locator('.ps-popup').count(), 0, 'popup closed after choosing');
    assert.equal(await selectOption(site, await refOf(page, '#fmt'), 'Random Battle'), 'Random Battle');
    assert.equal(await page.getAttribute('#fmt', 'value'), 'gen9randombattle');
    await assert.rejects(selectOption(site, await refOf(page, '#fmt'), 'Nonexistent Format'), (e: unknown) => e instanceof SiteActionError && /No option matching/.test(e.message));
  });

  it('selectOption opens only Showdown pickers: any other element is refused before it is clicked', async () => {
    const popup = fixture('lobby/format-popup.html');
    // markup as the classic client renders it (client-mainmenu.js / client-rooms.js / battle-log.ts)
    await page.setContent(`
      <button name="search" id="battle" class="button mainmenu1 mainmenubutton big">Battle!</button>
      <button name="send" value="/forfeit" id="send" class="button">Forfeit</button>
      <button class="select teamselect" name="joinRoom" value="teambuilder" id="teamerr"><em class="message-error">Error loading teams</em></button>
      <button class="select formatselect" name="send" value="/forfeit" data-select="selectformat" id="htmlsend">(fake format)</button>
      <a href="/lobby" id="link">Lobby</a>
      <div class="selectFolder" data-value="all" id="folder"><em>(all)</em></div>
      <span class="picon has-tooltip" data-tooltip="pokemon|0|0" aria-label="Falinks (active)" id="icon"></span>
      <p><label class="label">Format:</label><button class="select formatselect" name="selectFormat" id="watchfmt">(All formats)</button></p>
      <button class="select formatselect" name="format" value="gen9randombattle" id="fmt" disabled>Random Battle</button>
      <script>{
        // (a block: setContent keeps the window, and an earlier test declared consts at the top level)
        window.__clicks = [];
        document.addEventListener('click', (e) => { const t = e.target.closest('[id]'); if (t) window.__clicks.push(t.id); }, true);
        const popupHtml = ${JSON.stringify(popup)};
        const watch = document.getElementById('watchfmt');
        watch.addEventListener('click', () => {
          const overlay = document.createElement('div');
          overlay.className = 'ps-overlay';
          overlay.innerHTML = popupHtml;
          document.body.appendChild(overlay);
          overlay.querySelectorAll('button[name=selectFormat]').forEach((b) => b.addEventListener('click', () => {
            watch.value = b.value; watch.textContent = b.textContent; overlay.remove();
          }));
        });
      }</script>`);
    const clicks = () => page.evaluate(() => (window as unknown as { __clicks: string[] }).__clicks.slice());
    for (const id of ['battle', 'send', 'teamerr', 'htmlsend', 'link', 'folder', 'icon']) {
      await assert.rejects(
        selectOption(site, await refOf(page, `#${id}`), 'gen9ou'),
        (e: unknown) => e instanceof SiteActionError && /is not a selector, so nothing was clicked.*Use click for other buttons and links/.test(e.message),
        id,
      );
    }
    assert.deepEqual(await clicks(), [], 'nothing was clicked');
    assert.equal(await page.locator('.ps-popup').count(), 0);
    // a disabled picker is refused as disabled (e.g. locked while searching)
    await assert.rejects(selectOption(site, await refOf(page, '#fmt'), 'gen9ou'), /is disabled right now/);
    // the "Watch a battle" format filter (button.select name=selectFormat) is a picker
    assert.equal(await selectOption(site, await refOf(page, '#watchfmt'), 'gen9ou'), 'OU');
    assert.equal(await page.getAttribute('#watchfmt', 'value'), 'gen9ou');
    assert.deepEqual(await clicks(), ['watchfmt'], 'only the picker (and its option) were clicked');
  });

  it('scroll: wheels over an element or the page', async () => {
    await page.setContent(`<div id="box" style="height:200px;overflow:auto"><div style="height:3000px">tall</div></div>`);
    const ref = await refOf(page, '#box');
    await scroll(site, { ref, direction: 'down', amount: 500 });
    const top = await page.locator('#box').evaluate((el) => el.scrollTop);
    assert.ok(top > 0, `scrolled (${top})`);
    await scroll(site, { ref, direction: 'up', amount: 5000 });
    assert.equal(await page.locator('#box').evaluate((el) => el.scrollTop), 0);
    await assert.rejects(scroll(site, { direction: 'sideways' as 'up' }), SiteActionError);
  });

  it('screenshot: viewport and single element as base64 JPEG', async () => {
    await page.setContent('<div id="x" style="width:120px;height:40px;background:#c00">x</div>');
    const shot = await screenshot(site);
    assert.equal(shot.mediaType, 'image/jpeg');
    const full = Buffer.from(shot.data, 'base64');
    assert.deepEqual([...full.subarray(0, 3)], [0xff, 0xd8, 0xff], 'JPEG magic');
    assert.deepEqual(jpegSize(full), { width: 1000, height: 700 }, 'viewport at CSS-pixel scale');
    const el = await screenshot(site, { ref: await refOf(page, '#x') });
    assert.equal(el.mediaType, 'image/jpeg');
    assert.deepEqual(jpegSize(Buffer.from(el.data, 'base64')), { width: 120, height: 40 }, 'element size');
  });

  it('navigate: clicks an open room tab; refuses other sites', async () => {
    await page.setContent(`
      <div class="tabbar maintabbar"><div class="inner"><ul>
        <li><a class="roomtab button cur" href="/">Home</a></li>
        <li><a class="roomtab button" href="/lobby"><i class="fa fa-comment-o"></i> <span>Lobby</span></a></li>
      </ul></div></div>
      <div class="ps-room" id="room-">home</div>
      <div class="ps-room" id="room-lobby" style="display:none">lobby</div>
      <script>
        document.querySelectorAll('a.roomtab').forEach((a) => a.addEventListener('click', (e) => {
          e.preventDefault();
          const id = a.getAttribute('href').slice(1);
          document.querySelectorAll('.ps-room').forEach((r) => { r.style.display = r.id === 'room-' + id ? '' : 'none'; });
          document.querySelectorAll('a.roomtab').forEach((t) => t.classList.toggle('cur', t === a));
        }));
      </script>`);
    await navigate(site, '/lobby');
    assert.equal(await page.isVisible('#room-lobby'), true);
    await navigate(site, 'https://play.pokemonshowdown.com/');
    assert.equal(await page.isVisible('[id="room-"]'), true);
    await assert.rejects(navigate(site, 'https://smogon.com/forums'), (e: unknown) => e instanceof SiteActionError && /smogon\.com/.test(e.message));
  });

  // ---- a fake client served at a URL, so that reloading the page (Reconnect) serves it again ----

  const CLIENT = 'http://client.test/';
  /** `window.app` as far as the connection checks read it (the classic client's app.user / socket / isDisconnected). */
  const appStub = (o: { name?: string; named?: boolean; disconnected?: boolean; loaded?: boolean; script?: string }) =>
    `<script>
      window.app = {
        isDisconnected: ${!!o.disconnected},
        socket: { readyState: ${o.disconnected ? 3 : 1} },
        user: { loaded: ${!!o.loaded}, attrs: { name: ${JSON.stringify(o.name ?? '')}, named: ${!!o.named} }, get(k) { return this.attrs[k]; } },
      };
      ${o.script ?? ''}
    </script>`;
  const battleRoom = (id: string) => `<div class="ps-room" id="room-${id}"><div class="battle"></div></div>`;
  /** The client's ReconnectPopup: "Reconnect" (submit) calls location.reload(). */
  const reconnectPopup = (opts: { reloads?: boolean; html?: string } = {}) =>
    `${opts.html ?? fixture('lobby/reconnect-popup.html')}
    <script>
      document.querySelector('.ps-popup form').addEventListener('submit', (e) => { e.preventDefault(); ${opts.reloads === false ? '' : 'location.reload();'} });
    </script>`;
  const CANT_CONNECT =
    '<div class="ps-overlay" style="position:fixed;inset:0;z-index:100"><div class="ps-popup" style="position:absolute;top:100px;left:300px;background:#fff"><form><p class="error">Couldn\'t connect to server!</p>' +
    '<p class="buttonbar"><button type="submit" class="button"><strong>Retry</strong></button> <button name="close" class="button">Work offline</button></p></form></div></div>';

  /** Serve `pages` at CLIENT: load N gets pages[N] (the last one repeats; null = the request fails). Returns the number of loads so far. */
  async function serveClient(pages: Array<string | null>): Promise<() => number> {
    let n = 0;
    await page.unroute(`${CLIENT}**`).catch(() => {});
    await page.route(`${CLIENT}**`, (route) => {
      const body = pages[Math.min(n++, pages.length - 1)];
      return body === null ? route.abort('internetdisconnected') : route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>${body}</body></html>` });
    });
    await page.goto(CLIENT);
    return () => n;
  }

  it('ui-2: the "You have been disconnected" popup is never Escaped away; Reconnect is the way back', async () => {
    const page2 = `
      <div class="tabbar maintabbar"><div class="inner"><ul>
        <li><a class="roomtab button cur" href="/">Home</a></li>
        <li><a class="roomtab button" href="/lobby"><span>Lobby</span></a></li>
      </ul></div></div>
      <div class="ps-room" id="room-">home <button id="under">Battle!</button></div>
      <div class="ps-room" id="room-lobby" style="display:none">lobby</div>
      ${appStub({ name: 'Tester', named: true, disconnected: true, loaded: true })}
      ${reconnectPopup()}
      <script>
        // like the client: Escape closes the topmost popup
        window.__escapes = 0;
        document.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape') return;
          window.__escapes++;
          const o = document.querySelectorAll('.ps-overlay');
          if (o.length) o[o.length - 1].remove();
        });
      </script>`;
    const loads = await serveClient([page2, `<div class="ps-room" id="room-">home</div>${appStub({ name: 'Tester', named: true, loaded: true })}`]);
    const conn = await connectionState(page);
    assert.equal(conn.disconnected, true);
    assert.match(conn.popup?.text ?? '', /You have been disconnected.*\[Reconnect\] \[Work offline\]/);
    const isDisconnectedError = (e: unknown) => e instanceof SiteActionError && /disconnected from the game server.*Reconnect.*\(ref e\d+/.test(e.message);
    await assert.rejects(dismissBlockingPopups(page), isDisconnectedError);
    await assert.rejects(navigate(site, '/lobby'), isDisconnectedError);
    await assert.rejects(pressKey(site, 'Escape'), isDisconnectedError);
    // the client closes the popup on keyCode 27 with any modifiers
    await assert.rejects(pressKey(site, 'Shift+Escape'), isDisconnectedError);
    await assert.rejects(pressKey(site, 'Control+Escape'), isDisconnectedError);
    await assert.rejects(click(site, await refOf(page, '#under')), isDisconnectedError);
    assert.equal(await page.evaluate(() => (window as unknown as { __escapes: number }).__escapes), 0, 'Escape was never pressed');
    assert.equal(await page.locator('.ps-popup').count(), 1, 'the popup is still there');
    // the human way back: click "Reconnect" (the client reloads the page)
    assert.equal(await reconnect(site, { timeoutMs: 10_000 }), 'Clicked "Reconnect" (the page reloaded); connected again as Tester. Take a fresh observation (element refs have changed).');
    assert.equal(loads(), 2, 'the page was loaded again once');
    assert.equal(await page.locator('.ps-popup').count(), 0);
    assert.equal((await connectionState(page)).disconnected, false);
    assert.equal(await reconnect(site), 'The client is connected; nothing to do (you are Tester).');
    assert.equal(loads(), 2, 'a connected client is not reloaded');
  });

  it('F4 (round 4): popupCovering on an element that is gone answers at once (no 30 s wait)', async () => {
    await page.setContent('<div class="ps-overlay" style="position:fixed;inset:0"><div class="ps-popup">x</div></div><button id="b">b</button>');
    const started = Date.now();
    assert.equal(await popupCovering(page, page.locator('#nope')), undefined);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.equal((await popupCovering(page, page.locator('#b')))?.reconnect, false, 'a covered element is still reported');
  });

  it('F1 (round 4): a lobby macro started while disconnected behind another popup closes nothing ("Work offline" is never clicked)', async () => {
    // like client.js: the connection dropped while the options popup was open, so the ReconnectPopup is
    // pending; closing any popup (Escape or its close button) puts the ReconnectPopup in its place
    const page1 = `
      <div class="userbar"><button name="login">Choose name</button></div>
      <div class="ps-room" id="room-">home</div>
      ${appStub({ name: 'Guest 7', named: false, disconnected: true, loaded: true, script: 'window.app.reconnectPending = true;' })}
      <div class="ps-popup" id="options"><p>Options</p><p><button name="close">Close</button></p></div>
      <template id="rc">${fixture('lobby/reconnect-popup.html')}</template>
      <script>
        window.__events = [];
        const closeTop = () => {
          const pops = document.querySelectorAll('body > .ps-popup, body > .ps-overlay');
          const top = pops[pops.length - 1];
          if (!top) return;
          top.remove();
          if (window.app.reconnectPending) {
            window.app.reconnectPending = false;
            document.body.append(document.getElementById('rc').content.cloneNode(true));
          }
        };
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { window.__events.push('key:Escape'); closeTop(); } });
        document.addEventListener('click', (e) => {
          const b = e.target.closest('button');
          if (!b) return;
          window.__events.push('click:' + b.textContent.trim());
          if (b.name === 'close') closeTop();
        }, true);
      </script>`;
    await serveClient([page1]);
    const conn = await connectionState(page);
    assert.equal(conn.disconnected, true);
    assert.equal(conn.popup, undefined, 'the reconnect popup is not shown yet');
    await assert.rejects(login(site, 'ReviewerX', undefined, { timeoutMs: 3000 }), (e: unknown) => e instanceof SiteActionError && /^Stopped: the client is disconnected from the game server/.test(e.message));
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __events: string[] }).__events), [], 'no Escape, no "Work offline", no "Choose name"');
    assert.equal(await page.evaluate(() => (window as unknown as { app: { reconnectPending: boolean } }).app.reconnectPending), true, 'the reconnect prompt is still to come');
  });

  it('S5: reconnect waits for the connection, the restored name and the battles, not just for the page', async () => {
    const id = 'battle-gen9randombattle-7';
    // after the reload the client first gets a guest name, then the login server restores "Tester",
    // then the server re-joins the battle
    const loads = await serveClient([
      appStub({ name: 'Tester', named: true, disconnected: true, loaded: true }) + battleRoom(id) + reconnectPopup(),
      appStub({
        name: '',
        script: `
          setTimeout(() => { app.user.attrs = { name: 'Guest 17', named: false }; }, 300);
          setTimeout(() => { app.user.loaded = true; }, 500);
          setTimeout(() => { app.user.attrs = { name: 'Tester', named: true }; }, 900);
          setTimeout(() => document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(battleRoom(id))}), 1300);`,
      }),
    ]);
    const msg = await reconnect(site, { timeoutMs: 15_000 });
    assert.equal(msg, `Clicked "Reconnect" (the page reloaded); connected again as Tester. Open again: ${id}. Take a fresh observation (element refs have changed).`);
    assert.equal(loads(), 2);
  });

  it('S5: reconnect says so when a chosen name is not restored (you only spectate your battles then)', async () => {
    const id = 'battle-gen9randombattle-8';
    await serveClient([
      appStub({ name: 'Tester', named: true, disconnected: true, loaded: true }) + battleRoom(id) + battleRoom('battle-gen9ou-9') + reconnectPopup(),
      appStub({ name: 'Guest 3', script: 'setTimeout(() => { app.user.loaded = true; }, 200);' }) + battleRoom(id),
    ]);
    const started = Date.now();
    const msg = await reconnect(site, { timeoutMs: 15_000 });
    assert.match(msg, /^Clicked "Reconnect" \(the page reloaded\); connected again as Guest 3 \(a guest name\)\. /);
    assert.match(msg, /You were Tester before and the client did not restore that name, so you only spectate your battles now: log in again as Tester/);
    assert.match(msg, new RegExp(`Open again: ${id} \\(as a spectator until you log in again\\)\\. Not open any more: battle-gen9ou-9 – navigate to its room id`));
    assert.ok(Date.now() - started < 8000, 'does not wait long once the client has given up restoring the name');
  });

  it('S5: a "Reconnect" click that does not reload falls back to reloading; no popup (Work offline) → reload', async () => {
    let loads = await serveClient([
      appStub({ name: 'Guest 1', disconnected: true, loaded: true }) + reconnectPopup({ reloads: false }),
      appStub({ name: 'Guest 2', loaded: true }),
    ]);
    const started = Date.now();
    assert.equal(
      await reconnect(site, { timeoutMs: 15_000 }),
      'Clicked "Reconnect", but the page did not reload, so reloaded it; connected again as Guest 2 (a guest name). Take a fresh observation (element refs have changed).',
    );
    assert.equal(loads(), 2);
    assert.ok(Date.now() - started < 8000, `the fallback came quickly (${Date.now() - started} ms)`);
    // "Work offline" removed the popup: there is nothing to click, so reload
    loads = await serveClient([appStub({ name: 'Guest 1', disconnected: true, loaded: true }), appStub({ name: 'Guest 5', loaded: true })]);
    assert.match(await reconnect(site, { timeoutMs: 10_000 }), /^Reloaded the page \(there was no "Reconnect" button to click\); connected again as Guest 5 \(a guest name\)\./);
    assert.equal(loads(), 2);
    // force: reload even when connected
    assert.match(await reconnect(site, { force: true, timeoutMs: 10_000 }), /^Reloaded the page; connected again as Guest 5/);
    assert.equal(loads(), 3);
  });

  it('S5: reconnect reports clearly when the client is still not connected', async () => {
    // the server stays down: after "Reconnect" the client shows "Couldn't connect to server! [Retry]"
    let loads = await serveClient([appStub({ name: 'Tester', named: true, disconnected: true }) + reconnectPopup(), appStub({ disconnected: true }) + CANT_CONNECT]);
    let started = Date.now();
    await assert.rejects(reconnect(site, { timeoutMs: 20_000 }), (e: unknown) => {
      assert.ok(e instanceof SiteActionError);
      // F9: the time actually waited (the client gave up at once), not the 20 s timeout
      assert.match(e.message, /^Clicked "Reconnect" \(the page reloaded\), but the client is still NOT connected to the game server \(it gave up after [0-7]s\)\. It shows: "Couldn't connect to server! \[Retry\] \[Work offline\]"\. The server may be down/);
      return true;
    });
    assert.ok(Date.now() - started < 8000, 'gives up at once when the client shows that it could not connect');
    assert.equal(loads(), 2);
    // ... and "Retry" in that popup is the next way back
    loads = await serveClient([appStub({ disconnected: true }) + reconnectPopup({ html: CANT_CONNECT }), appStub({ name: 'Guest 9', loaded: true })]);
    assert.match(await reconnect(site, { timeoutMs: 10_000 }), /^Clicked "Retry" \(the page reloaded\); connected again as Guest 9/);
    // no name ever comes (the socket never opens): bounded by timeoutMs
    loads = await serveClient([appStub({ disconnected: true }) + reconnectPopup(), appStub({ name: '' })]);
    started = Date.now();
    await assert.rejects(reconnect(site, { timeoutMs: 3000 }), /the client is still NOT connected to the game server after [3-8]s\. The server may be down/);
    assert.ok(Date.now() - started < 9000, `bounded by the timeout (${Date.now() - started} ms)`);
    // the page itself does not load (no network)
    loads = await serveClient([appStub({ name: 'Tester', named: true, disconnected: true }), null]);
    await assert.rejects(reconnect(site, { timeoutMs: 10_000 }), (e: unknown) => {
      assert.ok(e instanceof SiteActionError);
      assert.match(e.message, /^Reloading the page failed \(.*ERR_INTERNET_DISCONNECTED.*\)\. The client is NOT connected\. Check that the site is reachable/);
      return true;
    });
    assert.equal(loads(), 2);
    await page.unroute(`${CLIENT}**`);
  });
});
