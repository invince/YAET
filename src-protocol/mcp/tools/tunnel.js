const TUNNEL_STATUSES = ['active', 'starting', 'reconnecting', 'stopped', 'error'];
const LIST_STATUSES = ['all', ...TUNNEL_STATUSES];

function failure(code, error, extra = {}) {
  const out = { ok: false, code, error };
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function unavailable(extra = {}) {
  return failure('RUNTIME_UNAVAILABLE', 'TunnelService is not available in this YAET runtime', {
    hint: 'Run tunnel tools through a YAET runtime that exposes TunnelService.',
    ...extra,
  });
}

function normalizeTunnelId(value) {
  const tunnelId = value == null ? '' : String(value).trim();
  if (!tunnelId) {
    return { error: failure('TUNNEL_ID_REQUIRED', 'A tunnelId is required', { hint: 'Use an ID from tunnel_list or the YAET tunnel manager.' }) };
  }
  return { tunnelId };
}

function normalizeListStatus(value) {
  if (value == null || value === '') return { status: 'all' };
  const status = String(value).trim().toLowerCase();
  if (!LIST_STATUSES.includes(status)) {
    return { error: failure('STATUS_INVALID', `Unknown tunnel status '${status}'`, { allowed: LIST_STATUSES.slice().sort(), hint: `Use one of: ${LIST_STATUSES.join(', ')}.` }) };
  }
  return { status };
}

function classifyError(err, action, extra = {}) {
  const message = err && err.message ? String(err.message) : String(err);
  const text = message.toLowerCase();
  let code;

  if (text.includes('no runtime') || text.includes('runtime is not')) code = 'RUNTIME_UNAVAILABLE';
  else if (text.includes('master key')) code = 'MASTER_KEY_UNAVAILABLE';
  else if (text.includes('no tunnels found') || text.includes('tunnels.json')) code = 'CONFIG_UNAVAILABLE';
  else if (text.includes('tunnel not found')) code = 'TUNNEL_NOT_FOUND';
  else if (text.includes('host key') || text.includes('hostkey')) code = 'HOST_KEY_UNKNOWN';
  else if (text.includes('authentication')) code = 'AUTH_FAILED';
  else if (text.includes('proxy') || text.includes('jump host')) code = 'PROXY_FAILED';
  else if (action === 'start') code = 'TUNNEL_START_FAILED';
  else if (action === 'stop') code = 'TUNNEL_STOP_FAILED';
  else code = 'TUNNEL_LIST_FAILED';

  return failure(code, message, extra);
}

function statusFromSnapshot(snapshot, fallback = 'unknown') {
  return snapshot && snapshot.status != null ? String(snapshot.status) : fallback;
}

function createTunnelTools(tunnelService, options = {}) {
  const service = options.service !== undefined ? options.service : tunnelService;

  return [
    {
      name: 'tunnel_list',
      description: 'List YAET tunnels already tracked by TunnelService. Optionally filter by status. Returns stable IDs and does not accept forwarding parameters.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: {
            type: 'string',
            description: 'Optional status filter. Use "all" or one of: active, starting, reconnecting, stopped, error.',
            enum: LIST_STATUSES.slice().sort(),
          },
        },
      },
      handler: async (args = {}) => {
        if (!service) return unavailable();

        const normalized = normalizeListStatus(args.status);
        if (normalized.error) return normalized.error;

        let tunnels;
        try {
          const listed = await Promise.resolve(service.list());
          tunnels = Array.isArray(listed) ? listed : [];
        } catch (err) {
          return classifyError(err, 'list', { status: normalized.status });
        }

        const filtered = normalized.status === 'all'
          ? tunnels
          : tunnels.filter((tunnel) => String(tunnel && tunnel.status || '').toLowerCase() === normalized.status);

        return {
          ok: true,
          code: 'OK',
          status: normalized.status,
          count: filtered.length,
          total: tunnels.length,
          tunnels: filtered,
        };
      },
    },
    {
      name: 'tunnel_open',
      description: 'Open (start) an existing YAET tunnel by stable tunnelId. Rule and credentials are re-read server-side from YAET encrypted config.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tunnelId'],
        properties: {
          tunnelId: {
            type: 'string',
            description: 'Stable YAET tunnel id from tunnel_list or the tunnel manager.',
          },
        },
      },
      handler: async (args = {}) => {
        if (!service) return unavailable();

        const normalized = normalizeTunnelId(args && args.tunnelId);
        if (normalized.error) return normalized.error;

        try {
          const tunnel = await service.start(normalized.tunnelId);
          const status = statusFromSnapshot(tunnel, 'starting');
          return {
            ok: true,
            code: status === 'error' ? 'TUNNEL_START_FAILED' : 'OK',
            ...(status === 'error' ? { error: (tunnel && tunnel.error) || 'Tunnel failed to start' } : {}),
            tunnelId: normalized.tunnelId,
            status,
            tunnel,
          };
        } catch (err) {
          return classifyError(err, 'start', { tunnelId: normalized.tunnelId });
        }
      },
    },
    {
      name: 'tunnel_close',
      description: 'Close (stop) an existing tracked YAET tunnel by stable tunnelId. This tool is ID-only and never changes tunnel configuration.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tunnelId'],
        properties: {
          tunnelId: {
            type: 'string',
            description: 'Stable YAET tunnel id from tunnel_list or the tunnel manager.',
          },
        },
      },
      handler: async (args = {}) => {
        if (!service) return unavailable();

        const normalized = normalizeTunnelId(args && args.tunnelId);
        if (normalized.error) return normalized.error;

        try {
          const stopped = await service.stop(normalized.tunnelId);
          if (!stopped) {
            return failure('TUNNEL_NOT_FOUND', `Tunnel '${normalized.tunnelId}' is not running or not tracked`, {
              tunnelId: normalized.tunnelId,
              hint: 'Use tunnel_list to see tracked tunnel IDs.',
            });
          }

          let tunnel = null;
          try {
            const listed = await Promise.resolve(service.list());
            const tunnels = Array.isArray(listed) ? listed : [];
            tunnel = tunnels.find((entry) => entry && entry.tunnelId === normalized.tunnelId) || null;
          } catch (_) {}

          return {
            ok: true,
            code: 'OK',
            tunnelId: normalized.tunnelId,
            status: statusFromSnapshot(tunnel, 'stopped'),
            tunnel,
          };
        } catch (err) {
          return classifyError(err, 'stop', { tunnelId: normalized.tunnelId });
        }
      },
    },
  ];
}

module.exports = { createTunnelTools, TUNNEL_STATUSES, LIST_STATUSES };
