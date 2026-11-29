/**
 * Heuristic vs heuristic on a local server + the real web client, to completion, with zero
 * choice errors. One side uses playHeuristicBattle, the other a manual waitForTurn +
 * playHeuristicTurn loop (what the agent's timer safety net calls).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toID } from '../../src/config.js';
import { SiteData, type DexSpeciesData } from '../../src/data/site-data.js';
import { knownOwnSpecies, playHeuristicBattle, playHeuristicTurn } from '../../src/llm/heuristic.js';
import { observeBattle, waitForTurn } from '../../src/site/battle.js';
import type { ShowdownSite } from '../../src/site/site.js';
import type { BattleObservation } from '../../src/types.js';
import { startBattlePair } from '../helpers/battle-pair.js';
import { startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';

const CHOICE_ERROR = /\[(Invalid|Unavailable) choice\]/;

/** The agent-style loop: wait for the decision, let playHeuristicTurn make it. */
async function manualLoop(site: ShowdownSite, data: SiteData, roomId: string, out: string[]): Promise<BattleObservation> {
  let cursor: number | undefined;
  for (let i = 0; i < 1000; i++) {
    const obs = await waitForTurn(site, roomId, { timeoutMs: 120_000, logCursor: cursor });
    cursor = obs.logCursor;
    if (obs.ended) return obs;
    out.push(`Turn ${obs.turn}: ${await playHeuristicTurn(site, data, roomId)}`);
  }
  throw new Error('battle did not end');
}

async function fullLog(site: ShowdownSite, roomId: string): Promise<string[]> {
  return (await observeBattle(site, roomId, { logCursor: 0, maxLogLines: 20_000 })).newLog;
}

describe('heuristic vs heuristic (local server)', { timeout: 1_200_000 }, () => {
  let env: LocalSiteEnv;
  before(async () => {
    env = await startLocalSiteEnv();
  });
  after(async () => {
    await env?.close();
  });

  it('plays a gen9randombattle to completion with zero choice errors', { timeout: 600_000 }, async (t) => {
    const { a, b, roomId, nameA, nameB } = await startBattlePair(env, { format: 'gen9randombattle' });
    const dataA = new SiteData(a);
    const dataB = new SiteData(b);
    const decA: string[] = [];
    const decB: string[] = [];
    const [endA, endB] = await Promise.all([
      playHeuristicBattle(a, dataA, roomId, { onDecision: (d) => decA.push(d) }),
      manualLoop(b, dataB, roomId, decB),
    ]);
    assert.ok(endA.ended && endB.ended, 'both sides saw the end');
    assert.equal(endA.ended.tie, endB.ended.tie);
    if (!endA.ended.tie) {
      assert.equal(endA.ended.winner, endB.ended.winner);
      assert.notEqual(endA.ended.youWon, endB.ended.youWon);
      assert.ok([nameA, nameB].includes(endA.ended.winner ?? ''));
    }
    assert.ok(decA.length > 3 && decB.length > 3, `decisions: ${decA.length} / ${decB.length}`);
    const problems = [...decA, ...decB].filter((d) => /ERROR|failed|fallback/.test(d));
    assert.deepEqual(problems, [], 'no failed or fallback decisions');
    for (const d of [...decA, ...decB]) assert.match(d, /registered|battle ended|Nothing to decide/, d);
    const log = await fullLog(a, roomId);
    assert.deepEqual(log.filter((l) => CHOICE_ERROR.test(l)), [], 'no choice errors in the battle log');
    assert.ok(log.some((l) => /won the battle!|^Tie between/.test(l)));
    const moves = [...decA, ...decB].filter((d) => /Heuristic: (?!switch|lead)/.test(d)).length;
    const switches = [...decA, ...decB].filter((d) => /Heuristic: switch to/.test(d)).length;
    const teras = [...decA, ...decB].filter((d) => /\+ terastallize/.test(d)).length;
    t.diagnostic(`turn ${endA.turn}; ${endA.ended.tie ? 'tie' : `${endA.ended.winner} won`}; decisions A ${decA.length}, B ${decB.length}; moves ${moves}, switches ${switches}, tera ${teras}`);
    t.diagnostic(`sample: ${decA.slice(0, 3).join(' || ').slice(0, 700)}`);
    // Both sides read each of their Pokémon's species (forme) once from its switch-button tooltip:
    // random battles name a Pokémon after its base species ("Rotom" for Rotom-Wash).
    for (const [site, data, side] of [[a, dataA, 'A'], [b, dataB, 'B']] as const) {
      const known = [...(knownOwnSpecies(site, roomId) ?? [])];
      const learned = known.filter((e): e is [string, string] => !!e[1]);
      assert.ok(learned.length >= 4, `${side} learned its team's species: ${JSON.stringify(known)}`);
      for (const [id, species] of learned) {
        const entry = (await data.entry('pokemon', species, null)) as DexSpeciesData;
        assert.equal(toID(entry.baseSpecies), id, `${side}: ${species} is a forme of the Pokémon named ${id}`);
      }
      t.diagnostic(`${side} species: ${learned.map(([id, sp]) => (toID(sp) === id ? sp : `${id}=${sp}`)).join(', ')}`);
    }
  });

  it('plays a gen9randomdoublesbattle to completion with zero choice errors', { timeout: 600_000 }, async (t) => {
    const { a, b, roomId } = await startBattlePair(env, { format: 'gen9randomdoublesbattle' });
    const decA: string[] = [];
    const decB: string[] = [];
    const [endA, endB] = await Promise.all([
      playHeuristicBattle(a, new SiteData(a), roomId, { onDecision: (d) => decA.push(d) }),
      playHeuristicBattle(b, new SiteData(b), roomId, { onDecision: (d) => decB.push(d) }),
    ]);
    assert.ok(endA.ended && endB.ended, 'both sides saw the end');
    assert.equal(endA.ended.winner, endB.ended.winner);
    assert.match(endA.format, /Doubles/);
    assert.ok(decA.some((d) => /→ /.test(d)), 'some moves were aimed at a chosen target');
    const problems = [...decA, ...decB].filter((d) => /ERROR|failed|fallback/.test(d));
    assert.deepEqual(problems, [], 'no failed or fallback decisions');
    const log = await fullLog(a, roomId);
    assert.deepEqual(log.filter((l) => CHOICE_ERROR.test(l)), [], 'no choice errors in the battle log');
    t.diagnostic(`turn ${endA.turn}; ${endA.ended.tie ? 'tie' : `${endA.ended.winner} won`}; decisions A ${decA.length}, B ${decB.length}`);
  });
});
