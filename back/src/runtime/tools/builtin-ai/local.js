/**
 * Built-in AI local_execute. Follows the user's active terminal cwd (so
 * `pwd`/relative paths answer for the directory the user is looking at) before
 * falling back to the local connector default.
 */
function createLocalHandlers({ runtime, sessionContext = {} } = {}) {
  return {
    local_execute: async (args) => {
      if (!args.profileId && sessionContext?.activeTabId && runtime?.sessionRegistry) {
        try {
          const entry = runtime.sessionRegistry.get(sessionContext.activeTabId);
          const cwd = entry?.session?.getShellCwd?.();
          if (cwd) {
            const connector = await runtime.getConnector(args.profileId, {});
            if (typeof connector.exec === 'function') return connector.exec(args.command, { cwd });
          }
        } catch { /* fall through to default exec */ }
      }
      const connector = await runtime.getConnector(args.profileId, {});
      return connector.exec(args.command);
    },
  };
}

module.exports = { createLocalHandlers };
