/**
 * Heuristic policy on synthetic battle observations, with a stub SiteData (dex entries +
 * the real gen 9 type chart captured from the client); playHeuristicBattle on a fixture page.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Browser, Page } from 'playwright';
import { toID } from '../../src/config.js';
import { DexNotFoundError, type DexMoveData, type DexSpeciesData, type SiteData, type StatId, type TypeChartData } from '../../src/data/site-data.js';
import { decideHeuristic, fallbackDecision, learnOwnSpecies, playHeuristicBattle, speciesFromTooltip, withOwnSpecies } from '../../src/llm/heuristic.js';
import { installEvalShim, launchBrowser, resolveSiteOptions, type ShowdownSite } from '../../src/site/site.js';
import { silentLogger } from '../../src/util/logger.js';
import type { BattleObservation, ControlsState, GimmickToggleView, MoveButtonView, SwitchButtonView, TeamIconView } from '../../src/types.js';

const chart = JSON.parse(readFileSync(new URL('../fixtures/data/typechart-gen9.json', import.meta.url), 'utf8')) as TypeChartData;

// ---------------------------------------------------------------------------
// Stub data
// ---------------------------------------------------------------------------

function sp(name: string, types: string[], s: [number, number, number, number, number, number], abilities: string[], weightkg = 50): DexSpeciesData {
  const keys: StatId[] = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
  const baseStats = Object.fromEntries(keys.map((k, i) => [k, s[i]])) as Record<StatId, number>;
  const ab: Record<string, string> = {};
  abilities.forEach((a, i) => (ab[i === 2 ? 'H' : String(i)] = a));
  return {
    kind: 'pokemon', gen: 9, name, num: 1, types, baseStats, abilities: ab, weightkg, heightm: 1, introducedGen: 1, tier: 'OU',
    isNonstandard: null, baseSpecies: name, forme: '', otherFormes: [], cosmeticFormes: [], prevo: '',
    evo: { evoType: '', evoLevel: 0, evoItem: '', evoMove: '', evoCondition: '' }, evos: [], nfe: false, requiredItems: [],
    battleOnly: '', changesFrom: '', canGigantamax: false, requiredTeraType: '', eggGroups: [],
  };
}

function mv(name: string, type: string, category: 'Physical' | 'Special' | 'Status', basePower: number, accuracy: number | true, extra: Partial<DexMoveData> = {}): DexMoveData {
  return {
    kind: 'move', gen: 9, name, num: 1, type, category, basePower, accuracy, pp: 16, noPPBoosts: false, priority: 0,
    target: category === 'Status' ? 'normal' : 'normal', flags: {}, critRatio: 1, multihit: null, recoil: null, heal: null, ohko: null,
    hasCrashDamage: false, isNonstandard: null, introducedGen: 1, isZ: '', isMax: false, zMovePower: 0, maxMovePower: 0,
    shortDesc: '', desc: '', ...extra,
  };
}

const SPECIES: Record<string, DexSpeciesData> = Object.fromEntries(
  [
    sp('Pikachu', ['Electric'], [35, 55, 40, 50, 50, 90], ['Static', 'Lightning Rod'], 6),
    sp('Gyarados', ['Water', 'Flying'], [95, 125, 79, 60, 100, 81], ['Intimidate', 'Moxie'], 235),
    sp('Garchomp', ['Dragon', 'Ground'], [108, 130, 95, 80, 85, 102], ['Sand Veil', 'Rough Skin'], 95),
    sp('Rotom-Wash', ['Electric', 'Water'], [50, 65, 107, 105, 107, 86], ['Levitate'], 0.3),
    sp('Skarmory', ['Steel', 'Flying'], [65, 80, 140, 40, 70, 70], ['Keen Eye', 'Sturdy', 'Weak Armor'], 50),
    sp('Ferrothorn', ['Grass', 'Steel'], [74, 94, 131, 54, 116, 20], ['Iron Barbs', 'Anticipation'], 110),
    sp('Gengar', ['Ghost', 'Poison'], [60, 65, 60, 130, 75, 110], ['Cursed Body'], 40),
    sp('Azumarill', ['Water', 'Fairy'], [100, 50, 80, 60, 80, 50], ['Thick Fat', 'Huge Power', 'Sap Sipper'], 28),
    sp('Weavile', ['Dark', 'Ice'], [70, 120, 65, 45, 85, 125], ['Pressure', 'Pickpocket'], 34),
    sp('Blissey', ['Normal'], [255, 10, 10, 75, 135, 55], ['Natural Cure', 'Serene Grace', 'Healer'], 47),
    sp('Piloswine', ['Ice', 'Ground'], [100, 100, 80, 60, 60, 50], ['Oblivious', 'Snow Cloak', 'Thick Fat'], 55.8),
    sp('Gholdengo', ['Steel', 'Ghost'], [87, 60, 95, 133, 91, 84], ['Good as Gold'], 30),
    sp('Rotom', ['Electric', 'Ghost'], [50, 50, 77, 95, 77, 91], ['Levitate'], 0.3),
    sp('Ninetales', ['Fire'], [73, 76, 75, 81, 100, 100], ['Flash Fire', 'Drought'], 19.9),
    sp('Ninetales-Alola', ['Ice', 'Fairy'], [73, 67, 75, 81, 100, 109], ['Snow Cloak', 'Snow Warning'], 19.9),
  ].map((d) => [toID(d.name), d]),
);

/** A move as the client's dex has it (the server's data: the same text and `status` field). */
const { Dex } = createRequire(import.meta.url)('pokemon-showdown/dist/sim/dex.js') as { Dex: { moves: { get(name: string): Record<string, any> } } };
function realMove(name: string): DexMoveData {
  const m = Dex.moves.get(name);
  return mv(m.name, m.type, m.category, m.basePower, m.accuracy, { target: m.target, status: m.status || '', flags: { ...m.flags }, shortDesc: m.shortDesc, desc: m.desc });
}

