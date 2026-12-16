import {MySettings} from '../../domain/setting/MySettings';
import {Injectable} from '@angular/core';
import {CloudSettings} from '../../domain/setting/CloudSettings';
import {CloudResponse} from '../../domain/setting/CloudResponse';
import {SecretStorageService} from '../secret-storage.service';
import {Log} from '../../domain/Log';
import {
  ACP_CLOSE,
  ACP_FETCH_MODELS,
  ACP_SEND,
  AI_CANCEL_CHAT,
  AI_FETCH_MODELS,
  AI_READ_CONTEXT_FILE,
  AI_SEND_CHAT,
  AI_SEND_CHAT_STREAM,
  AI_SEND_WITH_TOOLS,
  AI_TOOL_PROGRESS,
  AI_WEB_CHUNK,
  APP_STARTUP_ERROR,
  CHECK_FOR_UPDATES,
  CLOUD_DOWNLOAD,
  CLOUD_RELOAD,
  CLOUD_SAVE,
  CLOUD_UPLOAD,
  CRYPTO_DECRYPT,
  CRYPTO_ENCRYPT,
  DELETE_MASTERKEY,
  ERROR,
  LOG,
  MASTERKEY_EXISTS,
  MASTERKEY_MATCH,
  MASTERKEY_CHANGE,
  MASTER_KEY_CHANGED,
  OPEN_URL,
  POLICY_APPROVAL_APPROVED,
  POLICY_APPROVAL_PENDING,
  POLICY_APPROVAL_REJECTED,
  CIPHER_STATUS,
  CIPHER_UPGRADE,
  POLICY_GET,
  POLICY_SET_BUILTIN_DECISION,
  POLICY_REVOKE_GRANT,
  POLICY_REVOKE_GRANT_PREFIX,
  PROFILES_RELOAD,
  PROFILES_SAVE,
  PROXIES_RELOAD,
  PROXIES_SAVE,
  SAVE_MASTERKEY,
  SECRETS_RELOAD,
  SECRETS_SAVE,
  SETTINGS_GET,
  SETTINGS_RELOAD,
  SETTINGS_SAVE,
  SETTING_BACKUP,
  SETTING_BACKUP_RESTORE,
  TUNNELS_LIST,
  TUNNELS_START,
  TUNNELS_STATUS_CHANGED,
  TUNNELS_STOP,
  TUNNELS_STOP_ALL,
  TUNNELS_LOADED,
  TUNNELS_RELOAD,
  TUNNELS_SAVE,
  KNOWN_HOSTS_LIST,
  KNOWN_HOSTS_ADD,
  KNOWN_HOSTS_REMOVE,
  KNOWN_HOSTS_IMPORT,
  SSH_HOSTKEY_PROMPT,
} from './ElectronConstant';
import {resolveLoginPassword} from '../../utils/SecretResolver';
import {NotificationService} from '../notification.service';
import {TabService} from '../tab.service';

interface ElectronAPI {
  send(channel: string, data?: any): void;
  invoke(channel: string, data?: any): Promise<any>;
  on(channel: string, callback: (...args: any[]) => void): void;
  removeAllListeners(channel: string): void;
}


export class AbstractElectronService {

  protected readonly ipc!: ElectronAPI;

  constructor() {
    if ((window as any).electronAPI) {
      this.ipc = (window as any).electronAPI;
    }
  }

  log(log: Log) {
    if (this.ipc) {
      this.ipc.send(LOG, log);
    }
  }

  openUrl(url: string) {
    if (this.ipc) {
      this.ipc.send(OPEN_URL, { url: url });
    }
  }


}

@Injectable({
  providedIn: 'root',
})
export class ElectronService extends AbstractElectronService {

  // One IPC listener per channel: policy approvals are shared by the AI chat
  // (kind 'tool') and the tunnel dialog (kind 'tunnel'). Each consumer removes
  // only its own callbacks instead of stripping the other's.
  private toolApprovalListeners = new Set<(data: any) => void>();
  private tunnelApprovalListeners = new Set<(data: any) => void>();
  private policyApprovalDispatchReady = false;

