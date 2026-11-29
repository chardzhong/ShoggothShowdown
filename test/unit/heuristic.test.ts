/**
 * Heuristic policy on synthetic battle observations, with a stub SiteData (dex entries +
 * the real gen 9 type chart captured from the client).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toID } from '../../src/config.js';
import type { DexMoveData, DexSpeciesData, SiteData, StatId, TypeChartData } from '../../src/data/site-data.js';
import { decideHeuristic, fallbackDecision } from '../../src/llm/heuristic.js';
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
  ].map((d) => [toID(d.name), d]),
);

const MOVES: Record<string, DexMoveData> = Object.fromEntries(
  [
    mv('Thunderbolt', 'Electric', 'Special', 90, 100),
    mv('Volt Switch', 'Electric', 'Special', 70, 100),
    mv('Quick Attack', 'Normal', 'Physical', 40, 100, { priority: 1 }),
    mv('Iron Tail', 'Steel', 'Physical', 100, 75),
    mv('Thunder Wave', 'Electric', 'Status', 0, 90, { shortDesc: 'Paralyzes the target.' }),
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
  ].map((d) => [toID(d.name), d]),
);

function stubData(opts: { failAll?: boolean } = {}): SiteData {
  const calls = { entry: 0 };
  const data = {
    calls,
    async entry(kind: string, name: string) {
      calls.entry++;
      if (opts.failAll) throw new Error('dex unavailable');
      const table = kind === 'pokemon' ? SPECIES : kind === 'move' ? MOVES : {};
      const d = (table as Record<string, unknown>)[toID(name)];
      if (!d) throw new Error(`Unknown ${kind} '${name}'`);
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
  meHp?: number;
  meEffects?: string[];
  meStatus?: string;
  foe?: string | string[];
  foeHp?: number;
  foeStatus?: string;
  foeEffects?: string[];
  moves?: Array<string | { name: string; disabled?: boolean }>;
  switches?: Array<{ name: string; hp?: number; fainted?: boolean; active?: boolean; disabled?: boolean }>;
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
    ref: `e${++refN}`,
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
      active: o.me ? [{ name: o.me, hpPercent: o.meHp ?? 100, status: o.meStatus, effects: o.meEffects ?? [] }] : [null],
      team: [],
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

  it('doubles: picks the target the move hurts most', async () => {
    const d = await decideHeuristic(buildObs({ me: 'Pikachu', foe: ['Garchomp', 'Gyarados'], moves: ['Thunderbolt', 'Quick Attack'] }), stubData());
    assert.equal(d?.choice, 'Thunderbolt');
    assert.equal(d?.target, 'Gyarados');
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
