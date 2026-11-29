/**
 * Spawns a local Pokémon Showdown server for development and tests, configured for bots:
 * no login server (`noguestsecurity`), no throttles, bound to 127.0.0.1.
 *
 * The server comes from the `pokemon-showdown` package (a devDependency of this project). It is
 * resolved at runtime so that the rest of ShoggothShowdown works without it; set
 * SHOGGOTH_PS_DIR to use another checkout of the server.
 *
 * Battles on a local server never touch the official Showdown server, which is why tests, the
 * `selfplay` demo and `--local` runs use it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const require = createRequire(import.meta.url);

export interface LocalServer {
  port: number;
  /** WebSocket URL of the game server. */
  url: string;
  process: ChildProcess;
  stop(): Promise<void>;
}

export interface LocalServerOptions {
  /** Port to listen on (default: a free port). */
  port?: number;
  /** Receives the server's output lines. */
  log?: (line: string) => void;
  /** Max ms to wait for the server to listen (default 60 s). */
  timeoutMs?: number;
  /** Directory of the pokemon-showdown package (default: $SHOGGOTH_PS_DIR, else the installed package). */
  root?: string;
}

const MARKER = '// --- shoggoth local test overrides v2 ---';

export class LocalServerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalServerUnavailableError';
  }
}

/** Directory of the pokemon-showdown server package. Throws a helpful error when it is not installed. */
export function psRoot(): string {
  const fromEnv = process.env.SHOGGOTH_PS_DIR?.trim();
  if (fromEnv) {
    if (!existsSync(path.join(fromEnv, 'pokemon-showdown'))) {
      throw new LocalServerUnavailableError(`SHOGGOTH_PS_DIR=${fromEnv} does not look like a pokemon-showdown checkout (no "pokemon-showdown" launcher in it).`);
    }
    return fromEnv;
  }
  try {
    return path.dirname(require.resolve('pokemon-showdown/package.json'));
  } catch {
    throw new LocalServerUnavailableError(
      'A local Showdown server needs the "pokemon-showdown" package, which is not installed. ' +
        'It is a devDependency of ShoggothShowdown: run `npm install` in the project (without --omit=dev), ' +
        'or `npm install pokemon-showdown`, or point SHOGGOTH_PS_DIR at a pokemon-showdown checkout.',
    );
  }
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

/** Whether something already accepts TCP connections on 127.0.0.1:port. */
export async function portInUse(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    const done = (v: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(1500, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export async function startLocalServer(opts: LocalServerOptions = {}): Promise<LocalServer> {
  const root = opts.root ?? psRoot();
  ensureLocalConfig(root);
  const port = opts.port ?? (await freePort());
  if (opts.port !== undefined && (await portInUse(port))) {
    throw new LocalServerUnavailableError(`Port ${port} is already in use (is a server already running there?).`);
  }
  const child = spawn(process.execPath, ['--max-old-space-size=1536', 'pokemon-showdown', 'start', '--skip-build', String(port)], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PSNOSSL: '1' },
  });
  // never leave a server running if this process dies
  const killOnExit = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  process.once('exit', killOnExit);
  const timeoutMs = opts.timeoutMs ?? 60_000;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`local Showdown server did not start within ${timeoutMs}ms`)), timeoutMs);
      child.stdout?.on('data', (buf: Buffer) => {
        const text = buf.toString();
        for (const line of text.split('\n')) if (line.trim()) opts.log?.(line);
        if (text.includes('now listening on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr?.on('data', (b: Buffer) => opts.log?.(b.toString()));
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`local Showdown server exited early with code ${code}`));
      });
    });
  } catch (err) {
    killOnExit();
    process.removeListener('exit', killOnExit);
    throw err;
  }
  child.removeAllListeners('exit');
  child.removeAllListeners('error');
  child.on('error', () => {});
  // "now listening" can be printed a moment before the port accepts connections
  const ready = Date.now() + 10_000;
  while (!(await portInUse(port)) && Date.now() < ready) await new Promise((r) => setTimeout(r, 100));
  return {
    port,
    url: `ws://127.0.0.1:${port}/showdown/websocket`,
    process: child,
    stop: () =>
      new Promise<void>((resolve) => {
        process.removeListener('exit', killOnExit);
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 3000).unref();
      }),
  };
}
