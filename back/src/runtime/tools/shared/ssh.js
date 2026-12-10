const { Logger } = require('../../platform/logger');
const { resolveAgentProfileConfig, listSSHProfiles } = require('../../credentials/credentialResolver');
const { execSsh, execSshSudo } = require('../../ops/exec');
const { createSshPool, runWithPool } = require('../../session/sshPool');

const { resolveMasterKey } = require('../../credentials/masterKey');

const log = new Logger('mcp-ssh');

async function defaultGetMasterKey() {
  return resolveMasterKey();
}

function missingSessionFactory() {
  throw Object.assign(new Error('SSH session factory not provided'), {
    code: 'SSH_RUNTIME_UNAVAILABLE',
  });
}

function createSSHTools(getMasterKey = defaultGetMasterKey, createSession = missingSessionFactory, pool = null, options = {}) {
  const sshPool = pool || createSshPool({ createSession });
  return [
    {
      name: 'ssh_execute',
      description: 'Execute a command on a remote server via SSH and return the output. Requires profileId (preferred) or profileName from yaet_profiles — credentials never pass through the agent.',
      inputSchema: {
        type: 'object',
        properties: {
          profileId: { type: 'string', description: 'YAET profile id (from yaet_profiles). Preferred stable identifier; overrides profileName.' },
          profileName: { type: 'string', description: 'YAET profile name (e.g. "0 PVE Nuc"). Resolves host/username/password from encrypted YAET store. Ignored if profileId is given.' },
          command: { type: 'string', description: 'Command to execute on the remote server' },
          timeoutSeconds: { type: 'number', description: 'Seconds to wait before timing out (default: 30). Raise for long-running commands.', default: 30 },
          capture: { type: 'string', enum: ['truncate', 'disk'], description: 'truncate (default): return the first maxOutputBytes and a totalBytes count. disk: additionally spill the FULL output to a temp file and return an outputId for exec_read paging — use it when you really need megabytes of output.', default: 'truncate' },
        },
        required: ['command'],
      },
      handler: async (args) => {
        const { command, timeoutSeconds, capture } = args;
        if (!command) throw new Error('Missing command');
        const sshConfig = await resolveAgentProfileConfig(args, getMasterKey);
        return runWithPool(sshPool, sshConfig, (session) => (
          execSsh(session, command, { timeoutSeconds, capture })
        ));
      },
    },
    {
      name: 'ssh_sudo_execute',
      description: 'Execute a sudo command on a remote server via SSH. Reuses the resolved YAET profile password for sudo; without a stored password it runs sudo -n so NOPASSWD works. Returns SUDO_PASSWORD_MISSING only when sudo requires a password.',
      inputSchema: {
        type: 'object',
        properties: {
          profileId: { type: 'string', description: 'YAET profile id (from yaet_profiles). Preferred stable identifier; overrides profileName.' },
          profileName: { type: 'string', description: 'YAET profile name. Resolves host/username/password from encrypted store. The profile password is reused for sudo. Ignored if profileId is given.' },
          command: { type: 'string', description: 'Sudo command to execute (e.g. "apt update", "systemctl restart nginx")' },
          timeoutSeconds: { type: 'number', description: 'Seconds to wait before timing out (default: 30). Raise for long-running commands.', default: 30 },
          capture: { type: 'string', enum: ['truncate', 'disk'], description: 'truncate (default) or disk — disk spills the full output to a temp file and returns an outputId for exec_read paging.', default: 'truncate' },
        },
        required: ['command'],
      },
      handler: async (args) => {
        const { command, timeoutSeconds, capture } = args;
        if (!command) throw new Error('Missing command');
        const sshConfig = await resolveAgentProfileConfig(args, getMasterKey);
        const requested = args.profileId || args.profileName;
        const resolved = sshConfig.profileName || sshConfig.profileId;
        const profileLabel = requested && resolved && requested !== resolved
          ? `${requested} (${resolved})`
          : (requested || resolved || 'provided credentials');
        return runWithPool(sshPool, sshConfig, (session) => execSshSudo(session, command, {
          timeoutSeconds,
          capture,
          sudoPassword: sshConfig.password || null,
          profileLabel,
        }));
      },
    },
    {
      name: 'yaet_profiles',
      description: 'List available SSH/SFTP profiles stored in YAET. Prefer the returned id with profileId on ssh_/scp_ tools; profileName is also accepted.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: async () => {
        // Injected by the built-in AI, which lists profiles from the live
        // runtime instead of resolving the master key itself.
        if (typeof options.listProfiles === 'function') {
          const listed = await options.listProfiles();
          return Array.isArray(listed) ? { profiles: listed } : listed;
        }
        const profiles = await listSSHProfiles(getMasterKey);
        return { profiles };
      },
    },
  ];
}

module.exports = { createSSHTools };
