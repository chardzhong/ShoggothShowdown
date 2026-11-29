/**
 * ShowdownSite – a real browser tab on the Pokémon Showdown web client.
 *
 * Everything the LLM does goes through this page: it reads the DOM/tooltips/
 * screenshots and clicks, types, hovers and presses keys like a human.
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { BLOCKED_REQUEST_PATTERN, SITE, proxyFromEnv, roomUrl } from '../config.js';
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

/** Launch Chromium with the right proxy settings for this environment. */
export async function launchBrowser(opts: SiteOptions = {}): Promise<Browser> {
  const o = resolveSiteOptions(opts);
  return chromium.launch({
    headless: o.headless,
    slowMo: o.slowMo || undefined,
    executablePath: o.executablePath,
    proxy: o.proxy ? { server: o.proxy, bypass: 'localhost,127.0.0.1,::1' } : undefined,
  });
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

export class ShowdownSite {
  readonly logger: Logger;
  /** Recent console output of the client (it logs protocol traffic as `<<`/`>>`). */
  readonly consoleLines: string[] = [];
  private closed = false;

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
    if (options.blockAds) {
      await page.route(BLOCKED_REQUEST_PATTERN, (route) => route.abort());
    }
    if (options.serverOverride) {
      const override = serverOverrideScript(options.serverOverride);
      await page.route(/\/config\/config\.js(\?|$)/, async (route) => {
        const resp = await route.fetch();
        await route.fulfill({ response: resp, body: (await resp.text()) + override });
      });
    }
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
  }

  /** Whether the client currently reports a live connection. */
  async isConnected(): Promise<boolean> {
    return this.page
      .evaluate(() => {
        const app = (window as unknown as { app?: { socket?: { readyState?: number } | null; user?: { get(k: string): unknown } } }).app;
        const name = app?.user?.get('name');
        const rs = app?.socket?.readyState;
        return typeof name === 'string' && name.length > 0 && (rs === undefined || rs === 1);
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
    const box = page.locator('.ps-popup input[name=noanim]').first();
    try {
      await box.waitFor({ state: 'visible', timeout: 5000 });
      const checked = await box.isChecked();
      if (checked === enabled) await box.click();
    } catch (err) {
      this.logger.warn('Could not toggle "Disable animations":', String(err));
    } finally {
      await page.keyboard.press('Escape').catch(() => {});
      await page.locator('.ps-popup').first().waitFor({ state: 'detached', timeout: 2000 }).catch(async () => {
        await page.locator('.ps-popup button[name=close]').first().click({ timeout: 1000 }).catch(() => {});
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