  private ensurePolicyApprovalDispatch() {
    if (!this.ipc || this.policyApprovalDispatchReady) return;
    this.policyApprovalDispatchReady = true;
    this.ipc.on(POLICY_APPROVAL_PENDING, (_event: any, data: any) => {
      const listeners = data && data.kind === 'tunnel'
        ? this.tunnelApprovalListeners
        : this.toolApprovalListeners;
      for (const listener of Array.from(listeners)) {
        try { listener(data); } catch (_) { /* one consumer must not break the rest */ }
      }
    });
  }

  constructor(
    private secretStorage: SecretStorageService,
    private notification: NotificationService,

    private tabService: TabService,
  ) {
    super();
    this.initCommonListener();
  }

  //#region "Common"
  onLoadedEvent(eventName: string, callback: (data: string) => void) {
    if (this.ipc) {
      this.ipc.on(eventName, (event, data) => callback(data));
    }
  }

  /** Set once the boot-time config failure has been drawn — push and pull must not both draw it. */
  private startupErrorShown = false;

  private showStartupError(payload: {category?: string; error?: string} | null | undefined) {
    if (!payload || this.startupErrorShown) {
      return;
    }
    this.startupErrorShown = true;
    // Long-lived on purpose: this fires during bootstrap, before the user has any
    // other cue that the config was unreadable and the defaults loaded silently.
    this.notification.error('ERROR: ' + payload.error, 'OK', () => {}, 15000);
  }

  private initCommonListener() {
    this.ipc.on(ERROR, (event, data) => {
      this.log({ level: 'error:', message: data });
      if (data?.category === 'settings') {
        this.showStartupError(data);
      } else {
        this.notification.error('ERROR: ' + data.error);
      }
      if (data.category === 'winrm' && data.id) {
        this.tabService.connected(data.id);
      }
      return;
    });

    // Main sends that push once, at did-finish-load, and this service is built
    // lazily by Angular — on a slow boot the listener is registered after the
    // message was sent, and Electron drops undelivered IPC. Pull what main kept
    // so the error is not silently lost (the e2e case asserts exactly this).
    Promise.resolve()
      .then(() => this.ipc?.invoke(APP_STARTUP_ERROR))
      .then((pending) => this.showStartupError(pending))
      .catch(() => {});
  }


  //#endregion "Common"

  //#region "Settings"
  saveSetting(settings: MySettings) {
    if (this.ipc) {
      this.ipc.send(SETTINGS_SAVE, { data: settings });
    }
  }

  reloadSettings() {
    if (this.ipc) {
      this.ipc.send(SETTINGS_RELOAD, {});
    }
  }

  async getSettings(): Promise<any> {
    if (this.ipc) {
      return await this.ipc.invoke(SETTINGS_GET);
    }
    return undefined;
  }

  checkForUpdates() {
    if (this.ipc) {
      this.ipc.send(CHECK_FOR_UPDATES, {});
    }
  }

  async sendAcpChat(command: string, args: string, model: string, messages: any[]): Promise<string> {
    if (this.ipc) {
      return await this.ipc.invoke(ACP_SEND, { command, args, model, messages });
    }
    throw new Error('Electron IPC not available');
  }

  async fetchAiModels(apiUrl: string, token: string): Promise<string[]> {
    if (this.ipc) {
      return await this.ipc.invoke(AI_FETCH_MODELS, { apiUrl, token });
    }
    throw new Error('Electron IPC not available');
  }

  async fetchAcpModels(command: string, args: string): Promise<string[]> {
    if (this.ipc) {
      return await this.ipc.invoke(ACP_FETCH_MODELS, { command, args });
    }
    throw new Error('Electron IPC not available');
  }

  // P1-5: kill the backend ACP process for a stale (command, args, model)
  // triple, e.g. after the user switches model. Fire-and-forget safe.
  async closeAcpSession(command: string, args: string, model: string): Promise<void> {
    if (this.ipc) {
      try {
        await this.ipc.invoke(ACP_CLOSE, { command, args, model });
      } catch (_) {
        // ignore — backend already gone or session never existed
      }
    }
  }

