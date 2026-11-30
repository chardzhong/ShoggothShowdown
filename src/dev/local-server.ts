/**
 * Spawns a local Pokémon Showdown server for development and tests, configured for bots:
 * no login server (`noguestsecurity`, and `loginserver` points at an unroutable local URL, so the
 * server never POSTs replays or user stats to the official login server), no throttles, bound to
 * 127.0.0.1.
 *
 * The server comes from the `pokemon-showdown` package (a devDependency of this project). It is
 * resolved at runtime so that the rest of ShoggothShowdown works without it; set
 * SHOGGOTH_PS_DIR to use another checkout of the server.
 *
 * The local-test settings are applied in memory by a small preload in the server process (on top
 * of whatever config/config.js says – a developer's own file, or one an earlier ShoggothShowdown
 * version wrote, whatever its marker), so an existing config/config.js is never modified; one is
 * only created (as a copy of config-example.js) when the checkout has none. The same preload makes
 * the server exit when the process that started it goes away, even if that process is SIGKILLed.
 *
 * Battles on a local server never touch the official Showdown server, which is why tests, the
 * `selfplay` demo and `--local` runs use it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
  /**
   * Treat every user with a name as autoconfirmed, like a registered account on the official server
   * (default false). The server only lets registered or autoconfirmed users send and receive private
   * messages (and chat in battles), and a local server has no login server, so without this no test
   * user can PM another (`serve`'s passphrase needs PMs). Applied in memory by the preload.
   */
  autoconfirm?: boolean;
}

/** Every config/config.js that ShoggothShowdown wrote contains a line starting with this (all versions). */
const MARKER_PREFIX = '// --- shoggoth local test overrides';
const MARKER = `${MARKER_PREFIX} v3 ---`;

/**
 * Where a local server's login-server requests go: the discard port on the loopback interface (an
 * unroutable local URL: normally nothing listens there, so a request fails at once). The server POSTs `addreplay` (/savereplay), `updateuserstats` and other
 * actions to Config.loginserver; a local test server must never send those to the official one.
 */
export const LOCAL_LOGIN_SERVER = 'http://127.0.0.1:9/';

/**
 * The settings for local bot testing. They are applied over the server's config/config.js in memory,
 * in the server process (the file itself is not changed).
 */
export const LOCAL_CONFIG_OVERRIDES: Readonly<Record<string, string | number | boolean>> = Object.freeze({
  bindaddress: '127.0.0.1',
  loginserver: LOCAL_LOGIN_SERVER,
  noguestsecurity: true,
  nothrottle: true,
  subprocesses: 0,
  repl: false,
  crashguard: true,
  reportbattles: false,
  reportbattlejoins: false,
  noipchecks: true,
});

/** How many of the server's last output lines a start failure quotes. */
const TAIL_LINES = 20;

export class LocalServerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalServerUnavailableError';
  }
}

/** Throws unless `dir` is a built pokemon-showdown checkout (`what` names it in the message). */
function checkServerDir(dir: string, what: string): void {
  if (!existsSync(path.join(dir, 'pokemon-showdown'))) {
    throw new LocalServerUnavailableError(`${what} does not look like a pokemon-showdown checkout (no "pokemon-showdown" launcher in it).`);
  }
  // the server is started with --skip-build, which needs the compiled server
  if (!existsSync(path.join(dir, 'dist', 'server', 'index.js'))) {
    throw new LocalServerUnavailableError(`${what} has not been built (there is no dist/server/index.js): run \`npm install && node build\` in it first.`);
  }
}

