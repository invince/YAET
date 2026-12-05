/**
 * Built-in AI session tool aliases. The implementation is the shared session_*
 * layer; the adapter only keeps the historical AI names and OpenAI schemas.
 */
const { SessionRegistry } = require('../../core/sessionRegistry');
const { createSessionAttachTools } = require('../shared/session');

const AI_TERMINAL_TYPES = new Set([
  'SSH_TERMINAL', 'TELNET_TERMINAL', 'WIN_RM_TERMINAL', 'SERIAL_TERMINAL', 'LOCAL_TERMINAL',
]);

function makeAiSessionTools(runtime, sessionContext) {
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
      return runtime.getConnector(profileId, {});
    },
  });
}

function createSessionHandlers({ runtime, sessionContext = {} } = {}) {
  const tools = makeAiSessionTools(runtime, sessionContext);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.handler]));

  return {
    terminal_open: (args) => byName.session_attach(args.profileId
      ? { target: 'profile', profileId: args.profileId, rows: 24, cols: 80 }
      : { target: 'local', rows: 24, cols: 80 }),
    session_write: (args) => byName.session_send({ sessionId: args.id, input: args.input }),
    session_read: (args) => byName.session_read({ sessionId: args.id, lastN: args.lastN == null ? 50 : args.lastN }),
    session_list: () => (sessionContext.useContext ? byName.session_list({}) : []),
  };
}

module.exports = { createSessionHandlers };