const MOVES: Record<string, DexMoveData> = Object.fromEntries(
  [
    realMove('Encore'),
    realMove('Defog'),
    realMove('Nightmare'),
    mv('Thunderbolt', 'Electric', 'Special', 90, 100),
    mv('Volt Switch', 'Electric', 'Special', 70, 100),
    mv('Quick Attack', 'Normal', 'Physical', 40, 100, { priority: 1 }),
    mv('Iron Tail', 'Steel', 'Physical', 100, 75),
    mv('Thunder Wave', 'Electric', 'Status', 0, 90, { status: 'par', shortDesc: 'Paralyzes the target.' }),
    mv('Earthquake', 'Ground', 'Physical', 100, 100, { target: 'allAdjacent' }),
    mv('Dragon Claw', 'Dragon', 'Physical', 80, 100),
    mv('Fire Fang', 'Fire', 'Physical', 65, 95),
    mv('Swords Dance', 'Normal', 'Status', 0, true, { target: 'self', shortDesc: "Raises the user's Attack by 2." }),
    mv('Stealth Rock', 'Rock', 'Status', 0, true, { target: 'foeSide', shortDesc: 'Hurts foes on switch-in. Factors Rock weakness.' }),
    mv('Recover', 'Normal', 'Status', 0, true, { target: 'self', heal: [1, 2], flags: { heal: 1 }, shortDesc: 'Heals the user by 50% of its max HP.' }),
    mv('Body Slam', 'Normal', 'Physical', 85, 100),
    mv('Play Rough', 'Fairy', 'Physical', 90, 90),
    mv('Aqua Jet', 'Water', 'Physical', 40, 100, { priority: 1 }),
    mv('Hydro Pump', 'Water', 'Special', 110, 80),
    mv('Ice Beam', 'Ice', 'Special', 90, 100),
    mv('Rest', 'Psychic', 'Status', 0, true, { target: 'self', flags: { heal: 1 }, shortDesc: 'User sleeps 2 turns and restores HP and status.' }),
    mv('Substitute', 'Normal', 'Status', 0, true, { target: 'self', shortDesc: 'User takes 1/4 its max HP to put in a substitute.' }),
  ].map((d) => [toID(d.name), d]),
);

function stubData(opts: { failAll?: boolean; failOnce?: string[] } = {}): SiteData {
  const calls = { entry: 0, byName: {} as Record<string, number> };
  const failOnce = new Set(opts.failOnce ?? []);
  const data = {
    calls,
    async entry(kind: string, name: string) {
      calls.entry++;
      calls.byName[toID(name)] = (calls.byName[toID(name)] ?? 0) + 1;
      if (opts.failAll) throw new Error('dex unavailable');
      if (failOnce.delete(toID(name))) throw new Error("Reading the client's data failed: Execution context was destroyed");
      const table = kind === 'pokemon' ? SPECIES : kind === 'move' ? MOVES : {};
      const d = (table as Record<string, unknown>)[toID(name)];
      if (!d) throw new DexNotFoundError(`Unknown ${kind} '${name}'`);
      return d;
    },
    async typeChart() {
      if (opts.failAll) throw new Error('no chart');
      return chart;
    },
  };
  return data as unknown as SiteData;
}

// ---------------------------------------------------------------------------
// Synthetic observations
// ---------------------------------------------------------------------------

interface ObsSpec {
  state?: ControlsState;
  me?: string;
  /** Doubles: your other active Pokémon (slot 2). */
  ally?: { name: string; hp?: number };
  /** Your team entries (default none). */
  team?: Array<TeamIconView & { species?: string }>;
  meHp?: number;
  meEffects?: string[];
  meStatus?: string;
  foe?: string | string[];
  foeHp?: number;
  foeStatus?: string;
  foeEffects?: string[];
  moves?: Array<string | { name: string; disabled?: boolean }>;
  switches?: Array<{ name: string; hp?: number; fainted?: boolean; active?: boolean; disabled?: boolean; ref?: string }>;
  gimmicks?: GimmickToggleView[];
  foeTeam?: TeamIconView[];
  ended?: boolean;
  /** Field tooltip text (as attached after hovering the field); enables hazard knowledge. */
  fieldDetails?: string;
  foeSide?: string[];
}

