/**
 * Integration: drive the real Pokémon Showdown web client (pointed at a local server) purely through the
 * browser toolset executor, the way Claude would with browser_toolset_20260801.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { BetaToolResultBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { startLocalSiteEnv, type LocalSiteEnv } from '../helpers/local-site.js';
import type { ShowdownSite } from '../../src/site/site.js';
import { BrowserToolsetExecutor, HALT_TEXT, pngDimensions } from '../../src/browser/toolset.js';

type Content = Exclude<BetaToolResultBlockParam['content'], string | undefined>;
const blocks = (r: BetaToolResultBlockParam): Content => r.content as Content;
const textOf = (r: BetaToolResultBlockParam): string =>
  blocks(r)
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('\n');
const refIn = (text: string, re: RegExp): string => {
  const line = text.split('\n').find((l) => re.test(l));
  const ref = /\[(ref_\d+)\]/.exec(line ?? '')?.[1];
  assert.ok(ref, `no line matching ${re} in:\n${text.slice(0, 4000)}`);
  return ref;
};
const ok = (r: BetaToolResultBlockParam, what: string): BetaToolResultBlockParam => {
  assert.equal(r.is_error, undefined, `${what} failed: ${textOf(r)}`);
  assert.equal(r.toolset_name, 'browser');
  return r;
};

function executorCaller(ex: BrowserToolsetExecutor) {
  let n = 0;
  return (name: string, input: unknown = {}) => ex.run({ id: `toolu_${++n}`, name, input });
}

/** Poll like a model would: re-run a read (with a short `wait` between) until `pred` holds. */
async function until(
  call: ReturnType<typeof executorCaller>,
  read: () => Promise<BetaToolResultBlockParam>,
  pred: (text: string) => boolean,
  tries = 30,
): Promise<string> {
  let last = '';
  for (let i = 0; i < tries; i++) {
    last = textOf(await read());
    if (pred(last)) return last;
    ok(await call('wait', { duration: 0.5 }), 'wait');
  }
  assert.fail(`condition not met; last read:\n${last.slice(0, 3000)}`);
}

