/**
 * The operator's format rule (ToolPolicy.allowedFormats): formatAllowed / formatRefusal, and every
 * place it is enforced – chat commands, clicks (ElementContext.challengeFormat, read by guardProbe on
 * fixture DOMs of an incoming challenge, a draft and the main menu), the challenge / accept_challenge /
 * find_battle tools, the goal message, the MCP policy text and the CLI's --formats.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { CliError, parseCli } from '../../src/cli.js';
import type { SiteData } from '../../src/data/site-data.js';
import {
  LADDER_DISABLED,
  MATCHMAKING_DISABLED,
  chatTextRefusal,
  clickRefusal,
  describeAllowedFormats,
  formatAllowed,
  formatRefusal,
  keyRefusal,
  probeGuard,
  probePage,
  type ElementContext,
} from '../../src/llm/policy-guard.js';
import { goalMessage } from '../../src/llm/prompt.js';
import { DEFAULT_POLICY, runTool, type ToolContext, type ToolPolicy } from '../../src/llm/tool-types.js';
import { createToolContext, createTools, toolByName } from '../../src/llm/tools.js';
import { describePolicy, mcpInstructions } from '../../src/mcp/server.js';
import { acceptChallenge } from '../../src/site/lobby.js';
import { ShowdownSite, installEvalShim, launchBrowser, resolveSiteOptions } from '../../src/site/site.js';
import { silentLogger } from '../../src/util/logger.js';
import { psRoot } from '../../src/dev/local-server.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const tools = createTools();
const RANDOM: ToolPolicy = { ...DEFAULT_POLICY, allowedFormats: ['random'] };
const OU: ToolPolicy = { ...DEFAULT_POLICY, allowedFormats: ['gen9ou'] };

async function run(ctx: ToolContext, name: string, input: unknown = {}) {
  return runTool(toolByName(tools, name)!, ctx, input);
}

/** A site object for tests where the tool must refuse before touching the page. */
function fakeSite(): ShowdownSite {
  const options = resolveSiteOptions({ proxy: null });
  return {
    logger: silentLogger,
    options,
    clientUrl: options.clientUrl,
    roomUrl: (id: string) => `${options.clientUrl}${id}`,
    get page(): never {
      throw new Error('the page must not be touched in this test');
    },
    async currentUser() {
      return { name: 'Bot', named: true };
    },
  } as unknown as ShowdownSite;
}

/** An ElementContext with defaults. */
function el(over: Partial<ElementContext> = {}): ElementContext {
  return {
    tag: 'button', name: '', type: 'submit', label: '', pmUser: null, room: null, popupText: null, chatBox: false, inMainMenu: false,
    inLog: false, tournament: null, textEntry: false, password: false, value: null, valueTruncated: false, selectionStart: null,
    selectionEnd: null, sendText: null, formSendText: null, submits: true, implicitSubmits: [], workOffline: false, challengeFormat: null, ...over,
  };
}

