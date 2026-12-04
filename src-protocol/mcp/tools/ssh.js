const { SshTerminalSession } = require('../../../plugins/ssh-terminal/backend/ssh.connector');
const { Logger } = require('../../../src-runtime/platform/logger');
const { resolveConfig, listSSHProfiles } = require('../../../src-runtime/credentials/credentialResolver');
const { runSshCommand, runSudoCommand } = require('../../../src-runtime/exec/execShared');
const { maxOutputBytes } = require('../../../src-runtime/exec/toolResult');
const { getSpillStore } = require('../../../src-runtime/exec/outputSpill');
const { createSshPool, runWithPool } = require('../../../src-runtime/session/sshPool');

const { resolveMasterKey } = require('../../../src-runtime/credentials/masterKey');

const log = new Logger('mcp-ssh');

async function defaultGetMasterKey() {
  return resolveMasterKey();
}

function defaultCreateSession(sshConfig) {
  return new SshTerminalSession(log, sshConfig);
}

function createSSHTools(getMasterKey = defaultGetMasterKey, createSession = defaultCreateSession, pool = null) {
  const sshPool = pool || createSshPool({ createSession });
  return [
    {
      name: 'ssh_execute',
      description: 'Execute a command on a remote server via SSH and return the output. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually.',
      inputSchema: {
        type: 'object',
        properties: {
          profileId: { type: 'string', description: 'YAET profile id (from yaet_profiles). Preferred stable identifier; overrides profileName and manual creds.' },
          profileName: { type: 'string', description: 'YAET profile name (e.g. "0 PVE Nuc"). Resolves host/username/password from encrypted YAET store. Ignored if profileId is given.' },
          host: { type: 'string', description: 'SSH server hostname or IP (ignored if profileId/profileName given)' },
          port: { type: 'number', description: 'SSH server port (default: 22)', default: 22 },
          username: { type: 'string', description: 'SSH username (ignored if profileId/profileName given)' },
          password: { type: 'string', description: 'SSH password (manual only; rejected unless YAET_MCP_ALLOW_PLAINTEXT=1; optional if using key)' },
          privateKey: { type: 'string', description: 'SSH private key path or content (manual only; optional)' },
          command: { type: 'string', description: 'Command to execute on the remote server' },
          timeoutSeconds: { type: 'number', description: 'Seconds to wait before timing out (default: 30). Raise for long-running commands.', default: 30 },
          capture: { type: 'string', enum: ['truncate', 'disk'], description: 'truncate (default): return the first maxOutputBytes and a totalBytes count. disk: additionally spill the FULL output to a temp file and return an outputId for exec_read paging — use it when you really need megabytes of output.', default: 'truncate' },
        },
        required: ['command'],
      },
      handler: async (args) => {
        const { command, timeoutSeconds, capture } = args;
        if (!command) throw new Error('Missing command');
        const sshConfig = await resolveConfig(args, getMasterKey);
        return runWithPool(sshPool, sshConfig, (session) => (
          runSshCommand(session, command, {
            timeoutSeconds,
            maxOutputBytes: maxOutputBytes(),
            spill: capture === 'disk' ? getSpillStore().open() : null,
          })
        ));
      },
    },
    {
      name: 'ssh_sudo_execute',
      description: 'Execute a sudo command on a remote server via SSH. Reuses the resolved YAET profile password for sudo; without a stored password it runs sudo -n so NOPASSWD works. Returns SUDO_PASSWORD_MISSING only when sudo requires a password.',
      inputSchema: {
        type: 'object',
        properties: {
          profileId: { type: 'string', description: 'YAET profile id (from yaet_profiles). Preferred stable identifier; overrides profileName and manual creds.' },
          profileName: { type: 'string', description: 'YAET profile name. Resolves host/username/password from encrypted store. The profile password is reused for sudo. Ignored if profileId is given.' },
          host: { type: 'string', description: 'SSH server hostname or IP (ignored if profileId/profileName given)' },
          port: { type: 'number', description: 'SSH server port (default: 22)', default: 22 },
          username: { type: 'string', description: 'SSH username (ignored if profileId/profileName given)' },
          password: { type: 'string', description: 'Password for SSH login AND sudo (manual only; rejected unless YAET_MCP_ALLOW_PLAINTEXT=1; ignored if profileId/profileName given)' },
          privateKey: { type: 'string', description: 'SSH private key path or content (manual only; optional)' },
          command: { type: 'string', description: 'Sudo command to execute (e.g. "apt update", "systemctl restart nginx")' },
          timeoutSeconds: { type: 'number', description: 'Seconds to wait before timing out (default: 30). Raise for long-running commands.', default: 30 },
          capture: { type: 'string', enum: ['truncate', 'disk'], description: 'truncate (default) or disk — disk spills the full output to a temp file and returns an outputId for exec_read paging.', default: 'truncate' },
        },
        required: ['command'],
      },
      handler: async (args) => {
        const { command, timeoutSeconds, capture } = args;
        if (!command) throw new Error('Missing command');
        const sshConfig = await resolveConfig(args, getMasterKey);
        const requested = args.profileId || args.profileName;
        const resolved = sshConfig.profileName || sshConfig.profileId;
        const profileLabel = requested && resolved && requested !== resolved
          ? `${requested} (${resolved})`
          : (requested || resolved || 'provided credentials');
        return runWithPool(sshPool, sshConfig, (session) => runSudoCommand(session, command, {
          timeoutSeconds,
          sudoPassword: sshConfig.password || null,
          profileLabel,
          maxOutputBytes: maxOutputBytes(),
          spill: capture === 'disk' ? getSpillStore().open() : null,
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
        const profiles = await listSSHProfiles(getMasterKey);
        return { profiles };
      },
    },
  ];
}

module.exports = { createSSHTools };
