/**
 * Spawns a local Pokémon Showdown server (from the `pokemon-showdown` devDependency)
 * configured for bots: no login server (`noguestsecurity`), no throttles.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const require = createRequire(import.meta.url);

export interface LocalServer {
  port: number;
  url: string;
  process: ChildProcess;
  stop(): Promise<void>;
}

const MARKER = '// --- shoggoth local test overrides v2 ---';

export function psRoot(): string {
  return path.dirname(require.resolve('pokemon-showdown/package.json'));
}

/** Write config/config.js for local bot testing (idempotent). */
export function ensureLocalConfig(root = psRoot()): void {
  const cfgPath = path.join(root, 'config', 'config.js');
  for (const dir of ['config/chat-plugins', 'logs/chat', 'logs/modlog', 'logs/repl', 'logs/tickets']) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  if (existsSync(cfgPath) && readFileSync(cfgPath, 'utf8').includes(MARKER)) return;
  const base = readFileSync(path.join(root, 'config', 'config-example.js'), 'utf8');
  writeFileSync(
    cfgPath,
    `${base}\n${MARKER}\nexports.bindaddress = '127.0.0.1';\nexports.noguestsecurity = true;\nexports.nothrottle = true;\nexports.subprocesses = 0;\nexports.repl = false;\nexports.crashguard = true;\nexports.reportbattles = false;\nexports.reportbattlejoins = false;\nexports.noipchecks = true;\n`,
  );
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export async function startLocalServer(opts: { port?: number; log?: (line: string) => void; timeoutMs?: number } = {}): Promise<LocalServer> {
  const root = psRoot();
  ensureLocalConfig(root);
  const port = opts.port ?? (await freePort());
  const child = spawn(process.execPath, ['--max-old-space-size=1536', 'pokemon-showdown', 'start', '--skip-build', String(port)], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PSNOSSL: '1' },
  });
  const timeoutMs = opts.timeoutMs ?? 60_000;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`local Showdown server did not start within ${timeoutMs}ms`)), timeoutMs);
    const onData = (buf: Buffer) => {
      const text = buf.toString();
      for (const line of text.split('\n')) if (line.trim()) opts.log?.(line);
      if (text.includes('now listening on')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', (b: Buffer) => opts.log?.(b.toString()));
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`local Showdown server exited early with code ${code}`));
    });
  });
  child.removeAllListeners('exit');
  // never leave a server running if the test process dies
  const killOnExit = () => {
    if (child.exitCode === null) child.kill('SIGKILL');
  };
  process.once('exit', killOnExit);
  return {
    port,
    url: `ws://127.0.0.1:${port}/showdown/websocket`,
    process: child,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 3000).unref();
      }),
  };
}
