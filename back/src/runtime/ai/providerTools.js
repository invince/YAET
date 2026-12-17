/**
 * Per-provider AI tool whitelist (roadmap D2).
 *
 * `settings.ai.providers[].enabledTools` is either null/undefined (no
 * restriction) or the list of tool names that provider may call. The
 * enforcement point is the main-process tool dispatch, not the renderer: a
 * compromised renderer must not be able to widen its own tool set.
 */

function allowedToolNames(aiSettings, providerId) {
  if (!aiSettings || !Array.isArray(aiSettings.providers)) return null;
  const id = providerId || aiSettings.activeProviderId;
  const provider = aiSettings.providers.find((p) => p && p.id === id);
  if (!provider || !Array.isArray(provider.enabledTools)) return null;
  return new Set(provider.enabledTools.map(String));
}

/** `allowed` null means no restriction; otherwise keep only named tools. */
function filterToolDefinitions(toolDefs, allowed) {
  if (!allowed) return toolDefs;
  return (toolDefs || []).filter((def) => def && allowed.has(def.name));
}

module.exports = { allowedToolNames, filterToolDefinitions };