describe('formatAllowed / formatRefusal', () => {
  it('without a restriction every format is allowed (current behaviour)', () => {
    for (const f of ['gen9ou', 'gen9randombattle@@@Best of = 3', '', undefined, null]) assert.equal(formatAllowed(DEFAULT_POLICY, f), true, String(f));
    assert.equal(formatAllowed({ allowedFormats: [] }, 'gen9ou'), true);
    assert.equal(formatRefusal(DEFAULT_POLICY, 'gen9ou', 'challenge'), undefined);
  });

  it('"random" means any two-player, single-game format whose id contains "random"', () => {
    for (const f of ['gen9randombattle', 'gen9randomdoublesbattle', 'gen8randombattle', 'gen9babyrandombattle', '[Gen 9] Random Battle', 'Random Battle', 'GEN9RANDOMBATTLE']) {
      assert.equal(formatAllowed(RANDOM, f), true, f);
    }
    for (const f of ['gen9ou', 'gen9battlefactory', '[Gen 9] OU', '', '   ', undefined, null, '---']) assert.equal(formatAllowed(RANDOM, f), false, String(f));
    // F2: 4-player formats (a challenge battle waits for more players) and built-in best-of series are left out
    for (const f of ['gen9freeforallrandombattle', 'gen9multirandombattle', 'gen8multirandombattle', 'gen8freeforallrandombattle', 'gen9chimera1v1randombattlebo5', '[Gen 9] Free-For-All Random Battle']) {
      assert.equal(formatAllowed(RANDOM, f), false, f);
    }
    assert.equal(formatAllowed({ allowedFormats: ['gen9multirandombattle'] }, 'gen9multirandombattle'), true, 'named explicitly (play/mcp): allowed');
  });

  it('F2: the "random" token covers exactly the two-player, single-game random formats of the installed server', () => {
    const req = createRequire(import.meta.url);
    const { Dex } = req(path.join(psRoot(), 'dist', 'sim', 'dex.js')) as { Dex: { formats: { all(): Array<{ id: string; gameType: string; ruleset?: string[] }> } } };
    let checked = 0;
    for (const f of Dex.formats.all()) {
      if (!f.id.includes('random')) continue;
      const bestOf = (f.ruleset ?? []).some((r) => /^Best of = \d+$/i.test(r));
      const oneVsOne = f.gameType !== 'freeforall' && f.gameType !== 'multi' && !bestOf;
      assert.equal(formatAllowed(RANDOM, f.id), oneVsOne, `${f.id} (${f.gameType}${bestOf ? ', best-of' : ''})`);
      checked++;
    }
    assert.ok(checked > 20, `${checked} random formats`);
  });

  it('format ids are compared by toID (an id without a generation is gen 9, as the client reads it); custom rules are never allowed', () => {
    assert.equal(formatAllowed(OU, 'gen9ou'), true);
    assert.equal(formatAllowed(OU, '[Gen 9] OU'), true);
    assert.equal(formatAllowed(OU, 'OU'), true);
    assert.equal(formatAllowed({ allowedFormats: ['OU'] }, 'gen9ou'), true);
    assert.equal(formatAllowed(OU, 'gen8ou'), false);
    assert.equal(formatAllowed(OU, 'gen9randombattle'), false);
    assert.equal(formatAllowed(OU, 'gen9ou@@@!Team Preview'), false);
    assert.equal(formatAllowed(RANDOM, 'gen9randombattle@@@Best of = 3'), false);
    const both: ToolPolicy = { ...DEFAULT_POLICY, allowedFormats: ['random', 'gen9ou'] };
    assert.equal(formatAllowed(both, 'gen9ou'), true);
    assert.equal(formatAllowed(both, 'gen8randombattle'), true);
    assert.equal(formatAllowed(both, 'gen9uu'), false);
  });

  it('the refusal says which formats are allowed and what to do instead', () => {
    const acc = formatRefusal(RANDOM, 'gen9ou', 'accept challenges')!;
    assert.match(acc, /only allows these formats: any two-player Random Battle format \(format ids containing "random", e\.g\. gen9randombattle or gen9randomdoublesbattle; not Free-For-All, Multi or best-of "boN" formats\)/);
    assert.match(acc, /"gen9ou" is not one of them\. Reject that challenge instead \(its Reject button, or reject_challenge\)\./);
    assert.match(formatRefusal(OU, 'gen9randombattle', 'challenge')!, /only allows these formats: gen9ou\. You may only challenge in them\. "gen9randombattle" is not one of them\. Challenge in one of those formats instead/);
    assert.match(formatRefusal(RANDOM, 'gen9randombattle@@@Best of = 3', 'challenge')!, /has custom rules \(after "@@@"\), which are not allowed/);
    assert.match(formatRefusal(RANDOM, null, 'accept challenges')!, /The format could not be read, so it cannot be checked/);
    assert.match(formatRefusal(RANDOM, 'gen9ou', 'search the ladder')!, /Choose one of those formats first/);
    assert.equal(
      describeAllowedFormats(['random', 'gen9ou', 'GEN9OU']),
      'any two-player Random Battle format (format ids containing "random", e.g. gen9randombattle or gen9randomdoublesbattle; not Free-For-All, Multi or best-of "boN" formats), gen9ou',
    );
  });
});

