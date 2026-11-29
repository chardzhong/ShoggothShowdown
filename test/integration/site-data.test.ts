/**
 * End-to-end: SiteData reading the real web client's dex (loaded from
 * play.pokemonshowdown.com, connected to a local game server) and the public JSON
 * endpoints (data/sets, random-battle data, ladder, users, replays).
 * Only reads data – never battles, chats or challenges on the official server.
 * Network-dependent checks skip (not fail) when a host is unreachable.
 */
import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DexNotFoundError, SiteData, SiteDataError, type DexMoveData } from '../../src/data/site-data.js';
import { quickLogin, startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';
import type { ShowdownSite } from '../../src/site/site.js';

/** Run a network-dependent check; skip the test when the remote host cannot be reached. */
async function online<T>(t: TestContext, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    if (/Could not reach|HTTP (403|429|5\d\d)|no response within/.test(msg)) {
      t.skip(`remote host unavailable: ${msg.slice(0, 160)}`);
      return undefined;
    }
    throw err;
  }
}

describe('SiteData on the real client', { timeout: 180_000 }, () => {
  let env: LocalSiteEnv;
  let site: ShowdownSite;
  let data: SiteData;

  before(async () => {
    env = await startLocalSiteEnv();
    site = await env.open();
    data = new SiteData(site);
  });

  after(async () => {
    await env?.close();
  });

  it('pokemon(): types, base stats, abilities, evolution, defensive types', async () => {
    const t = await data.pokemon('Garchomp');
    assert.match(t, /Dragon\/Ground/);
    assert.match(t, /HP 108 \/ Atk 130 \/ Def 95 \/ SpA 80 \/ SpD 85 \/ Spe 102 \(BST 600\)/);
    assert.match(t, /Hidden: Rough Skin/);
    assert.match(t, /evolves from Gabite/);
    assert.match(t, /weak to Ice 4x/);
    // gen-appropriate data from Dex.forGen(n)
    assert.match(await data.pokemon('Clefable', 5), /\[Normal\]/);
    assert.match(await data.pokemon('Snorlax', 2), /no abilities/);
    assert.match(await data.pokemon('Garchomp', 3), /does not exist in gen 3/);
    // aliases are resolved by the client's dex
    assert.match(await data.pokemon('lando-t'), /^Landorus-Therian/);
  });

  it('move(), item(), ability() with descriptions from the client text data', async () => {
    const tb = await data.move('Thunderbolt');
    assert.match(tb, /90 BP/);
    assert.match(tb, /Special/);
    assert.match(tb, /10% chance to paralyze/);
    assert.match(await data.move('U-turn'), /Properties: contact/);
    assert.match(await data.move('Crunch', 3), /Dark, Special/);
    assert.match(await data.item('lefties'), /^Leftovers .*\n.*1\/16/);
    assert.match(await data.ability('Levitate'), /immune to Ground/);
  });

  it('unknown names throw with suggestions; lookup(auto) covers every kind', async () => {
    await assert.rejects(data.pokemon('Garchompp'), (e: unknown) => e instanceof SiteDataError && /Did you mean: Garchomp/.test(e.message));
    await assert.rejects(data.move('thnderbolt'), /Did you mean: Thunderbolt/);
    await assert.rejects(data.pokemon('Thunderbolt'), /'Thunderbolt' is a move/);
    const psychic = await data.lookup('Psychic');
    assert.match(psychic, /^Psychic – Psychic, Special, 90 BP/);
    assert.match(psychic, /Type: Psychic/);
    assert.match(await data.lookup('Ground', 'type'), /no effect on Flying/);
    await assert.rejects(data.lookup('Garchmop'), /Garchomp \(Pokémon\)/);
    // failed lookups leave no {exists:false} junk in the client's global dex tables
    const junk = await site.page.evaluate(() => {
      const w = window as any;
      return ['garchompp', 'garchmop'].filter((id) => id in w.BattlePokedex).concat(['thnderbolt', 'garchmop'].filter((id) => id in w.BattleMovedex));
    });
    assert.deepEqual(junk, []);
    assert.match(await data.pokemon('Rotom-Wash'), /Ability effects on matchups: Levitate: immune to Ground/);
  });

  it('typeEffectiveness() and matchup()', async () => {
    assert.equal(await data.typeEffectiveness('Ground', 'Charizard'), 0);
    assert.equal(await data.typeEffectiveness('Ice', ['Dragon', 'Ground']), 4);
    assert.equal(await data.typeEffectiveness('Fire', 'Ferrothorn'), 4);
    assert.equal(await data.typeEffectiveness('Water', 'Fire/Ground'), 4);
    assert.equal(await data.typeEffectiveness('Ghost', ['Psychic'], 1), 0); // gen 1 quirk
    assert.equal(await data.typeEffectiveness('Dragon', 'Clefable', 5), 1); // no Fairy type in gen 5
    await assert.rejects(data.typeEffectiveness('Fyre', 'Charizard'), /Did you mean: Fire/);
    const m = await data.matchup('Garchomp', 'Rotom-Wash');
    assert.match(m, /Garchomp's STAB vs Rotom-Wash: Dragon 1x, Ground 2x/);
    assert.match(m, /Levitate: immune to Ground/);
  });

  it('typeMatchup(): move type rules, status immunities and per-gen data from the real dex', async () => {
    const twave = (await data.entry('move', 'Thunder Wave', null)) as DexMoveData;
    assert.equal(twave.status, 'par');
    assert.equal(((await data.entry('move', 'Will-O-Wisp', null)) as DexMoveData).status, 'brn');
    assert.match(await data.typeMatchup('Freeze-Dry', 'Gyarados'), /vs Gyarados \(Water\/Flying\): 4x – super effective/);
    assert.match(await data.typeMatchup('Thousand Arrows', 'Zapdos'), /vs Zapdos \(Electric\/Flying\): 2x/);
    assert.match(await data.typeMatchup('Will-O-Wisp', 'Rapidash'), /no effect – Fire types cannot be burned/);
    assert.match(await data.typeMatchup('Spore', 'Venusaur'), /no effect – Grass types are immune to powder/);
    assert.match(await data.typeMatchup('Thunder Wave', 'Pikachu'), /no effect – Electric types cannot be paralyzed/);
    // gen 5: Electric types could still be paralyzed; gen 4 Togekiss was Normal/Flying
    assert.match(await data.typeMatchup('Thunder Wave', 'Pikachu', 5), /the type chart does not apply/);
    assert.match(await data.typeMatchup('Dragon', 'Togekiss', 4), /^Dragon vs Togekiss \(Normal\/Flying\): 1x/);
    assert.match(await data.typeMatchup('Dragon', 'Togekiss'), /^Dragon vs Togekiss \(Fairy\/Flying\): 0x/);
    assert.match(await data.lookup('Gengar', 'pokemon', 4), /Abilities: Levitate/);
    await assert.rejects(data.entry('move', 'Thunderbolz', null), (e: unknown) => e instanceof DexNotFoundError);
  });

  it('works while the user is logged in (data reads do not disturb the client)', async () => {
    await quickLogin(site, `ShoggothData${Date.now() % 100000}`);
    assert.match(await data.pokemon('Pikachu'), /Electric/);
    assert.ok(await site.isConnected());
  });

  it('sets(): Smogon sample sets and random-battle sets', async (t) => {
    const ou = await online(t, () => data.sets('Garchomp', 'gen9ou'));
    if (ou === undefined) return;
    assert.match(ou, /^gen9ou sample sets for Garchomp/);
    assert.match(ou, /- .+: .+ \/ .+ \/ .+ \/ .+/); // at least one 4-move set
    const rb = await online(t, () => data.sets('Great Tusk', 'gen9randombattle'));
    if (rb === undefined) return;
    assert.match(rb, /^gen9randombattle possible sets for Great Tusk \(level \d+\)/);
    assert.match(rb, /Roles \(\d+\)/);
    assert.match(rb, /Tera: /);
    assert.match(rb, /Approx\. stats at L\d+/);
    const old = await online(t, () => data.sets('Gengar', 'gen1randombattle'));
    if (old === undefined) return;
    assert.match(old, /Psychic|Thunderbolt|Hypnosis/); // ids mapped to display names via the dex
    assert.doesNotMatch(old, /thunderbolt,/);
    await assert.rejects(data.sets('Pikachu', 'gen9ou'), /No gen9ou sample sets for Pikachu.*has sets in/);
  });

  it('ladder(), user(), searchReplays(), replay()', async (t) => {
    const ladder = await online(t, () => data.ladder('gen9ou', 5));
    if (ladder === undefined) return;
    assert.match(ladder, /^Ladder gen9ou/);
    const top = /^1\. (.+?) – Elo \d+/m.exec(ladder);
    assert.ok(top, ladder);
    assert.equal(ladder.split('\n').filter((l) => /^\d+\. /.test(l)).length, 5);
    const user = await online(t, () => data.user(top[1]));
    if (user === undefined) return;
    assert.match(user, /Ladder ratings \(\d+ formats/);
    assert.match(user, /gen9ou: Elo \d+/);
    await assert.rejects(data.user('zz-no-such-user-sd8f7'), /No user/);
    const search = await online(t, () => data.searchReplays({ format: 'gen9randombattle', limit: 5 }));
    if (search === undefined) return;
    assert.match(search, /^Replays \(format=gen9randombattle, page 1\): 5 shown/);
    const id = /^- (\S+) \|/m.exec(search)?.[1];
    assert.ok(id, search);
    const replay = await online(t, () => data.replay(id));
    if (replay === undefined) return;
    assert.match(replay, new RegExp(`^Replay ${id.replace(/[-]/g, '\\-')} – \\[Gen 9\\] Random Battle`));
    assert.match(replay, /Players: p1 .+ vs p2 /);
    assert.match(replay, /Condensed log:\n(Start|T1): /);
    await assert.rejects(data.replay('gen9randombattle-1'), /not found/);
  });
});
