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
  [VERB.KNOWN_HOSTS_MANAGE]: EFFECT.WRITE,
  [VERB.UNKNOWN]: EFFECT.UNKNOWN,
});

function verbForTool(toolName) {
  return TOOL_VERBS[toolName] || VERB.UNKNOWN;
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
  EFFECT_BY_VERB,
  verbForTool,
  effectForVerb,
  createAction,
  assertOrigin,
  deriveTarget,
  deriveResource,
};
