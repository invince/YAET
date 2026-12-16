/**
 * Action model for the execution policy.
 *
 * `Action` is what the policy decides on: { verb, target, resource, effect,
 * origin }. The `effect` is *derived from the verb* through the tables below;
 * a caller can never pass an effect in. The tool-name -> verb map is the single
 * source of truth for what an agent tool actually does.
 */

const VERB = Object.freeze({
  EXEC: 'exec',
  PRIVILEGE: 'privilege',
  EXEC_DETACH: 'exec.detach',
  EXEC_READ: 'exec.read',
  EXEC_KILL: 'exec.kill',

  FILES_LIST: 'files.list',
  FILES_READ: 'files.read',
  FILES_STAT: 'files.stat',
  FILES_SEARCH: 'files.search',
  FILES_WRITE: 'files.write',
  FILES_DELETE: 'files.delete',
  FILES_RENAME: 'files.rename',
  FILES_COPY: 'files.copy',
  FILES_MOVE: 'files.move',
  FILES_MKDIR: 'files.mkdir',
  FILES_CHMOD: 'files.chmod',
  FILES_DOWNLOAD: 'files.download',

  SESSION_ATTACH: 'session.attach',
  SESSION_SEND: 'session.send',
  SESSION_READ: 'session.read',
  SESSION_CLOSE: 'session.close',
  SESSION_LIST: 'session.list',

  PROFILE_LIST: 'profile.list',
  KNOWN_HOSTS_MANAGE: 'knownHosts.manage',
  UNKNOWN: 'unknown',
});

const EFFECT = Object.freeze({
  EXEC: 'exec',
  PRIVILEGE: 'privilege',
  READ: 'read',
  WRITE: 'write',
  DESTRUCTIVE: 'destructive',
  SESSION: 'session',
  UNKNOWN: 'unknown',
});

// One table, every agent-facing tool name (shared + builtin-AI aliases).
const TOOL_VERBS = Object.freeze({
  // shared / MCP / ACP
  ssh_execute: VERB.EXEC,
  ssh_sudo_execute: VERB.PRIVILEGE,
  yaet_profiles: VERB.PROFILE_LIST,
  yaet_known_hosts: VERB.KNOWN_HOSTS_MANAGE,
  scp_list_files: VERB.FILES_LIST,
  scp_read_file: VERB.FILES_READ,
  scp_write_file: VERB.FILES_WRITE,
  scp_delete_file: VERB.FILES_DELETE,
  scp_stat: VERB.FILES_STAT,
  scp_rename: VERB.FILES_RENAME,
  scp_mkdir: VERB.FILES_MKDIR,
  scp_chmod: VERB.FILES_CHMOD,
  local_execute: VERB.EXEC,
  exec_detach: VERB.EXEC_DETACH,
  exec_read: VERB.EXEC_READ,
  exec_kill: VERB.EXEC_KILL,
  session_attach: VERB.SESSION_ATTACH,
  session_send: VERB.SESSION_SEND,
  session_read: VERB.SESSION_READ,
  session_close: VERB.SESSION_CLOSE,
  session_list: VERB.SESSION_LIST,

  // builtin-AI file aliases (scp/ftp/samba)
  scp_delete_files: VERB.FILES_DELETE,
  scp_rename_file: VERB.FILES_RENAME,
  scp_copy_files: VERB.FILES_COPY,
  scp_move_files: VERB.FILES_MOVE,
  scp_create_folder: VERB.FILES_MKDIR,
  scp_search_files: VERB.FILES_SEARCH,
  scp_download_file: VERB.FILES_DOWNLOAD,
  ftp_list_files: VERB.FILES_LIST,
  ftp_read_file: VERB.FILES_READ,
  ftp_write_file: VERB.FILES_WRITE,
  ftp_delete_files: VERB.FILES_DELETE,
  ftp_rename_file: VERB.FILES_RENAME,
  ftp_copy_files: VERB.FILES_COPY,
  ftp_move_files: VERB.FILES_MOVE,
  ftp_create_folder: VERB.FILES_MKDIR,
  ftp_download_file: VERB.FILES_DOWNLOAD,
  ftp_search_files: VERB.FILES_SEARCH,
  samba_list_files: VERB.FILES_LIST,
  samba_read_file: VERB.FILES_READ,
  samba_write_file: VERB.FILES_WRITE,
  samba_delete_files: VERB.FILES_DELETE,
  samba_rename_file: VERB.FILES_RENAME,
  samba_copy_files: VERB.FILES_COPY,
  samba_move_files: VERB.FILES_MOVE,
  samba_create_folder: VERB.FILES_MKDIR,
  samba_download_file: VERB.FILES_DOWNLOAD,
  samba_search_files: VERB.FILES_SEARCH,
});

