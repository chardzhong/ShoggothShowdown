/**
 * Tool registry end-to-end on a local server + the real web client:
 * player A is driven ONLY through runTool(createTools() …) calls (as an LLM would drive it,
 * deciding from the tools' text output), player B by the heuristic (playHeuristicBattle).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { playHeuristicBattle } from '../../src/llm/heuristic.js';
import { runTool, type ToolContext } from '../../src/llm/tool-types.js';
import { createToolContext, createTools, toolByName } from '../../src/llm/tools.js';
import type { BattleObservation, ToolResult } from '../../src/types.js';
import { openLocalPlayer } from '../helpers/battle-pair.js';
import { startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';

const tools = createTools();

async function call(ctx: ToolContext, name: string, input: Record<string, unknown> = {}): Promise<ToolResult> {
  const tool = toolByName(tools, name);
  assert.ok(tool, `tool ${name}`);
  return runTool(tool, ctx, input);
}

function assertOk(r: ToolResult, what: string): void {
  assert.notEqual(r.isError, true, `${what} failed: ${r.text}`);
}

/** Lines of a section of the rendered battle ("  Moves (…):" → following indented lines). */
function sectionLines(text: string, header: RegExp): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => header.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^ {4}\d+\. /.test(l)) out.push(l);
    else if (/^ {7}/.test(l)) continue; // tooltip continuation
    else break;
  }
  return out;
}

/** Pick an option from the tool output text alone (like an LLM reading it), for the turn shown. */
function pickFromText(text: string): { tool: string; input: Record<string, unknown> } | undefined {
  const pick = pickOption(text);
  const turn = /^Current turn: (\d+)/m.exec(text)?.[1];
  return pick && turn !== undefined ? { ...pick, input: { ...pick.input, turn: Number(turn) } } : pick;
}

