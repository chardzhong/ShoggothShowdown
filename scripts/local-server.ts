/**
 * `npm run local-server -- [PORT] [-v]` runs `shoggoth local-server [PORT] [-v]`: the same command
 * through the CLI's own entry code, so the output, the port check, `-v` and Ctrl-C ("Local server
 * stopped.") are the same. Importing src/cli.ts does not start the CLI by itself.
 */
import { runAsProgram } from '../src/cli.js';

runAsProgram(['local-server', ...process.argv.slice(2)]);
