/**
 * #339: host-survival floor for the headless entries (MCP / ACP).
 *
 * A plugin runtime failure must become a tool error, never a dead server. The
 * session/event paths are hardened at their source, but a fire-and-forget
 * promise from plugin infrastructure can still reject with nobody awaiting
 * it; Node terminates the process on that by default, which killed the stdio
 * MCP host (exit 1) in the incident behind #339. The two headless entries call
 * this once at startup; a rejection is logged and the server keeps serving.
 *
 * Kept as a small module (not inline in the entries) so the behaviour is
 * testable: `hostGuards.spec.js` spawns a real node process, installs the
 * guards, rejects and asserts the process is still alive.
 */

/**
 * @param {{error: Function}} [log] - logger; only `error` is used.
 * @returns {Function} uninstall (primarily for tests)
 */
function installHostSurvivalGuards(log) {
  const write = (message) => {
    if (log && typeof log.error === 'function') log.error(message);
    else process.stderr.write(`${message}\n`);
  };
  const onRejection = (reason) => {
    write(`unhandledRejection (kept serving): ${(reason && reason.message) || reason}`);
  };
  const onException = (err) => {
    write(`uncaughtException (kept serving): ${(err && err.message) || err}`);
  };
  // Both entries call this; installing twice would log every event twice.
  if (!process.__yaetHostGuards) {
    process.__yaetHostGuards = { onRejection, onException };
    process.on('unhandledRejection', onRejection);
    process.on('uncaughtException', onException);
  }
  return () => {
    if (!process.__yaetHostGuards) return;
    process.removeListener('unhandledRejection', process.__yaetHostGuards.onRejection);
    process.removeListener('uncaughtException', process.__yaetHostGuards.onException);
    process.__yaetHostGuards = null;
  };
}

module.exports = { installHostSurvivalGuards };
