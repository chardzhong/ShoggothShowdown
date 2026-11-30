/**
 * A simple non-LLM Showdown player. It decides from what is on screen (a BattleObservation)
 * plus the site's own data (SiteData: dex entries and the type chart), and acts through the
 * same UI functions as everything else (chooseMove / chooseSwitch / chooseTeamPreview).
 *
 * Used for tests, demos, self-play and as the agent's timer safety net.
 *
 * Policy:
 *  - moves: base power × STAB × type effectiveness against the displayed opponent (types from
 *    its dex entry, Terastallization / type changes shown on screen respected) × accuracy ×
 *    a rough attack/defence ratio from base stats; abilities that grant immunities are taken
 *    into account; small bonuses for priority when the foe is low; status / setup / recovery /
 *    hazard moves get modest scores so they are picked occasionally, not every turn (never into
 *    a type or ability immunity, a Substitute or an existing status). Doubles: status moves are
 *    judged per foe, moves are aimed by foe slot, spread moves that hit the partner pay for it.
 *  - switching: when forced, when the active Pokémon is badly outmatched (threatened by a
 *    super-effective STAB and unable to hurt the foe much), or when no move does anything, to
 *    the healthiest teammate with the best defensive matchup. Your Pokémon's formes (random
 *    battles call Rotom-Wash "Rotom") are read once per battle from the switch-button tooltips.
 *  - Terastallize when it makes the best move clearly stronger (and the foe is still healthy).
 *  - team preview: the team member with the best type matchups against the opposing team.
 *
 * It never throws on odd states: decideHeuristic returns undefined (callers then use the first
 * usable option).
 */
import { toID } from '../config.js';
import {
  DexNotFoundError,
  FOE_TARGETS,
  effectivenessFromChart,
  findTypeName,
  moveEffectiveness,
  parseTypeList,
  statusKindOf,
  statusMoveImmunity,
  weightBasePower,
  type DexMoveData,
  type DexSpeciesData,
  type MajorStatus,
  type SiteData,
  type TypeChartData,
} from '../data/site-data.js';
import {
  BattleActionError,
  chooseMove,
  chooseSwitch,
  chooseTeamPreview,
  inspect,
  observeBattle,
  parseFieldTooltip,
  setTimer,
  waitForTurn,
  type ActivePokemonDetail,
  type FieldDetail,
  type MoveButtonDetail,
} from '../site/battle.js';
import type { ShowdownSite } from '../site/site.js';
import type { ActivePokemonView, BattleObservation, MoveButtonView, SwitchButtonView, TeamIconView } from '../types.js';

export interface HeuristicDecision {
  action: 'move' | 'switch' | 'team-preview';
  /** Move name / Pokémon name (or 1-based number when a name is ambiguous). */
  choice: string;
  gimmick?: 'terastallize';
  /**
   * Doubles: the foe the move is aimed at, as chooseMove takes it – the foe's slot number
   * ("1" = the opponent's first/left slot), which cannot be confused with a same-named ally.
   */
  target?: string;
  /** Name of the targeted foe (for messages). */
  targetName?: string;
  reason: string;
}

// ---------------------------------------------------------------------------
// Data access (only `entry` and `typeChart` are used, so tests can pass a stub)
// ---------------------------------------------------------------------------

type HeuristicData = Pick<SiteData, 'entry' | 'typeChart'>;

interface DataCache {
  species: Map<string, Promise<DexSpeciesData | undefined>>;
  moves: Map<string, Promise<DexMoveData | undefined>>;
}
const caches = new WeakMap<object, DataCache>();

function cacheFor(data: HeuristicData): DataCache {
  let c = caches.get(data);
  if (!c) {
    c = { species: new Map(), moves: new Map() };
    caches.set(data, c);
  }
  return c;
}

function dexGen(gen: number): number | null {
  return gen === 9 ? null : gen;
}

/**
 * Cache a dex lookup. Only definitive answers stay cached (an entry, or "no such entry"); a
 * lookup that failed for another reason (the client reloading, a navigation, the dex not
 * loaded yet) is forgotten so the next decision asks again.
 */
function cachedLookup<T>(map: Map<string, Promise<T | undefined>>, key: string, load: () => Promise<T | undefined>): Promise<T | undefined> {
  let p = map.get(key);
  if (!p) {
    const mine: Promise<T | undefined> = (async () => load())().catch((err: unknown) => {
      if (!(err instanceof DexNotFoundError) && map.get(key) === mine) map.delete(key);
      return undefined;
    });
    map.set(key, mine);
    p = mine;
  }
  return p;
}

async function speciesEntry(data: HeuristicData, name: string, gen: number): Promise<DexSpeciesData | undefined> {
  const id = toID(name);
  if (!id || id === 'notrevealed' || id === 'unknown') return undefined;
  return cachedLookup(cacheFor(data).species, `${gen}|${id}`, () =>
    data.entry('pokemon', name, dexGen(gen)).then((d) => (d.kind === 'pokemon' ? d : undefined)),
  );
}

async function moveEntry(data: HeuristicData, name: string, gen: number): Promise<DexMoveData | undefined> {
  const id = toID(name);
  if (!id) return undefined;
  return cachedLookup(cacheFor(data).moves, `${gen}|${id}`, () =>
    data.entry('move', name, dexGen(gen)).then((d) => (d.kind === 'move' ? d : undefined)),
  );
}

// ---------------------------------------------------------------------------
// What we know about a Pokémon on screen
// ---------------------------------------------------------------------------

const STAT_OF: Record<string, 'atk' | 'def' | 'spa' | 'spd' | 'spe' | 'accuracy' | 'evasion'> = {
  atk: 'atk', def: 'def', spa: 'spa', spd: 'spd', spe: 'spe', accuracy: 'accuracy', evasion: 'evasion',
};

interface MonInfo {
  name: string;
  species?: DexSpeciesData;
  /** Current (defensive) types: Tera / type changes applied. */
  types: string[];
  /** Original types (for STAB). */
  baseTypes: string[];
  hp: number;
  status?: string;
  /** Stat multipliers shown on screen ("1.5× Atk"). */
  boosts: Record<string, number>;
  abilities: string[];
  teraType?: string;
  terastallized: boolean;
  effects: string[];
  /** 0-based field position (actives only). */
  slot?: number;
}

/**
 * A team entry, possibly with the Pokémon's species when the name alone does not tell it
 * (random battles name every Pokémon after its base species: "Rotom" for Rotom-Wash).
 */
type TeamEntry = TeamIconView & { species?: string };

/** Species names to try for a displayed name ("Sparky (Pikachu)", team icons "Ogerpon (Ogerpon-Wellspring)"). */
function speciesCandidates(name: string, team: TeamIconView[]): string[] {
  const out: string[] = [];
  const push = (s: string | undefined) => {
    const t = s?.trim();
    if (t && !out.includes(t)) out.push(t);
  };
  const inner = /\(([^()]+)\)\s*$/.exec(name);
  for (const icon of team as TeamEntry[]) {
    const m = /^(.*) \(([^()]+)\)$/.exec(icon.name);
    if (icon.species && (toID(icon.name) === toID(name) || (m && toID(m[1]) === toID(name)))) push(icon.species);
    if (m && toID(m[1]) === toID(name)) push(m[2]);
  }
  push(inner?.[1]);
  push(name.replace(/\s*\([^()]*\)\s*$/, ''));
  push(name);
  return out;
}

function typesFromDetails(details: string | undefined, chart: TypeChartData): string[] | undefined {
  if (!details) return undefined;
  // tooltips: "Sableye Male Level 88\nDark Ghost (Tera Steel)\nHP: …"
  const line = details.split('\n')[1] ?? '';
  const words = line.replace(/\(.*\)/, '').split(/\s+/).filter(Boolean);
  const types = words.map((w) => findTypeName(w, chart)).filter((t): t is string => !!t && t !== 'Stellar');
  return types.length && types.length === words.length ? types : undefined;
}

function abilitiesFromDetails(details: string | undefined): string[] | undefined {
  if (!details) return undefined;
  const one = /(?:^|\n)Ability: ([^/\n]+)/.exec(details);
  if (one) return [one[1].trim()];
  const many = /Possible abilities: ([^\n]+)/.exec(details);
  if (many) return many[1].split(',').map((s) => s.trim()).filter(Boolean);
  return undefined;
}