  async sendAiChat(apiUrl: string, token: string, model: string, messages: any[], chatSessionId?: string | null): Promise<any> {
    if (this.ipc) {
      return await this.ipc.invoke(AI_SEND_CHAT, { apiUrl, token, model, messages, chatSessionId: chatSessionId || null });
    }
    throw new Error('Electron IPC not available');
  }

  // Read a user-attached local file for @file chat context.
  async readContextFile(filePath: string): Promise<{ success: boolean; content?: string; truncated?: boolean; bytes?: number; error?: string }> {
    if (this.ipc) {
      return await this.ipc.invoke(AI_READ_CONTEXT_FILE, { filePath });
    }
    throw new Error('Electron IPC not available');
  }

  async sendAiWithTools(apiUrl: string, token: string, model: string, messages: any[], crossSessionAccess: boolean = false, useContext: boolean = true, chatSessionId?: string | null, activeTabId?: string | null): Promise<any> {
    if (this.ipc) {
      return await this.ipc.invoke(AI_SEND_WITH_TOOLS, { apiUrl, token, model, messages, crossSessionAccess, useContext, chatSessionId, activeTabId: activeTabId || null });
    }
    throw new Error('Electron IPC not available');
  }
  //#region "AI Streaming"
  // Streaming chat: chunks arrive on AI_WEB_CHUNK ({chunk}/{full}/{done}),
  // the promise settles with {content} when the stream ends (or rejects).
  async sendAiChatStream(apiUrl: string, token: string, model: string, messages: any[], chatSessionId?: string | null): Promise<any> {
    if (this.ipc) {
      return await this.ipc.invoke(AI_SEND_CHAT_STREAM, { apiUrl, token, model, messages, chatSessionId: chatSessionId || null });
    }
    throw new Error('Electron IPC not available');
  }

  onWebChunk(callback: (data: { chunk?: string; full?: string; done?: boolean }) => void) {
    if (this.ipc) {
      this.ipc.on(AI_WEB_CHUNK, (event: any, data: any) => callback(data));
    }
  }

  removeWebChunkListeners() {
    if (this.ipc) {
      this.ipc.removeAllListeners(AI_WEB_CHUNK);
    }
  }
  //#endregion "AI Streaming"
  //#endregion "Settings"



  //#region "Profiles"
  async saveProfiles(encryptedProfiles: string) {
    if (this.ipc) {
      await this.ipc.send(PROFILES_SAVE, { data: encryptedProfiles });
    }
  }

  reloadProfiles() {
    if (this.ipc) {
      this.ipc.send(PROFILES_RELOAD, {});
    }
  }

  //#endregion "Profiles"


  //#region "Secrets"
  async masterKeyExists(): Promise<boolean> {
    if (this.ipc) {
      return await this.ipc.invoke(MASTERKEY_EXISTS);
    }
    return false;
  }

  async matchMasterKey(input: string): Promise<boolean> {
    if (this.ipc) {
      return await this.ipc.invoke(MASTERKEY_MATCH, input);
    }
    return false;
  }

  /** Atomic master-key change + full re-encrypt, done in the main process. */
  async changeMasterKey(oldPassword: string, newPassword: string): Promise<{ok: boolean; reason?: string; file?: string}> {
    if (this.ipc) {
      return await this.ipc.invoke(MASTERKEY_CHANGE, { oldPassword, newPassword });
    }
    return { ok: false, reason: 'no-ipc' };
  }

  async encrypt(data: any): Promise<string | null> {
    if (this.ipc) {
      return await this.ipc.invoke(CRYPTO_ENCRYPT, data);
    }
    return null;
  }

  async decrypt(ciphertext: string): Promise<string | null> {
    if (this.ipc) {
      return await this.ipc.invoke(CRYPTO_DECRYPT, ciphertext);
    }
    return null;
  }

  async setPassword(masterKey: string) {
    if (this.ipc) {
      await this.ipc.invoke(SAVE_MASTERKEY, masterKey);
    }
  }

  async deletePassword() {
    if (this.ipc) {
      await this.ipc.invoke(DELETE_MASTERKEY);
    }
  }

