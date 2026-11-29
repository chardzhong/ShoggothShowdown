import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright';
import {
  parseFieldLines,
  parseFieldTooltip,
  parseTeamIconLabel,
  readBattleTooltip,
  renderBattle,
  scrapeBattle,
  type ActivePokemonDetail,
  type MoveButtonDetail,
  type TargetButtonView,
} from '../../src/site/battle.js';
import { REF_ATTR } from '../../src/site/refs.js';
import { installEvalShim, launchBrowser } from '../../src/site/site.js';
import type { BattleObservation } from '../../src/types.js';
import { stripChoiceToken } from '../helpers/battle-pair.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const roomIdOf = (html: string) => /id="room-(battle-[^"]+)"/.exec(html)![1];

describe('battle: pure parsers', () => {
  it('parses team icon labels', () => {
    assert.deepEqual(parseTeamIconLabel('Not revealed'), { name: 'Not revealed', state: 'unrevealed' });
    assert.deepEqual(parseTeamIconLabel('Bellibolt (active)'), { name: 'Bellibolt', state: 'active' });
    assert.deepEqual(parseTeamIconLabel('Iron Crown (fainted)'), { name: 'Iron Crown', state: 'fainted', hpPercent: 0 });
    assert.deepEqual(parseTeamIconLabel('Zangoose (40%|tox)'), { name: 'Zangoose', state: 'healthy', hpPercent: 40, status: 'tox' });
    assert.deepEqual(parseTeamIconLabel('Slowking (par)'), { name: 'Slowking', state: 'healthy', status: 'par' });
    assert.deepEqual(parseTeamIconLabel('Kingambit (120/270)'), { name: 'Kingambit', state: 'healthy', hpPercent: 44.4 });
    assert.deepEqual(parseTeamIconLabel('Ogerpon (Ogerpon-Hearthflame) (active)'), { name: 'Ogerpon (Ogerpon-Hearthflame)', state: 'active' });
    assert.deepEqual(parseTeamIconLabel('Sparky (Pikachu)'), { name: 'Sparky (Pikachu)', state: 'healthy' });
    assert.equal(parseTeamIconLabel('Unrevealed Illusion user').state, 'unrevealed');
  });

  it('splits the weather box into weather, terrain, field and side conditions', () => {
    const f = parseFieldLines(
      [
        { text: 'Sun (5 turns)' },
        { text: 'Electric Terrain (4 or 7 turns)' },
        { text: 'Trick Room (3 turns)' },
        { text: 'Reflect (5 turns)' },
        { text: "Foe's Light Screen (2 turns)" },
      ],
      'weather sunnydayweather',
    );
    assert.equal(f.weather, 'Sun (5 turns)');
    assert.equal(f.terrain, 'Electric Terrain (4 or 7 turns)');
    assert.deepEqual(f.conditions, ['Trick Room (3 turns)']);
    assert.deepEqual(f.yourSide, ['Reflect (5 turns)']);
    assert.deepEqual(f.foeSide, ['Light Screen (2 turns)']);
    // no weather: a pseudo-weather first must not be taken as weather
    const g = parseFieldLines([{ text: 'Gravity (5 turns)' }], 'weather');
    assert.equal(g.weather, undefined);
    assert.deepEqual(g.conditions, ['Gravity (5 turns)']);
    assert.equal(parseFieldLines([{ text: 'Rain (3 turns)', struck: true }]).weather, 'Rain (3 turns) (suppressed)');
  });

  it('parses the field tooltip per player', () => {
    const t = parseFieldTooltip('(no weather)\nAlice\nStealth Rock\nSpikes (2 layers)\nBob\n(no conditions)', ['Alice', 'Bob']);
    assert.equal(t.weather, undefined);
    assert.deepEqual(t.sides, { Alice: ['Stealth Rock', 'Spikes (2 layers)'], Bob: [] });
    const u = parseFieldTooltip('Sandstorm (2 turns)\nGrassy Terrain (3 turns)', ['Alice', 'Bob']);
    assert.equal(u.weather, 'Sandstorm (2 turns)');
    assert.equal(u.terrain, 'Grassy Terrain (3 turns)');
  });

  it('local-test shim strips the client telemetry token from /choose only', () => {
    assert.equal(stripChoiceToken('battle-gen9randombattle-1|/choose move 1|2.40a717e18f56ab5c'), 'battle-gen9randombattle-1|/choose move 1|2');
    assert.equal(stripChoiceToken('battle-x-1|/choose switch 3, move 2 1|13.0123abcd'), 'battle-x-1|/choose switch 3, move 2 1|13');
    assert.equal(stripChoiceToken('|/challenge foo, gen9randombattle'), '|/challenge foo, gen9randombattle');
    assert.equal(stripChoiceToken('battle-x-1|/team 213|4'), 'battle-x-1|/team 213|4');
  });
});

