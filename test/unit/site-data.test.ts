import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  HttpStatusError,
  NetworkError,
  SiteData,
  SiteDataError,
  calcStats,
  defensiveProfile,
  describeEvolution,
  detailsLine,
  effectivenessFromChart,
  findRandbatsKey,
  findSpeciesKey,
  formatAbilityEntry,
  formatItemEntry,
  formatLadder,
  formatMatchup,
  formatMoveEntry,
  formatPokemonEntry,
  formatRandbatsEntry,
  formatReplaySearch,
  formatSampleSet,
  formatSampleSets,
  formatTypeEntry,
  formatUser,
  levenshtein,
  normalizeFormatId,
  normalizeReplayId,
  parseBattleLog,
  parseLadderHtml,
  parsePkmnRandbatsEntry,
  parseTypeList,
  randbatsSource,
  suggestNames,
  summarizeReplay,
  weightBasePower,
  type DexAbilityData,
  type DexItemData,
  type DexMoveData,
  type DexSpeciesData,
  type NameIndex,
  type TypeChartData,
} from '../../src/data/site-data.js';
import type { ShowdownSite } from '../../src/site/site.js';
import { silentLogger } from '../../src/util/logger.js';

const raw = (name: string) => readFileSync(new URL(`../fixtures/data/${name}`, import.meta.url), 'utf8');
const json = <T = any>(name: string): T => JSON.parse(raw(name)) as T;

const chart9 = json<TypeChartData>('typechart-gen9.json');
const chart1 = json<TypeChartData>('typechart-gen1.json');
const dex = json<Record<string, any>>('dex-entries.json');
const garchomp = dex.garchomp as DexSpeciesData;
const rotom = dex.rotomwash as DexSpeciesData;

describe('site-data: suggestions & ids', () => {
  it('levenshtein', () => {
    assert.equal(levenshtein('kitten', 'sitting'), 3);
    assert.equal(levenshtein('', 'abc'), 3);
    assert.equal(levenshtein('abc', 'abc'), 0);
  });

  it('suggestNames finds typos, prefixes and substrings', () => {
    const names = json<NameIndex>('names-excerpt.json');
    assert.equal(suggestNames('Garchompp', names.pokemon)[0], 'Garchomp');
    assert.equal(suggestNames('garchmop', names.pokemon)[0], 'Garchomp');
    assert.equal(suggestNames('thnderbolt', names.move)[0], 'Thunderbolt');
    assert.ok(suggestNames('chomp', names.pokemon).includes('Garchomp'));
    assert.ok(suggestNames('Garch', names.pokemon).every((n) => n.startsWith('Garchomp')));
    assert.equal(suggestNames('Leftover', names.item)[0], 'Leftovers');
    assert.deepEqual(suggestNames('', names.pokemon), []);
    assert.deepEqual(suggestNames('qqqqqqqqqq', names.pokemon), []);
    assert.ok(suggestNames('a', names.pokemon, 50).length <= 50);
  });

  it('normalizeFormatId / randbatsSource', () => {
    assert.equal(normalizeFormatId('[Gen 9] OU'), 'gen9ou');
    assert.equal(normalizeFormatId('ou'), 'gen9ou');
    assert.equal(normalizeFormatId('Gen 1 Random Battle'), 'gen1randombattle');
    assert.equal(normalizeFormatId(''), '');
    assert.deepEqual(randbatsSource('gen9randombattle'), { path: 'gen9/sets.json', gen: 9, note: undefined });
    assert.equal(randbatsSource('gen9unratedrandombattle')?.path, 'gen9/sets.json');
    assert.equal(randbatsSource('gen9randomdoublesbattle')?.path, 'gen9/doubles-sets.json');
    assert.equal(randbatsSource('gen9babyrandombattle')?.path, 'gen9baby/sets.json');
    assert.equal(randbatsSource('gen9freeforallrandombattle')?.path, 'gen9ffa/sets.json');
    assert.equal(randbatsSource('gen9championsrandombattle')?.path, 'champions/sets.json');
    assert.equal(randbatsSource('gen7letsgorandombattle')?.path, 'gen7letsgo/data.json');
    assert.equal(randbatsSource('gen8bdsprandombattle')?.path, 'gen8bdsp/data.json');
    assert.equal(randbatsSource('gen1randombattle')?.path, 'gen1/data.json');
    assert.equal(randbatsSource('gen4randombattle')?.path, 'gen4/sets.json');
    assert.match(randbatsSource('gen9randombattlemayhem')?.note ?? '', /variant/);
    assert.equal(randbatsSource('gen8randomdoublesbattle'), undefined);
    assert.equal(randbatsSource('gen9ou'), undefined);
  });

  it('normalizeReplayId accepts ids, URLs and suffixes', () => {
    assert.equal(normalizeReplayId('gen9ou-2452694329'), 'gen9ou-2452694329');
    assert.equal(normalizeReplayId('https://replay.pokemonshowdown.com/gen9randombattle-2721140057?p2'), 'gen9randombattle-2721140057');
    assert.equal(normalizeReplayId('battle-gen9ou-123'), 'gen9ou-123');
    assert.equal(normalizeReplayId('gen9ou-123.json'), 'gen9ou-123');
    assert.equal(normalizeReplayId('smogtours-gen8ou-981429'), 'smogtours-gen8ou-981429');
    assert.equal(normalizeReplayId('gen9ou-123-abcdefpw'), 'gen9ou-123-abcdefpw');
    assert.throws(() => normalizeReplayId('hello'), /does not look like a replay id/);
    assert.throws(() => normalizeReplayId(''), SiteDataError);
  });
});