  onMasterKeyChanged(callback: () => void): () => void {
    if (this.ipc) {
      const handler = () => callback();
      this.ipc.on(MASTER_KEY_CHANGED, handler);
      return () => this.ipc.removeAllListeners(MASTER_KEY_CHANGED);
    }
    return () => {};
  }

  async saveSecrets(encryptedSecrets: string) {
    if (this.ipc) {
      await this.ipc.send(SECRETS_SAVE, { data: encryptedSecrets });
    }
  }

  reloadSecrets() {
    if (this.ipc) {
      this.ipc.send(SECRETS_RELOAD, {});
    }
  }
  //#endregion "Secrets"




  //#region "Cloud"
  async saveCloud(encrypted: string) {
    if (this.ipc) {
      await this.ipc.send(CLOUD_SAVE, { data: encrypted });
    }
  }

  reloadCloud() {
    if (this.ipc) {
      this.ipc.send(CLOUD_RELOAD, {});
    }
  }

  async downloadCloud(cloudSettings: CloudSettings, strategy?: string): Promise<CloudResponse | undefined> {
    if (this.ipc) {

      let cloud = this.prepareCloudSettings(cloudSettings);
      if (!cloud) {
        this.log({ level: 'error', message: "Invalid Cloud Settings" });
        return undefined;
      }

      return this.ipc.invoke(CLOUD_DOWNLOAD, strategy ? { data: cloud, strategy } : { data: cloud });
    }
    return undefined;
  }

  async uploadCloud(cloudSettings: CloudSettings, strategy?: string): Promise<CloudResponse | undefined> {
    if (this.ipc) {

      let cloud = this.prepareCloudSettings(cloudSettings);
      if (!cloud) {
        this.log({ level: 'error', message: "Invalid Cloud Settings" });
        return undefined;
      }
      return await this.ipc.invoke(CLOUD_UPLOAD, strategy ? { data: cloud, strategy } : { data: cloud });
    }
    return undefined;
  }

  async backupSettings(items: string[]): Promise<CloudResponse | undefined> {
    if (this.ipc) {
      return await this.ipc.invoke(SETTING_BACKUP, { items });
    }
    return undefined;
  }

  async restoreSettings(): Promise<CloudResponse | undefined> {
    if (this.ipc) {
      return await this.ipc.invoke(SETTING_BACKUP_RESTORE, {});
    }
    return undefined;
  }

  private prepareCloudSettings(cloudSettings: CloudSettings): CloudSettings | undefined {
    if (!resolveLoginPassword(cloudSettings, cloudSettings, this.secretStorage, m => this.log(m))) {
      return undefined;
    }
    return cloudSettings;

  }

  //#endregion "Cloud"

  //#region "Proxies"
  async saveProxies(proxies: any) {
    if (this.ipc) {
      await this.ipc.send(PROXIES_SAVE, { data: proxies });
    }
  }

  reloadProxies() {
    if (this.ipc) {
      this.ipc.send(PROXIES_RELOAD, {});
    }
  }
  //#endregion "Proxies"

  //#region "ACP"
  onAcpChunk(callback: (data: { chunk: string }) => void) {
    if (this.ipc) {
      this.ipc.on('acp.chunk', (event: any, data: any) => callback(data));
    }
  }

  removeAcpChunkListeners() {
    if (this.ipc) {
      this.ipc.removeAllListeners('acp.chunk');
    }
  }
  //#endregion "ACP"

  //#region "AI Tool Progress"
  onToolProgress(callback: (data: any) => void) {
    if (this.ipc) {
      this.ipc.on(AI_TOOL_PROGRESS, (event: any, data: any) => callback(data));
    }
  }

  removeToolProgressListeners() {
    if (this.ipc) {
      this.ipc.removeAllListeners(AI_TOOL_PROGRESS);
    }
  }
  //#endregion "AI Tool Progress"

  //#region "Command Approval"
  onCommandPending(callback: (data: any) => void) {
    if (this.ipc) {
      this.ensurePolicyApprovalDispatch();
      this.toolApprovalListeners.add(callback);
    }
  }