// Human entry points (Electron IPC channels + CLI subcommands). Kept in a
// separate namespace from TOOL_VERBS: an agent tool name and a human channel
// name are not the same thing even when they touch the same service.
//
// Design decision: `known-hosts.add/import/remove` are privilege, not write.
// Trusting a host key is equivalent to allowing every future connection to be
// MITM'd — stricter than the agent's `yaet_known_hosts` tool used to be. The
// KNOWN_HOSTS_MANAGE effect below is raised to match so agent and human paths
// agree. No policy rule references that verb, so this only changes fail-closed.
const ENTRY_VERBS = Object.freeze({
  // ── IPC: privilege ────────────────────────────────────────────────
  'masterkey.save': VERB.PRIVILEGE,
  'masterkey.delete': VERB.PRIVILEGE,
  'masterkey.change': VERB.PRIVILEGE,
  'masterkey.match': VERB.PRIVILEGE,
  // The plugin RPC door: the inner channel decides what actually runs, and the
  // gate has already refused anything undeclared or crown-jewel. exec is the
  // honest classification for "third-party code causing work in main".
  'plugins.rpc': VERB.EXEC,
  'plugins.rpcSend': VERB.EXEC,
  'cipher.status': VERB.FILES_READ,
  'cipher.upgrade': VERB.FILES_WRITE,
  'crypto.encrypt': VERB.PRIVILEGE,
  'crypto.decrypt': VERB.PRIVILEGE,
  'get-api-token': VERB.PRIVILEGE,
  'known-hosts.add': VERB.PRIVILEGE,
  'known-hosts.import': VERB.PRIVILEGE,
  'known-hosts.remove': VERB.PRIVILEGE,

  // ── IPC: writes / reads / sessions ───────────────────────────────
  'known-hosts.list': VERB.FILES_READ,
  'policy.get': VERB.FILES_READ,
  // Retuning a builtin rule can turn a deny into ask/allow, so it is classified
  // like the key and host-key channels: it must not run unaudited.
  'policy.set-builtin-decision': VERB.PRIVILEGE,
  'policy.revoke-grant': VERB.FILES_WRITE,
  'policy.revoke-grant-prefix': VERB.FILES_WRITE,
  'masterkey.exists': VERB.FILES_READ,
  'secrets.save': VERB.FILES_WRITE,
  'secrets.reload': VERB.FILES_READ,
  'proxies.save': VERB.FILES_WRITE,
  'proxies.reload': VERB.FILES_READ,
  'profiles.save': VERB.FILES_WRITE,
  'profiles.reload': VERB.FILES_READ,
  'settings.save': VERB.FILES_WRITE,
  'settings.reload': VERB.FILES_READ,
  'setting.backup': VERB.FILES_WRITE,
  'setting.backup.restore': VERB.FILES_WRITE,
  'cloud.save': VERB.FILES_WRITE,
  'cloud.reload': VERB.FILES_READ,
  'cloud.upload': VERB.FILES_WRITE,
  'cloud.download': VERB.FILES_WRITE,
  'plugins.list': VERB.FILES_READ,
  'plugins.listExamples': VERB.FILES_READ,
  'plugins.getExternalDir': VERB.FILES_READ,
  'plugins.getMergedManifest': VERB.FILES_READ,
  // Sync, because preload runs before the first navigation and cannot await.
  // Returns bundled plugins' channels only — see pluginHandler.
  'plugins.getMergedManifestSync': VERB.FILES_READ,
  'plugins.readFrontend': VERB.FILES_READ,
  'plugins.reloadExternal': VERB.FILES_WRITE,
  'plugins.installExamples': VERB.FILES_WRITE,
  'plugins.enable': VERB.FILES_WRITE,
  'plugins.disable': VERB.FILES_WRITE,
  'tunnels.list': VERB.FILES_READ,
  'tunnels.save': VERB.FILES_WRITE,
  'tunnels.reload': VERB.FILES_READ,
  'tunnels.start': VERB.EXEC,
  'tunnels.stop': VERB.EXEC,
  'tunnels.stop-all': VERB.EXEC,
  'policy.approval-approved': VERB.EXEC,
  'policy.approval-rejected': VERB.EXEC,
  'session.open.custom': VERB.SESSION_ATTACH,
  'session.close.custom': VERB.SESSION_CLOSE,
  'session.open.terminal.local': VERB.SESSION_ATTACH,
  'session.close.terminal.local': VERB.SESSION_CLOSE,
  'ai.send-chat': VERB.EXEC,
  'ai.send-chat-stream': VERB.EXEC,
  'ai.send-with-tools': VERB.EXEC,
  'ai.fetch-models': VERB.FILES_READ,
  'ai.read-context-file': VERB.FILES_READ,
  'ai.cancel-chat': VERB.SESSION_SEND,
  'acp.send': VERB.EXEC,
  'acp.fetch-models': VERB.FILES_READ,
  'acp.close': VERB.SESSION_CLOSE,
  'open-url': VERB.EXEC,
  'trigger-native-clipboard-paste': VERB.EXEC,
  'check-for-updates': VERB.FILES_READ,

  // ── IPC: local file helpers (registered through constants) ───────
  'local-file.save-temp': VERB.FILES_WRITE,
  'local-file.open': VERB.EXEC,
  'local-file.read': VERB.FILES_READ,
  'local-file.watch': VERB.FILES_READ,
  'local-file.unwatch': VERB.FILES_READ,

  // ── CLI ───────────────────────────────────────────────────────────
  'cli:masterkey': VERB.PRIVILEGE,
  'cli:known-hosts': VERB.PRIVILEGE,
  'cli:cloud': VERB.FILES_WRITE,
  'cli:doctor': VERB.FILES_READ,
  'cli:upgrade': VERB.EXEC,
});