describe('chat commands under a format restriction', () => {
  it('/challenge USER, FORMAT (and its aliases, wrapped too) is checked; "/challenge USER" only opens the draft form', () => {
    for (const t of ['/challenge Friend, gen9ou', '/chal Friend, gen9ou', '/chall friend,gen9ou', '/msgroom lobby, /challenge Friend, gen9ou', '/challenge Friend, gen9randombattle@@@Best of = 3']) {
      assert.match(chatTextRefusal(RANDOM, t) ?? '', /only allows these formats: any two-player Random Battle format/, t);
    }
    for (const t of ['/challenge Friend, gen9randombattle', '/challenge Friend, [Gen 9] Random Battle', '/challenge Friend', '/chal Friend']) {
      assert.equal(chatTextRefusal(RANDOM, t), undefined, t);
    }
    // in a PM box "/challenge FORMAT" challenges the partner in FORMAT
    assert.match(chatTextRefusal(RANDOM, '/challenge gen9ou', {}, { pmUser: 'friend' }) ?? '', /"gen9ou" is not one of them/);
    assert.equal(chatTextRefusal(RANDOM, '/challenge gen9randombattle', {}, { pmUser: 'friend' }), undefined);
    assert.equal(chatTextRefusal(RANDOM, '/challenge', {}, { pmUser: 'friend' }), undefined);
    // the opponent rule still comes first
    assert.match(chatTextRefusal({ ...RANDOM, allowedOpponents: ['Friend'] }, '/challenge Stranger, gen9randombattle') ?? '', /only challenge these users: Friend/);
  });

  it("/makecustomchallenge's format is checked, and its rules count as custom rules", () => {
    assert.match(chatTextRefusal(RANDOM, '/makecustomchallenge user=Friend | format=gen9ou') ?? '', /"gen9ou" is not one of them/);
    assert.equal(chatTextRefusal(RANDOM, '/makecustomchallenge user=Friend | format=gen9randombattle'), undefined);
    assert.match(chatTextRefusal(RANDOM, '/makecustomchallenge user=Friend | format=gen9randombattle | sleepclausemod=') ?? '', /custom rules/);
    assert.match(chatTextRefusal(RANDOM, '/makecustomchallenge user=Friend') ?? '', /could not be read/);
  });

  it('/accept cannot tell its format: refused with a hint to accept_challenge / the Accept button (only under a restriction)', () => {
    for (const [t, box] of [['/accept Friend', {}], ['/accept', {}], ['/acc-ept friend', {}], ['/acceptbattle friend', {}], ['/msgroom lobby, /accept Friend', {}], ['/accept', { pmUser: 'friend' }]] as const) {
      assert.match(chatTextRefusal(RANDOM, t, {}, box) ?? '', /cannot tell which format it accepts.*Use accept_challenge or the challenge's Accept button instead/, t);
    }
    assert.equal(chatTextRefusal(DEFAULT_POLICY, '/accept Friend'), undefined, 'unchanged without a restriction');
    assert.equal(chatTextRefusal({ ...DEFAULT_POLICY, allowedOpponents: ['Friend'] }, '/accept Friend'), undefined);
  });

  it('/search FORMAT needs allowLadder and an allowed format; tournaments need no restriction at all', () => {
    const ladder: ToolPolicy = { ...RANDOM, allowLadder: true };
    assert.equal(chatTextRefusal(RANDOM, '/search gen9randombattle'), LADDER_DISABLED);
    assert.match(chatTextRefusal(ladder, '/search gen9ou') ?? '', /You may only search the ladder in them\. "gen9ou" is not one of them/);
    assert.match(chatTextRefusal(ladder, '/battle! gen9ou') ?? '', /"gen9ou" is not one of them/);
    assert.equal(chatTextRefusal(ladder, '/search gen9randombattle'), undefined);
    assert.equal(chatTextRefusal(ladder, '/search'), undefined, '"/search" alone cancels the searches');
    assert.equal(chatTextRefusal(ladder, '/tour join'), MATCHMAKING_DISABLED);
    assert.equal(chatTextRefusal({ ...DEFAULT_POLICY, allowLadder: true }, '/tour join'), undefined, 'unchanged without a restriction');
    assert.match(MATCHMAKING_DISABLED, /formats/);
  });
});

describe('clickRefusal with challengeFormat', () => {
  it('Accept / Challenge check the challenge form\'s format; an unreadable one is refused', () => {
    assert.match(clickRefusal(RANDOM, el({ name: 'acceptChallenge', pmUser: 'friend', challengeFormat: 'gen9ou' })) ?? '', /accept challenges in them\. "gen9ou" is not one of them\. Reject that challenge/);
    assert.equal(clickRefusal(RANDOM, el({ name: 'acceptChallenge', pmUser: 'friend', challengeFormat: 'gen9randombattle' })), undefined);
    assert.match(clickRefusal(RANDOM, el({ name: 'acceptChallenge', pmUser: 'friend', challengeFormat: null })) ?? '', /could not be read/);
    assert.match(clickRefusal(RANDOM, el({ name: 'acceptChallenge', pmUser: 'friend' })) ?? '', /could not be read/, 'missing = unknown');
    assert.match(clickRefusal(RANDOM, el({ name: 'makeChallenge', pmUser: 'friend', challengeFormat: 'gen9randombattle@@@Best of = 3' })) ?? '', /custom rules/);
    assert.equal(clickRefusal(RANDOM, el({ name: 'makeChallenge', pmUser: 'friend', challengeFormat: 'gen9randomdoublesbattle' })), undefined);
    // the opponent rule first, then the format
    assert.match(clickRefusal({ ...RANDOM, allowedOpponents: ['Friend'] }, el({ name: 'acceptChallenge', pmUser: 'stranger', challengeFormat: 'gen9randombattle' })) ?? '', /only accept challenges from these users/);
    // no restriction: the format does not matter
    assert.equal(clickRefusal(DEFAULT_POLICY, el({ name: 'acceptChallenge', pmUser: 'x', challengeFormat: null })), undefined);
  });

  it('the ladder search button needs allowLadder and an allowed main-menu format', () => {
    assert.equal(clickRefusal(RANDOM, el({ name: 'search', inMainMenu: true, challengeFormat: 'gen9randombattle' })), LADDER_DISABLED);
    const ladder: ToolPolicy = { ...RANDOM, allowLadder: true };
    assert.match(clickRefusal(ladder, el({ name: 'search', inMainMenu: true, challengeFormat: 'gen9ou' })) ?? '', /search the ladder in them/);
    assert.match(clickRefusal(ladder, el({ name: 'search', inMainMenu: true, challengeFormat: null })) ?? '', /could not be read/);
    assert.equal(clickRefusal(ladder, el({ name: 'search', inMainMenu: true, challengeFormat: 'gen9randombattle' })), undefined);
    assert.equal(clickRefusal({ ...DEFAULT_POLICY, allowLadder: true }, el({ name: 'search', inMainMenu: true })), undefined);
    // open games and tournaments pick formats nobody checked
    assert.equal(clickRefusal(ladder, el({ name: 'joinBattle' })), MATCHMAKING_DISABLED);
    assert.equal(clickRefusal(ladder, el({ tournament: 'join', label: 'Join' })), MATCHMAKING_DISABLED);
  });
});

describe('guardProbe reads challengeFormat like the client (fixture DOMs, real page)', () => {
  let browser: Browser;
  let page: Page;
  before(async () => {
    browser = await launchBrowser({ proxy: null });
    page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    await installEvalShim(page);
  });
  after(async () => {
    await browser?.close();
  });

  it('an incoming challenge: the PM window\'s format button (also through Enter on the spectators checkbox)', async () => {
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu"></div>${fixture('dom-probe/challenge-pm-receiver.html')}</div></body>`);
    const accept = page.locator('.pm-window[data-userid=probealpha] button[name=acceptChallenge]');
    const r = (await probeGuard(accept, { kind: 'self' })).target!;
    assert.equal(r.challengeFormat, 'gen9randombattle');
    assert.equal(r.pmUser, 'probealpha');
    assert.equal(clickRefusal(RANDOM, r), undefined);
    assert.match(clickRefusal(OU, r) ?? '', /"gen9randombattle" is not one of them\. Reject that challenge/);
    // Enter on the checkbox submits the form with Accept
    await page.focus('.pm-window[data-userid=probealpha] input[name=private]');
    const focus = await probePage(page, { kind: 'focus' });
    assert.equal(focus.target?.implicitSubmits.find((b) => b.name === 'acceptChallenge')?.challengeFormat, 'gen9randombattle');
    assert.match(keyRefusal(OU, 'Enter', focus) ?? '', /"gen9randombattle" is not one of them/);
    assert.equal(keyRefusal(RANDOM, 'Enter', focus), undefined);
    // a challenge with custom rules (the client keeps them in the button's value)
    await page.locator('.pm-window[data-userid=probealpha] button[name=format]').evaluate((b) => ((b as HTMLButtonElement).value = 'gen9randombattle@@@Best of = 3'));
    assert.match(clickRefusal(RANDOM, (await probeGuard(accept, { kind: 'self' })).target) ?? '', /custom rules/);
  });

  it('a draft: its format plus the custom rules its checkboxes add, as makeChallenge sends them', async () => {
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu"></div>${fixture('dom-probe/challenge-pm-sender.html')}</div></body>`);
    const make = page.locator('.pm-window[data-userid=probebeta] button[name=makeChallenge]');
    assert.equal((await probeGuard(make, { kind: 'self' })).target?.challengeFormat, 'gen9randombattle');
    await page.locator('.pm-window[data-userid=probebeta] input[name=bestof]').evaluate((c) => ((c as HTMLInputElement).checked = true));
    await page.locator('.pm-window[data-userid=probebeta] input[name=terapreview]').evaluate((c) => ((c as HTMLInputElement).checked = true));
    const ticked = (await probeGuard(make, { kind: 'self' })).target!;
    assert.equal(ticked.challengeFormat, 'gen9randombattle@@@Best of = 3, Tera Type Preview');
    assert.match(clickRefusal(RANDOM, ticked) ?? '', /custom rules/);
    // a format button that is not the challenge form's (e.g. in a bot's message) does not count
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="pmbox"><div class="pm-window" data-userid="bot">
      <div class="pm-log"><div class="inner"><div class="chat chatmessage-bot"><button name="format" value="gen9randombattle">x</button></div></div></div>
      <button name="makeChallenge" id="mk">Challenge</button></div></div></div></body>`);
    assert.equal((await probeGuard(page.locator('#mk'), { kind: 'self' })).target?.challengeFormat, null);
  });

  it('the main menu search button: the format selected on the main menu', async () => {
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu">${fixture('dom-probe/mainmenu.html')}</div></div></body>`);
    const search = (await probeGuard(page.locator('.mainmenu form[data-search] button[name=search]').first(), { kind: 'self' })).target!;
    assert.equal(search.challengeFormat, 'gen9randombattle');
    assert.equal(clickRefusal({ ...RANDOM, allowLadder: true }, search), undefined);
    assert.match(clickRefusal({ ...OU, allowLadder: true }, search) ?? '', /search the ladder in them/);
  });

  it('accept_challenge checks the challenge\'s format (also right before the click); the fake battle room opens on Accept', async () => {
    const html = `<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu"></div>${fixture('dom-probe/challenge-pm-receiver.html')}</div>
      <script>
        window.__accepted = 0;
        // the battle's protocol lines as the client keeps them (the started battle's format is checked too)
        window.app = { rooms: { 'battle-gen9randombattle-77': { battle: { stepQueue: ['|gen|9', '|tier|[Gen 9] Random Battle'] } } } };
        document.querySelector('button[name=acceptChallenge]').addEventListener('click', (e) => {
          e.preventDefault();
          window.__accepted++;
          e.currentTarget.disabled = true;
          const room = document.createElement('div');
          room.className = 'ps-room';
          room.id = 'room-battle-gen9randombattle-77';
          document.body.appendChild(room);
        });
      </script></body>`;
    const options = resolveSiteOptions({ proxy: null });
    const site = {
      page,
      logger: silentLogger,
      options,
      clientUrl: options.clientUrl,
      roomUrl: (id: string) => `${options.clientUrl}${id}`,
      async currentUser() {
        return { name: 'Bot', named: true };
      },
    } as unknown as ShowdownSite;
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const ou = createToolContext({ site, data: {} as SiteData, policy: { allowedFormats: ['gen9ou'] } });
    const refused = await run(ou, 'accept_challenge', { from: 'ProbeAlpha' });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /only allows these formats: gen9ou\. You may only accept challenges in them\. "gen9randombattle" is not one of them\. Reject that challenge/);
    assert.equal(await page.evaluate(() => (window as unknown as { __accepted: number }).__accepted), 0, 'nothing was clicked');
    // the lobby macro refuses at the click when its check says no
    await assert.rejects(acceptChallenge(site, 'ProbeAlpha', { check: () => 'Not this one.' }), /Not this one\./);
    assert.equal(await page.evaluate(() => (window as unknown as { __accepted: number }).__accepted), 0);
    // an allowed format is accepted (without `from`: the first challenge in an allowed format)
    const random = createToolContext({ site, data: {} as SiteData, policy: { allowedFormats: ['random'] } });
    const ok = await run(random, 'accept_challenge', {});
    assert.equal(ok.isError, undefined, ok.text);
    assert.match(ok.text, /Accepted ProbeAlpha's challenge\. Battle started: battle-gen9randombattle-77/);
    assert.equal(await page.evaluate(() => (window as unknown as { __accepted: number }).__accepted), 1);
  });

  it('find_battle without a format checks the format selected on the main menu', async () => {
    await page.setContent(`<!doctype html><body><div class="ps-room" id="room-"><div class="mainmenu">${fixture('dom-probe/mainmenu.html')}</div></div></body>`);
    const options = resolveSiteOptions({ proxy: null });
    const site = { page, logger: silentLogger, options, clientUrl: options.clientUrl, async currentUser() { return { name: 'Bot', named: true }; } } as unknown as ShowdownSite;
    const ctx = createToolContext({ site, data: {} as SiteData, policy: { allowLadder: true, allowedFormats: ['gen9ou'] } });
    const r = await run(ctx, 'find_battle', {});
    assert.equal(r.isError, true);
    assert.match(r.text, /search the ladder in them\. "gen9randombattle" is not one of them/);
  });
});

