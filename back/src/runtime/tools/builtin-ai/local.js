/**
 * Built-in AI local_execute.
 *
 * There is exactly one local execution path: `runtime/tools/shared/local.js`
 * (a thin schema over `runtime/ops/exec.execLocal`). This module only adds the
 * AI-specific context: when the user has an active terminal tab, the command
 * runs in that tab's shell cwd so `pwd`/relative paths answer for the directory
 * they are actually looking at.
 */
const { createLocalTools } = require('../shared/local');

const [sharedLocalExecute] = createLocalTools();

function activeTabCwd(runtime, sessionContext) {
  if (!sessionContext?.activeTabId || !runtime?.sessionRegistry) return undefined;
  try {
    const entry = runtime.sessionRegistry.get(sessionContext.activeTabId);
    return entry?.session?.getShellCwd?.() || undefined;
  } catch {
    return undefined;
  }
}

function createLocalHandlers({ runtime, sessionContext = {} } = {}) {
  return {
    local_execute: async (args) => {
      const cwd = args.cwd || activeTabCwd(runtime, sessionContext);
      const result = await sharedLocalExecute.handler({ ...args, cwd });
      // The AI schema advertises a `cwd` field so the model can trust where the
      // command actually ran; execLocal does not echo it, so add it here.
      return { ...result, cwd: result?.cwd || cwd || process.cwd() };
    },
  };
}

module.exports = { createLocalHandlers };
