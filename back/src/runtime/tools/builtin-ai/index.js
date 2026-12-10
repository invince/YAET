/**
 * Built-in AI tool handlers. Definitions/schemas stay in adapter/ai (the OpenAI
 * mapping); this module owns the AI-only business logic.
 */
const { createConnectorOps } = require('../../ops/connectors');
const { createFileHandlers } = require('./files');
const { createSessionHandlers } = require('./session');
const { createProfileHandlers } = require('./profile');
const { createLocalHandlers } = require('./local');
const { createScpAliases } = require('./scp');

function createBuiltinAiHandlers({ runtime, sessionContext = {}, origin, policyEnv, policyRules } = {}) {
  // One call site: handlers never touch `runtime.getConnector` directly, they
  // ask the connector op. That keeps "resolve a profile" inside ops where a
  // verb/audit entry can be attached later.
  const connectors = createConnectorOps({ runtime });
  const handlers = {
    ...createFileHandlers({ connectors, sessionContext }),
    // The three scp_* names that also exist for MCP/ACP come from the shared
    // implementation (structure doc §6: one name, one schema, one handler).
    ...createScpAliases({ connectors }),
    ...createSessionHandlers({ connectors, runtime, sessionContext }),
    ...createProfileHandlers({ runtime }),
    ...createLocalHandlers({ runtime, sessionContext }),
  };

  // No policy/audit here: adapter/ai/toolDefinitions.executeTool() owns the
  // lifecycle (runTool) for the built-in Chat, exactly like the protocol
  // adapters do for MCP/ACP. These handlers are plain functions.
  void origin; void policyRules; void policyEnv;
  return handlers;
}

module.exports = { createBuiltinAiHandlers };