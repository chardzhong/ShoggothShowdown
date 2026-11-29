import type { Logger } from '../types.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/**
 * Logger that writes to **stderr** only. stdout must stay clean because the MCP
 * server speaks JSON-RPC over stdout.
 */
export function createLogger(level: LogLevel = (process.env.SHOGGOTH_LOG as LogLevel) || 'info', prefix = ''): Logger {
  const min = ORDER[level] ?? ORDER.info;
  const write = (lvl: LogLevel, args: unknown[]) => {
    if (ORDER[lvl] < min) return;
    const ts = new Date().toISOString().slice(11, 23);
    const parts = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack ?? a.message : safeJson(a)));
    process.stderr.write(`${ts} ${lvl.toUpperCase().padEnd(5)} ${prefix ? `[${prefix}] ` : ''}${parts.join(' ')}\n`);
  };
  return {
    debug: (...a) => write('debug', a),
    info: (...a) => write('info', a),
    warn: (...a) => write('warn', a),
    error: (...a) => write('error', a),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
