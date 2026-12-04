/**
 * MCP host-key tools (Phase 2 / P1-9).
 *
 * The GUI approves unknown/changed SSH host keys through a renderer modal, but
 * headless MCP clients have no renderer and the connector is fail-closed. This
 * tool exposes the same two-step flow as the CLI:
 *
 *   action=list   → pinned entries (host/port/keyType/sha256/md5)
 *   action=probe  → connect once, return the key the server presented
 *   action=pin    → connect again, store ONLY when the presented fingerprint
 *                   exactly matches the fingerprint the human confirmed
 *
 * `probe`/`pin` reuse the CLI's `handshake()` so MCP and CLI can never drift.
 */
const { Logger } = require('../../../src-runtime/platform/logger');
const { resolveConfig } = require('../../../src-runtime/credentials/credentialResolver');
const { resolveMasterKey } = require('../../../src-runtime/credentials/masterKey');
const { KnownHostsService } = require('../../../src-runtime/services/knownHostsService');
const { handshake, normalizeFingerprint } = require('../../hostkey/command');

const log = new Logger('mcp-known-hosts');

async function defaultGetMasterKey() {
  return resolveMasterKey();
}

function defaultProbe(config) {
  return handshake(config);
}

function defaultGetService() {
  return new KnownHostsService(log);
}

function credentialProperties() {
  return {
    profileId: {
      type: 'string',
      description: 'YAET profile id (from yaet_profiles). Preferred stable identifier; overrides profileName and manual creds.',
    },
    profileName: {
      type: 'string',
      description: 'YAET profile name. Ignored if profileId is given.',
    },
    host: {
      type: 'string',
      description: 'SSH hostname/IP for a one-off probe/pin (ignored if profileId/profileName given)',
    },
    port: {
      type: 'number',
      description: 'SSH port (default: 22)',
      default: 22,
    },
    username: {
      type: 'string',
      description: 'SSH username for a one-off probe/pin (ignored if profileId/profileName given)',
    },
    password: {
      type: 'string',
      description: 'SSH password for a one-off probe/pin (manual only)',
    },
    privateKey: {
      type: 'string',
      description: 'SSH private key path or content for a one-off probe/pin (manual only)',
    },
  };
}

function entryView(entry) {
  return {
    host: entry.host,
    port: entry.port,
    keyType: entry.keyType,
    sha256: entry.sha256,
    md5: entry.md5,
  };
}

function presentedView(config, result) {
  const details = result.details || {};
  return {
    host: details.host || config.host,
    port: Number(details.port || config.port) || 22,
    keyType: details.keyType || null,
    sha256: details.sha256 || null,
    md5: details.md5 || null,
  };
}

function statusOf(result) {
  if (result.status === 'HOST_KEY_CHANGED') return 'CHANGED';
  if (result.status === 'HOST_KEY_UNKNOWN') return 'UNKNOWN';
  return result.status;
}

function probeHint(status) {
  if (status === 'CHANGED') {
    return 'Host key changed — verify the new SHA256 out of band before pinning. Do not pin on an untrusted channel.';
  }
  return 'Host key is not pinned. Relay the SHA256 to the human, verify it out of band, then call this tool again with action:"pin" and that exact fingerprint.';
}

function createKnownHostsTools(getMasterKey = defaultGetMasterKey, deps = {}) {
  const probe = deps.probe || defaultProbe;
  const getService = deps.getService || defaultGetService;
  const resolve = deps.resolveConfig || resolveConfig;

  return [
    {
      name: 'yaet_known_hosts',
      description: 'Inspect or pin SSH host keys for headless MCP hosts. action=list shows pinned keys; action=probe connects once and returns the presented key; action=pin stores the key only if the supplied SHA256 fingerprint exactly matches the presented key. Use profileId/profileName, or manual host/username for one-off hosts.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'probe', 'pin'],
            description: 'list pinned keys, probe the server, or pin a confirmed fingerprint',
          },
          ...credentialProperties(),
          fingerprint: {
            type: 'string',
            description: 'Required for action:"pin". The SHA256:<base64> fingerprint the human confirmed out of band.',
          },
          comment: {
            type: 'string',
            description: 'Optional comment stored with a pinned key.',
          },
        },
        required: ['action'],
      },
      handler: async (args) => {
        const action = args.action;
        if (action === 'list') {
          const entries = getService().list().map(entryView);
          return { ok: true, entries, total: entries.length };
        }

        if (action !== 'probe' && action !== 'pin') {
          return {
            ok: false,
            code: 'UNKNOWN_ACTION',
            error: `Unknown action '${action}'. Use list, probe or pin.`,
          };
        }

        let wanted = null;
        if (action === 'pin') {
          try {
            wanted = normalizeFingerprint(args.fingerprint);
          } catch (err) {
            return { ok: false, code: 'FINGERPRINT_INVALID', error: err.message };
          }
          if (!wanted) {
            return {
              ok: false,
              code: 'FINGERPRINT_REQUIRED',
              error: 'action:"pin" requires fingerprint SHA256:<base64>',
            };
          }
        }

        let config;
        try {
          config = await resolve(args, getMasterKey);
        } catch (err) {
          return { ok: false, code: err.code || 'PROFILE_RESOLVE_FAILED', error: err.message };
        }

        let result;
        try {
          result = await probe(config);
        } catch (err) {
          return { ok: false, code: err.code || 'PROBE_FAILED', error: err.message };
        }

        if (result.status === 'MATCH') {
          const entries = (result.entries || []).map(entryView);
          if (action === 'probe') {
            return {
              ok: true,
              status: 'MATCH',
              host: config.host,
              port: Number(config.port) || 22,
              entries,
            };
          }
          const presented = entries.find((e) => e.sha256);
          if (presented && normalizeFingerprint(presented.sha256) !== wanted) {
            return {
              ok: false,
              code: 'FINGERPRINT_MISMATCH',
              expected: args.fingerprint,
              presented: presented.sha256,
              hint: 'The server already has a different pinned key. Refusing to overwrite it.',
            };
          }
          return {
            ok: true,
            status: 'ALREADY_PINNED',
            host: config.host,
            port: Number(config.port) || 22,
            entries,
          };
        }

        const status = statusOf(result);
        const presented = presentedView(config, result);
        if (action === 'probe') {
          return {
            ok: true,
            status,
            ...presented,
            hint: probeHint(status),
          };
        }

        if (normalizeFingerprint(presented.sha256) !== wanted) {
          return {
            ok: false,
            code: 'FINGERPRINT_MISMATCH',
            expected: args.fingerprint,
            presented: presented.sha256,
            hint: 'NOT stored. The fingerprint must match the key the server presented.',
          };
        }

        try {
          const stored = getService().add({
            host: presented.host,
            port: presented.port,
            keyType: presented.keyType,
            base64: result.details.base64,
            comment: args.comment || 'pinned via MCP',
          });
          return {
            ok: true,
            status: 'PINNED',
            pinned: stored,
            sha256: presented.sha256,
          };
        } catch (err) {
          return { ok: false, code: 'PIN_FAILED', error: err.message };
        }
      },
    },
  ];
}

module.exports = { createKnownHostsTools };