describe('browser toolset executor on the real client (local server)', { timeout: 150_000 }, () => {
  let env: LocalSiteEnv;
  before(async () => {
    env = await startLocalSiteEnv();
  });
  after(async () => {
    await env?.close();
  });

  it('logs in, reads, hovers, captures and manages tabs purely through member calls', async () => {
    const site = await env.open();
    const ex = new BrowserToolsetExecutor({ site });
    const call = executorCaller(ex);
    const name = `Tsx${Math.floor(Math.random() * 90000) + 10000}`;

    // read_page (interactive) shows the "Choose name" button with a ref; click it by ref
    const inter = textOf(ok(await call('read_page', { filter: 'interactive' }), 'read_page'));
    assert.match(inter, /^button "Choose name" \[ref_\d+\]$/m);
    assert.match(inter, /^button "Battle! Find a random opponent" \[ref_\d+\]$/m);
    const choose = refIn(inter, /^button "Choose name"/);
    assert.equal(textOf(ok(await call('left_click', { target: { type: 'ref', ref: choose } }), 'left_click')), `Clicked element ${choose} (button "Choose name").`);

    // the name popup's textbox has focus: type into it and press Return (xdotool name)
    const popup = await until(call, () => call('read_page', { filter: 'interactive' }), (t) => /textbox "Username:.*focused/.test(t));
    assert.match(popup, /^button "Cancel" \[ref_\d+\]$/m);
    assert.match(textOf(ok(await call('type', { text: name }), 'type')), new RegExp(`^Typed ${name.length} characters into textbox "Username:`));
    assert.equal(textOf(ok(await call('key', { text: 'Return' }), 'key')), 'Pressed Return.');

    // get_page_text shows the new name (in the top bar and the lobby)
    const pageText = await until(call, () => call('get_page_text'), (t) => t.includes(name) && !/Choose name/.test(t));
    assert.match(pageText, /Battle!\nFind a random opponent/);

    // find("Battle") returns the Battle! button first
    const found = textOf(ok(await call('find', { query: 'Battle' }), 'find'));
    assert.match(found.split('\n')[0]!, /^button "Battle! Find a random opponent" \[ref_\d+\]$/);
    assert.ok(found.split('\n').length <= 21);

    // hover: the Options gear has a title tooltip
    const gear = refIn(textOf(ok(await call('find', { query: 'Options button' }), 'find options')), /^button "Options"/);
    assert.match(textOf(ok(await call('hover', { target: { type: 'ref', ref: gear } }), 'hover')), /^Hovered element ref_\d+ \(button "Options"\)\.\nTitle tooltip: Options$/);

    // open the Options popup by clicking, read it as a dialog, close it with Escape
    ok(await call('left_click', { target: { type: 'ref', ref: gear } }), 'click options');
    const dialog = await until(call, () => call('read_page', {}), (t) => /^dialog \[ref_\d+\]$/m.test(t));
    assert.match(dialog, /checkbox "Disable animations" \[ref_\d+\] checked/);
    ok(await call('key', { text: 'Escape' }), 'Escape');
    await until(call, () => call('read_page', {}), (t) => !/^dialog /m.test(t));

    // screenshot: one 1280x800 PNG; zoom: one upscaled PNG of the region
    const shot = blocks(ok(await call('screenshot'), 'screenshot'));
    assert.equal(shot.length, 1);
    const img = shot[0] as { type: string; source: { media_type: string; data: string } };
    assert.equal(img.type, 'image');
    assert.equal(img.source.media_type, 'image/png');
    assert.deepEqual(pngDimensions(img.source.data), { width: 1280, height: 800 });
    const zoom = blocks(ok(await call('zoom', { region: [0, 0, 640, 400] }), 'zoom'));
    assert.equal(zoom.length, 1);
    assert.equal(zoom[0]!.type, 'image');
    assert.deepEqual(pngDimensions((zoom[0] as { source: { data: string } }).source.data), { width: 1600, height: 1000 });

    // tab management: each result is exactly one browser_state block
    const state = await ex.browserState();
    assert.equal(state.tabs.length, 1);
    assert.equal(state.tabs[0]!.tab_id, 'tab-1');
    assert.equal(state.tabs[0]!.active, true);
    const one = (r: BetaToolResultBlockParam, what: string) => {
      const b = blocks(ok(r, what));
      assert.equal(b.length, 1, `${what}: ${JSON.stringify(b)}`);
      assert.equal(b[0]!.type, 'browser_state', what);
      const st = b[0] as { tabs: Array<{ tab_id: string; title: string; url: string; active?: boolean }>; state_changes?: unknown[] };
      assert.equal(st.tabs.filter((t) => t.active).length, 1, `${what}: exactly one active tab`);
      return st;
    };
    const created = one(await call('new_tab'), 'new_tab');
    assert.deepEqual(created.state_changes, [{ type: 'tab_opened', tab_id: 'tab-2' }]);
    assert.deepEqual(created.tabs.find((t) => t.active), { tab_id: 'tab-2', title: '', url: 'about:blank', active: true });
    assert.equal(created.tabs[0]!.url.startsWith('https://play.pokemonshowdown.com/'), true);
    const listed = one(await call('list_tabs'), 'list_tabs');
    assert.deepEqual(listed.tabs.map((t) => t.tab_id), ['tab-1', 'tab-2']);
    assert.equal(one(await call('switch_tab', { tab_id: 'tab-1' }), 'switch_tab').tabs.find((t) => t.active)!.tab_id, 'tab-1');
    const closed = one(await call('close_tab', { tab_id: 'tab-2' }), 'close_tab');
    assert.deepEqual(closed.tabs.map((t) => [t.tab_id, !!t.active]), [['tab-1', true]]);

    // a stale ref and a disallowed navigation are proper error results
    const stale = await call('left_click', { target: { type: 'ref', ref: 'ref_99999' } });
    assert.equal(stale.is_error, true);
    assert.equal(stale.toolset_name, 'browser');
    assert.deepEqual(stale.content, [{ type: 'text', text: 'Error: ref_99999 is stale or not found on the current page. Re-read the page to get fresh references.' }]);
    const nav = await call('navigate', { url: 'https://example.com/' });
    assert.equal(nav.is_error, true);
    assert.match(textOf(nav), /^Error: Navigation to https:\/\/example\.com\/ refused: this browser may only visit .*pokemonshowdown\.com/);
    assert.equal(textOf(await call('navigate', { url: 'file:///etc/passwd' })), 'Error: Navigation refused. Only http and https URLs are allowed.');

    // a batch whose middle call fails: earlier results stand, later calls are not executed
    const batch = await ex.runBatch([
      { id: 'b1', name: 'find', input: { query: 'Battle' } },
      { id: 'b2', name: 'left_click', input: { target: { type: 'ref', ref: 'ref_99998' } } },
      { id: 'b3', name: 'left_click', input: { target: { type: 'ref', ref: choose } } },
    ]);
    assert.deepEqual(batch.map((r) => [r.tool_use_id, !!r.is_error]), [['b1', false], ['b2', true], ['b3', true]]);
    assert.match(textOf(batch[0]!), /button "Battle! Find a random opponent"/);
    assert.match(textOf(batch[1]!), /^Error: ref_99998 is stale/);
    assert.deepEqual(batch[2]!.content, [{ type: 'text', text: HALT_TEXT }]);
    for (const r of batch) assert.equal(r.toolset_name, 'browser');
    await ex.dispose();
  });

  it('reads a battle and shows Showdown tooltips on hover', async (t) => {
    // test/helpers/battle-pair.ts (two local players + a challenge) is optional for this file
    const spec = '../helpers/battle-pair.js';
    const helper = (await import(spec).catch(() => null)) as { startBattlePair?: (e: LocalSiteEnv) => Promise<{ a: ShowdownSite }> } | null;
    if (!helper?.startBattlePair) {
      t.skip('test/helpers/battle-pair.ts is not available');
      return;
    }
    const pair = await helper.startBattlePair(env);
    const ex = new BrowserToolsetExecutor({ site: pair.a });
    const call = executorCaller(ex);

    // the battle controls appear with move buttons that have tooltips
    const controls = await until(call, () => call('read_page', { filter: 'interactive' }), (t) => /^button "[^"]+ \d+\/\d+" \[ref_\d+\] has-tooltip$/m.test(t));
    const move = refIn(controls, /^button "[^"]+ \d+\/\d+" \[ref_\d+\] has-tooltip$/);
    const moveHover = textOf(ok(await call('hover', { target: { type: 'ref', ref: move } }), 'hover move'));
    assert.match(moveHover, /\nTooltip shown:\n/);
    assert.match(moveHover, /Accuracy|Base power/);

    // the opponent's active Pokémon: hovering its sprite area shows HP / ability info
    const page = textOf(ok(await call('read_page', {}), 'read_page battle'));
    assert.match(page, /group "Your active Pokémon" \[ref_\d+\]/);
    assert.match(page, /group "Opponent's active Pokémon" \[ref_\d+\]/);
    assert.match(page, /log "Battle Log" \[ref_\d+\]/);
    const foe = refIn(page, /img "Opponent's active Pokémon" \[ref_\d+\] has-tooltip/);
    const foeHover = textOf(ok(await call('hover', { target: { type: 'ref', ref: foe } }), 'hover foe'));
    assert.match(foeHover, /\nTooltip shown:\n/);
    assert.match(foeHover, /HP: \d/);

    // choose that move by clicking it, as a human would; the client acknowledges the choice
    const moveName = /button "([^"]+?) \S+ \d+\/\d+"/.exec(controls.split('\n').find((l) => l.includes(`[${move}]`))!)?.[1];
    ok(await call('left_click', { target: { type: 'ref', ref: move } }), 'click move');
    await until(call, () => call('get_page_text'), (t) => /will use|Waiting for opponent/.test(t) && (!moveName || t.includes(moveName)));
    await ex.dispose();
  });
});
