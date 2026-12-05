/**
 * Session ops — plain-function surface over the PTY tool implementation.
 * IPC/CLI can use these without importing runtime/tools.
 */
const { createSessionAttachTools } = require('../session/sessionAttach');

function createSessionOps(options = {}) {
  const tools = createSessionAttachTools(options);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.handler]));
  return {
    attach: (args) => byName.session_attach(args),
    send: (args) => byName.session_send(args),
    read: (args) => byName.session_read(args),
    close: (args) => byName.session_close(args),
    list: (args) => byName.session_list(args),
  };
}

/**
 * Open a LOCAL terminal session and register it, so the GUI's tab and the
 * agent-side session_* tools share one registry entry (structure doc §8: IPC
 * local terminal converges on ops/sessions).
 *
 * Transport stays in the adapter: it keeps its own id -> {process, callback,
 * resize} map for input/resize routing. Lifecycle (create/register/close)
 * lives here.
 */
async function openLocal({
  id,
  log,
  registry,
  terminalExec,
  cwd,
  config,
  owner = 'user',
  createSession = (l) => new (require('../connectors/local').LocalTerminalSession)(l),
}) {
  if (!id) throw new Error('openLocal: id is required');
  const session = createSession(log);
  await session.connect({ terminalExec, ...(config || {}), ...(cwd ? { cwd } : {}) });
  if (registry) registry.register(id, 'local', owner, session);
  return session;
}

/** Close by id through the registry — the only shutdown path. */
function closeRegistered(registry, id) {
  if (!registry || !id) return false;
  const entry = registry.get(id);
  if (!entry) return false;
  try { entry.session?.close?.(); } catch { /* already gone */ }
  registry.unregister(id);
  return true;
}

module.exports = { createSessionOps, openLocal, closeRegistered };
