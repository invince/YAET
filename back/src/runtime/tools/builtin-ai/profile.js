/**
 * Built-in AI profile_list alias. Shared agents use yaet_profiles; the AI keeps
 * its historical name until Phase 3c removes the alias.
 */
function createProfileHandlers({ runtime } = {}) {
  return {
    profile_list: (args) => runtime.listProfiles(args.keyword),
  };
}

module.exports = { createProfileHandlers };