describe('tools refuse before touching the page', () => {
  it('challenge needs an allowed format (and one at all)', async () => {
    const ctx = createToolContext({ site: fakeSite(), policy: { allowedFormats: ['random'] } });
    const none = await run(ctx, 'challenge', { user: 'Friend' });
    assert.equal(none.isError, true);
    assert.match(none.text, /only allows these formats: any two-player Random Battle format.*Pass format \(e\.g\. "gen9randombattle"\)/);
    const ou = await run(ctx, 'challenge', { user: 'Friend', format: 'gen9ou' });
    assert.match(ou.text, /"gen9ou" is not one of them\. Challenge in one of those formats instead/);
    const ok = await run(ctx, 'challenge', { user: 'Friend', format: 'gen9randombattle' });
    assert.match(ok.text, /the page must not be touched/, 'an allowed format goes on to the page');
    // no restriction: no format needed
    const free = await run(createToolContext({ site: fakeSite() }), 'challenge', { user: 'Friend' });
    assert.match(free.text, /the page must not be touched/);
  });

  it('find_battle checks the format it is given', async () => {
    const ctx = createToolContext({ site: fakeSite(), policy: { allowLadder: true, allowedFormats: ['random'] } });
    const r = await run(ctx, 'find_battle', { format: 'gen9ou' });
    assert.equal(r.isError, true);
    assert.match(r.text, /search the ladder in them\. "gen9ou" is not one of them/);
    assert.equal((await run(createToolContext({ site: fakeSite(), policy: { allowedFormats: ['random'] } }), 'find_battle', { format: 'gen9randombattle' })).text, LADDER_DISABLED);
  });
});