function pickOption(text: string): { tool: string; input: Record<string, unknown> } | undefined {
  const m = /Your decision \(turn \d+, (move|switch|team-preview)\)/.exec(text);
  if (!m) return undefined;
  if (m[1] === 'team-preview') return { tool: 'team_preview', input: { lead: 1 } };
  const switches = sectionLines(text, /Switch to \(switch_pokemon/)
    .filter((l) => !/\((active|fainted|unavailable)/.test(l))
    .map((l) => Number(/^ {4}(\d+)\./.exec(l)![1]));
  if (m[1] === 'switch') return switches.length ? { tool: 'switch_pokemon', input: { pokemon: switches[0] } } : undefined;
  const moves = sectionLines(text, /Moves \(choose_move/)
    .filter((l) => !/\(DISABLED\)/.test(l))
    .map((l) => /^ {4}(\d+)\. \[e\d+\] (.+?)(?: — |$)/.exec(l)!)
    .map((x) => ({ index: Number(x[1]), name: x[2] }));
  if (moves.length) {
    // alternate between choosing by name and by number
    const mv = moves[(text.length + moves.length) % moves.length];
    return { tool: 'choose_move', input: { move: text.length % 2 ? mv.name : mv.index } };
  }
  return switches.length ? { tool: 'switch_pokemon', input: { pokemon: switches[0] } } : undefined;
}

describe('tools: a full battle driven through the tool registry (local server)', { timeout: 900_000 }, () => {
  let env: LocalSiteEnv;
  before(async () => {
    env = await startLocalSiteEnv();
  });
  after(async () => {
    await env?.close();
  });

  it('logs in, challenges, accepts, plays to the end and cleans up – only via tools', { timeout: 600_000 }, async (t) => {
    const suffix = String(Math.floor(Math.random() * 9000) + 1000);
    const nameA = `ToolA${suffix}`;
    const nameB = `HeurB${suffix}`;
    const [a, b] = await Promise.all([openLocalPlayer(env), openLocalPlayer(env)]);
    const ctxA = createToolContext({ site: a, policy: { allowedOpponents: [nameB] } });
    const ctxB = createToolContext({ site: b, policy: { allowedOpponents: [nameA] } });

    // --- before logging in
    const look0 = await call(ctxA, 'look');
    assertOk(look0, 'look');
    assert.match(look0.text, /You are a guest/);
    assert.match(look0.text, /Interactive elements \(\d+; use the \[ref\]/);
    assert.ok(look0.text.length < 9000, `look is compact (${look0.text.length} chars)`);

    // --- login (no account configured → the model picks a free name)
    assert.match((await call(ctxA, 'login')).text, /choose a name yourself/);
    const loginA = await call(ctxA, 'login', { username: nameA });
    assertOk(loginA, 'login A');
    assert.match(loginA.text, new RegExp(`Logged in as ${nameA}`));
    assertOk(await call(ctxB, 'login', { username: nameB }), 'login B');

    // --- generic page tools, the way an MCP client would use them
    const look1 = await call(ctxA, 'look');
    const formatRef = /\[(e\d+)\] button "[^"]*" name=format/.exec(look1.text)?.[1];
    assert.ok(formatRef, `format button in:\n${look1.text}`);
    const sel = await call(ctxA, 'select_option', { ref: formatRef, value: 'gen9randombattle' });
    assertOk(sel, 'select_option');
    assert.match(sel.text, /Selected "[^"]*Random Battle[^"]*"/);
    assertOk(await call(ctxA, 'hover', { ref: formatRef }), 'hover');
    assertOk(await call(ctxA, 'scroll', { direction: 'down', amount: 200 }), 'scroll');
    assertOk(await call(ctxA, 'press_key', { key: 'Escape' }), 'press_key');
    assertOk(await call(ctxA, 'wait', { seconds: 0.2 }), 'wait');
    assertOk(await call(ctxA, 'navigate', { path: 'home' }), 'navigate');
    const searchRef = /\[(e\d+)\] button "Battle![^"]*" name=search/.exec(look1.text)?.[1];
    if (searchRef) assert.match((await call(ctxA, 'click', { ref: searchRef })).text, /Laddering is disabled/);

    // --- policy: no ladder, opponents restricted, no chat
    const ladder = await call(ctxA, 'find_battle', { format: 'gen9randombattle' });
    assert.equal(ladder.isError, true);
    assert.match(ladder.text, /Laddering is disabled/);
    assert.equal((await call(ctxA, 'challenge', { user: 'SomebodyElse' })).isError, true);

    // --- challenge → accept → battle
    const ch = await call(ctxA, 'challenge', { user: nameB, format: 'gen9randombattle' });
    assertOk(ch, 'challenge');
    assert.match(ch.text, /wait_for_battle/);
    const acc = await call(ctxB, 'accept_challenge');
    assertOk(acc, 'accept_challenge');
    const wfb = await call(ctxA, 'wait_for_battle', { timeout_seconds: 30 });
    assertOk(wfb, 'wait_for_battle');
    const roomId = /Battle started: (battle-[a-z0-9-]+)/.exec(wfb.text)?.[1];
    assert.ok(roomId, wfb.text);
    assert.match(wfb.text, /https?:\/\/\S+\/battle-/);
    assert.equal(ctxA.state.currentBattle, roomId);
    assert.match(acc.text, new RegExp(`Battle started: ${roomId}`));

    // --- B: heuristic (started after A's first decision, so A can see itself waiting)
    const decisionsB: string[] = [];
    let playB: Promise<BattleObservation> | undefined;
    const startB = () => {
      playB ??= playHeuristicBattle(b, ctxB.data, roomId, { onDecision: (t) => decisionsB.push(t) });
      playB.catch(() => {});
    };

    // --- A: tools only
    let decisions = 0;
    let firstTurnChecks = false;
    let last = '';
    const errors: string[] = [];
    for (let i = 0; i < 600; i++) {
      const w = await call(ctxA, 'wait_for_turn', { timeout_seconds: 120 });
      assertOk(w, 'wait_for_turn');
      last = w.text;
      if (/^The battle is over/.test(w.text)) break;
      if (/^Still waiting/.test(w.text)) continue;
      assert.match(w.text, /^Your decision \(turn \d+, (move|switch|team-preview)\)/, w.text.slice(0, 300));
      assert.ok(w.text.length < 7000, `wait_for_turn output is compact (${w.text.length})`);
      if (!firstTurnChecks && /Your decision \(turn \d+, move\)/.test(w.text)) {
        firstTurnChecks = true;
        const st = await call(ctxA, 'battle_state', { tooltips: true });
        assertOk(st, 'battle_state');
        assert.match(st.text, /Moves \(choose_move by name or number\)/);
        assert.match(st.text, /Accuracy|can't miss/, 'move tooltips included');
        assert.match(st.text, /Next: choose_move/);
        const insp = await call(ctxA, 'inspect', { target: 'opponent active' });
        assertOk(insp, 'inspect');
        assert.match(insp.text, /HP: \d+%/);
        const dex = await call(ctxA, 'dex_lookup', { name: 'Pikachu' });
        assertOk(dex, 'dex_lookup');
        assert.match(dex.text, /Electric/);
        const tm = await call(ctxA, 'type_matchup', { attacker: 'Earthquake', defender: 'Rotom-Wash' });
        assertOk(tm, 'type_matchup');
        assert.match(tm.text, /Levitate/);
        const dt = await call(ctxA, 'chat_command', { command: '/dt pikachu' });
        assertOk(dt, 'chat_command /dt');
        assert.match(dt.text, /Pikachu/);
        assert.match(dt.text, new RegExp(`in ${roomId}`));
        const ff = await call(ctxA, 'chat_command', { command: '/forfeit' });
        assert.equal(ff.isError, true);
        const chat = await call(ctxA, 'chat', { message: 'gl hf' });
        assert.equal(chat.isError, true);
        assert.match(chat.text, /Chatting is disabled/);
        const lk = await call(ctxA, 'look');
        assertOk(lk, 'look in battle');
        assert.ok(lk.text.length < 9000, `look is compact (${lk.text.length})`);
        const shot = await call(ctxA, 'screenshot');
        assertOk(shot, 'screenshot');
        assert.ok(['image/png', 'image/jpeg'].includes(shot.image?.mediaType ?? ''), `media type ${shot.image?.mediaType}`);
        assert.ok((shot.image?.data.length ?? 0) > 5000);
        const list = await call(ctxA, 'list_battles');
        assert.match(list.text, new RegExp(`${roomId} \\[current\\]`));
        // hover a move button by the ref shown in the battle state
        const moveRef = /^ {4}\d+\. \[(e\d+)\] /m.exec(st.text)?.[1];
        assert.ok(moveRef);
        assert.match((await call(ctxA, 'hover', { ref: moveRef })).text, /Accuracy|can't miss/);
        // the timer
        assert.match((await call(ctxA, 'timer', { on: true })).text, /now ON/);
        assert.match((await call(ctxA, 'timer', { on: false })).text, /now OFF/);
        // with the operator's permission, chat works (same session state)
        const chatCtx = createToolContext({ site: a, data: ctxA.data, state: ctxA.state, policy: { allowChat: true } });
        const sent = await call(chatCtx, 'chat', { message: 'gl hf' });
        // (the local server only lets registered names chat in battles – then its refusal is reported)
        assert.match(sent.text, sent.isError ? /You must be registered to chat/ : new RegExp(`Sent "gl hf" to ${roomId}`));
        // choose, see ourselves waiting (B has not started), undo, then choose again below
        const first = pickFromText(w.text)!;
        // a choice for another turn is refused before anything is clicked (T5)
        const turnNow = Number(/^Your decision \(turn (\d+)/.exec(w.text)![1]);
        assert.equal(first.input.turn, turnNow, 'the state shows the current turn');
        const stale = await call(ctxA, first.tool, { ...first.input, turn: turnNow + 3 });
        assert.equal(stale.isError, true);
        assert.equal(stale.text, `It is now turn ${turnNow}, not ${turnNow + 3}: the position changed. Call battle_state.`);
        assert.match((await call(ctxA, 'battle_state')).text, /Now: MOVE/, 'nothing was chosen');
        assertOk(await call(ctxA, first.tool, first.input), 'first choice');
        const waiting = await call(ctxA, 'wait_for_turn', { timeout_seconds: 2 });
        assertOk(waiting, 'wait_for_turn timeout');
        assert.match(waiting.text, /^Still waiting after 2s/);
        assert.match(waiting.text, /Now: WAITING/);
        const undo = await call(ctxA, 'undo_choice');
        assertOk(undo, 'undo_choice');
        const again = await call(ctxA, 'battle_state');
        assert.match(again.text, /Now: MOVE/);
        startB();
      }
      const pick = pickFromText(w.text);
      assert.ok(pick, `could pick an option from:\n${w.text}`);
      const r = await call(ctxA, pick.tool, pick.input);
      decisions++;
      if (r.isError) errors.push(`${pick.tool} ${JSON.stringify(pick.input)}: ${r.text}`);
      else assert.match(r.text, /registered/, r.text);
    }
    assert.match(last, /^The battle is over: .+ won/, last.slice(0, 300));
    assert.match(last, /RESULT: /);
    assert.ok(decisions > 3, `made ${decisions} decisions`);
    assert.ok(errors.length <= 2, `choice errors: ${errors.join(' | ')}`);
    assert.match(ctxA.state.finishedBattles[roomId] ?? '', /won \(you (won|lost)\)/);

    startB();
    const finalB = await playB!;
    assert.ok(finalB.ended, 'B saw the end');
    t.diagnostic(`A (tools): ${decisions} decisions, ${errors.length} choice errors; B (heuristic): ${decisionsB.length} decisions; ${ctxA.state.finishedBattles[roomId]}`);
    t.diagnostic(`B sample decisions: ${decisionsB.slice(0, 4).join(' || ').slice(0, 900)}`);
    assert.ok(decisionsB.length > 3);
    assert.equal(decisionsB.filter((d) => /ERROR|failed/.test(d)).length, 0, decisionsB.join('\n'));

    // --- after the battle
    const rep = await call(ctxA, 'save_replay');
    assert.equal(rep.isError, true);
    assert.match(rep.text, /local test\) server/);
    const leave = await call(ctxA, 'leave_battle');
    assertOk(leave, 'leave_battle');
    assert.equal(ctxA.state.currentBattle, undefined);
    const list = await call(ctxA, 'list_battles');
    assert.match(list.text, /No battle rooms are open/);
    assert.match(list.text, new RegExp(`Finished earlier in this session:\\n- ${roomId}: `));
    const none = await call(ctxA, 'wait_for_battle', { timeout_seconds: 2 });
    assertOk(none, 'wait_for_battle timeout');
    assert.match(none.text, /^No battle has started yet/);

    // --- a second battle, forfeited by A
    assertOk(await call(ctxA, 'challenge', { user: nameB, format: 'gen9randombattle' }), 'challenge 2');
    assertOk(await call(ctxB, 'accept_challenge', { from: nameA }), 'accept 2');
    const wfb2 = await call(ctxA, 'wait_for_battle', { timeout_seconds: 30 });
    const room2 = /Battle started: (battle-[a-z0-9-]+)/.exec(wfb2.text)?.[1];
    assert.ok(room2 && room2 !== roomId, wfb2.text);
    assert.match((await call(ctxA, 'wait_for_battle', { timeout_seconds: 5 })).text, /still in progress/);
    assertOk(await call(ctxA, 'wait_for_turn', { timeout_seconds: 60 }), 'wait_for_turn 2');

    // --- the connection drops (as on a network blip): the tools say how to get back, and reconnect does it (T1, T2)
    await a.page.evaluate(() => (window as unknown as { app: { socket: { close(): void } } }).app.socket.close());
    const popup = a.page.locator('.ps-popup').filter({ hasText: 'You have been disconnected' });
    await popup.waitFor({ timeout: 10_000 });
    const dc = await call(ctxA, 'battle_state');
    assertOk(dc, 'battle_state while disconnected');
    assert.match(dc.text, /CONNECTION LOST/);
    assert.match(dc.text, /\nNext: reconnect \(click Reconnect in the popup\), then battle_state – the battle timer keeps running/);
    const dcMove = await call(ctxA, 'choose_move', { move: 1 });
    assert.equal(dcMove.isError, true);
    assert.match(dcMove.text, /disconnected[\s\S]*Next: reconnect/);
    for (const key of ['Escape', 'Shift+Escape']) {
      const esc = await call(ctxA, 'press_key', { key });
      assert.equal(esc.isError, true, key);
      assert.match(esc.text, /^Not pressing Escape: [\s\S]*reconnect/, key);
    }
    const dcLook = await call(ctxA, 'look');
    const offlineRef = /\[(e\d+)\] button "Work offline"/.exec(dcLook.text)?.[1];
    assert.ok(offlineRef, `Work offline button in:\n${dcLook.text}`);
    const offline = await call(ctxA, 'click', { ref: offlineRef });
    assert.equal(offline.isError, true);
    assert.match(offline.text, /^Not clicking "Work offline": [\s\S]*Next: reconnect/);
    assert.equal(await popup.count(), 1, 'the reconnect popup is still there');
    const rc = await call(ctxA, 'reconnect');
    assertOk(rc, 'reconnect');
    assert.match(rc.text, /\nConnection state afterwards: connected\./);
    assert.equal(await popup.count(), 0);
    t.diagnostic(`reconnect: ${rc.text}`);
    if (/log in again/.test(rc.text)) assertOk(await call(ctxA, 'login', { username: nameA }), 'login after reconnect');
    const backState = await call(ctxA, 'battle_state', { room: room2 });
    assertOk(backState, 'battle_state after reconnect');
    assert.doesNotMatch(backState.text, /CONNECTION LOST/);

    const noFf = await call(createToolContext({ site: a, data: ctxA.data, state: ctxA.state, policy: { allowForfeit: false } }), 'forfeit');
    assert.match(noFf.text, /Forfeiting is disabled/);
    const ff2 = await call(ctxA, 'forfeit');
    assertOk(ff2, 'forfeit');
    assert.match(ff2.text, /Forfeited\. .+ won \(you lost\)/);
    assert.match(ctxA.state.finishedBattles[room2] ?? '', /won \(you lost\)/);
    assertOk(await call(ctxA, 'leave_battle', { room: room2 }), 'leave 2');
    t.diagnostic(`second battle ${room2}: ${ctxA.state.finishedBattles[room2]}`);
  });
});