describe('site-data: type chart', () => {
  it('effectiveness respects immunities and stacks', () => {
    assert.equal(effectivenessFromChart('Ground', ['Fire', 'Flying'], chart9), 0);
    assert.equal(effectivenessFromChart('Ice', ['Dragon', 'Ground'], chart9), 4);
    assert.equal(effectivenessFromChart('Fire', ['Water'], chart9), 0.5);
    assert.equal(effectivenessFromChart('Steel', ['Water', 'Electric'], chart9), 0.25);
    assert.equal(effectivenessFromChart('Normal', ['Normal'], chart9), 1);
    // gen 1 quirks from the client's per-gen chart
    assert.equal(effectivenessFromChart('Ghost', ['Psychic'], chart1), 0);
    assert.equal(effectivenessFromChart('Bug', ['Poison'], chart1), 2);
    assert.ok(!chart1.names.includes('Fairy') && !chart1.names.includes('Steel'));
  });

  it('parseTypeList', () => {
    assert.deepEqual(parseTypeList('Fire/Flying', chart9), ['Fire', 'Flying']);
    assert.deepEqual(parseTypeList('water, ground', chart9), ['Water', 'Ground']);
    assert.deepEqual(parseTypeList(['dragon', 'GROUND'], chart9), ['Dragon', 'Ground']);
    assert.equal(parseTypeList('Fyre', chart9), undefined);
    assert.equal(parseTypeList('Garchomp', chart9), undefined);
  });

  it('defensive profile and type summary', () => {
    const p = defensiveProfile(['Dragon', 'Ground'], chart9);
    assert.deepEqual(p.weak[0], ['Ice', 4]);
    assert.deepEqual(p.immune, ['Electric']);
    const ground = formatTypeEntry('Ground', chart9);
    assert.match(ground, /no effect on Flying/);
    assert.match(ground, /immune to Electric/);
    assert.match(ground, /sandstorm damage/);
    assert.match(formatTypeEntry('Stellar', chart9), /neutral/);
  });
});