  removeCommandPendingListeners() {
    this.toolApprovalListeners.clear();
  }

  approveCommand(requestId: string, trustSource = false) {
    if (this.ipc) {
      this.ipc.send(POLICY_APPROVAL_APPROVED, { requestId, trustSource });
    }
  }

  rejectCommand(requestId: string) {
    if (this.ipc) {
      this.ipc.send(POLICY_APPROVAL_REJECTED, { requestId });
    }
  }

  // P1-1: tell the backend to abort the in-flight agent run for this chat.
  // Fire-and-forget — the backend loop/HTTP/tools all observe the signal.
  cancelAiChat(chatSessionId?: string | null) {
    if (this.ipc) {
      try {
        this.ipc.send(AI_CANCEL_CHAT, { chatSessionId: chatSessionId || null });
      } catch (_) {
        // ignore — backend already gone or channel unavailable
      }
    }
  }
  //#endregion "Command Approval"

  //#region "Tunnels"
  async listTunnels(): Promise<any[]> {
    if (this.ipc) {
      const list = await this.ipc.invoke(TUNNELS_LIST);
      return Array.isArray(list) ? list : [];
    }
    return [];
  }

  async startTunnel(tunnelId: string): Promise<any> {
    if (this.ipc) {
      return await this.ipc.invoke(TUNNELS_START, { tunnelId });
    }
    return undefined;
  }

  async stopTunnel(tunnelId: string): Promise<boolean> {
    if (this.ipc) {
      return !!(await this.ipc.invoke(TUNNELS_STOP, { tunnelId }));
    }
    return false;
  }

  async stopAllTunnels(): Promise<void> {
    if (this.ipc) {
      await this.ipc.invoke(TUNNELS_STOP_ALL);
    }
  }

  onTunnelStatusChanged(callback: (list: any[]) => void) {
    if (this.ipc) {
      this.ipc.on(TUNNELS_STATUS_CHANGED, (event: any, data: any) => callback(data));
    }
  }

  removeTunnelStatusChangedListeners() {
    if (this.ipc) {
      this.ipc.removeAllListeners(TUNNELS_STATUS_CHANGED);
    }
  }

  onTunnelApprovalRequest(callback: (request: {
    requestId: string; tunnelId: string; tunnelName: string;
    srcIP: string; srcPort: number; dstPort: number;
  }) => void) {
    if (this.ipc) {
      this.ensurePolicyApprovalDispatch();
      this.tunnelApprovalListeners.add(callback);
    }
  }

  removeTunnelApprovalRequestListeners() {
    this.tunnelApprovalListeners.clear();
  }

  resolveTunnelApproval(requestId: string, approved: boolean, trustSource = false) {
    if (this.ipc) {
      this.ipc.send(approved ? POLICY_APPROVAL_APPROVED : POLICY_APPROVAL_REJECTED, { requestId, trustSource });
    }
  }

  /**
   * Which ciphertext envelope each encrypted store is in. Reading always works;
   * this only tells the UI whether an upgrade would still buy authentication.
   */
  // ── External plugin RPC (#289) ────────────────────────────────────────────
  // A plugin lives in a sandboxed iframe with no bridge of its own; these are
  // the host-side calls its frame is allowed to cause. The channel decision is
  // made in the main process — see adapter/ipc/pluginRpc.js.

  get pluginPlatform(): string {
    return (this.ipc as any)?.platform || 'unknown';
  }

  /**
   * URL for a plugin's sandboxed frame. The code is served from main over
   * `yaet-plugin://` — the renderer never receives the bundle itself.
   */
  async pluginFrameSession(pluginId: string): Promise<{ url: string; token: string } | null> {
    if (!this.ipc) return null;
    return this.ipc.invoke('plugins.frameSession', pluginId);
  }

  async readPluginFrontend(pluginId: string): Promise<string | null> {
    if (!this.ipc) return null;
    return this.ipc.invoke('plugins.readFrontend', pluginId);
  }

  async getPluginsManifest(): Promise<any> {
    if (!this.ipc) return null;
    return this.ipc.invoke('plugins.getMergedManifest');
  }

