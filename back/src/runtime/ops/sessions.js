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

module.exports = { createSessionOps };
