/**
 * Built-in AI tool handlers. Definitions/schemas stay in adapter/ai (the OpenAI
 * mapping); this module owns the AI-only business logic.
 */
const { createFileHandlers } = require('./files');
const { createSessionHandlers } = require('./session');
const { createProfileHandlers } = require('./profile');
const { createLocalHandlers } = require('./local');
const { createScpAliases } = require('./scp');
const { withPolicy } = require('../../policy/withPolicy');

function createBuiltinAiHandlers({ runtime, sessionContext = {}, origin, policyEnv, policyRules, policyAudit, policyApproval } = {}) {
  const getConnector = (profileId) => runtime.getConnector(profileId, {});
  const handlers = {
    ...createFileHandlers({ getConnector, sessionContext }),
    // The three scp_* names that also exist for MCP/ACP come from the shared
    // implementation (structure doc §6: one name, one schema, one handler).
    ...createScpAliases({ runtime }),
    ...createSessionHandlers({ runtime, sessionContext }),
    ...createProfileHandlers({ runtime }),
    ...createLocalHandlers({ runtime, sessionContext }),
  };

  // Covers the AI-only ftp_*/samba_* and file tools that bypass shared/.
  return withPolicy(handlers, {
    origin,
    rules: policyRules,
    env: policyEnv,
    audit: policyAudit,
    approval: policyApproval,
  });
}

module.exports = { createBuiltinAiHandlers };
