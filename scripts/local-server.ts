/** Start a local Pokémon Showdown server for development: `npm run local-server -- [port]` (same as `shoggoth local-server [port]`). */
import { startLocalServer } from '../src/dev/local-server.js';

const port = Number(process.argv[2] ?? 8000);
const server = await startLocalServer({ port, log: (l) => process.stderr.write(l + '\n') });
process.stderr.write(`Local Showdown server ready: ${server.url}\n`);
process.stderr.write(`Use it with: npm run shoggoth -- play --server-port ${server.port} … (or selfplay --port ${server.port})\n`);
const shutdown = () => void server.stop().then(() => process.exit(0));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, shutdown);
