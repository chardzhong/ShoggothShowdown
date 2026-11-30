/**
 * ShowdownSite – a real browser tab on the Pokémon Showdown web client.
 *
 * Everything the LLM does goes through this page: it reads the DOM/tooltips/
 * screenshots and clicks, types, hovers and presses keys like a human.
 */
import { chromium, type Browser, type BrowserContext, type LaunchOptions, type Page } from 'playwright';
import { BLOCKED_REQUEST_PATTERN, POPUP, SITE, proxyFromEnv, roomUrl } from '../config.js';
import type { Logger, ServerOverride, SiteOptions } from '../types.js';
import { createLogger } from '../util/logger.js';

export interface ResolvedSiteOptions {
  clientUrl: string;
  serverOverride?: ServerOverride;
  headless: boolean;
  proxy: string | null;
  slowMo: number;
  viewport: { width: number; height: number };
  blockAds: boolean;
  disableAnimations: boolean;
  executablePath?: string;
  connectTimeoutMs: number;
}

export function resolveSiteOptions(opts: SiteOptions = {}): ResolvedSiteOptions {
  return {
    clientUrl: opts.clientUrl ?? SITE.client,
    serverOverride: opts.serverOverride,
    headless: opts.headless ?? true,
    proxy: opts.proxy === undefined ? (proxyFromEnv() ?? null) : opts.proxy,
    slowMo: opts.slowMo ?? 0,
    viewport: opts.viewport ?? { width: 1280, height: 800 },
    blockAds: opts.blockAds ?? true,
    disableAnimations: opts.disableAnimations ?? true,
    executablePath: opts.executablePath ?? process.env.SHOGGOTH_CHROMIUM ?? undefined,
    connectTimeoutMs: opts.connectTimeoutMs ?? 45_000,
  };
}

/**
 * Launch Chromium with the right proxy settings for this environment. `signals` passes Playwright's
 * signal options through: programs that stop gracefully on Ctrl-C themselves (the CLI) pass
 * `{ handleSIGINT: false }`, because Playwright's default handler closes every browser and calls
 * process.exit(130) on the first Ctrl-C.
 */
export async function launchBrowser(
  opts: SiteOptions = {},
  signals: Pick<LaunchOptions, 'handleSIGINT' | 'handleSIGTERM' | 'handleSIGHUP'> = {},
): Promise<Browser> {
  const o = resolveSiteOptions(opts);
  try {
    return await chromium.launch({
      headless: o.headless,
      slowMo: o.slowMo || undefined,
      executablePath: o.executablePath,
      proxy: o.proxy ? { server: o.proxy, bypass: 'localhost,127.0.0.1,::1' } : undefined,
      ...signals,
    });
  } catch (err) {
    const clear = noDisplayLaunchMessage(err instanceof Error ? err.message : String(err), o.headless);
    if (clear) throw new Error(clear, { cause: err });
    throw err;
  }
}

/** What a headed launch without a display fails with, instead of Playwright's ~30-line dump. */
export const NO_DISPLAY_MESSAGE = '--headed needs a display (no $DISPLAY / X server found): leave out --headed or run under xvfb-run.';

/**
 * The one-line message for a browser launch that failed because a headed browser found no display
 * (Playwright's "launched a headed browser without having a XServer running", Chromium's "Missing X
 * server or $DISPLAY"), else undefined. Decided from the error message alone: checking $DISPLAY
 * first would refuse setups that work (Wayland, macOS).
 */
export function noDisplayLaunchMessage(launchError: string, headless: boolean): string | undefined {
  if (headless) return undefined;
  return /XServer|X server|\$DISPLAY|cannot open display/i.test(launchError) ? NO_DISPLAY_MESSAGE : undefined;
}

/** The config.js addition that points the real client at another game server. */
export function serverOverrideScript(o: ServerOverride): string {
  const server = {
    id: o.id ?? 'shoggothlocal',
    host: o.host,
    port: o.port,
    httpport: o.port,
    altport: o.port,
    https: !!o.https,
    registered: false,
  };
  return `\n;Config.server = ${JSON.stringify(server)};\n`;
}

/**
 * Functions passed to page.evaluate() run in the browser. When this code is run
 * through tsx/esbuild with keepNames, nested functions get wrapped in a `__name()`
 * helper that does not exist in the page; define a no-op version there.
 */
export const EVAL_SHIM = 'globalThis.__name = globalThis.__name || function (fn) { return fn; };';

export async function installEvalShim(target: BrowserContext | Page): Promise<void> {
  await target.addInitScript(EVAL_SHIM);
  if ('evaluate' in target) await target.evaluate(EVAL_SHIM).catch(() => {});
}

/** Remove the official client's telemetry suffix from a `/choose …|<rqid>.<hex>` message (local servers only). */
export function stripChoiceToken(msg: string): string {
  return msg.replace(/^([^|\n]*\|\/choose [^\n]*\|\d+)\.[0-9a-f]+$/, '$1');
}

