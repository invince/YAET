/**
 * Built-in AI profile listing. Renamed to the shared `yaet_profiles` (§6/§11.1);
 * the implementation is the shared tool, with the profile source injected so the
 * AI does not resolve the master key itself.
 */
const { createSSHTools } = require('../shared/ssh');

function createProfileHandlers({ runtime } = {}) {
  const tools = createSSHTools(
    undefined, // getMasterKey — unused, listProfiles is injected
    () => { throw new Error('profile listing must not build a session'); },
    null,
    { listProfiles: () => runtime.listProfiles() },
  );
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.handler]));
  return {
    yaet_profiles: (args) => byName.yaet_profiles(args || {}),
  };
}

module.exports = { createProfileHandlers };
