/**
 * Test helper: the local Showdown server lives in src/dev/local-server.ts (also used by the CLI's
 * `selfplay`, `--local` and `local-server` commands); re-exported here for the tests.
 */
export {
  LocalServerUnavailableError,
  ensureLocalConfig,
  freePort,
  portInUse,
  psRoot,
  startLocalServer,
  type LocalServer,
  type LocalServerOptions,
} from '../../src/dev/local-server.js';