/**
 * Would this client→server message make a (local) server upload a replay? `/savereplay` and its
 * alias `/uploadreplay` (with "/" or "!"), on any line of a multi-line message (the client sends
 * those as one frame and the server runs every line), also wrapped in `/msgroom <room>, …`
 * (or anywhere after a comma/space, e.g. inside `/pm user, …`). Conservative on purpose: a
 * chat line merely quoting "/savereplay" counts too.
 */
export function isReplayUpload(msg: string): boolean {
  const bar = msg.indexOf('|');
  if (bar < 0) return false;
  return msg
    .slice(bar + 1)
    .split('\n')
    .some((line) => /(?:^|[\s,|])[/!](?:savereplay|uploadreplay)\b/i.test(line));
}

const LOCAL_REPLAY_REFUSAL = '|popup|Replays cannot be uploaded from a local test server.';

/** How long waitConnected also waits for the client to finish loading the account ("Loading..." in the top bar). */
const USER_LOADED_TIMEOUT_MS = 10_000;

/** Hosts the local-server compatibility shim may ever apply to (never the official server). */
export function isLocalHost(h: string): boolean {
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

export class ShowdownSite {
  readonly logger: Logger;
  /** Recent console output of the client (it logs protocol traffic as `<<`/`>>`). */
  readonly consoleLines: string[] = [];
  private closed = false;
  private crashedFlag = false;

  private constructor(
    readonly browser: Browser,
    readonly context: BrowserContext,
    readonly page: Page,
    readonly options: ResolvedSiteOptions,
    private readonly ownsBrowser: boolean,
    logger: Logger,
  ) {
    this.logger = logger;
  }

  /**
   * Open the web client in a new browser (or a new context of `browser`, e.g. to run
   * two accounts side by side), wait until it is connected to the game server.
   */
  static async open(opts: SiteOptions = {}, browser?: Browser): Promise<ShowdownSite> {
    const o = resolveSiteOptions(opts);
    const logger = opts.logger ?? createLogger(undefined, 'site');
    const ownsBrowser = !browser;
    const b = browser ?? (await launchBrowser(opts));
    const context = await b.newContext({ viewport: o.viewport });
    const page = await context.newPage();
    const site = new ShowdownSite(b, context, page, o, ownsBrowser, logger);
    try {
      await site.install();
      await site.goto();
      await site.waitConnected(o.connectTimeoutMs);
      if (o.disableAnimations) await site.setAnimations(false);
    } catch (err) {
      await site.close().catch(() => {});
      throw err;
    }
    return site;
  }

  get clientUrl(): string {
    return this.options.clientUrl;
  }

  /**
   * The tab's renderer crashed ("Aw, Snap", e.g. out of memory). The page, its context and the browser
   * still look open, but every evaluate and goto fails until the site is opened again.
   */
  get crashed(): boolean {
    return this.crashedFlag;
  }

  /** URL a human can open to watch a room (only meaningful on the official server). */
  roomUrl(roomId: string): string {
    return roomUrl(this.options.clientUrl, roomId);
  }

  private async install(): Promise<void> {
    const { page, options } = this;
    await installEvalShim(this.context);
    page.on('console', (msg) => {
      this.consoleLines.push(msg.text().slice(0, 2000));
      if (this.consoleLines.length > 500) this.consoleLines.splice(0, this.consoleLines.length - 500);
    });
    page.on('pageerror', (err) => this.logger.debug('page error:', err.message));
    page.on('crash', () => {
      this.crashedFlag = true;
      this.logger.warn('the Pokémon Showdown tab crashed');
    });
    if (options.blockAds) {
      await page.route(BLOCKED_REQUEST_PATTERN, (route) => route.abort());
    }
    if (options.serverOverride) {
      const override = serverOverrideScript(options.serverOverride);
      await page.route(/\/config\/config\.js(\?|$)/, async (route) => {
        // a throwing route handler is an unhandled rejection that kills the process: fail the request instead
        try {
          const resp = await route.fetch();
          await route.fulfill({ response: resp, body: (await resp.text()) + override });
        } catch (err) {
          this.logger.warn(`could not load the client's config.js (${String((err as Error)?.message ?? err).split('\n')[0]})`);
          await route.abort().catch(() => {});
        }
      });
      await this.installLocalServerCompat(options.serverOverride);
    }
  }

  /**
   * Optional hook (tests) to inspect/alter what the page sends to a *local override server*.
   * Return a string to forward (possibly modified), `{ reply }` to answer the page locally
   * instead of forwarding, or null to drop the message (a lost message). Never used for the
   * official server (the route only exists for localhost override servers).
   */
  localWireFilter?: (msg: string) => string | { reply: string } | null;

  /**
   * LOCAL-SERVER COMPATIBILITY (only when `serverOverride` points at a local server).
   *
   * 1. play.pokemonshowdown.com's client appends an interaction-telemetry token to every
   *    `/choose …|<rqid>` (`|<rqid>.<hex>`). The open-source server compares the rqid
   *    literally and rejects every choice, so we strip the token on the wire to the LOCAL
   *    server. Nothing is changed for the official server, and the page is not modified.
   * 2. `/savereplay` (`/uploadreplay`, in multi-line messages, via `/msgroom`) on a local server
   *    makes that server POST the battle log to the official login server; we answer it locally
   *    instead – always, even when a test installs `localWireFilter` (which may only choose the
   *    local reply).
   */
  private async installLocalServerCompat(o: ServerOverride): Promise<void> {
    const port = String(o.port);
    if (!isLocalHost(o.host)) return;
    await this.context.routeWebSocket(
      (url) => isLocalHost(url.hostname) && url.port === port,
      (ws) => {
        const server = ws.connectToServer();
        ws.onMessage((msg) => {
          if (typeof msg !== 'string') return server.send(msg);
          if (isReplayUpload(msg)) {
            const r = this.localWireFilter?.(msg);
            ws.send(r && typeof r === 'object' ? r.reply : LOCAL_REPLAY_REFUSAL);
            return;
          }
          const out = this.localWireFilter ? this.localWireFilter(msg) : stripChoiceToken(msg);
          if (typeof out === 'string') server.send(out);
          else if (out) ws.send(out.reply);
        });
      },
    );
  }

  /** (Re)load the client. */
  async goto(): Promise<void> {
    await this.page.goto(this.options.clientUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  }

  /** Wait until the client has a live connection to the game server (named "Guest…" or logged in). */
  async waitConnected(timeoutMs = this.options.connectTimeoutMs): Promise<void> {
    await this.page.waitForFunction(
      () => {
        const app = (window as unknown as { app?: { user?: { get(k: string): unknown } } }).app;
        const name = app?.user?.get('name');
        return typeof name === 'string' && name.length > 0;
      },
      null,
      { timeout: timeoutMs, polling: 250 },
    );
    // Until the client's session check (its "upkeep" request to the login server) answers, the
    // top bar shows a disabled "Loading..." button instead of "Choose name" / your name. Give it
    // a moment so the first look at the page is usable; a slow or failed check is not fatal.
    await this.page
      .waitForFunction(() => (window as unknown as { app?: { user?: { loaded?: boolean } } }).app?.user?.loaded === true, null, {
        timeout: Math.min(timeoutMs, USER_LOADED_TIMEOUT_MS),
        polling: 100,
      })
      .catch(() => this.logger.debug('the client still shows "Loading..." in the top bar (its session check has not answered)'));
  }

  /**
   * Whether the client currently reports a live connection. (After a lost connection the
   * classic client keeps the name but sets `app.isDisconnected`; it never reconnects by itself.)
   */
  async isConnected(): Promise<boolean> {
    return this.page
      .evaluate(() => {
        const app = (window as unknown as { app?: { socket?: { readyState?: number } | null; user?: { get(k: string): unknown }; isDisconnected?: boolean } }).app;
        const name = app?.user?.get('name');
        const rs = app?.socket?.readyState;
        return typeof name === 'string' && name.length > 0 && !app?.isDisconnected && (rs === undefined || rs === 1);
      })
      .catch(() => false);
  }

  /** Current username as shown by the client, and whether it is a chosen (non-guest) name. */
  async currentUser(): Promise<{ name: string; named: boolean }> {
    return this.page.evaluate(() => {
      const app = (window as unknown as { app?: { user?: { get(k: string): unknown } } }).app;
      return { name: String(app?.user?.get('name') ?? ''), named: !!app?.user?.get('named') };
    });
  }

  /**
   * Turn battle animations on/off the way a human does: open Options (gear icon),
   * toggle "Disable animations", close the popup.
   */
  async setAnimations(enabled: boolean): Promise<void> {
    const { page } = this;
    const gear = page.locator('button[name=openOptions]').first();
    if (!(await gear.count())) {
      this.logger.warn('Options button not found; cannot change animation setting');
      return;
    }
    await gear.click();
    const box = page.locator(`${POPUP} input[name=noanim]`).first();
    try {
      await box.waitFor({ state: 'visible', timeout: 5000 });
      const checked = await box.isChecked();
      if (checked === enabled) await box.click();
    } catch (err) {
      this.logger.warn('Could not toggle "Disable animations":', String(err));
    } finally {
      await page.keyboard.press('Escape').catch(() => {});
      await page.locator(POPUP).first().waitFor({ state: 'detached', timeout: 2000 }).catch(async () => {
        await page.locator(`${POPUP} button[name=close]`).first().click({ timeout: 1000 }).catch(() => {});
      });
    }
  }

  async screenshot(opts: { fullPage?: boolean; selector?: string } = {}): Promise<Buffer> {
    if (opts.selector) return this.page.locator(opts.selector).first().screenshot();
    return this.page.screenshot({ fullPage: !!opts.fullPage });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.context.close().catch(() => {});
    if (this.ownsBrowser) await this.browser.close().catch(() => {});
  }
}
