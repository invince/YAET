/**
 * What an external plugin is allowed to ask the main process for.
 *
 * Two independent gates, on purpose:
 *
 *   1. the plugin's own manifest must declare the channel (`ipc.invoke/send/on`)
 *   2. the channel must not be a crown jewel, **even when declared**
 *
 * The second gate exists because a manifest is data the plugin ships: declaring
 * `masterkey.match` is a request, not a grant. Bundled plugins are app code and
 * never come through here — only `source: "external"` plugins are gated.
 */

const KINDS = Object.freeze(['invoke', 'send', 'on']);

/**
 * Channels a third-party plugin must never reach, with the reason (the reason
 * ends up in the refusal message, so a plugin author can tell why).
 */
const CROWN_JEWELS = Object.freeze([
  { pattern: /^masterkey\./, why: 'the master key lifecycle' },
  { pattern: /^crypto\./, why: 'encrypt/decrypt with the master key' },
  { pattern: /^cipher\./, why: 'ciphertext envelope maintenance' },
  { pattern: /^policy\./, why: 'the execution policy and its grants' },
  { pattern: /^security\./, why: 'security operations' },
  { pattern: /^settings?\./, why: 'the whole settings blob' },
  { pattern: /^get-api-token$/, why: 'the cloud API token' },
  { pattern: /^local-file\.(open|save-temp)$/, why: 'it launches or overwrites files on the user behalf' },
  { pattern: /^tunnels?\./, why: 'public tunnel lifecycle' },
  { pattern: /^ai\./, why: 'agent tool dispatch' },
  { pattern: /^plugins\.(readFrontend|reloadExternal|getMergedManifest)/, why: 'plugin management' },
  { pattern: /^config/, why: 'raw config access' },
]);

function crownJewelFor(channel) {
  if (typeof channel !== 'string') return null;
  return CROWN_JEWELS.find((rule) => rule.pattern.test(channel)) || null;
}

function isCrownJewel(channel) {
  return !!crownJewelFor(channel);
}

/** Channels a plugin declared for one kind. Missing declarations mean none. */
function declaredChannels(manifest, kind) {
  const ipc = manifest && manifest.ipc;
  if (!ipc || typeof ipc !== 'object') return [];
  const list = ipc[kind];
  return Array.isArray(list) ? list.filter((c) => typeof c === 'string') : [];
}

function deny(code, message) {
  return { ok: false, code, message };
}

/**
 * Decide whether `pluginId` may use `channel` in this `kind`.
 *
 * Order matters: an unknown plugin is rejected before anything else (never fall
 * back to "treat it as core"), and a crown jewel is rejected before the manifest
 * check so a declaration can never widen access.
 *
 * @param {object} input
 * @param {string} input.pluginId
 * @param {object|null} input.manifest  the plugin's own manifest.json content
 * @param {'invoke'|'send'|'on'} input.kind
 * @param {string} input.channel
 */
function checkChannel({ pluginId, manifest, kind, channel }) {
  if (typeof pluginId !== 'string' || pluginId.length === 0) {
    return deny('PLUGIN_UNKNOWN', 'No plugin id was supplied.');
  }
  if (!KINDS.includes(kind)) {
    return deny('PLUGIN_KIND_INVALID', `Unknown plugin IPC kind: ${kind}`);
  }
  if (typeof channel !== 'string' || channel.length === 0 || channel.length > 200) {
    return deny('PLUGIN_CHANNEL_INVALID', 'Plugin channel must be a non-empty string.');
  }
  if (!manifest || typeof manifest !== 'object') {
    return deny('PLUGIN_UNKNOWN', `Plugin '${pluginId}' is not installed.`);
  }
  const jewel = crownJewelFor(channel);
  if (jewel) {
    return deny(
      'PLUGIN_CHANNEL_FORBIDDEN',
      `Plugin '${pluginId}' may not use '${channel}': it controls ${jewel.why}.`,
    );
  }
  if (!declaredChannels(manifest, kind).includes(channel)) {
    return deny(
      'PLUGIN_CHANNEL_DENIED',
      `Plugin '${pluginId}' did not declare '${channel}' in manifest.ipc.${kind}.`,
    );
  }
  return { ok: true };
}

module.exports = {
  KINDS,
  CROWN_JEWELS,
  crownJewelFor,
  isCrownJewel,
  declaredChannels,
  checkChannel,
};