const EFFECT_BY_VERB = Object.freeze({
  [VERB.EXEC]: EFFECT.EXEC,
  [VERB.PRIVILEGE]: EFFECT.PRIVILEGE,
  [VERB.EXEC_DETACH]: EFFECT.EXEC,
  [VERB.EXEC_READ]: EFFECT.READ,
  [VERB.EXEC_KILL]: EFFECT.EXEC,

  [VERB.FILES_LIST]: EFFECT.READ,
  [VERB.FILES_READ]: EFFECT.READ,
  [VERB.FILES_STAT]: EFFECT.READ,
  [VERB.FILES_SEARCH]: EFFECT.READ,
  [VERB.FILES_WRITE]: EFFECT.WRITE,
  [VERB.FILES_DELETE]: EFFECT.DESTRUCTIVE,
  [VERB.FILES_RENAME]: EFFECT.WRITE,
  [VERB.FILES_COPY]: EFFECT.WRITE,
  [VERB.FILES_MOVE]: EFFECT.WRITE,
  [VERB.FILES_MKDIR]: EFFECT.WRITE,
  [VERB.FILES_CHMOD]: EFFECT.WRITE,
  [VERB.FILES_DOWNLOAD]: EFFECT.WRITE,

  [VERB.SESSION_ATTACH]: EFFECT.SESSION,
  [VERB.SESSION_SEND]: EFFECT.SESSION,
  [VERB.SESSION_READ]: EFFECT.READ,
  [VERB.SESSION_CLOSE]: EFFECT.SESSION,
  [VERB.SESSION_LIST]: EFFECT.READ,

  [VERB.PROFILE_LIST]: EFFECT.READ,
  [VERB.KNOWN_HOSTS_MANAGE]: EFFECT.PRIVILEGE,
  [VERB.UNKNOWN]: EFFECT.UNKNOWN,
});

function verbForTool(toolName) {
  return TOOL_VERBS[toolName] || ENTRY_VERBS[toolName] || VERB.UNKNOWN;
}