let refN = 0;
function buildObs(o: ObsSpec): BattleObservation {
  const foes = Array.isArray(o.foe) ? o.foe : o.foe ? [o.foe] : [];
  const moves: MoveButtonView[] = (o.moves ?? []).map((m, i) => {
    const name = typeof m === 'string' ? m : m.name;
    const d = MOVES[toID(name)];
    return { ref: `e${++refN}`, name, type: d?.type, pp: 'PP 10/10', disabled: typeof m === 'string' ? false : !!m.disabled, index: i + 1 } as MoveButtonView;
  });
  const switches: SwitchButtonView[] = (o.switches ?? []).map((s) => ({
    ref: s.ref ?? `e${++refN}`,
    name: s.name,
    hpPercent: s.fainted ? undefined : (s.hp ?? 100),
    disabled: !!(s.disabled || s.fainted || s.active),
    fainted: !!s.fainted,
    active: !!s.active,
  }));
  const state = o.state ?? 'move';
  return {
    roomId: 'battle-gen9randombattle-1',
    url: 'https://play.pokemonshowdown.com/battle-gen9randombattle-1',
    title: 'A vs. B',
    format: '[Gen 9] Random Battle',
    turn: 3,
    you: {
      player: 'A',
      active: [
        o.me ? { name: o.me, hpPercent: o.meHp ?? 100, status: o.meStatus, effects: o.meEffects ?? [] } : null,
        ...(o.ally ? [{ name: o.ally.name, hpPercent: o.ally.hp ?? 100, effects: [] }] : []),
      ],
      team: o.team ?? [],
      sideConditions: [],
    },
    opponent: {
      player: 'B',
      active: foes.length ? foes.map((f) => ({ name: f, hpPercent: o.foeHp ?? 100, status: o.foeStatus, effects: o.foeEffects ?? [] })) : [null],
      team: o.foeTeam ?? foes.map((f) => ({ name: f, state: 'active' as const })),
      sideConditions: o.foeSide ?? [],
    },
    field: (o.fieldDetails !== undefined ? { conditions: [], details: o.fieldDetails } : { conditions: [] }) as BattleObservation['field'],
    controls: { state, prompt: o.me ? `What will ${o.me} do?` : undefined, moves, switches, gimmicks: o.gimmicks ?? [], targets: [], other: [] },
    timer: { on: false },
    newLog: [],
    logCursor: 0,
    ended: o.ended ? { winner: 'A', youWon: true, tie: false } : null,
  };
}

const TEAM = [
  { name: 'Pikachu', active: true },
  { name: 'Gyarados' },
  { name: 'Skarmory' },
  { name: 'Blissey', fainted: true },
];

// ---------------------------------------------------------------------------

