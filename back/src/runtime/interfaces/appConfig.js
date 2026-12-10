/**
 * Published contract: where the app keeps its local configuration.
 *
 * `getAppConfigPath()` is the single source of truth for the config directory
 * (`~/.yaet`; `~/.yaet-debug` in development; `$YAET_HOME/.yaet` under e2e).
 * Plugins may only depend on `back/src/runtime/interfaces/**`, so the path
 * helper is published here for plugins that persist per-machine state (the
 * RDP backend's certificate pins) instead of importing runtime/services
 * directly (2027 layering rule).
 *
 * Pure re-export — no behaviour lives here.
 */
const { getAppConfigPath } = require('../services/envConfig');

module.exports = { getAppConfigPath };