  async pluginRpc(request: { pluginId: string; kind: string; channel: string; data?: unknown }): Promise<any> {
    if (!this.ipc) return { ok: false, error: { code: 'NO_BRIDGE', message: 'IPC unavailable' } };
    return this.ipc.invoke('plugins.rpc', request);
  }

  pluginRpcSend(request: { pluginId: string; kind: string; channel: string; data?: unknown }): void {
    if (!this.ipc) return;
    this.ipc.send('plugins.rpcSend', request);
  }

  onPluginChannel(channel: string, cb: (data: unknown) => void): void {
    if (!this.ipc) return;
    this.ipc.on(channel, (_event: any, data: any) => cb(data));
  }

  offPluginChannel(channel: string): void {
    if (!this.ipc) return;
    this.ipc.removeAllListeners(channel);
  }

  async getCipherStatus(): Promise<{ current: number; files: { file: string; version: number }[]; legacy: { file: string; version: number }[] } | null> {
    if (!this.ipc) return null;
    try {
      return await this.ipc.invoke(CIPHER_STATUS);
    } catch (e) {
      return null;
    }
  }

  async upgradeCipher(dryRun = false): Promise<any> {
    if (!this.ipc) return null;
    return this.ipc.invoke(CIPHER_UPGRADE, { dryRun });
  }

  async getPolicy(): Promise<any> {
    if (!this.ipc) return null;
    return this.ipc.invoke(POLICY_GET);
  }

  async setBuiltinPolicyDecision(id: string, decision: 'allow' | 'deny' | 'ask'): Promise<any> {
    if (!this.ipc) return null;
    return this.ipc.invoke(POLICY_SET_BUILTIN_DECISION, { id, decision });
  }

  async revokeGrant(id: string): Promise<any> {
    if (!this.ipc) return null;
    return this.ipc.invoke(POLICY_REVOKE_GRANT, { id });
  }

  async revokeGrantPrefix(prefix: string): Promise<any> {
    if (!this.ipc) return null;
    return this.ipc.invoke(POLICY_REVOKE_GRANT_PREFIX, { prefix });
  }

  async saveTunnels(encrypted: string) {
    if (this.ipc) {
      await this.ipc.send(TUNNELS_SAVE, { data: encrypted });
    }
  }

  reloadTunnels() {
    if (this.ipc) {
      this.ipc.send(TUNNELS_RELOAD, {});
    }
  }
  //#endregion "Tunnels"

  //#region "KnownHosts (A3)"
  async listKnownHosts(): Promise<any[]> {
    if (this.ipc) {
      const list = await this.ipc.invoke(KNOWN_HOSTS_LIST);
      return Array.isArray(list) ? list : [];
    }
    return [];
  }

  async addKnownHost(entry: { host: string; port: number; keyType: string; base64: string }): Promise<any> {
    if (this.ipc) {
      return await this.ipc.invoke(KNOWN_HOSTS_ADD, entry);
    }
    return undefined;
  }

  async removeKnownHost(entry: { host?: string; port?: number; keyType?: string }): Promise<any> {
    if (this.ipc) {
      return await this.ipc.invoke(KNOWN_HOSTS_REMOVE, entry);
    }
    return undefined;
  }

  async importKnownHosts(): Promise<{ added: number; skipped: number; file: string | null }> {
    if (this.ipc) {
      return await this.ipc.invoke(KNOWN_HOSTS_IMPORT);
    }
    return { added: 0, skipped: 0, file: null };
  }

  onHostKeyPrompt(callback: (prompt: {
    id: string; status: string; leg: string; host: string; port: number;
    keyType: string; base64: string; sha256: string; md5: string; randomart: string;
  }) => void) {
    if (this.ipc) {
      this.ipc.on(SSH_HOSTKEY_PROMPT, (event: any, data: any) => callback(data));
    }
  }

  removeHostKeyPromptListeners() {
    if (this.ipc) {
      this.ipc.removeAllListeners(SSH_HOSTKEY_PROMPT);
    }
  }
  //#endregion "KnownHosts (A3)"
}