/** Directory of the pokemon-showdown server package. Throws a helpful error when it is not installed. */
export function psRoot(): string {
  const fromEnv = process.env.SHOGGOTH_PS_DIR?.trim();
  if (fromEnv) {
    checkServerDir(fromEnv, `SHOGGOTH_PS_DIR=${fromEnv}`);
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

/**
 * How ensureLocalConfig found config/config.js: `created` (there was none: a copy of config-example.js
 * was written), `ours` (one ShoggothShowdown wrote earlier) or `foreign` (the checkout's own).
 */
export type LocalConfigState = 'created' | 'ours' | 'foreign';

/**
 * Make sure the server can start: the directories it writes to exist, and config/config.js exists.
 * An existing config/config.js is never modified (it may be a developer's own); a missing one is
 * created from config-example.js. The local-test settings (LOCAL_CONFIG_OVERRIDES) are not written
 * into the file: startLocalServer applies them in memory.
 */
export function ensureLocalConfig(root = psRoot()): LocalConfigState {
  const cfgPath = path.join(root, 'config', 'config.js');
  for (const dir of ['config/chat-plugins', 'logs/chat', 'logs/modlog', 'logs/repl', 'logs/tickets']) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  if (existsSync(cfgPath)) return readFileSync(cfgPath, 'utf8').includes(MARKER_PREFIX) ? 'ours' : 'foreign';
  const base = readFileSync(path.join(root, 'config', 'config-example.js'), 'utf8');
  // write-then-rename: a server starting at the same moment never reads a half-written file
  const tmp = `${cfgPath}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    `${base}\n${MARKER}\n// Created by ShoggothShowdown from config-example.js because there was no config.js. When ShoggothShowdown\n` +
      '// starts this server it applies its local-test settings (127.0.0.1 only, no login server, no throttling) in memory.\n',
  );
  renameSync(tmp, cfgPath);
  return 'created';
}

/**
 * Source of the ES module preloaded (`node --import`) into the server process:
 * 1. it exits when the parent goes away: its stdin is a pipe from the parent, which reaches EOF when
 *    the parent exits in any way (SIGKILL and the OOM killer included); a parent-pid check backs it up;
 * 2. it applies LOCAL_CONFIG_OVERRIDES to config/config.js's exports when the server loads it (also
 *    on the server's config hot reload), without touching the file.
 */
export function serverPreloadSource(overrides: Readonly<Record<string, unknown>> = LOCAL_CONFIG_OVERRIDES, opts: { autoconfirm?: boolean } = {}): string {
  // LocalServerOptions.autoconfirm: after every rename, a named user counts as autoconfirmed (server/users.js's User)
  const autoconfirm = opts.autoconfirm
    ? [
        '  const U = exp && exp.User;',
        "  if (typeof U === 'function' && U.prototype && typeof U.prototype.handleRename === 'function' && !U.prototype.__shoggothAutoconfirm) {",
        '    const handleRename = U.prototype.handleRename;',
        '    U.prototype.handleRename = function (...a) {',
        '      const r = handleRename.apply(this, a);',
        '      if (this.named && this.id) this.autoconfirmed = this.id;',
        '      return r;',
        '    };',
        '    U.prototype.__shoggothAutoconfirm = true;',
        '  }',
      ]
    : [];
  return [
    "import Module from 'node:module';",
    "import { realpathSync } from 'node:fs';",
    "import { resolve } from 'node:path';",
    'const parent = process.ppid;',
    'const bye = () => process.exit(0);',
    "process.stdin.on('data', () => {});",
    "process.stdin.once('end', bye);",
    "process.stdin.once('close', bye);",
    "process.stdin.once('error', bye);",
    'setInterval(() => { if (process.ppid !== parent) bye(); }, 1000).unref();',
    `const overrides = ${JSON.stringify(overrides)};`,
    "let target = resolve('config', 'config.js');",
    'try { target = realpathSync(target); } catch {}',
    'const load = Module._load;',
    'Module._load = function (...args) {',
    '  const exp = load.apply(this, args);',
    '  const m = Module._cache[target];',
    "  if (m && m.exports === exp && exp && typeof exp === 'object') Object.assign(exp, overrides);",
    ...autoconfirm,
    '  return exp;',
    '};',
  ].join('\n');
}

/** `node --import` argument for the server preload. */
function preloadImport(opts: { autoconfirm?: boolean } = {}): string {
  return `data:text/javascript,${encodeURIComponent(serverPreloadSource(LOCAL_CONFIG_OVERRIDES, opts))}`;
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
  if (opts.root !== undefined) checkServerDir(root, root);
  if (ensureLocalConfig(root) === 'foreign') {
    opts.log?.(`Using ${path.join(root, 'config', 'config.js')} unchanged; the local-test settings are applied on top of it in memory.`);
  }
  const port = opts.port ?? (await freePort());
  if (opts.port !== undefined && (await portInUse(port))) {
    throw new LocalServerUnavailableError(`Port ${port} is already in use (is a server already running there?).`);
  }
  const child = spawn(process.execPath, ['--max-old-space-size=1536', '--import', preloadImport({ autoconfirm: opts.autoconfirm }), 'pokemon-showdown', 'start', '--skip-build', String(port)], {
    cwd: root,
    // stdin is a pipe that we never write to: the server's preload exits when it closes (we are gone)
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PSNOSSL: '1' },
  });
  child.stdin?.on('error', () => {});
  // never leave a server running if this process exits (a SIGKILL is covered by the preload)
  const killOnExit = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  process.once('exit', killOnExit);
  // the last lines the server printed, for the error message when it does not start
  const tail: string[] = [];
  const output = (buf: Buffer): string => {
    const text = buf.toString();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      opts.log?.(line);
      tail.push(line.trimEnd());
      if (tail.length > TAIL_LINES) tail.shift();
    }
    return text;
  };
  const lastOutput = () => (tail.length ? `. Its last output:\n${tail.map((l) => `  ${l}`).join('\n')}` : ' (it printed nothing)');
  const timeoutMs = opts.timeoutMs ?? 60_000;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`local Showdown server did not start within ${timeoutMs}ms${lastOutput()}`)), timeoutMs);
      child.stdout?.on('data', (buf: Buffer) => {
        if (output(buf).includes('now listening on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr?.on('data', (buf: Buffer) => void output(buf));
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        const fail = () => reject(new Error(`local Showdown server exited early with ${signal ? `signal ${signal}` : `code ${code}`}${lastOutput()}`));
        // quote the output still in the pipes: wait for them to close (briefly)
        const late = setTimeout(fail, 500);
        child.once('close', () => {
          clearTimeout(late);
          fail();
        });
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