describe('heuristic: moves', () => {
  it('Encore, Defog and Nightmare are not status-inflicting moves (round 4, F2: no status kind from description words)', async () => {
    const d = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Encore', 'Defog', 'Nightmare', 'Quick Attack'], switches: TEAM }), stubData());
    assert.equal(d?.action, 'move');
    assert.doesNotMatch(d!.reason, /inflict|already has a status|sleep clause|cannot be poisoned/, d!.reason);
    assert.notEqual(d?.choice, 'Encore', d!.reason);
    // with the foe already statused, Encore is still an ordinary (low-scored) option, not "futile"
    const p = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', foeStatus: 'par', moves: ['Encore', 'Defog'], switches: TEAM }), stubData());
    assert.doesNotMatch(p!.reason, /already has a status/, p!.reason);
  });

  it('picks the super-effective STAB move', async () => {
    const d = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Quick Attack', 'Iron Tail', 'Thunder Wave', 'Thunderbolt'], switches: TEAM }), stubData());
    assert.equal(d?.action, 'move');
    assert.equal(d?.choice, 'Thunderbolt');
    assert.match(d!.reason, /4x on Gyarados/);
  });

  it('respects immunities from types and from abilities every possible ability shares (Levitate)', async () => {
    const d = await decideHeuristic(buildObs({ me: 'Garchomp', foe: 'Rotom-Wash', moves: ['Earthquake', 'Dragon Claw', 'Swords Dance'] }), stubData());
    assert.equal(d?.choice, 'Dragon Claw', d?.reason);
    const ghost = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gengar', moves: ['Quick Attack', 'Volt Switch'] }), stubData());
    assert.equal(ghost?.choice, 'Volt Switch');
    // Thunderbolt does nothing to a Ground type – but a neutral move does
    const ground = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Garchomp', moves: ['Thunderbolt', 'Iron Tail'] }), stubData());
    assert.equal(ground?.choice, 'Iron Tail');
  });

  it('never picks a disabled move', async () => {
    const d = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: [{ name: 'Thunderbolt', disabled: true }, 'Quick Attack', 'Iron Tail'] }), stubData());
    assert.equal(d?.action, 'move');
    assert.notEqual(d?.choice, 'Thunderbolt');
  });

  it('uses priority to finish a faster foe that is low on HP', async () => {
    const low = await decideHeuristic(buildObs({ me: 'Azumarill', foe: 'Weavile', foeHp: 15, moves: ['Play Rough', 'Aqua Jet'] }), stubData());
    assert.equal(low?.choice, 'Aqua Jet', low?.reason);
    const healthy = await decideHeuristic(buildObs({ me: 'Azumarill', foe: 'Weavile', foeHp: 100, moves: ['Play Rough', 'Aqua Jet'] }), stubData());
    assert.equal(healthy?.choice, 'Play Rough', healthy?.reason);
  });

  it('uses status and setup moves only when they make sense', async () => {
    // full HP, a good STAB attack available → attack, don't set up
    const a = await decideHeuristic(buildObs({ me: 'Garchomp', foe: 'Pikachu', moves: ['Swords Dance', 'Earthquake'] }), stubData());
    assert.equal(a?.choice, 'Earthquake');
    // Thunder Wave: never against a Ground type or an already statused foe
    const b = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Garchomp', moves: ['Thunder Wave', 'Quick Attack'] }), stubData());
    assert.equal(b?.choice, 'Quick Attack');
    const c = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Blissey', foeStatus: 'par', moves: ['Thunder Wave', 'Volt Switch'] }), stubData());
    assert.equal(c?.choice, 'Volt Switch');
    // low HP with only a resisted attack → recover
    const d = await decideHeuristic(buildObs({ me: 'Blissey', meHp: 30, foe: 'Skarmory', moves: ['Body Slam', 'Recover'] }), stubData());
    assert.equal(d?.choice, 'Recover', d?.reason);
    // Rest costs two turns asleep: not at 61%
    const rest = await decideHeuristic(buildObs({ me: 'Blissey', meHp: 61, foe: 'Skarmory', moves: ['Body Slam', 'Rest'] }), stubData());
    assert.equal(rest?.choice, 'Body Slam', rest?.reason);
    const lowRest = await decideHeuristic(buildObs({ me: 'Blissey', meHp: 25, foe: 'Skarmory', moves: ['Body Slam', 'Rest'] }), stubData());
    assert.equal(lowRest?.choice, 'Rest', lowRest?.reason);
  });

  it('sets hazards only when the field was checked and they are not up yet', async () => {
    const team: TeamIconView[] = ['Gyarados', 'Pikachu', 'Not revealed', 'Not revealed', 'Not revealed'].map((n) =>
      n === 'Not revealed' ? { name: n, state: 'unrevealed' as const } : { name: n, state: n === 'Gyarados' ? ('active' as const) : ('healthy' as const) },
    );
    const base = { me: 'Garchomp', foe: 'Gyarados', foeTeam: team, moves: ['Stealth Rock', 'Fire Fang'] };
    // (Fire Fang is resisted, so setting rocks is worth it) field not checked → don't gamble on Stealth Rock
    assert.equal((await decideHeuristic(buildObs(base), stubData()))?.choice, 'Fire Fang');
    // checked, nothing up → set it
    const set = await decideHeuristic(buildObs({ ...base, fieldDetails: '(no weather)' }), stubData());
    assert.equal(set?.choice, 'Stealth Rock', set?.reason);
    // already up → attack
    const up = await decideHeuristic(buildObs({ ...base, fieldDetails: 'B\nStealth Rock', foeSide: ['Stealth Rock'] }), stubData());
    assert.equal(up?.choice, 'Fire Fang');
  });

  it('terastallizes when it makes the best move clearly stronger', async () => {
    const tera: GimmickToggleView = { ref: 'e900', kind: 'terastallize', label: 'Terastallize (Fire)', checked: false };
    const d = await decideHeuristic(buildObs({ me: 'Garchomp', foe: 'Ferrothorn', moves: ['Earthquake', 'Dragon Claw', 'Fire Fang'], gimmicks: [tera] }), stubData());
    assert.equal(d?.choice, 'Fire Fang', d?.reason);
    assert.equal(d?.gimmick, 'terastallize');
    // not on a nearly fainted foe, and not when the tera type is no help
    const low = await decideHeuristic(buildObs({ me: 'Garchomp', foe: 'Ferrothorn', foeHp: 20, moves: ['Earthquake', 'Fire Fang'], gimmicks: [tera] }), stubData());
    assert.equal(low?.gimmick, undefined);
    const useless: GimmickToggleView = { ...tera, label: 'Terastallize (Water)' };
    const none = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Thunderbolt', 'Quick Attack'], gimmicks: [useless] }), stubData());
    assert.equal(none?.gimmick, undefined);
    assert.equal(none?.choice, 'Thunderbolt');
    // Tera into its own type: only for a super-effective hit, not a neutral one
    const same: GimmickToggleView = { ...tera, label: 'Terastallize (Electric)' };
    const se = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Thunderbolt', 'Quick Attack'], gimmicks: [same] }), stubData());
    assert.equal(se?.gimmick, 'terastallize', se?.reason);
    const neutral = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Blissey', moves: ['Thunderbolt', 'Quick Attack'], gimmicks: [same] }), stubData());
    assert.equal(neutral?.gimmick, undefined, neutral?.reason);
    // defensive Tera: flip a 4x weakness into an immunity while keeping a good attack
    const ground: GimmickToggleView = { ...tera, label: 'Terastallize (Ground)' };
    const flip = await decideHeuristic(buildObs({ me: 'Gyarados', foe: 'Pikachu', moves: ['Earthquake', 'Ice Beam'], gimmicks: [ground] }), stubData());
    assert.equal(flip?.gimmick, 'terastallize', flip?.reason);
    assert.equal(flip?.choice, 'Earthquake');
  });

  it('reads Terastallization, type changes and boosts from the statbar effects', async () => {
    // a Garchomp that terastallized into Water takes neutral damage from Ice, Ground-immune no more
    const d = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Garchomp', foeEffects: ['Terastallized (Water)'], moves: ['Thunderbolt', 'Iron Tail'] }), stubData());
    assert.equal(d?.choice, 'Thunderbolt', d?.reason);
  });
});

