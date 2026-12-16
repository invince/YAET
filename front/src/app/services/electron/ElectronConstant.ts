//#region "Common"
export const ERROR = 'error';
export const CLIPBOARD_PASTE = 'clipboard-paste';
export const TRIGGER_NATIVE_CLIPBOARD_PASTE = 'trigger-native-clipboard-paste';
export const LOG = 'log';
export const OPEN_URL = 'open-url';

export const LOCAL_FILE_SAVE_TEMP = 'local-file.save-temp';
export const LOCAL_FILE_OPEN = 'local-file.open';
export const LOCAL_FILE_WATCH = 'local-file.watch';
export const LOCAL_FILE_UNWATCH = 'local-file.unwatch';
export const LOCAL_FILE_CHANGED = 'local-file.changed';
export const LOCAL_FILE_READ = 'local-file.read';
//#endregion "Common"

//#region "Sessions"
export const SESSION_OPEN_LOCAL_TERMINAL = 'session.open.terminal.local';
export const SESSION_CLOSE_LOCAL_TERMINAL = 'session.close.terminal.local';
export const TERMINAL_INPUT = 'terminal.input';
export const TERMINAL_OUTPUT = 'terminal.output';
export const TERMINAL_RESIZE = 'terminal.resize';

export const SESSION_OPEN_RDP_WASM = 'session.open.rd.rdp.wasm';
export const SESSION_DISCONNECT_RDP = 'session.disconnect.rd.rdp';

export const SESSION_OPEN_VNC = 'session.open.rd.vnc';
export const SESSION_DISCONNECT_VNC = 'session.disconnect.rd.vnc';

export const SESSION_SCP_REGISTER = 'session.fe.scp.register';
export const SESSION_FTP_REGISTER = 'session.fe.ftp.register';
export const SESSION_SAMBA_REGISTER = 'session.fe.samba.register';
export const SESSION_SFTP_REGISTER = 'session.fe.sftp.register';

export const SESSION_OPEN_CUSTOM = 'session.open.custom';

//#endregion "Sessions"


//#region "Settings"
export const SETTINGS_GET = 'settings.get';
export const APP_STARTUP_ERROR = 'app.startup-error';
export const SETTINGS_RELOAD = 'settings.reload';
export const SETTINGS_SAVE = 'settings.save';
export const SETTINGS_LOADED = 'settings.loaded';
//#endregion "Settings"


//#region "Profiles"
export const PROFILES_LOADED = 'profiles.loaded';
export const PROFILES_SAVE = 'profiles.save';
export const PROFILES_RELOAD = 'profiles.reload';

//#endregion "Profiles"




//#region "Secrets"
export const SECRETS_LOADED = 'secrets.loaded';
export const SECRETS_SAVE = 'secrets.save';
export const SECRETS_RELOAD = 'secrets.reload';
export const SAVE_MASTERKEY = 'masterkey.save';
export const MASTERKEY_EXISTS = 'masterkey.exists';
export const MASTERKEY_MATCH = 'masterkey.match';
export const MASTERKEY_CHANGE = 'masterkey.change';
export const DELETE_MASTERKEY = 'masterkey.delete';
export const CRYPTO_ENCRYPT = 'crypto.encrypt';
export const CRYPTO_DECRYPT = 'crypto.decrypt';
//#endregion "Secrets"

//#region "Cloud"
export const CLOUD_LOADED = 'cloud.loaded';
export const CLOUD_SAVE = 'cloud.save';
export const CLOUD_RELOAD = 'cloud.reload';
export const CLOUD_UPLOAD = 'cloud.upload';
export const CLOUD_DOWNLOAD = 'cloud.download';
export const SETTING_BACKUP = 'setting.backup';
export const SETTING_BACKUP_RESTORE = 'setting.backup.restore';
//#endregion "Cloud"

//#region "Proxies"
export const PROXIES_LOADED = 'proxies.loaded';
export const PROXIES_SAVE = 'proxies.save';
export const PROXIES_RELOAD = 'proxies.reload';
//#endregion "Proxies"


export const MASTER_KEY_CHANGED = 'masterkey-changed';
export const CHECK_FOR_UPDATES = 'check-for-updates';
export const GET_API_TOKEN = 'get-api-token';

// The port is injected by the preload (see back/src/host/electron/preload.js):
// 13012 by default, `YAET_API_PORT` when a second instance or an e2e run needs
// a free port. Falling back keeps unit tests and storybook happy.
const API_PORT = (typeof window !== 'undefined' && (window as any).electronAPI?.apiPort) || 13012;
export const NODE_EXPRESS_API_ROOT = `http://localhost:${API_PORT}/api`;

export const ACP_SEND = 'acp.send';
export const ACP_FETCH_MODELS = 'acp.fetch-models';
export const ACP_CLOSE = 'acp.close';
export const AI_FETCH_MODELS = 'ai.fetch-models';
export const AI_SEND_CHAT = 'ai.send-chat';
export const AI_SEND_WITH_TOOLS = 'ai.send-with-tools';
export const AI_SEND_CHAT_STREAM = 'ai.send-chat-stream';
export const AI_WEB_CHUNK = 'ai.web-chunk';
export const AI_READ_CONTEXT_FILE = 'ai.read-context-file';
export const AI_TOOL_PROGRESS = 'ai.tool-progress';
export const AI_COMMAND_PENDING = 'ai.command-pending';
export const AI_COMMAND_APPROVED = 'ai.command-approved';
export const AI_COMMAND_REJECTED = 'ai.command-rejected';
export const POLICY_APPROVAL_PENDING = 'policy.approval-pending';
export const POLICY_APPROVAL_APPROVED = 'policy.approval-approved';
export const POLICY_APPROVAL_REJECTED = 'policy.approval-rejected';
export const CIPHER_STATUS = 'cipher.status';
export const CIPHER_UPGRADE = 'cipher.upgrade';
export const POLICY_GET = 'policy.get';
export const POLICY_SET_BUILTIN_DECISION = 'policy.set-builtin-decision';
export const POLICY_REVOKE_GRANT = 'policy.revoke-grant';
export const POLICY_REVOKE_GRANT_PREFIX = 'policy.revoke-grant-prefix';
export const AI_CANCEL_CHAT = 'ai.cancel-chat';

//#region "Tunnels"
export const TUNNELS_LIST = 'tunnels.list';
export const TUNNELS_START = 'tunnels.start';
export const TUNNELS_STOP = 'tunnels.stop';
export const TUNNELS_STOP_ALL = 'tunnels.stop-all';
export const TUNNELS_STATUS_CHANGED = 'tunnels.status-changed';
export const TUNNELS_LOADED = 'tunnels.loaded';
export const TUNNELS_SAVE = 'tunnels.save';
export const TUNNELS_RELOAD = 'tunnels.reload';
//#endregion "Tunnels"

//#region "KnownHosts (A3 host-key verification)"
export const KNOWN_HOSTS_LIST = 'known-hosts.list';
export const KNOWN_HOSTS_ADD = 'known-hosts.add';
export const KNOWN_HOSTS_REMOVE = 'known-hosts.remove';
export const KNOWN_HOSTS_IMPORT = 'known-hosts.import';
export const SSH_HOSTKEY_PROMPT = 'ssh.hostkey.prompt';
//#endregion "KnownHosts (A3 host-key verification)"