function effectForVerb(verb) {
  return EFFECT_BY_VERB[verb] || EFFECT.UNKNOWN;
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

const TERMINAL_TARGETS = new Set(['ssh', 'local']);
const TERMINAL_PROFILE_TYPES = new Set([
  'SSH_TERMINAL', 'TELNET_TERMINAL', 'WIN_RM_TERMINAL', 'SERIAL_TERMINAL', 'LOCAL_TERMINAL',
]);

function sessionTarget(args = {}) {
  const explicit = args.target == null ? null : String(args.target).toLowerCase();
  if (explicit === 'profile') {
    // When the caller already knows the connector type, classify it now so the
    // policy can deny a non-terminal profile before a handler runs. Otherwise
    // the session handler resolves and rejects it later.
    const type = args.profileType || args.connectorType;
    if (type) return TERMINAL_PROFILE_TYPES.has(String(type)) ? 'profile' : 'non-terminal';
    return 'profile';
  }
  if (explicit && TERMINAL_TARGETS.has(explicit)) return explicit;
  if (args.profileId || args.profileName || args.host || args.username || args.password || args.privateKey) return 'ssh';
  return 'local';
}

/**
 * Where the action lands. Used by target matchers; kept coarse on purpose.
 */
function deriveTarget(toolName, args = {}) {
  const verb = verbForTool(toolName);
  // Human entry points (IPC / CLI) name a channel, not an agent tool: the
  // verb switch below would collapse them to 'remote'/'local' and lose the
  // profile or path that makes the entry useful afterwards. Prefer whatever
  // identity the payload actually carries.
  if (ENTRY_VERBS[toolName]) {
    const named = firstString(args && args.profileId, args && args.profileName, args && args.profile, args && args.host);
    if (named) return String(named);
    const pathish = firstString(args && args.path, args && args.filePath, args && args.remotePath, args && args.localPath);
    if (pathish) return String(pathish);
    if (typeof args === 'string' && args && args.length <= 512) return args;
    return 'local';
  }
  switch (verb) {
    case VERB.SESSION_ATTACH:
      // A profile target can be any registered connector; the session handler
      // is what rejects non-terminal profile types (it can resolve the type,
      // the pure policy layer cannot).
      return sessionTarget(args);
    case VERB.SESSION_SEND:
    case VERB.SESSION_READ:
    case VERB.SESSION_CLOSE:
      return 'session';
    case VERB.FILES_DOWNLOAD:
      return args.localPath ? 'local' : 'remote';
    case VERB.FILES_LIST:
    case VERB.FILES_READ:
    case VERB.FILES_STAT:
    case VERB.FILES_SEARCH:
    case VERB.FILES_WRITE:
    case VERB.FILES_DELETE:
    case VERB.FILES_RENAME:
    case VERB.FILES_COPY:
    case VERB.FILES_MOVE:
    case VERB.FILES_MKDIR:
    case VERB.FILES_CHMOD:
      return 'remote';
    case VERB.EXEC:
    case VERB.EXEC_DETACH:
    case VERB.EXEC_KILL:
      return args.profileId || args.profileName || args.host ? 'remote' : 'local';
    case VERB.PRIVILEGE:
      return 'remote';
    default:
      return null;
  }
}

/**
 * The substance of the action: the command text, path, or session/profile id.
 */
function deriveResource(toolName, args = {}) {
  const verb = verbForTool(toolName);
  switch (verb) {
    case VERB.EXEC:
    case VERB.PRIVILEGE:
    case VERB.EXEC_DETACH:
      return firstString(args.command, args.input, args.cmd);
    case VERB.FILES_DOWNLOAD:
      return firstString(args.localPath, args.path);
    case VERB.FILES_LIST:
    case VERB.FILES_READ:
    case VERB.FILES_STAT:
    case VERB.FILES_SEARCH:
    case VERB.FILES_WRITE:
    case VERB.FILES_DELETE:
    case VERB.FILES_MKDIR:
    case VERB.FILES_CHMOD:
      return firstString(args.path, args.localPath);
    case VERB.FILES_RENAME:
    case VERB.FILES_COPY:
    case VERB.FILES_MOVE:
      return firstString(args.source, args.path, args.targetPath);
    case VERB.SESSION_ATTACH:
      return firstString(args.profileId, args.profileName);
    case VERB.SESSION_SEND:
    case VERB.SESSION_READ:
    case VERB.SESSION_CLOSE:
      return firstString(args.sessionId, args.id);
    case VERB.KNOWN_HOSTS_MANAGE:
      return firstString(args.host, args.profileId, args.profileName);
    default:
      return null;
  }
}

function assertOrigin(origin) {
  if (!origin || typeof origin !== 'object') {
    throw new Error('Execution policy: origin is required (caller/uiPresent/chatSessionId)');
  }
  if (typeof origin.caller !== 'string' || origin.caller.length === 0) {
    throw new Error('Execution policy: origin.caller is required');
  }
  return origin;
}

/**
 * Build an Action from a tool call. `effect` is derived, never accepted.
 */
function createAction(toolName, args = {}, origin) {
  const verb = verbForTool(toolName);
  return Object.freeze({
    tool: toolName,
    verb,
    target: deriveTarget(toolName, args || {}),
    resource: deriveResource(toolName, args || {}),
    effect: effectForVerb(verb),
    origin: assertOrigin(origin),
  });
}

module.exports = {
  VERB,
  EFFECT,
  TOOL_VERBS,
  ENTRY_VERBS,
  EFFECT_BY_VERB,
  verbForTool,
  effectForVerb,
  createAction,
  assertOrigin,
  deriveTarget,
  deriveResource,
};