async function monInfo(
  data: HeuristicData,
  view: ActivePokemonView | { name: string; hpPercent?: number; status?: string; effects?: string[] },
  team: TeamIconView[],
  gen: number,
  chart: TypeChartData,
  slot?: number,
): Promise<MonInfo> {
  let species: DexSpeciesData | undefined;
  for (const c of speciesCandidates(view.name, team)) {
    species = await speciesEntry(data, c, gen);
    if (species) break;
  }
  const details = (view as ActivePokemonDetail).details;
  const baseTypes = species?.types?.length ? [...species.types] : (typesFromDetails(details, chart) ?? []);
  let types = [...baseTypes];
  const boosts: Record<string, number> = {};
  let teraType: string | undefined;
  let terastallized = false;
  const changed: string[] = [];
  const effects = (view as ActivePokemonView).effects ?? [];
  for (const e of effects) {
    let m = /^Terastallized \(([^)]+)\)$/.exec(e);
    if (m) {
      terastallized = true;
      teraType = findTypeName(m[1], chart) ?? m[1];
      if (teraType !== 'Stellar') types = [teraType];
      continue;
    }
    m = /^Type: (.+)$/.exec(e);
    if (m) {
      const t = parseTypeList(m[1], chart);
      if (t) changed.push(...t);
      continue;
    }
    m = /^\+(.+) type$/.exec(e);
    if (m) {
      const t = findTypeName(m[1], chart);
      if (t && !types.includes(t)) types.push(t);
      continue;
    }
    m = /^([\d.]+)×\s*(Atk|Def|SpA|SpD|Spe|Accuracy|Evasion)$/i.exec(e);
    if (m) boosts[STAT_OF[m[2].toLowerCase()]] = Number(m[1]) || 1;
  }
  if (changed.length && !terastallized) types = [...new Set(changed)];
  const abilities = abilitiesFromDetails(details) ?? Object.values(species?.abilities ?? {}).filter((a) => a && a !== 'No Ability');
  return {
    name: view.name,
    species,
    types,
    baseTypes,
    hp: view.hpPercent ?? 100,
    status: view.status,
    boosts,
    abilities,
    teraType,
    terastallized,
    effects,
    ...(slot !== undefined ? { slot } : {}),
  };
}