describe('heuristic: switching and team preview', () => {
  it('forced switch: the healthiest Pokémon with the best defensive matchup', async () => {
    const team = [
      { name: 'Pikachu', fainted: true },
      { name: 'Gyarados' },
      { name: 'Skarmory' },
      { name: 'Blissey', active: true },
    ];
    const d = await decideHeuristic(buildObs({ state: 'switch', foe: 'Garchomp', switches: team }), stubData());
    assert.equal(d?.action, 'switch');
    assert.equal(d?.choice, 'Skarmory', d?.reason);
    // a badly hurt wall loses to a healthy neutral option
    const hurt = await decideHeuristic(
      buildObs({ state: 'switch', foe: 'Garchomp', switches: [{ name: 'Gyarados' }, { name: 'Skarmory', hp: 8 }, { name: 'Pikachu', fainted: true }] }),
      stubData(),
    );
    assert.equal(hurt?.choice, 'Gyarados', hurt?.reason);
  });

  it('switches out when badly outmatched, otherwise stays in', async () => {
    const d = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Garchomp', moves: ['Thunderbolt', 'Volt Switch', 'Quick Attack'], switches: TEAM }), stubData());
    assert.equal(d?.action, 'switch', d?.reason);
    assert.equal(d?.choice, 'Skarmory');
    const stay = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Thunderbolt'], switches: TEAM }), stubData());
    assert.equal(stay?.action, 'move');
    // trapped (no switch available) → fight anyway
    const trapped = await decideHeuristic(
      buildObs({ me: 'Pikachu', foe: 'Garchomp', moves: ['Thunderbolt', 'Quick Attack'], switches: TEAM.map((s) => ({ ...s, disabled: true })) }),
      stubData(),
    );
    assert.equal(trapped?.action, 'move');
    assert.equal(trapped?.choice, 'Quick Attack');
    // locked into one weak move (Choice item / Encore) → switch out
    const locked = await decideHeuristic(
      buildObs({ me: 'Pikachu', foe: 'Skarmory', moves: [{ name: 'Thunderbolt', disabled: true }, 'Iron Tail', { name: 'Quick Attack', disabled: true }], switches: TEAM }),
      stubData(),
    );
    assert.equal(locked?.action, 'switch', locked?.reason);
    assert.match(locked!.reason, /locked into Iron Tail/);
  });

  it('team preview: leads with the best matchup against the opposing team', async () => {
    const d = await decideHeuristic(
      buildObs({
        state: 'team-preview',
        switches: [{ name: 'Pikachu' }, { name: 'Gyarados' }, { name: 'Skarmory' }],
        foeTeam: [{ name: 'Garchomp', state: 'healthy' }],
      }),
      stubData(),
    );
    assert.equal(d?.action, 'team-preview');
    assert.equal(d?.choice, 'Skarmory', d?.reason);
  });

  it('doubles: picks the target the move hurts most (by foe slot)', async () => {
    const d = await decideHeuristic(buildObs({ me: 'Pikachu', foe: ['Garchomp', 'Gyarados'], moves: ['Thunderbolt', 'Quick Attack'] }), stubData());
    assert.equal(d?.choice, 'Thunderbolt');
    assert.equal(d?.target, '2');
    assert.equal(d?.targetName, 'Gyarados');
  });
});

describe('heuristic: odd states never throw', () => {
  it('returns undefined when there is nothing to decide', async () => {
    assert.equal(await decideHeuristic(buildObs({ state: 'waiting', me: 'Pikachu', foe: 'Gyarados' }), stubData()), undefined);
    assert.equal(await decideHeuristic(buildObs({ state: 'animating' }), stubData()), undefined);
    assert.equal(await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Thunderbolt'], ended: true }), stubData()), undefined);
    assert.equal(await decideHeuristic(undefined as unknown as BattleObservation, stubData()), undefined);
  });

  it('copes with unknown species, unknown moves, missing actives and a failing data source', async () => {
    const weird = buildObs({ me: 'Missingno', foe: 'Xyzzy', moves: ['Splash Dance', 'Thunderbolt'] });
    const d = await decideHeuristic(weird, stubData());
    assert.equal(d?.action, 'move');
    const noActive = buildObs({ moves: ['Thunderbolt'] });
    assert.equal((await decideHeuristic(noActive, stubData()))?.choice, 'Thunderbolt');
    // the dex is unavailable → no decision (callers fall back to the first option)
    const fail = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Thunderbolt'] }), stubData({ failAll: true }));
    assert.equal(fail, undefined);
    const fb = fallbackDecision(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: [{ name: 'Thunderbolt', disabled: true }, 'Quick Attack'] }));
    assert.deepEqual([fb?.action, fb?.choice], ['move', 'Quick Attack']);
    // all moves disabled, no switch → still a choice (the server will make it Struggle / reject it)
    const allOff = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: [{ name: 'Thunderbolt', disabled: true }] }), stubData());
    assert.equal(allOff?.action, 'move');
  });

  it('fallback avoids the option that just failed', () => {
    const obs = buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Thunderbolt', 'Quick Attack'], switches: TEAM });
    const fb = fallbackDecision(obs, { action: 'move', choice: 'Thunderbolt', reason: '' });
    assert.equal(fb?.choice, 'Quick Attack');
    const sw = fallbackDecision(buildObs({ state: 'switch', switches: [{ name: 'Gyarados' }, { name: 'Skarmory' }] }), { action: 'switch', choice: 'Gyarados', reason: '' });
    assert.deepEqual([sw?.action, sw?.choice], ['switch', '2']);
    assert.equal(fallbackDecision(buildObs({ state: 'team-preview', switches: [{ name: 'Gyarados' }] }))?.choice, '1');
    assert.equal(fallbackDecision(buildObs({ state: 'waiting' })), undefined);
  });
});