describe('site-data: dex formatting', () => {
  it('pokemon entry', () => {
    const t = formatPokemonEntry(garchomp, chart9);
    assert.match(t, /Garchomp #445 \[Dragon\/Ground\]/);
    assert.match(t, /HP 108 \/ Atk 130 \/ Def 95 \/ SpA 80 \/ SpD 85 \/ Spe 102 \(BST 600\)/);
    assert.match(t, /Hidden: Rough Skin/);
    assert.match(t, /evolves from Gabite \(level 48\)/);
    assert.match(t, /weak to Ice 4x/);
    assert.match(t, /80 BP/); // Low Kick vs 95 kg
    const eevee = formatPokemonEntry(dex.eevee as DexSpeciesData);
    assert.match(eevee, /Vaporeon \(use Water Stone\)/);
    assert.match(eevee, /Not fully evolved/);
    const snorlax = formatPokemonEntry(dex.snorlaxGen2 as DexSpeciesData);
    assert.match(snorlax, /gen 2 data/);
    assert.match(snorlax, /no abilities/);
  });

  it('helpers', () => {
    assert.equal(weightBasePower(95), 80);
    assert.equal(weightBasePower(460), 120);
    assert.equal(weightBasePower(6.5), 20);
    assert.equal(describeEvolution({ evoType: '', evoLevel: 48, evoItem: '', evoMove: '', evoCondition: '' }), 'level 48');
    assert.equal(describeEvolution({ evoType: 'trade', evoLevel: 0, evoItem: 'Metal Coat', evoMove: '', evoCondition: '' }), 'trade holding Metal Coat');
    const st = calcStats(garchomp.baseStats, 74);
    assert.equal(st.hp, 282);
    assert.equal(st.spe, 194);
  });

  it('move entries', () => {
    const tb = formatMoveEntry(dex.thunderbolt as DexMoveData);
    assert.match(tb, /^Thunderbolt – Electric, Special, 90 BP, 100% acc, 15 PP \(max 24\)/);
    assert.match(tb, /10% chance to paralyze/);
    assert.doesNotMatch(tb, /Details:/);
    assert.match(formatMoveEntry(dex.uturn as DexMoveData), /Properties: contact/);
    const eq = formatMoveEntry(dex.earthquake as DexMoveData);
    assert.match(eq, /spread move/);
    assert.match(eq, /no contact/);
    const crunch = formatMoveEntry(dex.crunchGen3 as DexMoveData);
    assert.match(crunch, /Dark, Special/); // gen 3: category by type
    assert.match(crunch, /Sp\. Def/);
  });

  it('details line only when it adds information, capped', () => {
    assert.equal(detailsLine('Has a 10% chance to paralyze the target.', '10% chance to paralyze the target.'), undefined);
    assert.match(detailsLine('x'.repeat(1000), 'short') ?? '', /^Details: x+…$/);
    assert.ok((detailsLine('x'.repeat(1000), 'short') ?? '').length <= 460);
  });

  it('item and ability entries', () => {
    assert.match(formatItemEntry(dex.leftovers as DexItemData), /restores 1\/16 of its max HP/);
    assert.match(formatItemEntry(dex.charizarditex as DexItemData), /Mega Stone: Charizard → Charizard-Mega-X/);
    const rs = formatAbilityEntry(dex.roughskin as DexAbilityData);
    assert.match(rs, /Rough Skin \(ability, gen 9 data, rating 2\.5\/5\)/);
    assert.match(rs, /lose 1\/8/);
  });

  it('matchup', () => {
    const t = formatMatchup(
      { name: garchomp.name, types: garchomp.types, abilities: Object.values(garchomp.abilities) },
      { name: rotom.name, types: rotom.types, abilities: Object.values(rotom.abilities) },
      chart9,
    );
    assert.match(t, /Garchomp's STAB vs Rotom-Wash: Dragon 1x, Ground 2x → best 2x/);
    assert.match(t, /Electric 0x \(immune\)/);
    assert.match(t, /Levitate: immune to Ground/);
    assert.match(t, /Garchomp has the better STAB matchup/);
  });
});

describe('site-data: sets', () => {
  it('sample sets from data/sets/<format>.json', () => {
    const data = json('sets-gen9ou.json');
    const t = formatSampleSets('Garchomp', 'gen9ou', data, 'test');
    assert.ok(t);
    assert.match(t!, /TankChomp: Earthquake \/ Dragon Tail \/ Stealth Rock \/ Spikes \| @ Rocky Helmet \| ability Rough Skin \| Impish nature \| EVs 252 HP \/ 216 Def \/ 40 Spe \| Tera Ghost/);
    assert.match(t!, /Showdown Usage/);
    assert.equal(formatSampleSets('Pikachu', 'gen9ou', data, 'test'), undefined);
    assert.equal(findSpeciesKey(data.dex, 'great tusk'), 'Great Tusk');
  });

  it('sample set with option lists', () => {
    const s = formatSampleSet('Mixed', { moves: [['Surf', 'Scald'], 'Ice Beam'], item: ['Leftovers', 'Life Orb'], nature: 'Bold', ivs: { atk: 0, spe: 31 }, level: 50 });
    assert.equal(s, '- Mixed: Surf or Scald / Ice Beam | @ Leftovers or Life Orb | Bold nature | IVs 0 Atk | L50');
  });

  it('random-battle data', () => {
    const rb9 = json('randbats-gen9.json');
    assert.equal(findRandbatsKey(rb9, 'Ogerpon-Wellspring'), 'ogerponwellspring');
    assert.equal(findRandbatsKey(rb9, 'Garchomp-Mega', 'Garchomp'), 'garchomp');
    assert.equal(findRandbatsKey(rb9, 'Pikachu'), undefined);
    const src = randbatsSource('gen9randombattle')!;
    const t = formatRandbatsEntry('Garchomp', rb9.garchomp, { formatId: 'gen9randombattle', source: src, sourceUrl: 'u', baseStats: garchomp.baseStats });
    assert.match(t, /level 74/);
    assert.match(t, /- Fast Support: moves: Dragon Tail, Earthquake, Outrage, Spikes, Stealth Rock \| abilities: Rough Skin \| Tera: Ground, Steel/);
    assert.match(t, /All possible Tera types: Ground, Steel, Fire/);
    assert.match(t, /Approx\. stats at L74 .*HP 282 .*Spe 194/);
    assert.match(t, /Items: chosen by the generator/);
    const g1 = json('randbats-gen1.json');
    const t1 = formatRandbatsEntry('Gengar', g1.gengar, { formatId: 'gen1randombattle', source: randbatsSource('gen1randombattle')!, sourceUrl: 'u' });
    assert.match(t1, /One of: explosion, megadrain, nightshade/);
    assert.match(t1, /Remaining slots from: hypnosis, psychic, thunderbolt/);
    assert.doesNotMatch(t1, /Items/); // no items in gen 1
  });

  it('pkmn randbats enrichment is parsed tolerantly', () => {
    const e = parsePkmnRandbatsEntry({ level: 74, abilities: ['Rough Skin'], items: ['Loaded Dice'], roles: { 'Setup Sweeper': { items: ['Loaded Dice', 'Life Orb'], moves: ['Scale Shot'] } } });
    assert.deepEqual(e?.roles?.['Setup Sweeper'].items, ['Loaded Dice', 'Life Orb']);
    assert.equal(parsePkmnRandbatsEntry('nope'), undefined);
    const t = formatRandbatsEntry('Garchomp', json('randbats-gen9.json').garchomp, { formatId: 'gen9randombattle', source: randbatsSource('gen9randombattle')!, sourceUrl: 'u', extra: e });
    assert.match(t, /Items seen in generated sets \(pkmn\.github\.io\/randbats\): Loaded Dice, Life Orb/);
  });
});

describe('site-data: ladder, users, replays', () => {
  it('ladder JSON and HTML fallback', () => {
    const t = formatLadder(json('ladder-gen9ou.json'), 3);
    assert.match(t, /^Ladder gen9ou \(OverUsed\) – top 3 of 5 listed/);
    assert.match(t, /1\. Player1 – Elo 1911, GXE 88\.3%, Glicko 1881±28, W\/L 14\/2/);
    assert.equal(t.split('\n').length, 5);
    assert.throws(() => formatLadder({ formatid: 'gen9foo', toplist: [] }), /empty or the format does not exist/);
    const parsed = parseLadderHtml(raw('ladder-gen9ou.html'), 'gen9ou');
    assert.equal(parsed.toplist?.length, 2);
    assert.deepEqual(parsed.toplist?.[0], { userid: 'player1', username: 'Player1', elo: 1911, gxe: 88.3, r: 1881, rd: 29 });
  });

  it('user', () => {
    const t = formatUser(json('user.json'), 'Player1');
    assert.match(t, /^User Player1 \(id player1\), registered 2021-08-03/);
    assert.match(t, /- gen9ou: Elo 1911, GXE 88\.3%, Glicko 1881±29, W\/L 14\/2/);
    assert.ok(t.indexOf('gen9ou') < t.indexOf('gen9randombattle'), 'sorted by Elo');
    assert.throws(() => formatUser(json('user-unknown.json'), 'nosuchuser'), /No user 'nosuchuser'/);
  });

  it('replay search', () => {
    const rows = json('replay-search.json');
    const t = formatReplaySearch(rows, { user: 'player0', page: 1, limit: 2, perPage: 50 });
    assert.match(t, /^Replays \(user=player0, page 1\): 2 shown \(2 more on this page/);
    assert.match(t, /- smogtours-gen8ou-981429 \| \[Gen 8\] OU \| Player1 vs Player0 \| 2026-10-17/);
    assert.match(formatReplaySearch([], { format: 'gen9foo', page: 1 }), /No replays found/);
    const many = Array.from({ length: 51 }, (_, i) => ({ ...rows[0], id: `gen9ou-${i + 1}` }));
    assert.match(formatReplaySearch(many, { page: 1, limit: 50 }), /50 shown; older ones on page 2/);
  });

  it('replay summary', () => {
    const replay = json('replay-gen9randombattle.json');
    const p = parseBattleLog(replay.log);
    assert.equal(p.lastTurn, 30);
    assert.equal(p.winner, 'Bob');
    assert.deepEqual(p.players.p1, { name: 'Alice', rating: '1286' });
    const t = summarizeReplay(replay);
    assert.match(t, /^Replay gen9randombattle-2721140057 – \[Gen 9\] Random Battle \(rated 1258, singles\)/);
    assert.match(t, /Players: p1 Alice \(1286\) vs p2 Bob \(1245\)/);
    assert.match(t, /Result: Bob won after 30 turns/);
    assert.match(t, /p1 Pokémon seen: Sunflora, Tinkaton, Snorlax/);
    assert.match(t, /T8: p2 Flygon used Earthquake → Tinkaton \(super effective\) \[Tinkaton → 0%\]; p1 Tinkaton fainted; p1 sent Snorlax \(100%\)/);
    assert.match(t, /p1 Snorlax used Curse \[Snorlax -1 spe, \+1 atk, \+1 def\]/);
    assert.match(t, /p1 Snorlax Terastallized into Poison/);
    assert.match(t, /lost Leftovers \(Knock Off\)/);
    assert.match(t, /used Body Slam → Grafaiai \(via Sleep Talk\)/);
    assert.doesNotMatch(t, /lockedmove|\[from\]/);
    const short = summarizeReplay(replay, { maxLines: 10 });
    assert.match(short, /turns omitted/);
    assert.match(short, /T30: .*Bob won/);
  });
});

// ---------------------------------------------------------------------------
// SiteData against a stubbed site (no browser, no network)
// ---------------------------------------------------------------------------

type Route = { status: number; body: string } | Error;

function stubSite(routes: Record<string, Route>) {
  const calls: string[] = [];
  const request = {
    async get(url: string) {
      calls.push(url);
      const r = routes[url] ?? { status: 404, body: '<!DOCTYPE html><title>404</title>' };
      if (r instanceof Error) throw r;
      return { status: () => r.status, text: async () => r.body, headers: () => ({}) };
    },
  };
  const names = json<NameIndex>('names-excerpt.json');
  const entries: Record<string, any> = { garchomp: dex.garchomp, thunderbolt: dex.thunderbolt, rotomwash: dex.rotomwash, charizard: { ...dex.garchomp, name: 'Charizard', types: ['Fire', 'Flying'] } };
  const page = {
    async evaluate(fn: (arg: any) => unknown, arg: any) {
      switch (fn.name) {
        case 'pageDexEntry': {
          const e = entries[String(arg.name).toLowerCase().replace(/[^a-z0-9]/g, '')];
          return e && e.kind === arg.kind ? { ok: true, data: e } : { ok: false, reason: 'notfound' };
        }
        case 'pageTypeChart':
          return { ok: true, data: arg === 1 ? chart1 : chart9 };
        case 'pageNameIndex':
          return { ok: true, data: names };
        case 'pageResolveNames':
          return arg.ids.map((id: string) => id.toUpperCase());
        case 'pageFormats':
          return { gen9ou: '[Gen 9] OU', gen9randombattle: '[Gen 9] Random Battle' };
        default:
          throw new Error(`unexpected evaluate ${fn.name}`);
      }
    },
    async waitForLoadState() {},
    async waitForFunction() {},
  };
  const site = { page, context: { request }, logger: silentLogger, clientUrl: 'https://play.pokemonshowdown.com/' } as unknown as ShowdownSite;
  return { site, calls };
}

const ok = (v: unknown) => ({ status: 200, body: typeof v === 'string' ? v : JSON.stringify(v) });

describe('site-data: SiteData (stubbed site)', () => {
  it('dex lookups, suggestions and effectiveness', async () => {
    const { site } = stubSite({});
    const data = new SiteData(site, { urls: { pkmnRandbats: null } });
    assert.match(await data.pokemon('Garchomp'), /Dragon\/Ground/);
    assert.match(await data.move('Thunderbolt'), /90 BP/);
    await assert.rejects(data.pokemon('Garchompp'), /Unknown Pokémon 'Garchompp'\. Did you mean: Garchomp/);
    await assert.rejects(data.pokemon('Thunderbolt'), /'Thunderbolt' is a move/);
    await assert.rejects(data.pokemon('Garchomp', 12), /gen must be a number from 1 to 9/);
    assert.equal(await data.typeEffectiveness('Ground', 'Charizard'), 0);
    assert.equal(await data.typeEffectiveness('ice', ['Dragon', 'Ground']), 4);
    assert.equal(await data.typeEffectiveness('Electric', 'Water/Flying'), 4);
    assert.equal(await data.typeEffectiveness('Ghost', ['Psychic'], 1), 0);
    await assert.rejects(data.typeEffectiveness('Fyre', 'Charizard'), /Unknown type 'Fyre'\. Did you mean: Fire\?/);
    await assert.rejects(data.typeEffectiveness('Fire', 'Garchmp'), /neither a Pokémon nor a list of types\. Did you mean: Garchomp/);
    assert.match(await data.lookup('Ground'), /^Type: Ground/);
    assert.match(await data.lookup('Garchomp', 'auto'), /^Garchomp #445/);
    await assert.rejects(data.lookup('Garchmop'), /Nothing named 'Garchmop'.*Garchomp \(Pokémon\)/);
    await assert.rejects(data.lookup('x', 'weird' as never), /Unknown lookup kind/);
    assert.match(await data.matchup('Garchomp', 'Rotom-Wash'), /Levitate: immune to Ground/);
  });

  it('ladder, user, replays use the right endpoints and are cached', async () => {
    const search = json('replay-search.json');
    const { site, calls } = stubSite({
      'https://pokemonshowdown.com/ladder/gen9ou.json': ok(json('ladder-gen9ou.json')),
      'https://pokemonshowdown.com/users/player1.json': ok(json('user.json')),
      'https://pokemonshowdown.com/users/nosuchuser.json': { status: 404, body: raw('user-unknown.json') },
      'https://replay.pokemonshowdown.com/search.json?user=player0&format=gen9ou&page=2&sort=rating': ok(search),
      'https://replay.pokemonshowdown.com/gen9randombattle-2721140057.json': ok(json('replay-gen9randombattle.json')),
    });
    const data = new SiteData(site, { urls: { pkmnRandbats: null } });
    assert.match(await data.ladder('[Gen 9] OU', 2), /2\. Player2/);
    assert.match(await data.ladder('gen9ou', 1), /1\. Player1/);
    assert.equal(calls.filter((c) => c.includes('/ladder/')).length, 1, 'ladder JSON reused from cache');
    assert.match(await data.user('Player1'), /Ladder ratings \(3 formats/);
    await assert.rejects(data.user('NoSuchUser'), /No user 'NoSuchUser'/);
    assert.match(await data.searchReplays({ user: 'Player0', format: 'gen9ou', page: 2, sort: 'rating' }), /smogtours-gen8ou-981429/);
    assert.match(await data.replay('https://replay.pokemonshowdown.com/gen9randombattle-2721140057'), /Result: Bob won after 30 turns/);
    await assert.rejects(data.replay('gen9ou-1'), /Replay 'gen9ou-1' not found \(HTTP 404/);
  });

  it('ladder falls back to the HTML page; errors are actionable', async () => {
    const { site } = stubSite({
      'https://pokemonshowdown.com/ladder/gen9ou.json': { status: 200, body: '<html>maintenance</html>' },
      'https://pokemonshowdown.com/ladder/gen9ou': ok(raw('ladder-gen9ou.html')),
      'https://pokemonshowdown.com/ladder/gen9randombatle.json': ok({ formatid: 'gen9randombatle', format: 'gen9randombatle', toplist: [] }),
      'https://pokemonshowdown.com/users/down.json': new Error('apiRequestContext.get: getaddrinfo ENOTFOUND pokemonshowdown.com'),
      'https://replay.pokemonshowdown.com/search.json?format=gen9ou': { status: 503, body: 'Service Unavailable' },
    });
    const data = new SiteData(site, { urls: { pkmnRandbats: null } });
    assert.match(await data.ladder('gen9ou', 3), /top 2 of 2 listed[\s\S]*2\. Player2 – Elo 1894/);
    await assert.rejects(data.ladder('gen9randombatle'), /empty or the format does not exist\. Did you mean: gen9randombattle/);
    await assert.rejects(data.user('down'), (e: unknown) => e instanceof NetworkError && /Could not reach pokemonshowdown\.com \(.*ENOTFOUND/.test(e.message));
    await assert.rejects(data.searchReplays({ format: 'gen9ou' }), (err: unknown) => err instanceof HttpStatusError && err.status === 503 && /server error/.test(err.message));
  });

  it('network failures are reported once (no HTML retry) and are not cached', async () => {
    const routes: Record<string, { status: number; body: string } | Error> = {
      'https://pokemonshowdown.com/ladder/gen9ou.json': new Error('apiRequestContext.get: Timeout 20000ms exceeded.'),
    };
    const { site, calls } = stubSite(routes);
    const data = new SiteData(site, { urls: { pkmnRandbats: null } });
    await assert.rejects(data.ladder('gen9ou'), /Could not reach pokemonshowdown\.com \(no response within 20000 ms\)/);
    assert.deepEqual(calls, ['https://pokemonshowdown.com/ladder/gen9ou.json']);
    routes['https://pokemonshowdown.com/ladder/gen9ou.json'] = ok(json('ladder-gen9ou.json'));
    assert.match(await data.ladder('gen9ou', 1), /1\. Player1/);
  });

  it('pkmn enrichment: used when reachable, skipped for the instance once blocked', async () => {
    const RB = 'https://raw.githubusercontent.com/smogon/pokemon-showdown/master/data/random-battles/';
    const rb9 = json('randbats-gen9.json');
    const pk = { Garchomp: { level: 74, abilities: ['Rough Skin'], items: ['Loaded Dice', 'Heavy-Duty Boots'], roles: {} } };
    const a = stubSite({ [`${RB}gen9/sets.json`]: ok(rb9), 'https://pkmn.github.io/randbats/data/gen9randombattle.json': ok(pk) });
    assert.match(await new SiteData(a.site).sets('Garchomp'), /Items seen in generated sets .*Loaded Dice, Heavy-Duty Boots/);
    const b = stubSite({ [`${RB}gen9/sets.json`]: ok(rb9), 'https://pkmn.github.io/randbats/data/gen9randombattle.json': { status: 403, body: 'blocked' } });
    const data = new SiteData(b.site);
    assert.match(await data.sets('Garchomp'), /Items: chosen by the generator/);
    await data.sets('Garchomp');
    assert.equal(b.calls.filter((c) => c.includes('pkmn.github.io')).length, 1);
  });

  it('sets: sample sets with gen-file fallback, random battles with id → name mapping', async () => {
    const genFile = { gen9ou: json('sets-gen9ou.json'), gen9uu: { dex: { Pikachu: { Test: { moves: ['Volt Tackle'] } } } } };
    const rb9 = json('randbats-gen9.json');
    const rb7 = json('randbats-gen7.json');
    const RB = 'https://raw.githubusercontent.com/smogon/pokemon-showdown/master/data/random-battles/';
    const { site, calls } = stubSite({
      'https://play.pokemonshowdown.com/data/sets/gen9ou.json': ok(json('sets-gen9ou.json')),
      'https://play.pokemonshowdown.com/data/sets/gen9.json': ok(genFile),
      [`${RB}gen9/sets.json`]: ok(rb9),
      [`${RB}gen7/sets.json`]: ok({ garchomp: rb7.venusaur }),
    });
    const data = new SiteData(site, { urls: { pkmnRandbats: null } });
    assert.match(await data.sets('Garchomp', 'gen9ou'), /TankChomp/);
    await assert.rejects(data.sets('Garchomp', 'gen9uu'), /No gen9uu sample sets for Garchomp.*has sets in: gen9ou/);
    await assert.rejects(data.sets('Garchomp', 'gen9vgc2025regi'), /no sample-set file for format 'gen9vgc2025regi'\. Formats with gen 9 sample sets: gen9ou, gen9uu\. Garchomp has sets in: gen9ou/);
    const rb = await data.sets('Garchomp');
    assert.match(rb, /^gen9randombattle possible sets for Garchomp \(level 74\)/);
    assert.match(rb, /Fast Support/);
    const old = await data.sets('Garchomp', 'gen7randombattle');
    assert.match(old, /GIGADRAIN/, 'move ids mapped through the client dex');
    await assert.rejects(data.sets('Garchomp', 'gen8randomdoublesbattle'), /No random-battle data is known/);
    assert.equal(calls.filter((c) => c.endsWith('gen9/sets.json')).length, 1, 'random-battle file cached');
  });
});

void silentLogger;
