/**
 * Built-in AI session tool aliases. The implementation is the shared session_*
 * layer; the adapter only keeps the historical AI names and OpenAI schemas.
 */
const { SessionRegistry } = require('../../core/sessionRegistry');
const { createSessionAttachTools } = require('../shared/session');

const AI_TERMINAL_TYPES = new Set([
  'SSH_TERMINAL', 'TELNET_TERMINAL', 'WIN_RM_TERMINAL', 'SERIAL_TERMINAL', 'LOCAL_TERMINAL',
]);

function makeAiSessionTools(runtime, connectors, sessionContext) {
  if (!runtime.sessionRegistry) runtime.sessionRegistry = new SessionRegistry();
  return createSessionAttachTools({
    registry: runtime.sessionRegistry,
    owner: 'ai',
    chatSessionId: sessionContext?.chatSessionId,
    crossSessionAccess: !!sessionContext?.crossSessionAccess,
    createProfileSession: async (profileId) => {
      const profiles = (await runtime.listProfiles()).profiles || [];
      const type = profiles.find((p) => p.id === profileId)?.type || '';
      if (type && !AI_TERMINAL_TYPES.has(type)) {
        throw new Error(`Profile type ${type} cannot hold a persistent session. Use scp_*/ftp_*/samba_* one-shot tools or local_execute instead.`);
      }
      return connectors.resolve(profileId);
    },
  });
}

function createSessionHandlers({ runtime, connectors, sessionContext = {} } = {}) {
  if (!connectors || typeof connectors.resolve !== 'function') {
    throw new Error('createSessionHandlers requires a connectors op with resolve()');
  }
  const tools = makeAiSessionTools(runtime, connectors, sessionContext);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.handler]));

  // §6/§11.1: the historical AI names are gone — the AI now calls the same
  // session_* tools as MCP/ACP (owner/chatSessionId are injected above).
  return {
    session_attach: (args) => byName.session_attach(args || {}),
    session_send: (args) => byName.session_send({ ...(args || {}), sessionId: args?.sessionId ?? args?.id }),
    session_read: (args) => byName.session_read({ ...(args || {}), sessionId: args?.sessionId ?? args?.id }),
    session_list: () => (sessionContext.useContext ? byName.session_list({}) : []),
  };
}

module.exports = { createSessionHandlers };