describe('heuristic: review regressions', () => {
  it('heur-1: when no move does anything it switches out (whatever the switch-in), or uses a move with some effect', async () => {
    const moves = ['Thunderbolt', 'Volt Switch', 'Thunder Wave', 'Substitute'];
    const team = [{ name: 'Pikachu', active: true }, { name: 'Blissey' }];
    // every move scores 0 (Ground immunity; Substitute needs > 60% HP) and Blissey is only neutral
    const d = await decideHeuristic(buildObs({ me: 'Pikachu', meHp: 50, foe: 'Piloswine', moves, switches: team }), stubData());
    assert.deepEqual([d?.action, d?.choice], ['switch', 'Blissey'], d?.reason);
    assert.match(d!.reason, /none of Pikachu's moves does anything/);
    // trapped: a move that at least does something (Substitute) instead of an immune attack
    const trapped = await decideHeuristic(
      buildObs({ me: 'Pikachu', meHp: 50, foe: 'Piloswine', moves, switches: team.map((s) => ({ ...s, disabled: true })) }),
      stubData(),
    );
    assert.deepEqual([trapped?.action, trapped?.choice], ['move', 'Substitute'], trapped?.reason);
    // Choice-locked into an immune move, only a neutral teammate below 90% HP: still switch
    const locked = await decideHeuristic(
      buildObs({
        me: 'Pikachu',
        foe: 'Garchomp',
        moves: ['Thunderbolt', { name: 'Volt Switch', disabled: true }, { name: 'Quick Attack', disabled: true }],
        switches: [{ name: 'Pikachu', active: true }, { name: 'Blissey', hp: 80 }],
      }),
      stubData(),
    );
    assert.deepEqual([locked?.action, locked?.choice], ['switch', 'Blissey'], locked?.reason);
    // at 25% HP or less too
    const low = await decideHeuristic(buildObs({ me: 'Pikachu', meHp: 20, foe: 'Garchomp', moves: ['Thunderbolt', 'Volt Switch'], switches: TEAM }), stubData());
    assert.equal(low?.action, 'switch', low?.reason);
  });

  it('heur-2: doubles status moves are judged per foe and aimed at that foe by slot', async () => {
    // Thunder Wave is fine on Gyarados (slot 1) but not on Garchomp (slot 2, Ground)
    const a = await decideHeuristic(buildObs({ me: 'Pikachu', foe: ['Gyarados', 'Garchomp'], moves: ['Quick Attack', 'Thunder Wave'] }), stubData());
    assert.deepEqual([a?.choice, a?.target, a?.targetName], ['Thunder Wave', '1', 'Gyarados'], a?.reason);
    const b = await decideHeuristic(buildObs({ me: 'Pikachu', foe: ['Garchomp', 'Gyarados'], moves: ['Quick Attack', 'Thunder Wave'] }), stubData());
    assert.deepEqual([b?.choice, b?.target, b?.targetName], ['Thunder Wave', '2', 'Gyarados'], b?.reason);
  });

  it('heur-3: formes from your team entries (species) and from switch-button tooltips are used', async () => {
    // random battles call Rotom-Wash "Rotom": with the species known, Hydro Pump gets STAB
    const rotom = buildObs({ me: 'Rotom', foe: 'Garchomp', moves: ['Hydro Pump', 'Thunderbolt'], team: [{ name: 'Rotom', state: 'active', species: 'Rotom-Wash' }] });
    const d = await decideHeuristic(rotom, stubData());
    assert.equal(d?.choice, 'Hydro Pump');
    assert.match(d!.reason, /Water STAB/, d?.reason);

    assert.equal(speciesFromTooltip('Rotom (Rotom-Wash) Level 86\nElectric Water (Tera Water)\nHP: 100.0% (231/231)'), 'Rotom-Wash');
    assert.equal(speciesFromTooltip('Sableye Male Level 88\nDark Ghost (Tera Steel)\nHP: 100.0% (231/231)'), 'Sableye');
    assert.equal(speciesFromTooltip('Ninetales (Ninetales-Alola) Female\nIce Fairy\nHP: 100.0% (281/281)'), 'Ninetales-Alola');
    assert.equal(speciesFromTooltip('Thunderbolt\nElectric Special\nBase power: 90'), undefined);

    // the bench: Ninetales-Alola (Ice/Fairy) walls Garchomp, base Ninetales (Fire) does not
    const forced = buildObs({ state: 'switch', foe: 'Garchomp', switches: [{ name: 'Gyarados', ref: 'e501' }, { name: 'Ninetales', ref: 'e502' }, { name: 'Pikachu', fainted: true, ref: 'e503' }] });
    assert.equal((await decideHeuristic(forced, stubData()))?.choice, 'Gyarados');
    const hovered: string[] = [];
    const tips: Record<string, string> = {
      e501: 'Gyarados Male Level 80\nWater Flying\nHP: 100.0% (300/300)',
      e502: 'Ninetales (Ninetales-Alola) Female Level 85\nIce Fairy\nHP: 100.0% (260/260)',
    };
    const known = new Map<string, string | null>();
    await learnOwnSpecies(known, forced, async (ref) => {
      hovered.push(ref);
      return tips[ref]!;
    });
    assert.deepEqual(hovered, ['e501', 'e502'], 'fainted Pokémon are not hovered');
    assert.deepEqual([...known], [['gyarados', 'Gyarados'], ['ninetales', 'Ninetales-Alola']]);
    await learnOwnSpecies(known, forced, async () => assert.fail('known names are not hovered again'));
    const d2 = await decideHeuristic(withOwnSpecies(forced, known), stubData());
    assert.equal(d2?.choice, 'Ninetales', d2?.reason);
    // a failed hover is remembered (not retried every turn) and changes nothing
    const failed = new Map<string, string | null>();
    await learnOwnSpecies(failed, forced, async () => {
      throw new Error('No tooltip appeared');
    });
    assert.deepEqual([...failed.values()], [null, null]);
    assert.equal(withOwnSpecies(forced, failed), forced);
  });

  it('heur-4: status moves respect blocking abilities and Substitutes', async () => {
    const trapped = [{ name: 'Pikachu', active: true }, { name: 'Gyarados', disabled: true }];
    // Good as Gold: Thunder Wave can never land
    const gold = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Gholdengo', moves: ['Thunder Wave', 'Iron Tail'], switches: trapped }), stubData());
    assert.equal(gold?.choice, 'Iron Tail', gold?.reason);
    // the foe is behind a Substitute
    const sub = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Skarmory', foeEffects: ['Substitute'], moves: ['Thunder Wave', 'Iron Tail'], switches: trapped }), stubData());
    assert.equal(sub?.choice, 'Iron Tail', sub?.reason);
    const noSub = await decideHeuristic(buildObs({ me: 'Pikachu', foe: 'Skarmory', moves: ['Thunder Wave', 'Iron Tail'], switches: trapped }), stubData());
    assert.equal(noSub?.choice, 'Thunder Wave', noSub?.reason);
    // already behind our own Substitute
    const own = await decideHeuristic(buildObs({ me: 'Pikachu', meEffects: ['Substitute'], foe: 'Skarmory', moves: ['Substitute', 'Quick Attack'], switches: trapped }), stubData());
    assert.equal(own?.choice, 'Quick Attack', own?.reason);
  });

  it('heur-5: doubles spread moves that hit the partner count the damage to it', async () => {
    const base = { me: 'Garchomp', foe: ['Pikachu', 'Rotom-Wash'], moves: ['Earthquake', 'Dragon Claw'] };
    const hurt = await decideHeuristic(buildObs({ ...base, ally: { name: 'Blissey', hp: 30 } }), stubData());
    assert.equal(hurt?.choice, 'Dragon Claw', hurt?.reason);
    assert.deepEqual([hurt?.target, hurt?.targetName], ['1', 'Pikachu']);
    // a partner immune to Ground is not hurt by Earthquake
    const flying = await decideHeuristic(buildObs({ ...base, ally: { name: 'Gyarados', hp: 30 } }), stubData());
    assert.equal(flying?.choice, 'Earthquake', flying?.reason);
  });

  it('heur-6: a transient dex failure is not cached; a definitive "not found" is', async () => {
    const data = stubData({ failOnce: ['gyarados'] });
    const obs = buildObs({ me: 'Pikachu', foe: 'Gyarados', moves: ['Thunderbolt', 'Quick Attack'] });
    const first = await decideHeuristic(obs, data);
    assert.doesNotMatch(first!.reason, /4x/, 'the first decision did not know Gyarados');
    const second = await decideHeuristic(obs, data);
    assert.match(second!.reason, /4x on Gyarados/, second?.reason);
    const calls = (data as unknown as { calls: { byName: Record<string, number> } }).calls.byName;
    assert.equal(calls.gyarados, 2);
    const unknown = buildObs({ me: 'Pikachu', foe: 'Xyzzy', moves: ['Thunderbolt'] });
    await decideHeuristic(unknown, data);
    await decideHeuristic(unknown, data);
    assert.equal(calls.xyzzy, 1, 'not-found answers are cached');
  });

  it('heur-7: no optional switch while the client warns "You might be trapped" (unrevealed Shadow Tag, Arena Trap…)', async () => {
    const warned = (o: BattleObservation): BattleObservation => ({
      ...o,
      controls: { ...o.controls, statusText: "You might be trapped, so you won't be able to cancel a switch!" },
    });
    // outmatched: without the warning it switches to Skarmory (see above) – with it, it fights
    const d = await decideHeuristic(warned(buildObs({ me: 'Pikachu', foe: 'Garchomp', moves: ['Thunderbolt', 'Volt Switch', 'Quick Attack'], switches: TEAM })), stubData());
    assert.deepEqual([d?.action, d?.choice], ['move', 'Quick Attack'], d?.reason);
    // no move does anything: a move with some effect rather than a switch that may be refused…
    const moves = ['Thunderbolt', 'Volt Switch', 'Thunder Wave', 'Substitute'];
    const team = [{ name: 'Pikachu', active: true }, { name: 'Blissey' }];
    const sub = await decideHeuristic(warned(buildObs({ me: 'Pikachu', meHp: 50, foe: 'Piloswine', moves, switches: team })), stubData());
    assert.deepEqual([sub?.action, sub?.choice], ['move', 'Substitute'], sub?.reason);
    // …but when every move is futile, try the switch anyway
    const futile = await decideHeuristic(warned(buildObs({ me: 'Pikachu', meHp: 20, foe: 'Piloswine', moves, switches: team })), stubData());
    assert.deepEqual([futile?.action, futile?.choice], ['switch', 'Blissey'], futile?.reason);
  });
});

describe('heuristic: playing a battle in a page (real Chromium, fixture page)', () => {
  let browser: Browser;
  let page: Page;
  let site: ShowdownSite;
  before(async () => {
    browser = await launchBrowser({ proxy: null });
    page = await browser.newPage();
    await installEvalShim(page);
    const options = resolveSiteOptions({ proxy: null });
    site = { page, logger: silentLogger, options, clientUrl: options.clientUrl } as unknown as ShowdownSite;
  });
  after(async () => {
    await browser?.close();
  });

  it('a late "[Invalid choice]" (after the choice was shown as made) is answered with another choice, not by giving up (T3)', { timeout: 60_000 }, async () => {
    const roomId = 'battle-gen9randombattle-507';
    const html = readFileSync(new URL('../fixtures/battle/singles-waiting.html', import.meta.url), 'utf8');
    await page.setContent(
      `<html><body>${html}<script>
        // like the client: a move click shows "Waiting for opponent... [Cancel]", Cancel brings the moves back;
        // the second move played makes the server start turn 2
        const controls = () => document.querySelector('.battle-controls .controls');
        const waitingHtml = controls().innerHTML;
        const move = (i, name, type) => '<button name="chooseMove" value="' + i + '" class="movebutton" data-move="' + name + '">' + name + '<br><small class="type">' + type + '</small> <small class="pp">16/16</small></button>';
        const moveMenu = '<div class="whatdo">What will <strong>Quagsire</strong> do?</div><div class="movemenu">' + move(1, 'Earthquake', 'Ground') + move(2, 'Surf', 'Water') + '</div>';
        controls().innerHTML = moveMenu;
        window.__moves = [];
        document.addEventListener('click', (e) => {
          const b = e.target.closest('button');
          if (!b) return;
          if (b.name === 'undoChoice') controls().innerHTML = moveMenu;
          if (b.name !== 'chooseMove') return;
          window.__moves.push(b.dataset.move);
          if (window.__moves.length === 1) { controls().innerHTML = waitingHtml.replace('Earthquake', b.dataset.move); return; }
          const h2 = document.createElement('h2');
          h2.className = 'battle-history';
          h2.textContent = 'Turn 2';
          document.querySelector('#room-${roomId} .battle-log .inner').appendChild(h2);
          document.querySelector('#room-${roomId} .battle .turn').textContent = 'Turn 2';
          controls().innerHTML = moveMenu;
        }, true);
      </script></body></html>`,
      { waitUntil: 'domcontentloaded' },
    );
    const moves = () => page.evaluate(() => (window as unknown as { __moves: string[] }).__moves);
    // no dex data: the heuristic falls back to the first usable move
    const data = { entry: async () => undefined, typeChart: async () => { throw new Error('no type chart'); } } as unknown as SiteData;
    const log: string[] = [];
    const playing = playHeuristicBattle(site, data, roomId, { maxDecisions: 2, onDecision: (t) => log.push(t) });
    // the first choice registers; then the server's rejection arrives (server lag)
    for (let i = 0; i < 100 && (await moves()).length < 1; i++) await new Promise((r) => setTimeout(r, 100));
    // …after chooseMove stopped watching for one (700 ms), while waitForTurn waits
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(await moves(), ['Earthquake']);
    await page.evaluate((id) => {
      const div = document.createElement('div');
      div.className = 'chat message-error';
      div.textContent = "[Invalid choice] Can't move: Quagsire's Earthquake is disabled";
      document.querySelector(`#room-${id} .battle-log .inner`)!.appendChild(div);
    }, roomId);
    const final = await playing;
    assert.deepEqual(await moves(), ['Earthquake', 'Surf'], 'chose again, not the rejected move');
    assert.equal(final.turn, 2);
    assert.equal(final.controls.state, 'move');
    assert.ok(log.some((l) => /^Turn 1: ERROR The server rejected your last choice .*\[Invalid choice\] Can't move/.test(l)), log.join('\n'));
    assert.ok(log.some((l) => /^Turn 1: Heuristic: Surf \(instead of Earthquake, which the server rejected\)/.test(l)), log.join('\n'));
  });

  it('F6: an opponent who does not move gets the battle timer turned on (once, not counted as a timeout) before the heuristic gives up', { timeout: 60_000 }, async () => {
    const roomId = 'battle-gen9randombattle-507';
    const html = readFileSync(new URL('../fixtures/battle/singles-waiting.html', import.meta.url), 'utf8');
    await page.setContent(
      `<html><body>${html}<script>
        // the timer is off; like the client, Timer opens a popup and "Start timer" makes the button show the clock
        const timerButton = document.querySelector('#room-${roomId} button[name=openTimer]');
        timerButton.className = 'button timerbutton';
        timerButton.textContent = 'Timer';
        window.__timer = [];
        document.addEventListener('click', (e) => {
          const b = e.target.closest('button');
          if (!b) return;
          if (b.name === 'openTimer') {
            window.__timer.push('open');
            const p = document.createElement('div');
            p.className = 'ps-popup';
            p.innerHTML = '<p><button name="timerOn">Start timer</button></p>';
            document.body.appendChild(p);
          }
          if (b.name === 'timerOn') {
            window.__timer.push('on');
            b.closest('.ps-popup').remove();
            const t = document.querySelector('#room-${roomId} button[name=openTimer]');
            t.className = 'button timerbutton timerbutton-on';
            t.textContent = '5:00 | 5:00 total';
          }
        }, true);
      </script></body></html>`,
      { waitUntil: 'domcontentloaded' },
    );
    const data = { entry: async () => undefined, typeChart: async () => { throw new Error('no type chart'); } } as unknown as SiteData;
    const log: string[] = [];
    // the opponent never moves: the timer is turned on after the first wait, then the heuristic gives up after 5 more
    await assert.rejects(playHeuristicBattle(site, data, roomId, { turnTimeoutMs: 300, onDecision: (t) => log.push(t) }), /^BattleActionError: Timed out after|Timed out after/);
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __timer: string[] }).__timer), ['open', 'on']);
    assert.deepEqual(log, ['The opponent has not moved: turned the battle timer on.']);
  });
});
