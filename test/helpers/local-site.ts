/**
 * Test helper: a local Showdown server plus real web-client tabs pointed at it.
 * Battles here never touch the public server.
 */
import type { Browser } from 'playwright';
import { ShowdownSite, launchBrowser } from '../../src/site/site.js';
import { silentLogger } from '../../src/util/logger.js';
import type { SiteOptions } from '../../src/types.js';
import { startLocalServer, type LocalServer, type LocalServerOptions } from './local-server.js';

export interface LocalSiteEnv {
  server: LocalServer;
  browser: Browser;
  open(opts?: Partial<SiteOptions>): Promise<ShowdownSite>;
  close(): Promise<void>;
}

/** `serverOptions` are passed to startLocalServer (e.g. { autoconfirm: true } so test users can PM each other). */
export async function startLocalSiteEnv(serverOptions: LocalServerOptions = {}): Promise<LocalSiteEnv> {
  const server = await startLocalServer(serverOptions);
  const browser = await launchBrowser({});
  const sites: ShowdownSite[] = [];
  return {
    server,
    browser,
    async open(opts = {}) {
      const site = await ShowdownSite.open(
        { serverOverride: { host: 'localhost', port: server.port }, logger: silentLogger, ...opts },
        browser,
      );
      sites.push(site);
      return site;
    },
    async close() {
      for (const s of sites) await s.close().catch(() => {});
      await browser.close().catch(() => {});
      await server.stop();
    },
  };
}

/** Minimal human-style login used by low-level tests (the full version lives in src/site/lobby.ts). */
export async function quickLogin(site: ShowdownSite, name: string): Promise<void> {
  const { page } = site;
  await page.click('button[name=login]');
  await page.fill('.ps-popup input[name=username]', name);
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => (window as any).app?.user?.get('name') === n, name, { timeout: 15000 });
}
