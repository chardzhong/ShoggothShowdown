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
 *    hazard moves get modest scores so they are picked occasionally, not every turn.
 *  - switching: when forced, or when the active Pokémon is badly outmatched (threatened by a
 *    super-effective STAB and unable to hurt the foe much), to the healthiest teammate with the
 *    best defensive matchup.
 *  - Terastallize when it makes the best move clearly stronger (and the foe is still healthy).
 *  - team preview: the team member with the best type matchups against the opposing team.
 *
 * It never throws on odd states: decideHeuristic returns undefined (callers then use the first
 * usable option).
 */
import { toID } from '../config.js';
import {
  effectivenessFromChart,
  findTypeName,
  parseTypeList,
  weightBasePower,
  type DexMoveData,
  type DexSpeciesData,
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
  /** Doubles: the target of the move (a foe's name). */
  target?: string;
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

async function speciesEntry(data: HeuristicData, name: string, gen: number): Promise<DexSpeciesData | undefined> {
  const id = toID(name);
  if (!id || id === 'notrevealed' || id === 'unknown') return undefined;
  const c = cacheFor(data);
  const key = `${gen}|${id}`;
  let p = c.species.get(key);
  if (!p) {
    p = data
      .entry('pokemon', name, dexGen(gen))
      .then((d) => (d.kind === 'pokemon' ? d : undefined))
      .catch(() => undefined);
    c.species.set(key, p);
  }
  return p;
}

async function moveEntry(data: HeuristicData, name: string, gen: number): Promise<DexMoveData | undefined> {
  const id = toID(name);
  if (!id) return undefined;
  const c = cacheFor(data);
  const key = `${gen}|${id}`;
  let p = c.moves.get(key);
  if (!p) {
    p = data
      .entry('move', name, dexGen(gen))
      .then((d) => (d.kind === 'move' ? d : undefined))
      .catch(() => undefined);
    c.moves.set(key, p);
  }
  return p;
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
}

/** Species names to try for a displayed name ("Sparky (Pikachu)", team icons "Ogerpon (Ogerpon-Wellspring)"). */
function speciesCandidates(name: string, team: TeamIconView[]): string[] {
  const out: string[] = [];
  const push = (s: string | undefined) => {
    const t = s?.trim();
    if (t && !out.includes(t)) out.push(t);
  };
  const inner = /\(([^()]+)\)\s*$/.exec(name);
  for (const icon of team) {
    const m = /^(.*) \(([^()]+)\)$/.exec(icon.name);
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
  };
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
}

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
function abilityFactor(moveType: string, abilities: string[]): number {
  if (!abilities.length) return 1;
  let sum = 0;
  for (const a of abilities) {
    const imm = ABILITY_IMMUNITY[toID(a)];
    sum += imm && imm.type.split('|').includes(moveType) ? imm.factor : 1;
  }
  return sum / abilities.length;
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

function effectiveness(md: DexMoveData, moveType: string, foe: MonInfo, chart: TypeChartData): number {
  const id = toID(md.name);
  if (!foe.types.length) return 1;
  if (id === 'flyingpress') return effectivenessFromChart('Fighting', foe.types, chart) * effectivenessFromChart('Flying', foe.types, chart);
  if (id === 'thousandarrows' && foe.types.includes('Flying')) return effectivenessFromChart('Ground', foe.types.filter((t) => t !== 'Flying'), chart);
  let eff = effectivenessFromChart(moveType, foe.types, chart);
  if (id === 'freezedry' && foe.types.includes('Water')) eff *= 4;
  return eff;
}

/** Score of a damaging move against one foe. */
function damageScore(md: DexMoveData, button: MoveButtonView, me: MonInfo, foe: MonInfo, ec: EvalContext, teraType?: string): { score: number; note: string; eff?: number } {
  const id = toID(md.name);
  const moveType = moveTypeFor(md, button, me, ec, teraType);
  const eff = effectiveness(md, moveType, foe, ec.chart);
  if (eff === 0) return { score: 0, note: `no effect on ${foe.name}` };
  const abil = abilityFactor(moveType, foe.abilities);
  if (abil === 0) return { score: 0, note: `${foe.name}'s ability makes it immune` };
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
  let damage = bp * stab * eff * abil * ratio * misc;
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
  return { score, note: notes.join(', '), eff };
}

/** Score of a status / support move (kept modest so attacks are preferred most of the time). */
function statusScore(md: DexMoveData, me: MonInfo, foes: MonInfo[], ec: EvalContext): { score: number; note: string } {
  const id = toID(md.name);
  const foe = foes[0];
  const desc = `${md.shortDesc} ${md.desc}`;
  const foeSide = ec.obs.opponent.sideConditions;
  const mySide = ec.obs.you.sideConditions;
  const foeAlive = ec.obs.opponent.team.filter((t) => t.state !== 'fainted').length || 6;
  // recovery
  if (RECOVERY.has(id) || (md.heal && md.target === 'self') || (md.flags.heal && md.target === 'self')) {
    if (id === 'rest' && me.status === 'slp') return { score: 0, note: 'already asleep' };
    // Rest costs two turns asleep: only when really low
    const s = id === 'rest' ? (me.hp <= 35 ? 130 : me.hp <= 50 ? 50 : 0) : me.hp <= 35 ? 150 : me.hp <= 55 ? 95 : me.hp <= 70 ? 35 : 0;
    return { score: s, note: `recovery at ${me.hp}% HP` };
  }
  if (id === 'sleeptalk') return { score: me.status === 'slp' ? 200 : 0, note: me.status === 'slp' ? 'asleep: Sleep Talk' : 'not asleep' };
  // hazards (only known when the field tooltip was read; otherwise use them sparingly)
  const known = fieldTooltipKnown(ec.obs);
  if (HAZARDS[id]) {
    if (!known) return { score: foeAlive >= 4 ? 30 : 5, note: `set ${HAZARDS[id]} (field not checked)` };
    if (hazardLayers(foeSide, HAZARDS[id]) >= (MAX_LAYERS[id] ?? 1)) return { score: 0, note: `${HAZARDS[id]} already up` };
    return { score: foeAlive >= 4 ? 85 : foeAlive >= 3 ? 50 : 10, note: `set ${HAZARDS[id]}` };
  }
  // hazard removal
  if (id === 'defog' || id === 'tidyup' || id === 'courtchange') {
    const hazards = mySide.filter((c) => Object.values(HAZARDS).some((h) => hasHazard([c], h)));
    if (!known) return { score: 10, note: 'hazard removal (field not checked)' };
    return { score: hazards.length ? 70 : 0, note: hazards.length ? 'clear hazards' : 'no hazards to clear' };
  }
  // screens & tailwind
  if (SCREENS[id]) {
    if (hasHazard(mySide, SCREENS[id])) return { score: 0, note: `${SCREENS[id]} already up` };
    if (id === 'auroraveil' && !/hail|snow/i.test(ec.weather)) return { score: 0, note: 'Aurora Veil needs snow' };
    return { score: 45, note: `set ${SCREENS[id]}` };
  }
  if (PROTECT.has(id)) return { score: 8, note: 'protect' };
  if (id === 'substitute') return { score: me.hp > 60 ? 25 : 0, note: 'substitute' };
  if (id === 'haze' || id === 'clearsmog') {
    const boosted = foes.some((f) => Object.values(f.boosts).some((m) => m > 1));
    return { score: boosted ? 95 : 5, note: boosted ? 'remove the foe\'s boosts' : 'no boosts to remove' };
  }
  if (id === 'painsplit') return { score: me.hp <= 45 && (foe?.hp ?? 0) > me.hp + 20 ? 90 : 5, note: 'pain split' };
  if (id === 'leechseed') {
    const ok = foe && !foe.types.includes('Grass') && !foe.effects.some((e) => /leech seed/i.test(e));
    return { score: ok ? 55 : 0, note: 'leech seed' };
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
    const kind = /badly poisons|toxic/i.test(desc)
      ? 'tox'
      : /\bburns?\b/i.test(desc)
        ? 'brn'
        : /paralyz/i.test(desc)
          ? 'par'
          : /\bpoisons\b/i.test(desc)
            ? 'psn'
            : /sleep|drowsy/i.test(desc)
              ? 'slp'
              : undefined;
    if (kind && md.category === 'Status') {
      if (target.status) return { score: 0, note: `${target.name} already has a status` };
      for (const t of target.types) {
        if (ec.chart.special[t]?.[kind] || (kind === 'tox' && ec.chart.special[t]?.psn)) return { score: 0, note: `${target.name} cannot get ${kind}` };
        if (md.flags.powder && ec.chart.special[t]?.powder) return { score: 0, note: `${target.name} is immune to powder` };
      }
      if (id === 'thunderwave' && effectivenessFromChart('Electric', target.types, ec.chart) === 0) return { score: 0, note: 'Ground types ignore Thunder Wave' };
      if (kind === 'slp' && ec.obs.opponent.team.some((t) => t.status === 'slp')) return { score: 0, note: 'sleep clause' };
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
    const s = statusScore(md, me, foes, ec);
    return { move, score: s.score, note: s.note, damaging: false };
  }
  const spread = ec.doubles && (md.target === 'allAdjacentFoes' || md.target === 'allAdjacent');
  if (spread) {
    let total = 0;
    const notes: string[] = [];
    for (const f of foes) {
      const s = damageScore(md, move, me, f, ec, teraType);
      total += s.score * 0.75;
      notes.push(s.note);
    }
    return { move, score: total, note: `spread: ${notes.join('; ')}`, damaging: true };
  }
  let best: MoveScore | undefined;
  foes.forEach((f, i) => {
    const s = damageScore(md, move, me, f, ec, teraType);
    if (!best || s.score > best.score) best = { move, score: s.score, note: s.note, foe: i, damaging: true, eff: s.eff };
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
  for (const p of obs.opponent.active) {
    if (!p || (p.hpPercent !== undefined && p.hpPercent <= 0)) continue;
    out.push(await monInfo(data, p, obs.opponent.team, gen, chart));
  }
  return out;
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
  const ec: EvalContext = { chart, gen, obs, weather: obs.field.weather ?? '', doubles: obs.you.active.length > 1 || obs.opponent.active.length > 1 };
  const meView = obs.you.active[actingIndex(obs)];
  const foes = await foeInfos(obs, data, gen, chart);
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
  scored.sort((a, b) => b.score - a.score);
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
    const withTera = candidates.map((cand) => scoreMove(cand, me, foes, ec, teraType)).sort((a, b) => b.score - a.score)[0];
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
  if (canSwitch && !gimmick && foes.length && me.hp > 25 && !ec.doubles) {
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

  const target = ec.doubles && best.foe !== undefined && foes.length > 1 ? foes[best.foe]?.name : undefined;
  return {
    action: 'move',
    choice: best.move.name,
    ...(gimmick ? { gimmick } : {}),
    ...(target ? { target } : {}),
    reason: `${best.move.name}${gimmick ? ` with Terastallization (${teraType}${teraWhy})` : ''}: ${best.note} (score ${Math.round(best.score)}${scored[1] ? `; next best ${scored[1].move.name} ${Math.round(scored[1].score)}` : ''})`,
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
  return `${d.choice}${d.gimmick ? ` + ${d.gimmick}` : ''}${d.target ? ` → ${d.target}` : ''}`;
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

async function playTurn(site: ShowdownSite, data: SiteData, observed: BattleObservation): Promise<string> {
  const obs = await withFieldInfo(site, observed);
  const state = obs.controls.state;
  if (obs.ended) return `The battle is over${obs.ended.winner ? ` (${obs.ended.winner} won)` : ''}; nothing to decide.`;
  if (state !== 'move' && state !== 'switch' && state !== 'team-preview') {
    return `Nothing to decide right now (state: ${state}${obs.controls.statusText ? ` – ${obs.controls.statusText}` : ''}).`;
  }
  let teraRooms = teraRegistered.get(site);
  if (!teraRooms) teraRegistered.set(site, (teraRooms = new Set()));
  const decision = (await decide(obs, data, { noTera: teraRooms.has(obs.roomId) })) ?? fallbackDecision(obs);
  if (!decision) throw new BattleActionError(`No usable option in ${obs.roomId} (state: ${state}).`);
  try {
    const res = await execute(site, obs.roomId, decision);
    if (decision.gimmick === 'terastallize') teraRooms.add(obs.roomId);
    return `Heuristic: ${describeDecision(decision)} – ${decision.reason}. ${res}`;
  } catch (err) {
    if (!(err instanceof BattleActionError)) throw err;
    // Decide again for whoever is choosing now (a rejection resets this turn's choices),
    // without gimmicks, and never the same option for the same Pokémon.
    const again = await observeBattle(site, obs.roomId, { maxLogLines: 1 });
    if (again.ended) return `Heuristic: ${describeDecision(decision)} – the battle ended meanwhile.`;
    const sameActor = actorOf(again) === actorOf(obs);
    let retry = await decide(again, data, { noTera: true });
    if (!retry || (sameActor && sameChoice(retry, decision))) retry = fallbackDecision(again, sameActor ? decision : undefined);
    if (!retry) throw err;
    const res = await execute(site, obs.roomId, retry);
    return `Heuristic: ${describeDecision(decision)} failed (${err.message}); retried with ${describeDecision(retry)}. ${res}`;
  }
}

/**
 * Make one heuristic decision in a battle right now (no waiting): observe, decide, click.
 * Returns a description of what was chosen (or why nothing was). Throws BattleActionError
 * only when no option could be chosen at all (or the room is not open).
 */
export async function playHeuristicTurn(site: ShowdownSite, data: SiteData, roomId?: string): Promise<string> {
  const obs = await observeBattle(site, roomId, { maxLogLines: 1 });
  return playTurn(site, data, obs);
}

/**
 * Play a whole battle with the heuristic: wait_for_turn → decide → click, until it ends.
 * Returns the final observation (`ended` set), or the latest one when `maxDecisions` is
 * reached. `onDecision` receives a line per decision (errors are reported as "ERROR …").
 */
export async function playHeuristicBattle(
  site: ShowdownSite,
  data: SiteData,
  roomId?: string,
  opts: { signal?: AbortSignal; maxDecisions?: number; onDecision?: (text: string) => void } = {},
): Promise<BattleObservation> {
  const maxDecisions = opts.maxDecisions ?? 1000;
  let room = roomId;
  let cursor: number | undefined;
  let decisions = 0;
  let errors = 0;
  let timeouts = 0;
  for (;;) {
    if (opts.signal?.aborted) {
      const e = new Error('playHeuristicBattle was aborted');
      e.name = 'AbortError';
      throw e;
    }
    let obs: BattleObservation;
    try {
      obs = await waitForTurn(site, room, { signal: opts.signal, logCursor: cursor, timeoutMs: 180_000 });
    } catch (err) {
      if (err instanceof BattleActionError && /^Timed out after/.test(err.message) && ++timeouts < 5) continue;
      throw err;
    }
    timeouts = 0;
    room ??= obs.roomId;
    cursor = obs.logCursor;
    if (obs.ended || decisions >= maxDecisions) return obs;
    decisions++;
    try {
      const text = await playTurn(site, data, obs);
      errors = 0;
      opts.onDecision?.(`Turn ${obs.turn}: ${text}`);
    } catch (err) {
      if (!(err instanceof BattleActionError)) throw err;
      opts.onDecision?.(`Turn ${obs.turn}: ERROR ${err.message}`);
      if (++errors >= 5) throw err;
    }
  }
}
