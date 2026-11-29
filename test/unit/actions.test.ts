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
  pressKey,
  readTooltip,
  reconnect,
  screenshot,
  scroll,
  selectOption,
  typeText,
  type PageHelpers,
} from '../../src/site/actions.js';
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

  it('screenshot: viewport and single element as base64 PNG', async () => {
    await page.setContent('<div id="x" style="width:120px;height:40px;background:#c00">x</div>');
    const shot = await screenshot(site);
    assert.equal(shot.mediaType, 'image/png');
    assert.ok(Buffer.from(shot.data, 'base64').subarray(1, 4).toString() === 'PNG');
    const el = await screenshot(site, { ref: await refOf(page, '#x') });
    const png = Buffer.from(el.data, 'base64');
    assert.equal(png.readUInt32BE(16), 120, 'element width');
    assert.equal(png.readUInt32BE(20), 40, 'element height');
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

  it('ui-2: the "You have been disconnected" popup is never Escaped away; Reconnect is the way back', async () => {
    const page2 = `
      <div class="tabbar maintabbar"><div class="inner"><ul>
        <li><a class="roomtab button cur" href="/">Home</a></li>
        <li><a class="roomtab button" href="/lobby"><span>Lobby</span></a></li>
      </ul></div></div>
      <div class="ps-room" id="room-">home <button id="under">Battle!</button></div>
      <div class="ps-room" id="room-lobby" style="display:none">lobby</div>
      ${fixture('lobby/reconnect-popup.html')}
      <script>
        // like the client: Escape closes the topmost popup, "Reconnect" reloads the page
        window.__escapes = 0;
        document.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape') return;
          window.__escapes++;
          const o = document.querySelectorAll('.ps-overlay');
          if (o.length) o[o.length - 1].remove();
        });
        document.querySelector('.ps-popup form').addEventListener('submit', (e) => { e.preventDefault(); location.reload(); });
      </script>`;
    await page.setContent(page2);
    const conn = await connectionState(page);
    assert.equal(conn.disconnected, true);
    assert.match(conn.popup?.text ?? '', /You have been disconnected.*\[Reconnect\] \[Work offline\]/);
    const isDisconnectedError = (e: unknown) => e instanceof SiteActionError && /disconnected from the game server.*Reconnect.*\(ref e\d+/.test(e.message);
    await assert.rejects(dismissBlockingPopups(page), isDisconnectedError);
    await assert.rejects(navigate(site, '/lobby'), isDisconnectedError);
    await assert.rejects(pressKey(site, 'Escape'), isDisconnectedError);
    await assert.rejects(click(site, await refOf(page, '#under')), isDisconnectedError);
    assert.equal(await page.evaluate(() => (window as unknown as { __escapes: number }).__escapes), 0, 'Escape was never pressed');
    assert.equal(await page.locator('.ps-popup').count(), 1, 'the popup is still there');
    // the human way back: click "Reconnect" (the client reloads the page)
    assert.match(await reconnect(site, { timeoutMs: 10_000 }), /^Clicked "Reconnect" \(the page reloaded\); connected again/);
    assert.equal(await page.locator('.ps-popup').count(), 0);
    assert.equal((await connectionState(page)).disconnected, false);
    assert.match(await reconnect(site), /connected; nothing to do/);
  });
});
