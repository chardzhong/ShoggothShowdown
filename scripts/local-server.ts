/** Start a local Pokémon Showdown server for development: `npm run local-server -- [port]` */
import { startLocalServer } from '../test/helpers/local-server.js';

const port = Number(process.argv[2] ?? 8000);
const server = await startLocalServer({ port, log: (l) => process.stderr.write(l + '\n') });
process.stderr.write(`Local Showdown server ready: ${server.url}\n`);
process.stderr.write(`Open http://127.0.0.1:${server.port} to watch (client assets load from play.pokemonshowdown.com).\n`);
const shutdown = () => void server.stop().then(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