function hasEffect(m: MonInfo, name: string): boolean {
  return m.effects.some((e) => toID(e) === toID(name));
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

interface EvalContext {
  chart: TypeChartData;
  gen: number;
  obs: BattleObservation;
  weather: string;
  doubles: boolean;
  /** Doubles: your other active Pokémon (hit by moves like Earthquake too). */
  allies: MonInfo[];
}

interface MoveScore {
  move: MoveButtonView;
  score: number;
  note: string;
  /** Foe (index into the foes list) this score is for. */
  foe?: number;
  damaging: boolean;
  /** Type effectiveness against that foe (damaging moves). */
  eff?: number;
  /** Certain to do nothing (immune, blocked, fails) – worse than any move with some effect. */
  futile?: boolean;
}

/** Roughly how many score units knock out 1% of a target's HP (a neutral 90 BP STAB hit ≈ 135 ≈ 35-45%). */
const SCORE_PER_HP = 4;

/** Move targets that take a chosen target in doubles. */
const SINGLE_TARGET = new Set(['normal', 'any', 'adjacentFoe']);

const ABILITY_IMMUNITY: Record<string, { type: string; factor: number }> = {
  levitate: { type: 'Ground', factor: 0 },
  eartheater: { type: 'Ground', factor: 0 },
  flashfire: { type: 'Fire', factor: 0 },
  wellbakedbody: { type: 'Fire', factor: 0 },
  waterabsorb: { type: 'Water', factor: 0 },
  stormdrain: { type: 'Water', factor: 0 },
  dryskin: { type: 'Water', factor: 0 },
  voltabsorb: { type: 'Electric', factor: 0 },
  lightningrod: { type: 'Electric', factor: 0 },
  motordrive: { type: 'Electric', factor: 0 },
  sapsipper: { type: 'Grass', factor: 0 },
  thickfat: { type: 'Fire|Ice', factor: 0.5 },
  heatproof: { type: 'Fire', factor: 0.5 },
  waterbubble: { type: 'Fire', factor: 0.5 },
  purifyingsalt: { type: 'Ghost', factor: 0.5 },
};

/** Expected multiplier from the foe's possible abilities (all of them granting immunity → 0). */
function abilityFactor(moveType: string, abilities: string[], ignore?: string): number {
  if (!abilities.length) return 1;
  let sum = 0;
  for (const a of abilities) {
    const id = toID(a);
    const imm = id === ignore ? undefined : ABILITY_IMMUNITY[id];
    sum += imm && imm.type.split('|').includes(moveType) ? imm.factor : 1;
  }
  return sum / abilities.length;
}

/** Abilities that stop a major status, by the status they stop. */
const STATUS_ABILITY_IMMUNITY: Record<string, MajorStatus[]> = {
  insomnia: ['slp'],
  vitalspirit: ['slp'],
  sweetveil: ['slp'],
  limber: ['par'],
  waterveil: ['brn'],
  waterbubble: ['brn'],
  thermalexchange: ['brn'],
  immunity: ['psn', 'tox'],
  pastelveil: ['psn', 'tox'],
  purifyingsalt: ['brn', 'par', 'psn', 'tox', 'slp', 'frz'],
  comatose: ['brn', 'par', 'psn', 'tox', 'slp', 'frz'],
};
/** Moves Aroma Veil protects from. */
const MENTAL_MOVES = new Set(['taunt', 'encore', 'disable', 'torment', 'healblock', 'attract']);

/**
 * Share (0-1) of the foe's possible abilities that stop this status move: Good as Gold (every
 * status move aimed at it), Magic Bounce (bounces reflectable moves, hazards included),
 * Overcoat (powder), the status immunities (Insomnia, Limber, Purifying Salt, …), Aroma Veil.
 */
function statusBlockShare(md: DexMoveData, kind: MajorStatus | undefined, foe: MonInfo): number {
  if (!foe.abilities.length) return 0;
  const id = toID(md.name);
  let blocked = 0;
  for (const a of foe.abilities) {
    const ab = toID(a);
    if (
      (ab === 'goodasgold' && FOE_TARGETS.has(md.target)) ||
      // (a bounced Defog still clears the hazards)
      (ab === 'magicbounce' && md.flags.reflectable && id !== 'defog') ||
      (ab === 'overcoat' && md.flags.powder) ||
      (kind && STATUS_ABILITY_IMMUNITY[ab]?.includes(kind)) ||
      (ab === 'aromaveil' && MENTAL_MOVES.has(id))
    ) {
      blocked++;
    }
  }
  return blocked / foe.abilities.length;
}

function boostOf(m: MonInfo, stat: string): number {
  return m.boosts[stat] ?? 1;
}

const SELF_KO = new Set(['explosion', 'selfdestruct', 'mistyexplosion', 'finalgambit', 'memento', 'healingwish', 'lunardance', 'mindblown', 'steelbeam']);
const FIXED_LEVEL = new Set(['seismictoss', 'nightshade']);
const HALF_HP = new Set(['superfang', 'ruination', 'naturesmadness']);
const UNRELIABLE = new Set(['counter', 'mirrorcoat', 'metalburst', 'comeuppance', 'bide', 'endeavor', 'psywave', 'spitup', 'beatup']);
const HAZARDS: Record<string, string> = { stealthrock: 'Stealth Rock', spikes: 'Spikes', toxicspikes: 'Toxic Spikes', stickyweb: 'Sticky Web' };
const SCREENS: Record<string, string> = { reflect: 'Reflect', lightscreen: 'Light Screen', auroraveil: 'Aurora Veil', tailwind: 'Tailwind' };
const RECOVERY = new Set(['recover', 'roost', 'slackoff', 'softboiled', 'moonlight', 'synthesis', 'morningsun', 'shoreup', 'milkdrink', 'healorder', 'rest', 'wish', 'strengthsap', 'junglehealing', 'lifedew', 'lunarblessing']);
const PROTECT = new Set(['protect', 'detect', 'kingsshield', 'spikyshield', 'banefulbunker', 'silktrap', 'obstruct', 'burningbulwark', 'endure', 'maxguard']);

function hasHazard(list: string[], name: string): boolean {
  return list.some((c) => toID(c.replace(/\s*\(.*\)$/, '')) === toID(name));
}

/** Layers of a hazard in a side-condition list ("Spikes (2 layers)"); 0 when absent. */
function hazardLayers(list: string[], name: string): number {
  const line = list.find((c) => toID(c.replace(/\s*\(.*\)$/, '')) === toID(name));
  if (!line) return 0;
  const m = /\((\d+) layers?\)/.exec(line);
  return m ? Number(m[1]) : 1;
}

const MAX_LAYERS: Record<string, number> = { stealthrock: 1, spikes: 3, toxicspikes: 2, stickyweb: 1 };
const HAZARD_MOVES = new Set([...Object.keys(HAZARDS), 'defog', 'tidyup', 'courtchange']);

/** Hazards are not shown in the scene's weather box – only in the field tooltip (hovered). */
function fieldTooltipKnown(obs: BattleObservation): boolean {
  return typeof (obs.field as FieldDetail).details === 'string';
}

function effectiveBasePower(md: DexMoveData, me: MonInfo, foe: MonInfo, ec: EvalContext): number {
  const id = toID(md.name);
  let bp = md.basePower;
  switch (id) {
    case 'lowkick':
    case 'grassknot':
      bp = foe.species ? weightBasePower(foe.species.weightkg) : 60;
      break;
    case 'heavyslam':
    case 'heatcrash': {
      const r = (me.species?.weightkg ?? 50) / Math.max(0.1, foe.species?.weightkg ?? 50);
      bp = r >= 5 ? 120 : r >= 4 ? 100 : r >= 3 ? 80 : r >= 2 ? 60 : 40;
      break;
    }
    case 'gyroball':
      bp = Math.min(150, Math.round((25 * ((foe.species?.baseStats.spe ?? 80) + 40)) / ((me.species?.baseStats.spe ?? 80) + 40)) + 1);
      break;
    case 'electroball': {
      const r = ((me.species?.baseStats.spe ?? 80) + 40) / ((foe.species?.baseStats.spe ?? 80) + 40);
      bp = r >= 4 ? 150 : r >= 3 ? 120 : r >= 2 ? 80 : r >= 1 ? 60 : 40;
      break;
    }
    case 'eruption':
    case 'waterspout':
    case 'dragonenergy':
      bp = Math.max(1, (150 * me.hp) / 100);
      break;
    case 'reversal':
    case 'flail':
      bp = me.hp <= 4 ? 200 : me.hp <= 10 ? 150 : me.hp <= 20 ? 100 : me.hp <= 35 ? 80 : me.hp <= 68 ? 40 : 20;
      break;
    case 'facade':
      if (me.status) bp = 140;
      break;
    case 'hex':
    case 'infernalparade':
    case 'bittermalice':
      if (foe.status) bp *= 2;
      break;
    case 'venoshock':
      if (foe.status === 'psn' || foe.status === 'tox') bp *= 2;
      break;
    case 'knockoff':
      bp = Math.round(bp * 1.5);
      break;
    case 'acrobatics':
      bp = Math.round(bp * 1.4);
      break;
    case 'boltbeak':
    case 'fishiousrend':
      bp = Math.round(bp * 1.3);
      break;
    case 'storedpower':
    case 'powertrip': {
      const stages = Object.values(me.boosts).reduce((n, m) => n + (m > 1 ? Math.round((m - 1) * 2) : 0), 0);
      bp = 20 + 20 * stages;
      break;
    }
    case 'hardpress':
      bp = Math.max(1, foe.hp);
      break;
    case 'crushgrip':
    case 'wringout':
      bp = Math.max(1, (120 * foe.hp) / 100);
      break;
    case 'lastrespects': {
      const fainted = ec.obs.you.team.filter((t) => t.state === 'fainted').length;
      bp = 50 + 50 * fainted;
      break;
    }
    case 'weatherball':
      if (ec.weather) bp = 100;
      break;
    default:
      break;
  }
  if (!bp || bp <= 1) bp = 70;
  if (md.multihit) {
    const hits = Array.isArray(md.multihit) ? 3 : md.multihit >= 10 ? 6 : md.multihit;
    bp *= hits;
  }
  return bp;
}

function weatherBallType(weather: string): string | undefined {
  if (/sun/i.test(weather)) return 'Fire';
  if (/rain|primordial/i.test(weather)) return 'Water';
  if (/sand/i.test(weather)) return 'Rock';
  if (/hail|snow/i.test(weather)) return 'Ice';
  return undefined;
}

function moveTypeFor(md: DexMoveData | undefined, button: MoveButtonView, me: MonInfo, ec: EvalContext, teraType?: string): string {
  const id = toID(md?.name ?? button.name);
  if (id === 'terablast' && (teraType || (me.terastallized && me.teraType)) && (teraType ?? me.teraType) !== 'Stellar') return (teraType ?? me.teraType)!;
  if (id === 'weatherball') return weatherBallType(ec.weather) ?? 'Normal';
  const shown = button.type ? findTypeName(button.type, ec.chart) : undefined;
  return shown ?? md?.type ?? 'Normal';
}

interface DamageScore {
  score: number;
  note: string;
  eff?: number;
  /** Expected damage in score units before the knock-out cap (for "could this KO it?"). */
  damage?: number;
  futile?: boolean;
}

/** Score of a damaging move against one foe (or, for spread moves, against your partner). */
function damageScore(md: DexMoveData, button: MoveButtonView, me: MonInfo, foe: MonInfo, ec: EvalContext, teraType?: string): DamageScore {
  const id = toID(md.name);
  const moveType = moveTypeFor(md, button, me, ec, teraType);
  const eff = moveEffectiveness(md, foe.types, ec.chart, moveType);
  if (eff === 0) return { score: 0, note: `no effect on ${foe.name}`, futile: true };
  // Thousand Arrows hits Levitate users too
  const abil = abilityFactor(moveType, foe.abilities, id === 'thousandarrows' ? 'levitate' : undefined);
  if (abil === 0) return { score: 0, note: `${foe.name}'s ability makes it immune`, futile: true };
  const acc = md.ohko ? 0.3 : md.accuracy === true ? 1 : Math.max(0.1, md.accuracy / 100);
  if (FIXED_LEVEL.has(id)) {
    return { score: 85 * acc * (abil < 1 ? abil : 1), note: 'fixed damage' };
  }
  if (HALF_HP.has(id)) return { score: (foe.hp > 50 ? 110 : 55) * acc, note: 'halves HP' };
  if (UNRELIABLE.has(id)) return { score: 30, note: 'unreliable damage' };

  const tera = teraType ?? (me.terastallized ? me.teraType : undefined);
  let stab = me.baseTypes.includes(moveType) ? 1.5 : 1;
  if (tera && tera !== 'Stellar' && tera === moveType) stab = me.baseTypes.includes(moveType) ? 2 : 1.5;
  if (tera === 'Stellar' && teraType) stab *= me.baseTypes.includes(moveType) ? 4 / 3 : 1.2;

  const bp = effectiveBasePower(md, me, foe, ec);
  const physical = md.category === 'Physical';
  let atk = physical ? (me.species?.baseStats.atk ?? 90) * boostOf(me, 'atk') : (me.species?.baseStats.spa ?? 90) * boostOf(me, 'spa');
  if (id === 'bodypress') atk = (me.species?.baseStats.def ?? 90) * boostOf(me, 'def');
  if (id === 'foulplay') atk = (foe.species?.baseStats.atk ?? 90) * boostOf(foe, 'atk');
  const useDef = physical || id === 'psyshock' || id === 'psystrike' || id === 'secretsword';
  const def = useDef ? (foe.species?.baseStats.def ?? 90) * boostOf(foe, 'def') : (foe.species?.baseStats.spd ?? 90) * boostOf(foe, 'spd');
  const ratio = (atk + 40) / (def + 40);

  let misc = 1;
  const notes: string[] = [];
  if (me.status === 'brn' && physical && id !== 'facade') misc *= 0.5;
  if (/sun/i.test(ec.weather) && !/suppressed/i.test(ec.weather)) misc *= moveType === 'Fire' ? 1.5 : moveType === 'Water' && id !== 'hydrosteam' ? 0.5 : 1;
  if (/rain/i.test(ec.weather) && !/suppressed/i.test(ec.weather)) misc *= moveType === 'Water' ? 1.5 : moveType === 'Fire' ? 0.5 : 1;
  if (md.flags.recharge) misc *= 0.6;
  if (md.flags.charge && !(id === 'solarbeam' || id === 'solarblade') && id !== 'electroshot') misc *= 0.5;
  if ((id === 'solarbeam' || id === 'solarblade') && !/sun/i.test(ec.weather)) misc *= 0.5;
  if (SELF_KO.has(id)) misc *= me.hp <= 25 ? 1 : 0.25;
  if (md.recoil) misc *= 0.92;
  if (md.hasCrashDamage) misc *= 0.9;
  if (id === 'fakeout' || id === 'firstimpression') misc *= 0.3;
  if (id === 'dreameater' && foe.status !== 'slp') misc = 0;
  if (id === 'snore' && me.status !== 'slp') misc = 0;
  if (id === 'focuspunch') misc *= 0.5;
  if (id === 'steelroller' && !ec.obs.field.terrain) misc = 0;
  if (id === 'poltergeist') misc *= 0.9;
  if (id === 'suckerpunch' || id === 'thunderclap') misc *= 0.8;
  if (misc === 0) return { score: 0, note: `${md.name} fails here`, futile: true };
  let damage = bp * stab * eff * abil * ratio * misc;
  const expected = damage * acc;
  // Damage beyond what knocks the foe out is worth nothing: against a weakened foe, accuracy
  // and moving first decide (a neutral 90 BP STAB hit ≈ 135 ≈ 40-50% of an average target).
  if (foe.hp <= 50) damage = Math.min(damage, foe.hp * 3.5 + 10);
  let speedFactor = 1;
  if (md.priority > 0) {
    if (foe.hp <= 30) {
      const mySpe = (me.species?.baseStats.spe ?? 80) * boostOf(me, 'spe') * (me.status === 'par' ? 0.5 : 1);
      const foeSpe = (foe.species?.baseStats.spe ?? 80) * boostOf(foe, 'spe') * (foe.status === 'par' ? 0.5 : 1);
      speedFactor = foeSpe >= mySpe ? 2 : 1.25;
      notes.push('priority to finish');
    }
  } else if (md.priority < 0) speedFactor = 0.85;
  const score = damage * acc * speedFactor;
  const effNote = eff >= 2 ? `${eff}x on ${foe.name}` : eff < 1 ? `resisted by ${foe.name}` : `neutral on ${foe.name}`;
  if (stab > 1) notes.unshift(`${moveType} STAB`);
  notes.unshift(effNote);
  if (abil < 1) notes.push(`${foe.name} may have an absorbing ability`);
  return { score, note: notes.join(', '), eff, damage: expected };
}

interface StatusScore {
  score: number;
  note: string;
  futile?: boolean;
}

/**
 * Score of a status / support move (kept modest so attacks are preferred most of the time),
 * aimed at foes[0] when it targets a foe.
 */
function statusScore(md: DexMoveData, me: MonInfo, foes: MonInfo[], ec: EvalContext): StatusScore {
  const s = baseStatusScore(md, me, foes, ec);
  const target = foes[0];
  if (!target || s.futile || !FOE_TARGETS.has(md.target)) return s;
  // what the target's ability or a Substitute stops
  const share = statusBlockShare(md, statusKindOf(md), target);
  if (share >= 1) return { score: 0, note: `${target.name}'s ability blocks ${md.name}`, futile: true };
  if (hasEffect(target, 'Substitute') && !md.flags.bypasssub && !md.flags.sound) {
    return { score: 0, note: `${target.name} is behind a Substitute`, futile: true };
  }
  if (share > 0) return { score: s.score * (1 - share), note: `${s.note} (${target.name} may have an ability that blocks it)` };
  return s;
}

function baseStatusScore(md: DexMoveData, me: MonInfo, foes: MonInfo[], ec: EvalContext): StatusScore {
  const id = toID(md.name);
  const foe = foes[0];
  const desc = `${md.shortDesc} ${md.desc}`;
  const foeSide = ec.obs.opponent.sideConditions;
  const mySide = ec.obs.you.sideConditions;
  const foeAlive = ec.obs.opponent.team.filter((t) => t.state !== 'fainted').length || 6;
  // recovery
  if (RECOVERY.has(id) || (md.heal && md.target === 'self') || (md.flags.heal && md.target === 'self')) {
    if (id === 'rest' && me.status === 'slp') return { score: 0, note: 'already asleep', futile: true };
    // Rest costs two turns asleep: only when really low
    const s = id === 'rest' ? (me.hp <= 35 ? 130 : me.hp <= 50 ? 50 : 0) : me.hp <= 35 ? 150 : me.hp <= 55 ? 95 : me.hp <= 70 ? 35 : 0;
    return { score: s, note: `recovery at ${me.hp}% HP` };
  }
  if (id === 'sleeptalk') return me.status === 'slp' ? { score: 200, note: 'asleep: Sleep Talk' } : { score: 0, note: 'not asleep', futile: true };
  // hazards (only known when the field tooltip was read; otherwise use them sparingly)
  const known = fieldTooltipKnown(ec.obs);
  if (HAZARDS[id]) {
    // a foe with Magic Bounce would put them on your side instead
    const bounce = Math.max(0, ...foes.map((f) => statusBlockShare(md, undefined, f)));
    if (bounce >= 1) return { score: 0, note: `${HAZARDS[id]} would bounce back (Magic Bounce)`, futile: true };
    const tail = bounce > 0 ? ' (a foe may bounce it back)' : '';
    if (!known) return { score: (foeAlive >= 4 ? 30 : 5) * (1 - bounce), note: `set ${HAZARDS[id]} (field not checked)${tail}` };
    if (hazardLayers(foeSide, HAZARDS[id]) >= (MAX_LAYERS[id] ?? 1)) return { score: 0, note: `${HAZARDS[id]} already up`, futile: true };
    return { score: (foeAlive >= 4 ? 85 : foeAlive >= 3 ? 50 : 10) * (1 - bounce), note: `set ${HAZARDS[id]}${tail}` };
  }
  // hazard removal
  if (id === 'defog' || id === 'tidyup' || id === 'courtchange') {
    const hazards = mySide.filter((c) => Object.values(HAZARDS).some((h) => hasHazard([c], h)));
    if (!known) return { score: 10, note: 'hazard removal (field not checked)' };
    return { score: hazards.length ? 70 : 0, note: hazards.length ? 'clear hazards' : 'no hazards to clear' };
  }
  // screens & tailwind
  if (SCREENS[id]) {
    if (hasHazard(mySide, SCREENS[id])) return { score: 0, note: `${SCREENS[id]} already up`, futile: true };
    if (id === 'auroraveil' && !/hail|snow/i.test(ec.weather)) return { score: 0, note: 'Aurora Veil needs snow', futile: true };
    return { score: 45, note: `set ${SCREENS[id]}` };
  }
  if (PROTECT.has(id)) return { score: 8, note: 'protect' };
  if (id === 'substitute') {
    if (hasEffect(me, 'Substitute')) return { score: 0, note: 'already behind a Substitute', futile: true };
    // it needs more than 25% HP
    return { score: me.hp > 60 ? 25 : 0, note: 'substitute', ...(me.hp <= 25 ? { futile: true } : {}) };
  }
  if (id === 'haze' || id === 'clearsmog') {
    const boosted = foes.some((f) => Object.values(f.boosts).some((m) => m > 1));
    return { score: boosted ? 95 : 5, note: boosted ? 'remove the foe\'s boosts' : 'no boosts to remove' };
  }
  if (id === 'painsplit') return { score: me.hp <= 45 && (foe?.hp ?? 0) > me.hp + 20 ? 90 : 5, note: 'pain split' };
  if (id === 'leechseed') {
    const ok = foe && !foe.types.includes('Grass') && !hasEffect(foe, 'Leech Seed');
    return ok ? { score: 55, note: 'leech seed' } : { score: 0, note: 'leech seed would fail', futile: true };
  }
  // setup: boosts the user
  if ((md.target === 'self' || md.target === 'adjacentAllyOrSelf') && /\b(raises|maximizes|sharply raises|drastically raises)\b/i.test(desc) && !/\blowers the target/i.test(desc)) {
    const boosted = Object.values(me.boosts).some((m) => m >= 2);
    if (boosted) return { score: 5, note: 'already boosted' };
    const healthy = me.hp >= 75;
    return { score: healthy ? 70 : me.hp >= 50 ? 25 : 0, note: 'set up' };
  }
  // status infliction
  const target = foe;
  if (target && (md.target === 'normal' || md.target === 'allAdjacentFoes' || md.target === 'any' || md.target === 'adjacentFoe')) {
    const kind = statusKindOf(md);
    if (kind && md.category === 'Status') {
      if (target.status) return { score: 0, note: `${target.name} already has a status`, futile: true };
      const immune = statusMoveImmunity(md, target.types, ec.chart);
      if (immune) return { score: 0, note: `${target.name}: ${immune}`, futile: true };
      if (kind === 'slp' && ec.obs.opponent.team.some((t) => t.status === 'slp')) return { score: 0, note: 'sleep clause', futile: true };
      const acc = md.accuracy === true ? 1 : md.accuracy / 100;
      const base = kind === 'slp' ? 90 : kind === 'brn' ? ((target.species?.baseStats.atk ?? 0) >= (target.species?.baseStats.spa ?? 0) ? 80 : 45) : kind === 'par' ? 65 : 60;
      return { score: base * acc * (target.hp >= 40 ? 1 : 0.4), note: `inflict ${kind}` };
    }
  }
  if (id === 'taunt' || id === 'encore' || id === 'disable' || id === 'torment') return { score: 15, note: id };
  if (id === 'trick' || id === 'switcheroo') return { score: 15, note: id };
  if (id === 'raindance' || id === 'sunnyday' || id === 'sandstorm' || id === 'snowscape' || id === 'hail' || id === 'chillyreception') return { score: 25, note: 'weather' };
  if (id === 'trickroom') return { score: 20, note: 'trick room' };
  if (id === 'destinybond') return { score: me.hp <= 25 ? 60 : 5, note: 'destiny bond' };
  if (id === 'uturn' || id === 'voltswitch' || id === 'partingshot' || id === 'teleport' || id === 'shedtail') return { score: 20, note: 'pivot' };
  return { score: 10, note: 'support move' };
}

interface Candidate {
  move: MoveButtonView;
  md?: DexMoveData;
}

function scoreMove(c: Candidate, me: MonInfo, foes: MonInfo[], ec: EvalContext, teraType?: string): MoveScore {
  const { move, md } = c;
  if (!md) {
    // unknown move: assume a modest neutral attack of the shown type
    const shownType = move.type ? findTypeName(move.type, ec.chart) : undefined;
    const foe = foes[0];
    const eff = shownType && foe ? effectivenessFromChart(shownType, foe.types, ec.chart) : 1;
    const stab = shownType && me.baseTypes.includes(shownType) ? 1.5 : 1;
    return { move, score: 50 * eff * stab, note: 'unknown move', foe: 0, damaging: true };
  }
  if (md.category === 'Status') {
    // doubles: judge a status move against each foe it could be aimed at (immunities, statuses,
    // abilities differ) and aim single-target ones at the best foe
    if (ec.doubles && foes.length > 1 && FOE_TARGETS.has(md.target)) {
      const aimed = SINGLE_TARGET.has(md.target);
      let best: MoveScore | undefined;
      foes.forEach((f, i) => {
        const s = statusScore(md, me, [f, ...foes.filter((_, j) => j !== i)], ec);
        if (!best || s.score > best.score || (s.score === best.score && best.futile && !s.futile)) {
          best = { move, score: s.score, note: s.note, damaging: false, ...(aimed ? { foe: i } : {}), ...(s.futile ? { futile: true } : {}) };
        }
      });
      return best!;
    }
    const s = statusScore(md, me, foes, ec);
    return { move, score: s.score, note: s.note, damaging: false, ...(s.futile ? { futile: true } : {}) };
  }
  const spread = ec.doubles && (md.target === 'allAdjacentFoes' || md.target === 'allAdjacent');
  if (spread) {
    let total = 0;
    let futile = foes.length > 0;
    const notes: string[] = [];
    for (const f of foes) {
      const s = damageScore(md, move, me, f, ec, teraType);
      total += s.score * 0.75;
      notes.push(s.note);
      if (!s.futile) futile = false;
    }
    // Earthquake, Surf, Discharge, Explosion, … also hit your partner
    if (md.target === 'allAdjacent') {
      let penalty = 1;
      for (const ally of ec.allies) {
        const s = damageScore(md, move, me, ally, ec, teraType);
        if (s.score <= 0) continue;
        const ko = (s.damage ?? s.score) * 0.75 >= ally.hp * SCORE_PER_HP;
        total -= s.score * 0.75;
        if (ko) penalty = 0.2;
        notes.push(`also hits partner ${ally.name}${ko ? ' and could knock it out' : ''}`);
      }
      total = Math.max(0, total) * penalty;
    }
    return { move, score: total, note: `spread: ${notes.join('; ')}`, damaging: true, ...(futile ? { futile: true } : {}) };
  }
  let best: MoveScore | undefined;
  foes.forEach((f, i) => {
    const s = damageScore(md, move, me, f, ec, teraType);
    if (!best || s.score > best.score || (s.score === best.score && best.futile && !s.futile)) {
      best = { move, score: s.score, note: s.note, foe: i, damaging: true, eff: s.eff, ...(s.futile ? { futile: true } : {}) };
    }
  });
  return best ?? { move, score: 0, note: 'no target', damaging: true };
}

// ---------------------------------------------------------------------------
// Switch-in evaluation
// ---------------------------------------------------------------------------

/** Worst STAB multiplier the foes can hit `types` with (1 when the foes are unknown). */
function threatTo(types: string[], foes: MonInfo[], chart: TypeChartData): number {
  let worst = 0;
  let known = false;
  for (const f of foes) {
    const atkTypes = f.terastallized && f.teraType && f.teraType !== 'Stellar' ? [...new Set([...f.baseTypes, f.teraType])] : f.baseTypes;
    for (const t of atkTypes) {
      known = true;
      worst = Math.max(worst, types.length ? effectivenessFromChart(t, types, chart) : 1);
    }
  }
  return known ? worst : 1;
}

/** Best multiplier `types` can hit the foes with using STAB (1 when unknown). */
function offenseAgainst(types: string[], foes: MonInfo[], chart: TypeChartData): number {
  if (!types.length || !foes.length) return 1;
  let best = 0;
  for (const f of foes) for (const t of types) best = Math.max(best, f.types.length ? effectivenessFromChart(t, f.types, chart) : 1);
  return best;
}

function defensiveFactor(threat: number): number {
  return threat === 0 ? 1.6 : threat <= 0.25 ? 1.45 : threat <= 0.5 ? 1.3 : threat <= 1 ? 1 : threat <= 2 ? 0.6 : 0.35;
}

function offensiveFactor(off: number): number {
  return off >= 2 ? 1.3 : off >= 1 ? 1 : off > 0 ? 0.85 : 0.7;
}

interface SwitchOption {
  button: SwitchButtonView;
  index: number;
  info: MonInfo;
  threat: number;
  score: number;
}

async function evaluateSwitches(obs: BattleObservation, data: HeuristicData, gen: number, chart: TypeChartData, foes: MonInfo[]): Promise<SwitchOption[]> {
  const out: SwitchOption[] = [];
  const mySide = obs.you.sideConditions;
  const rocks = mySide.some((c) => /stealth rock/i.test(c));
  for (let i = 0; i < obs.controls.switches.length; i++) {
    const s = obs.controls.switches[i];
    if (s.disabled || s.fainted || s.active) continue;
    const info = await monInfo(data, { name: s.name, hpPercent: s.hpPercent, status: s.status, effects: [] }, obs.you.team, gen, chart);
    const threat = threatTo(info.types, foes, chart);
    const off = offenseAgainst(info.baseTypes, foes, chart);
    let score = ((info.hp || 1) / 100) * defensiveFactor(threat) * offensiveFactor(off);
    if (info.status === 'slp' || info.status === 'frz') score *= 0.6;
    else if (info.status) score *= 0.85;
    if (rocks && info.types.length) score *= effectivenessFromChart('Rock', info.types, chart) >= 2 ? 0.75 : 1;
    out.push({ button: s, index: i + 1, info, threat, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** A name the choose functions resolve to exactly this button (number when the name is ambiguous). */
function switchChoice(obs: BattleObservation, opt: { button: SwitchButtonView; index: number }): string {
  const same = obs.controls.switches.filter((s) => toID(s.name) === toID(opt.button.name)).length;
  return same > 1 ? String(opt.index) : opt.button.name;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

function battleGen(obs: BattleObservation): number {
  const m = /\[Gen (\d+)/i.exec(obs.format) ?? /^battle-gen(\d)/.exec(obs.roomId);
  const g = m ? Number(m[1]) : 9;
  return g >= 1 && g <= 9 ? g : 9;
}

function teraTypeFromLabel(label: string, chart: TypeChartData): string | undefined {
  const m = /\(([^()]+)\)\s*$/.exec(label);
  return m ? findTypeName(m[1], chart) : undefined;
}

/** Which of your actives is choosing now ("What will X do?"). */
function actingIndex(obs: BattleObservation): number {
  const name = /What will (.+?) do\?/.exec(obs.controls.prompt ?? '')?.[1];
  const actives = obs.you.active;
  if (name) {
    const i = actives.findIndex((p) => p && toID(p.name) === toID(name));
    if (i >= 0) return i;
  }
  const first = actives.findIndex((p) => !!p);
  return first >= 0 ? first : 0;
}

async function foeInfos(obs: BattleObservation, data: HeuristicData, gen: number, chart: TypeChartData): Promise<MonInfo[]> {
  const out: MonInfo[] = [];
  for (const [slot, p] of obs.opponent.active.entries()) {
    if (!p || (p.hpPercent !== undefined && p.hpPercent <= 0)) continue;
    out.push(await monInfo(data, p, obs.opponent.team, gen, chart, slot));
  }
  return out;
}

/** Your other active Pokémon (doubles): the partner of the one choosing now. */
async function allyInfos(obs: BattleObservation, acting: number, data: HeuristicData, gen: number, chart: TypeChartData): Promise<MonInfo[]> {
  const out: MonInfo[] = [];
  for (const [slot, p] of obs.you.active.entries()) {
    if (slot === acting || !p || (p.hpPercent !== undefined && p.hpPercent <= 0)) continue;
    out.push(await monInfo(data, p, obs.you.team, gen, chart, slot));
  }
  return out;
}

/** Higher score first; at equal scores a move with some effect before one certain to do nothing. */
function byScore(a: MoveScore, b: MoveScore): number {
  return b.score - a.score || Number(!!a.futile) - Number(!!b.futile);
}

async function decideTeamPreview(obs: BattleObservation, data: HeuristicData, gen: number, chart: TypeChartData): Promise<HeuristicDecision> {
  const foes: MonInfo[] = [];
  for (const t of obs.opponent.team) {
    if (t.state === 'unrevealed' || t.state === 'unknown') continue;
    foes.push(await monInfo(data, { name: t.name, effects: [] }, obs.opponent.team, gen, chart));
  }
  let best: { s: SwitchButtonView; score: number; idx: number } | undefined;
  for (let i = 0; i < obs.controls.switches.length; i++) {
    const s = obs.controls.switches[i];
    if (s.disabled) continue;
    const info = await monInfo(data, { name: s.name, effects: [] }, obs.you.team, gen, chart);
    let score = 1;
    if (foes.length && info.types.length) {
      let sum = 0;
      for (const f of foes) {
        sum += defensiveFactor(threatTo(info.types, [f], chart)) * offensiveFactor(offenseAgainst(info.baseTypes, [f], chart));
      }
      score = sum / foes.length;
    }
    if (info.species) score *= 0.9 + Math.min(150, info.species.baseStats.spe) / 750;
    if (!best || score > best.score + 1e-9) best = { s, score, idx: i + 1 };
  }
  if (!best) {
    return { action: 'team-preview', choice: '1', reason: 'no team information – leading with the first Pokémon' };
  }
  const choice = switchChoice(obs, { button: best.s, index: best.idx });
  return {
    action: 'team-preview',
    choice,
    reason: foes.length ? `${best.s.name} has the best type matchups against the opposing team` : `${best.s.name} looks like a reasonable lead`,
  };
}

async function decideSwitch(obs: BattleObservation, data: HeuristicData, gen: number, chart: TypeChartData, why: string): Promise<HeuristicDecision | undefined> {
  const foes = await foeInfos(obs, data, gen, chart);
  const opts = await evaluateSwitches(obs, data, gen, chart, foes);
  const best = opts[0];
  if (!best) return undefined;
  const vs = foes.length ? ` against ${foes.map((f) => f.name).join(' and ')}` : '';
  return {
    action: 'switch',
    choice: switchChoice(obs, best),
    reason: `${why}: ${best.button.name} (${best.info.hp}% HP${best.threat < 1 ? ', resists the foe\'s STAB' : best.threat > 1 ? ', but weak to the foe' : ''}) is the best switch-in${vs}`,
  };
}

interface DecideOptions {
  /** Do not terastallize (already used this battle, or a gimmick was just rejected). */
  noTera?: boolean;
}

async function decideMove(obs: BattleObservation, data: HeuristicData, gen: number, chart: TypeChartData, opts: DecideOptions = {}): Promise<HeuristicDecision | undefined> {
  const c = obs.controls;
  const usable = c.moves.filter((m) => !m.disabled);
  const doubles = obs.you.active.length > 1 || obs.opponent.active.length > 1;
  const acting = actingIndex(obs);
  const meView = obs.you.active[acting];
  const foes = await foeInfos(obs, data, gen, chart);
  const allies = doubles ? await allyInfos(obs, acting, data, gen, chart) : [];
  const ec: EvalContext = { chart, gen, obs, weather: obs.field.weather ?? '', doubles, allies };
  if (!usable.length) {
    const sw = c.switches.some((s) => !s.disabled) ? await decideSwitch(obs, data, gen, chart, 'no usable move') : undefined;
    if (sw) return sw;
    const first = c.moves[0] as MoveButtonDetail | undefined;
    return { action: 'move', choice: first ? String(first.index ?? 1) : '1', reason: 'no usable move shown – trying the first one' };
  }
  const me = meView ? await monInfo(data, meView, obs.you.team, gen, chart) : await monInfo(data, { name: '?', effects: [] }, [], gen, chart);
  const candidates: Candidate[] = [];
  for (const m of usable) candidates.push({ move: m, md: await moveEntry(data, m.name, gen) });
  const scored = candidates.map((cand) => scoreMove(cand, me, foes, ec));
  scored.sort(byScore);
  let best = scored[0];

  // Terastallize when it makes the best attack clearly stronger (a new STAB, or a boosted
  // super-effective STAB), or to flip a bad defensive matchup – once per battle, so not for less.
  let gimmick: 'terastallize' | undefined;
  let teraWhy = '';
  const teraToggle = c.gimmicks.find((g) => g.kind === 'terastallize');
  const teraType = teraToggle ? teraTypeFromLabel(teraToggle.label, chart) : undefined;
  // (also never when one of your actives already shows Terastallization)
  const teraUsedOnScreen = obs.you.active.some((p) => p?.effects?.some((e) => /^Terastallized/.test(e)));
  if (teraToggle && teraType && !me.terastallized && !opts.noTera && !teraUsedOnScreen) {
    const withTera = candidates.map((cand) => scoreMove(cand, me, foes, ec, teraType)).sort(byScore)[0];
    const foeHp = withTera.foe !== undefined ? (foes[withTera.foe]?.hp ?? 100) : 100;
    const curThreat = threatTo(me.types, foes, chart);
    const teraThreat = teraType !== 'Stellar' ? threatTo([teraType], foes, chart) : curThreat;
    const sameType = me.baseTypes.includes(teraType);
    const offensive =
      withTera.damaging &&
      withTera.score >= best.score * 1.3 &&
      withTera.score >= 100 &&
      foeHp >= 35 &&
      teraThreat <= Math.max(1, curThreat) &&
      (!sameType || (withTera.eff ?? 1) >= 2);
    const defensive = foes.length > 0 && curThreat >= 2 && teraThreat <= 0.5 && me.hp >= 40 && withTera.damaging && withTera.score >= Math.max(60, best.score * 0.8);
    if (offensive || defensive) {
      best = withTera;
      gimmick = 'terastallize';
      teraWhy = offensive ? '' : `, to resist the foe's STAB (${curThreat}x → ${teraThreat}x)`;
    }
  }

  // Badly outmatched? Switch to a teammate that walls the foe.
  const canSwitch = c.switches.some((s) => !s.disabled && !s.active && !s.fainted);
  // "You might be trapped, so you won't be able to cancel a switch!": a foe may have a trapping
  // ability that is not revealed yet (Shadow Tag, Arena Trap, Magnet Pull) – the server would
  // refuse the switch ("[Unavailable choice] Can't switch: The active Pokémon is trapped").
  const mightBeTrapped = /\bmight\b.*\btrapped\b/i.test(c.statusText ?? '');
  if (canSwitch && !mightBeTrapped && !gimmick && foes.length && me.hp > 25 && !ec.doubles) {
    const threat = threatTo(me.types, foes, chart);
    const myBest = scored.find((s) => s.damaging)?.score ?? 0;
    const lowBoost = (me.boosts.atk ?? 1) <= 0.5 && (me.boosts.spa ?? 1) <= 0.5;
    // locked into one weak move (Choice item, Encore, …): get out
    const locked = usable.length === 1 && c.moves.length > 1 && best.score < 60;
    const outmatched = lowBoost || locked || (threat >= 4 && myBest < 160) || (threat >= 2 && myBest < 75) || (myBest < 25 && best.score < 40);
    if (outmatched) {
      const opts = await evaluateSwitches(obs, data, gen, chart, foes);
      const pick = opts.find((o) => (o.threat <= 0.5 || (locked && o.threat <= 1)) && o.info.hp >= 50 && o.score > 0.9);
      if (pick) {
        return {
          action: 'switch',
          choice: switchChoice(obs, pick),
          reason: locked
            ? `${me.name} is locked into ${best.move.name}, which does little (score ${Math.round(best.score)}); switching to ${pick.button.name}`
            : `${me.name} is outmatched (foe's STAB ${threat}x, best move score ${Math.round(myBest)}); ${pick.button.name} resists the foe`,
        };
      }
    }
  }

  // Nothing on the menu does anything here (immune, blocked, fails): rather switch out – to the
  // best switch-in, whatever its matchup – than click a move that has no effect; when trapped,
  // at least use a move that does something (also when the switch may be refused as trapped).
  if (best.score <= 0 && !gimmick) {
    if (canSwitch && foes.length && (!mightBeTrapped || scored.every((s) => s.futile))) {
      const pick = (await evaluateSwitches(obs, data, gen, chart, foes))[0];
      if (pick) {
        return {
          action: 'switch',
          choice: switchChoice(obs, pick),
          reason: `none of ${me.name}'s moves does anything here (${best.move.name}: ${best.note}); switching to ${pick.button.name} (${pick.info.hp}% HP)`,
        };
      }
    }
    best = scored.find((s) => !s.futile) ?? best;
  }

  // Doubles: aim at the chosen foe by its slot (names can repeat across the field).
  const targetFoe = ec.doubles && best.foe !== undefined ? foes[best.foe] : undefined;
  const target = targetFoe ? { target: String((targetFoe.slot ?? best.foe!) + 1), targetName: targetFoe.name } : {};
  const next = scored.find((s) => s !== best && s.move !== best.move);
  return {
    action: 'move',
    choice: best.move.name,
    ...(gimmick ? { gimmick } : {}),
    ...target,
    reason: `${best.move.name}${gimmick ? ` with Terastallization (${teraType}${teraWhy})` : ''}: ${best.note} (score ${Math.round(best.score)}${next ? `; next best ${next.move.name} ${Math.round(next.score)}` : ''})`,
  };
}

/**
 * Decide what to do in the current decision state (move / forced switch / team preview).
 * Returns undefined when there is nothing to decide or the state is too odd to evaluate.
 */
export async function decideHeuristic(obs: BattleObservation, data: SiteData): Promise<HeuristicDecision | undefined> {
  return decide(obs, data, {});
}

async function decide(obs: BattleObservation, data: HeuristicData, opts: DecideOptions): Promise<HeuristicDecision | undefined> {
  try {
    if (!obs || obs.ended) return undefined;
    const state = obs.controls.state;
    if (state !== 'move' && state !== 'switch' && state !== 'team-preview') return undefined;
    const gen = battleGen(obs);
    const chart = await data.typeChart(dexGen(gen));
    if (state === 'team-preview') return await decideTeamPreview(obs, data, gen, chart);
    if (state === 'switch') return await decideSwitch(obs, data, gen, chart, 'forced switch');
    return await decideMove(obs, data, gen, chart, opts);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Acting through the UI
// ---------------------------------------------------------------------------

/** The first usable option (used when no decision could be made or a choice was rejected). */
export function fallbackDecision(obs: BattleObservation, avoid?: HeuristicDecision): HeuristicDecision | undefined {
  const c = obs.controls;
  if (c.state === 'team-preview') return { action: 'team-preview', choice: '1', reason: 'fallback: first Pokémon as lead' };
  const switches = c.switches.map((s, i) => ({ s, i: i + 1 })).filter((x) => !x.s.disabled && !x.s.fainted && !x.s.active);
  const differentSwitch = switches.find((x) => !(avoid?.action === 'switch' && (toID(avoid.choice) === toID(x.s.name) || avoid.choice === String(x.i))));
  if (c.state === 'switch') {
    const pick = differentSwitch ?? switches[0];
    return pick ? { action: 'switch', choice: String(pick.i), reason: `fallback: first available switch-in (${pick.s.name})` } : undefined;
  }
  if (c.state === 'move') {
    const moves = c.moves.filter((m) => !m.disabled);
    const move = moves.find((m) => !(avoid?.action === 'move' && toID(avoid.choice) === toID(m.name))) ?? (avoid?.action === 'move' ? undefined : moves[0]);
    if (move) return { action: 'move', choice: move.name, reason: 'fallback: first usable move' };
    if (differentSwitch) return { action: 'switch', choice: String(differentSwitch.i), reason: `fallback: switch to ${differentSwitch.s.name}` };
    if (moves[0]) return { action: 'move', choice: moves[0].name, reason: 'fallback: first usable move' };
    const first = c.moves[0] as MoveButtonDetail | undefined;
    return first ? { action: 'move', choice: String(first.index ?? 1), reason: 'fallback: first move' } : undefined;
  }
  return undefined;
}

async function execute(site: ShowdownSite, roomId: string, d: HeuristicDecision): Promise<string> {
  if (d.action === 'team-preview') return chooseTeamPreview(site, roomId, d.choice);
  if (d.action === 'switch') return chooseSwitch(site, roomId, d.choice);
  return chooseMove(site, roomId, d.choice, { gimmick: d.gimmick, target: d.target });
}

function describeDecision(d: HeuristicDecision): string {
  if (d.action === 'team-preview') return `lead ${d.choice}`;
  if (d.action === 'switch') return `switch to ${d.choice}`;
  const target = d.target ? ` → ${d.targetName ? `${d.targetName} (foe slot ${d.target})` : d.target}` : '';
  return `${d.choice}${d.gimmick ? ` + ${d.gimmick}` : ''}${target}`;
}

/**
 * When a hazard (or hazard-removal) move is an option, hover the field ("Turn N" box) like a
 * human to see which hazards are up – the scene's weather box does not list them.
 */
async function withFieldInfo(site: ShowdownSite, obs: BattleObservation): Promise<BattleObservation> {
  if (obs.controls.state !== 'move' || fieldTooltipKnown(obs)) return obs;
  if (!obs.controls.moves.some((m) => !m.disabled && HAZARD_MOVES.has(toID(m.name)))) return obs;
  try {
    const text = await inspect(site, obs.roomId, 'field');
    const parsed = parseFieldTooltip(text, [obs.you.player, obs.opponent.player]);
    return {
      ...obs,
      field: { ...obs.field, details: text } as FieldDetail,
      you: { ...obs.you, sideConditions: parsed.sides[obs.you.player] ?? obs.you.sideConditions },
      opponent: { ...obs.opponent, sideConditions: parsed.sides[obs.opponent.player] ?? obs.opponent.sideConditions },
    };
  } catch {
    return obs;
  }
}

/**
 * Battles in which this module registered a Terastallization (per site). The client keeps
 * offering the Tera checkbox to the second active in doubles even when the first one already
 * chose it this turn, and nothing on screen says so – so remember our own choice.
 */
const teraRegistered = new WeakMap<ShowdownSite, Set<string>>();

function actorOf(obs: BattleObservation): string {
  return `${obs.controls.state}|${/What will (.+?) do\?/.exec(obs.controls.prompt ?? '')?.[1] ?? ''}`;
}

function sameChoice(a: HeuristicDecision, b: HeuristicDecision): boolean {
  return a.action === b.action && toID(a.choice) === toID(b.choice) && a.gimmick === b.gimmick;
}

// ---------------------------------------------------------------------------
// Your own Pokémon's species (formes)
// ---------------------------------------------------------------------------

/**
 * Species of a Pokémon from its tooltip header: "Rotom (Rotom-Wash) Level 86" → "Rotom-Wash",
 * "Sableye Male Level 88" → "Sableye". Undefined when the text is not a Pokémon tooltip.
 */
export function speciesFromTooltip(text: string | undefined): string | undefined {
  if (!text || !/(?:^|\n)HP: /.test(text)) return undefined;
  const head = (text.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim();
  const h = head
    .replace(/ (?:Level|L) ?\d+$/i, '')
    .replace(/ (?:Male|Female)$/, '')
    .trim();
  const m = /\(([^()]+)\)$/.exec(h);
  const species = (m ? m[1] : h).trim();
  return species || undefined;
}

/**
 * Learn the species of your Pokémon whose species is not known yet by hovering their switch
 * buttons (random battles name every Pokémon after its base species: "Rotom" for Rotom-Wash,
 * "Ninetales" for Ninetales-Alola; only the tooltip header shows the forme). `known` maps
 * toID(name) → species (null: could not be read; not retried). `hover` returns a ref's tooltip.
 */
export async function learnOwnSpecies(known: Map<string, string | null>, obs: BattleObservation, hover: (ref: string) => Promise<string>): Promise<void> {
  const counts = new Map<string, number>();
  for (const s of obs.controls.switches) counts.set(toID(s.name), (counts.get(toID(s.name)) ?? 0) + 1);
  for (const s of obs.controls.switches) {
    const id = toID(s.name);
    if (!id || known.has(id) || s.fainted || !s.ref) continue;
    if ((counts.get(id) ?? 0) > 1) {
      known.set(id, null); // two Pokémon with the same name: cannot tell them apart by name
      continue;
    }
    let species: string | undefined;
    try {
      species = speciesFromTooltip(await hover(s.ref));
    } catch {
      species = undefined;
    }
    known.set(id, species ?? null);
  }
}

/** The observation with the species learned by learnOwnSpecies attached to your team entries. */
export function withOwnSpecies(obs: BattleObservation, known: ReadonlyMap<string, string | null>): BattleObservation {
  const formeOf = (name: string) => {
    const sp = known.get(toID(name));
    return sp && toID(sp) !== toID(name) ? sp : undefined;
  };
  let changed = false;
  const team: TeamEntry[] = obs.you.team.map((t) => {
    const sp = formeOf(t.name);
    if (!sp || (t as TeamEntry).species) return t;
    changed = true;
    return { ...t, species: sp };
  });
  const names = [...obs.controls.switches.map((s) => s.name), ...obs.you.active.map((p) => p?.name ?? '')];
  for (const name of names) {
    const sp = formeOf(name);
    if (sp && !team.some((t) => toID(t.name) === toID(name))) {
      team.push({ name, state: 'unknown', species: sp });
      changed = true;
    }
  }
  return changed ? { ...obs, you: { ...obs.you, team } } : obs;
}

/** Per site and battle room: toID(name) → species of your Pokémon (see learnOwnSpecies). */
const ownSpecies = new WeakMap<ShowdownSite, Map<string, Map<string, string | null>>>();
const MAX_SPECIES_ROOMS = 20;

function ownSpeciesFor(site: ShowdownSite, roomId: string): Map<string, string | null> {
  let rooms = ownSpecies.get(site);
  if (!rooms) ownSpecies.set(site, (rooms = new Map()));
  let known = rooms.get(roomId);
  if (!known) {
    rooms.set(roomId, (known = new Map()));
    while (rooms.size > MAX_SPECIES_ROOMS) rooms.delete(rooms.keys().next().value!);
  }
  return known;
}

/** What the heuristic has learned about your Pokémon's species in a battle (for diagnostics/tests). */
export function knownOwnSpecies(site: ShowdownSite, roomId: string): ReadonlyMap<string, string | null> | undefined {
  return ownSpecies.get(site)?.get(roomId);
}

/** Hovering takes a moment: not when the battle timer is about to run out. */
function timeToHover(obs: BattleObservation): boolean {
  return !(obs.timer.on && obs.timer.secondsLeft !== undefined && obs.timer.secondsLeft <= 30);
}

/** A choice the heuristic made: for whom (turn and actor) and what. */
interface MadeChoice {
  turn: number;
  actor: string;
  decision: HeuristicDecision;
}

/** Another decision than `rejected` for the same position: without gimmicks, never the same option. */
async function decideAgain(obs: BattleObservation, data: HeuristicData, rejected: HeuristicDecision): Promise<HeuristicDecision | undefined> {
  const retry = await decide(obs, data, { noTera: true });
  return retry && !sameChoice(retry, rejected) ? retry : fallbackDecision(obs, rejected);
}

/**
 * Decide and click for the observed decision. `avoid`: a choice the server rejected after it
 * was shown as made (a late "[Invalid choice]") – not made again for the same turn and Pokémon.
 */
async function playTurn(site: ShowdownSite, data: SiteData, observed: BattleObservation, avoid?: MadeChoice): Promise<{ text: string; made?: MadeChoice }> {
  const obs = await withFieldInfo(site, observed);
  const state = obs.controls.state;
  if (obs.ended) return { text: `The battle is over${obs.ended.winner ? ` (${obs.ended.winner} won)` : ''}; nothing to decide.` };
  if (state !== 'move' && state !== 'switch' && state !== 'team-preview') {
    return { text: `Nothing to decide right now (state: ${state}${obs.controls.statusText ? ` – ${obs.controls.statusText}` : ''}).` };
  }
  let teraRooms = teraRegistered.get(site);
  if (!teraRooms) teraRegistered.set(site, (teraRooms = new Set()));
  const species = ownSpeciesFor(site, obs.roomId);
  if (timeToHover(obs)) await learnOwnSpecies(species, obs, (ref) => inspect(site, obs.roomId, ref));
  const known = withOwnSpecies(obs, species);
  const actor = actorOf(obs);
  const rejected = avoid && avoid.turn === obs.turn && avoid.actor === actor ? avoid.decision : undefined;
  let decision = (await decide(known, data, { noTera: teraRooms.has(obs.roomId) })) ?? fallbackDecision(obs);
  let note = '';
  if (decision && rejected && sameChoice(decision, rejected)) {
    decision = await decideAgain(known, data, rejected);
    note = ` (instead of ${describeDecision(rejected)}, which the server rejected)`;
  }
  if (!decision) throw new BattleActionError(`No usable option in ${obs.roomId} (state: ${state}).`);
  try {
    const res = await execute(site, obs.roomId, decision);
    if (decision.gimmick === 'terastallize') teraRooms.add(obs.roomId);
    return { text: `Heuristic: ${describeDecision(decision)}${note} – ${decision.reason}. ${res}`, made: { turn: obs.turn, actor, decision } };
  } catch (err) {
    if (!(err instanceof BattleActionError)) throw err;
    // Decide again for whoever is choosing now (a rejection resets this turn's choices),
    // without gimmicks, and never the same option for the same Pokémon.
    const again = await observeBattle(site, obs.roomId, { maxLogLines: 1 });
    if (again.ended) return { text: `Heuristic: ${describeDecision(decision)} – the battle ended meanwhile.` };
    const sameActor = actorOf(again) === actor;
    let retry = await decide(withOwnSpecies(again, species), data, { noTera: true });
    if (!retry || (sameActor && sameChoice(retry, decision))) retry = fallbackDecision(again, sameActor ? decision : undefined);
    if (!retry) throw err;
    const res = await execute(site, obs.roomId, retry);
    return {
      text: `Heuristic: ${describeDecision(decision)} failed (${err.message}); retried with ${describeDecision(retry)}. ${res}`,
      made: { turn: again.turn, actor: actorOf(again), decision: retry },
    };
  }
}

/**
 * Make one heuristic decision in a battle right now (no waiting): observe, decide, click.
 * Returns a description of what was chosen (or why nothing was). Throws BattleActionError
 * only when no option could be chosen at all (or the room is not open).
 */
export async function playHeuristicTurn(site: ShowdownSite, data: SiteData, roomId?: string): Promise<string> {
  return (await playHeuristicTurnResult(site, data, roomId)).text;
}

/**
 * playHeuristicTurn with a `summary` built only from what the harness itself chose – the move (with
 * its gimmick and foe slot) or the own Pokémon switched in / led with – for text that must carry
 * no page content (the timer-fallback "[harness]" note: the reasons name the foe's Pokémon by
 * nickname, which the opponent chooses).
 */
export async function playHeuristicTurnResult(site: ShowdownSite, data: SiteData, roomId?: string): Promise<{ text: string; summary: string }> {
  const obs = await observeBattle(site, roomId, { maxLogLines: 1 });
  const r = await playTurn(site, data, obs);
  return { text: r.text, summary: r.made ? `Heuristic: ${harnessDescription(r.made.decision)}` : 'Heuristic: nothing needed choosing' };
}

/** describeDecision without names from the page: a doubles target is given by its slot only. */
export function harnessDescription(d: HeuristicDecision): string {
  if (d.action === 'team-preview') return `lead ${d.choice}`;
  if (d.action === 'switch') return `switch to ${d.choice}`;
  return `${d.choice}${d.gimmick ? ` + ${d.gimmick}` : ''}${d.target ? ` → foe slot ${d.target}` : ''}`;
}

/** Turn the battle timer on if it is off and the battle still runs (we are a player); whether it was turned on. */
async function turnTimerOnIfOff(site: ShowdownSite, roomId: string): Promise<boolean> {
  try {
    const obs = await observeBattle(site, roomId, { maxLogLines: 1 });
    if (obs.ended || obs.timer.on || obs.controls.state === 'spectating') return false;
    await setTimer(site, roomId, true);
    return true;
  } catch {
    return false;
  }
}

/**
 * How many late "[Invalid choice]"s per turn playHeuristicBattle answers by choosing again
 * (a rejected choice is not repeated for the same turn and Pokémon) before it gives up.
 */
export const MAX_LATE_REJECTIONS_PER_TURN = 3;

/**
 * Play a whole battle with the heuristic: wait_for_turn → decide → click, until it ends.
 * Returns the final observation (`ended` set), or the latest one when `maxDecisions` is
 * reached. `onDecision` receives a line per decision (errors are reported as "ERROR …").
 *
 * waitForTurn throws "The server rejected your last choice …" when an "[Invalid choice]" arrives
 * after the choice was shown as made (server lag); by then it has clicked Cancel and the decision
 * controls are back, so the battle goes on: the next decision avoids the rejected option (at most
 * MAX_LATE_REJECTIONS_PER_TURN times per turn).
 *
 * When the opponent has not moved for a whole wait (`turnTimeoutMs`, default 3 minutes), the battle
 * timer is turned on once (if it is off), so that an opponent who left loses on time; that wait does not
 * count. After 5 more waits in a row without a turn, it gives up (throws).
 */
export async function playHeuristicBattle(
  site: ShowdownSite,
  data: SiteData,
  roomId?: string,
  opts: { signal?: AbortSignal; maxDecisions?: number; onDecision?: (text: string) => void; turnTimeoutMs?: number } = {},
): Promise<BattleObservation> {
  const maxDecisions = opts.maxDecisions ?? 1000;
  const turnTimeoutMs = opts.turnTimeoutMs ?? 180_000;
  let timerAsked = false;
  let room = roomId;
  let cursor: number | undefined;
  let decisions = 0;
  let errors = 0;
  let timeouts = 0;
  let last: MadeChoice | undefined;
  let avoid: MadeChoice | undefined;
  let late = { turn: Number.NaN, count: 0 };
  for (;;) {
    if (opts.signal?.aborted) {
      const e = new Error('playHeuristicBattle was aborted');
      e.name = 'AbortError';
      throw e;
    }
    let obs: BattleObservation;
    try {
      obs = await waitForTurn(site, room, { signal: opts.signal, logCursor: cursor, timeoutMs: turnTimeoutMs });
    } catch (err) {
      if (err instanceof BattleActionError && /^Timed out after/.test(err.message)) {
        // the opponent has not moved: with the timer on, one who left loses on time (asked once)
        if (!timerAsked && room) {
          timerAsked = true;
          if (await turnTimerOnIfOff(site, room)) {
            opts.onDecision?.('The opponent has not moved: turned the battle timer on.');
            continue;
          }
        }
        if (++timeouts < 5) continue;
      }
      if (err instanceof BattleActionError && /^The server rejected your last choice/.test(err.message)) {
        const turn = last?.turn ?? -1;
        if (late.turn !== turn) late = { turn, count: 0 };
        if (++late.count <= MAX_LATE_REJECTIONS_PER_TURN) {
          opts.onDecision?.(`Turn ${turn < 0 ? '?' : turn}: ERROR ${err.message}`);
          avoid = last;
          continue;
        }
      }
      throw err;
    }
    timeouts = 0;
    room ??= obs.roomId;
    cursor = obs.logCursor;
    if (obs.ended || decisions >= maxDecisions) return obs;
    decisions++;
    try {
      // (avoid only applies to its own turn and Pokémon: playTurn checks)
      const played = await playTurn(site, data, obs, avoid);
      last = played.made;
      errors = 0;
      opts.onDecision?.(`Turn ${obs.turn}: ${played.text}`);
    } catch (err) {
      if (!(err instanceof BattleActionError)) throw err;
      opts.onDecision?.(`Turn ${obs.turn}: ERROR ${err.message}`);
      if (++errors >= 5) throw err;
    }
  }
}