describe('battle: scraping real client DOM', () => {
  let browser: Browser;
  let page: Page;

  before(async () => {
    browser = await launchBrowser({ proxy: null });
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.route(/^https?:/, (route) => route.abort());
    await installEvalShim(page);
  });
  after(async () => {
    await browser?.close();
  });

  async function load(html: string, extra = ''): Promise<string> {
    await page.setContent(`<!doctype html><html><body>${html}${extra}</body></html>`, { waitUntil: 'domcontentloaded' });
    return roomIdOf(html);
  }
  async function scrape(name: string, opts: { logCursor?: number; mutate?: (html: string) => string } = {}): Promise<BattleObservation> {
    let html = fixture(`battle/${name}.html`);
    if (opts.mutate) html = opts.mutate(html);
    const id = await load(html);
    return scrapeBattle(page, id, { logCursor: opts.logCursor });
  }
  async function refsExist(obs: BattleObservation): Promise<void> {
    const refs = [
      ...obs.controls.moves.map((m) => m.ref),
      ...obs.controls.switches.map((s) => s.ref),
      ...obs.controls.gimmicks.map((g) => g.ref),
      ...obs.controls.targets.map((t) => t.ref),
      ...obs.controls.other.map((o) => o.ref),
    ];
    assert.equal(new Set(refs).size, refs.length, 'refs are unique');
    for (const ref of refs) {
      assert.match(ref, /^e\d+$/);
      assert.equal(await page.locator(`[${REF_ATTR}="${ref}"]`).count(), 1, `ref ${ref} is in the DOM`);
    }
  }

  it('move decision (singles): actives, moves, gimmick, switches, refs, log', async () => {
    const obs = await scrape('singles-move');
    assert.equal(obs.controls.state, 'move');
    assert.match(obs.controls.prompt ?? '', /^What will Falinks do\? HP 246\/246$/);
    assert.equal(obs.format, '[Gen 9] Random Battle');
    assert.equal(obs.turn, 1);
    assert.equal(obs.you.player, 'ShogA7458');
    assert.equal(obs.opponent.player, 'ShogB7458');
    assert.equal(obs.title, 'ShogA7458 vs. ShogB7458');
    const me = obs.you.active[0] as ActivePokemonDetail;
    assert.equal(me.name, 'Falinks');
    assert.equal(me.level, 84);
    assert.equal(me.hpPercent, 100);
    assert.equal(me.hpText, '246/246');
    assert.match(me.ref ?? '', /^e\d+$/);
    const foe = obs.opponent.active[0] as ActivePokemonDetail;
    assert.equal(foe.name, 'Ogerpon');
    assert.equal(foe.gender, 'F');
    assert.equal(foe.hpPercent, 100);
    assert.deepEqual(
      obs.controls.moves.map((m) => [m.name, m.type, m.pp, m.disabled, (m as MoveButtonDetail).index]),
      [
        ['Knock Off', 'Dark', 'PP 32/32', false, 1],
        ['Close Combat', 'Fighting', 'PP 8/8', false, 2],
        ['No Retreat', 'Fighting', 'PP 8/8', false, 3],
        ['Iron Head', 'Steel', 'PP 24/24', false, 4],
      ],
    );
    assert.deepEqual(obs.controls.gimmicks.map((g) => [g.kind, g.label, g.checked]), [['terastallize', 'Terastallize (Dark)', false]]);
    assert.equal(obs.controls.switches.length, 6);
    assert.deepEqual(obs.controls.switches[0], { ...obs.controls.switches[0], name: 'Falinks', active: true, disabled: true, fainted: false });
    assert.ok(obs.controls.switches.slice(1).every((s) => !s.disabled && !s.active && s.hpPercent === 100));
    // your whole team comes from the switch menu; the opponent's from the sidebar
    assert.deepEqual(obs.you.team.map((t) => t.state), ['active', 'healthy', 'healthy', 'healthy', 'healthy', 'healthy']);
    assert.equal(obs.opponent.team.filter((t) => t.state === 'unrevealed').length, 5);
    assert.ok(obs.controls.other.some((e) => e.name === 'openTimer'));
    assert.deepEqual(obs.timer, { on: false });
    assert.equal(obs.ended, null);
    assert.ok(obs.newLog.includes('Turn 1'));
    assert.ok(obs.newLog.includes('Battle started between ShogA7458 and ShogB7458!'));
    assert.ok(obs.logCursor > 5);
    await refsExist(obs);
    // a second scrape keeps the same refs
    const again = await scrapeBattle(page, obs.roomId);
    assert.deepEqual(again.controls.moves.map((m) => m.ref), obs.controls.moves.map((m) => m.ref));
  });

  it('logCursor returns only newer lines; an out-of-range cursor restarts', async () => {
    const all = await scrape('singles-move', { logCursor: 0 });
    assert.ok(all.newLog.length >= 8);
    const newer = await scrapeBattle(page, all.roomId, { logCursor: all.logCursor - 2 });
    assert.ok(newer.newLog.length >= 1 && newer.newLog.length < all.newLog.length);
    assert.equal(newer.newLog[newer.newLog.length - 1], 'Turn 1');
    const none = await scrapeBattle(page, all.roomId, { logCursor: all.logCursor });
    assert.deepEqual(none.newLog, []);
    const reset = await scrapeBattle(page, all.roomId, { logCursor: all.logCursor + 50 });
    assert.equal(reset.newLog.length, all.newLog.length);
  });

  it('disabled moves (no name/value attribute), statuses and boosts', async () => {
    const obs = await scrape('singles-move', {
      mutate: (html) =>
        html
          .replace(/<button class="movebutton type-Dark has-tooltip" name="chooseMove" value="1" data-move="Knock Off" data-target="normal"/, '<button disabled="" class="movebutton has-tooltip"')
          .replace(/(<div class="statbar lstatbar[\s\S]*?<div class="status">)(<\/div>)/, '$1<span class="psn">TOX</span> <span class="good">2×&nbsp;Atk</span> <span class="bad">Confused</span> $2'),
    });
    assert.equal(obs.controls.moves[0].name, 'Knock Off');
    assert.equal(obs.controls.moves[0].disabled, true);
    assert.equal((obs.controls.moves[0] as MoveButtonDetail).index, 1);
    assert.equal((obs.controls.moves[1] as MoveButtonDetail).index, 2);
    const foe = obs.opponent.active[0]!;
    assert.equal(foe.status, 'tox');
    assert.deepEqual(foe.effects, ['2× Atk', 'Confused']);
    const text = renderBattle(obs);
    assert.match(text, /1\. \[e\d+\] Knock Off — Dark, PP 32\/32 \(DISABLED\)/);
    assert.match(text, /Ogerpon L74 \(F\) 100% TOX \[2× Atk, Confused\]/);
  });

  it('weather / terrain / side conditions from the scene', async () => {
    const obs = await scrape('singles-move', {
      mutate: (html) =>
        html.replace(
          '<div class="weather"><em></em></div>',
          `<div class="weather sunnydayweather"><em><br>Sun <small>(5 turns)</small><br>Electric Terrain <small>(4 turns)</small><br>Trick Room <small>(3 turns)</small><br>Reflect <small>(5 turns)</small><br>Foe's Light Screen <small>(2 turns)</small></em></div>`,
        ),
    });
    assert.equal(obs.field.weather, 'Sun (5 turns)');
    assert.equal(obs.field.terrain, 'Electric Terrain (4 turns)');
    assert.deepEqual(obs.field.conditions, ['Trick Room (3 turns)']);
    assert.deepEqual(obs.you.sideConditions, ['Reflect (5 turns)']);
    assert.deepEqual(obs.opponent.sideConditions, ['Light Screen (2 turns)']);
  });

  it('waiting after a choice', async () => {
    const obs = await scrape('singles-waiting');
    assert.equal(obs.controls.state, 'waiting');
    assert.match(obs.controls.statusText ?? '', /will use .+\. Waiting for opponent\.\.\./);
    assert.equal(obs.controls.moves.length, 0);
    assert.ok(obs.controls.other.some((e) => e.name === 'undoChoice' && e.label === 'Cancel'));
    assert.match(renderBattle(obs), /Now: WAITING — .*will use/);
  });

  it('forced switch', async () => {
    const obs = await scrape('singles-forced-switch');
    assert.equal(obs.controls.state, 'switch');
    assert.equal(obs.controls.prompt, 'Switch Falinks to:');
    assert.equal(obs.controls.moves.length, 0);
    const falinks = obs.controls.switches.find((s) => s.name === 'Falinks')!;
    assert.equal(falinks.fainted, true);
    assert.equal(falinks.disabled, true);
    assert.ok(obs.controls.switches.filter((s) => !s.disabled).length >= 1);
    assert.equal(obs.you.team.find((t) => t.name === 'Falinks')!.state, 'fainted');
    await refsExist(obs);
  });

  it('battle end: winner and loser views', async () => {
    const won = await scrape('singles-end-a');
    assert.equal(won.controls.state, 'ended');
    assert.deepEqual(won.ended, { winner: 'ShogA7458', youWon: true, tie: false });
    for (const n of ['saveReplay', 'instantReplay', 'closeAndMainMenu']) assert.ok(won.controls.other.some((e) => e.name === n), n);
    assert.ok(won.opponent.team.every((t) => t.state === 'fainted'));
    const lost = await scrape('preview-end-a');
    assert.equal(lost.controls.state, 'ended');
    assert.deepEqual(lost.ended, { winner: 'ShogB2954', youWon: false, tie: false });
    const text = renderBattle(won);
    assert.match(text, /RESULT: ShogA7458 won \(you won\)/);
    assert.ok(text.length < 6000, `render is compact (${text.length} chars)`);
  });

  it('animating (skip turn / skip to end)', async () => {
    const obs = await scrape('singles-animating');
    assert.equal(obs.controls.state, 'animating');
    assert.ok(obs.controls.other.some((e) => e.name === 'goToEnd'));
    // the older dom-probe capture of the live client shows the same state
    const html = fixture('dom-probe/battle-room.html');
    await load(html);
    const probe = await scrapeBattle(page, roomIdOf(html));
    assert.equal(probe.controls.state, 'animating');
    assert.deepEqual(probe.opponent.active[0]!.effects, ['Slow Start']);
    assert.equal(probe.you.active[0]!.gender, 'F');
  });

  it('timer on', async () => {
    const obs = await scrape('singles-timer-on');
    assert.equal(obs.timer.on, true);
    assert.equal(obs.timer.secondsLeft, 300);
    assert.match(renderBattle(obs), /Timer: ON 5:00/);
  });

  it('team preview', async () => {
    const obs = await scrape('preview-team-preview');
    assert.equal(obs.controls.state, 'team-preview');
    assert.equal(obs.controls.prompt, 'How will you start the battle?');
    assert.deepEqual(obs.controls.switches.map((s) => s.name), ['Zorua', 'Cramorant', 'Dartrix', 'Pignite', 'Voltorb', 'Orthworm']);
    assert.ok(obs.controls.switches.every((s) => !s.disabled));
    assert.equal(obs.opponent.team.length, 6);
    assert.match(renderBattle(obs), /Team preview \(chooseTeamPreview by name or number\)/);
  });

  it('doubles: two actives per side, second-Pokémon prompt, targets, waiting', async () => {
    const mv = await scrape('doubles-move');
    assert.equal(mv.controls.state, 'move');
    assert.equal(mv.you.active.length, 2);
    assert.equal(mv.opponent.active.length, 2);
    assert.deepEqual(mv.you.active.map((p) => (p as ActivePokemonDetail).slot), [0, 1]);
    assert.ok(mv.you.active.every((p) => p && p.hpPercent !== undefined && p.hpPercent >= 0 && p.hpPercent <= 100));
    const mv2 = await scrape('doubles-move2');
    assert.ok(mv2.controls.other.some((e) => e.name === 'clearChoice'), 'Back button');
    assert.notEqual(mv2.controls.prompt, mv.controls.prompt);
    const tg = await scrape('doubles-target');
    assert.equal(tg.controls.state, 'move');
    assert.equal(tg.controls.moves.length, 0);
    const targets = tg.controls.targets as TargetButtonView[];
    assert.deepEqual(
      targets.map((t) => [t.name, t.side, t.slot, t.value]),
      [
        ['Mewtwo', 'foe', 2, '2'],
        ['Staraptor', 'foe', 1, '1'],
        ['Clefable', 'ally', 2, '-2'],
      ],
    );
    assert.match(renderBattle(tg), /Targets: \[e\d+\] Mewtwo \(foe, slot 2\)/);
    // both of your actives are marked active in the team list (the client only labels the first)
    assert.equal(tg.you.team.filter((t) => t.state === 'active').length, 2);
    const wt = await scrape('doubles-waiting');
    assert.equal(wt.controls.state, 'waiting');
    assert.match(wt.controls.statusText ?? '', /will use .+ at .+\./);
    const sw = await scrape('doubles-forced-switch');
    assert.equal(sw.controls.state, 'switch');
    assert.ok(sw.controls.switches.some((s) => s.active));
    assert.ok(sw.controls.switches.some((s) => s.fainted));
    await refsExist(sw);
  });

  it('reads tooltips as text (types, stats, item, ability, move info)', async () => {
    const tip = async (name: string) => {
      await page.setContent(`<html><body>${fixture(name)}</body></html>`, { waitUntil: 'domcontentloaded' });
      return (await readBattleTooltip(page)) ?? '';
    };
    const mine = await tip('battle/tooltip-my-active.html');
    assert.match(mine, /HP: [\d.]+% \(\d+\/\d+\)/);
    assert.match(mine, /Atk \d+ \/ Def \d+ \/ SpA \d+ \/ SpD \d+ \/ Spe \d+/);
    assert.match(mine, /Ability: /);
    assert.doesNotMatch(mine, /\( | \)/);
    const foe = await tip('battle/tooltip-foe-active.html');
    assert.match(foe, /HP: \d+%/);
    assert.match(foe, /Spe \d+ (or|to) \d+/);
    const move = await tip('battle/tooltip-move.html');
    assert.match(move, /Accuracy: /);
    const probeMove = await tip('dom-probe/tooltip-move.html');
    assert.equal(probeMove, "Slack Off\nNormal Status\nAccuracy: can't miss\nThe user restores 1/2 of its maximum HP, rounded half up.");
    const sw = await tip('dom-probe/tooltip-switch.html');
    assert.match(sw, /^Sableye Male Level 88\nDark Ghost \(Tera Steel\)\nHP: 100\.0% \(231\/231\)/);
    assert.match(sw, /• Knock Off/);
  });

  it('render stays compact with tooltip details attached', async () => {
    const obs = await scrape('singles-move');
    const longText = 'x'.repeat(2000);
    (obs.you.active[0] as ActivePokemonDetail).details = longText;
    (obs.opponent.active[0] as ActivePokemonDetail).details = longText;
    for (const m of obs.controls.moves) m.details = longText;
    obs.newLog = Array.from({ length: 300 }, (_, i) => `line ${i} ${'y'.repeat(200)}`);
    const text = renderBattle(obs);
    assert.ok(text.length < 6500, `render length ${text.length}`);
    assert.match(text, /last \d+ of 300 new lines/);
  });
});