describe('prompts, MCP text and the CLI', () => {
  it('the goal message and the MCP instructions state the allowed formats', () => {
    const g = goalMessage({ goal: 'x', allowLadder: false, allowChat: false, allowedFormats: ['random'] });
    assert.match(g, /Only play these formats: any two-player Random Battle format \(format ids containing "random", e\.g\. gen9randombattle or gen9randomdoublesbattle; not Free-For-All, Multi or best-of "boN" formats\)\. Reject challenges in other formats/);
    assert.doesNotMatch(goalMessage({ goal: 'x', allowLadder: false, allowChat: false }), /Only play these formats/);
    assert.match(describePolicy({ ...DEFAULT_POLICY, allowedFormats: ['gen9ou', 'random'] }), /formats restricted to gen9ou, any two-player Random Battle format .*\(no custom rules\)/);
    assert.match(describePolicy(DEFAULT_POLICY), /any format/);
    assert.match(mcpInstructions({ ...DEFAULT_POLICY, allowedFormats: ['random'] }), /- Only play these formats: any two-player Random Battle format.*challenge, accept_challenge and find_battle refuse them/);
    assert.doesNotMatch(mcpInstructions(DEFAULT_POLICY), /Only play these formats/);
  });

  it('play and mcp take --formats; play\'s format must be one of them', () => {
    const play = parseCli(['play', '--challenge', 'Friend', '--formats', 'random'], {});
    assert.ok(play.command === 'play');
    assert.deepEqual(play.options.formats, ['random']);
    const both = parseCli(['play', '--challenge', 'Friend', '--formats', ' Random , gen9OU,gen9ou ', '--format', 'gen9ou'], {});
    assert.ok(both.command === 'play');
    assert.deepEqual(both.options.formats, ['random', 'gen9ou']);
    assert.throws(() => parseCli(['play', '--challenge', 'Friend', '--formats', 'gen9ou'], {}), (e: unknown) => e instanceof CliError && e.exitCode === 2 && /--format gen9randombattle is not one of the allowed --formats \(gen9ou\).*default is gen9randombattle/.test(e.message));
    assert.throws(() => parseCli(['play', '--challenge', 'Friend', '--formats', ','], {}), /--formats needs a comma-separated list/);
    assert.throws(() => parseCli(['play', '--challenge', 'Friend', '--formats', 'gen9randombattle@@@Best of = 3'], {}), /without custom rules/);
    const unset = parseCli(['play', '--challenge', 'Friend'], {});
    assert.ok(unset.command === 'play');
    assert.equal(unset.options.formats, undefined, 'no restriction without --formats');
    const mcp = parseCli(['mcp', '--formats', 'random,gen9ou'], {});
    assert.ok(mcp.command === 'mcp');
    assert.deepEqual(mcp.options.formats, ['random', 'gen9ou']);
  });
});
