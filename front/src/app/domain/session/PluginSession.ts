import {Profile} from '../profile/Profile';
import {TabService} from '../../services/tab.service';
import {Session} from './Session';
import {SecretStorageService} from '../../services/secret-storage.service';
import {resolveSecretToConfig} from '../../utils/SecretResolver';

declare const window: any;

/**
 * Generic session for bundled plugins.
 *
 * Uses IPC channel names from the plugin manifest to open/close sessions.
 * Registers listeners for disconnect and error events from the backend.
 */
type PluginChannels = {
  open: string;
  close: string;
  disconnect: string;
  errorCategory: string;
  openIsInvoke?: boolean;
  /**
   * Set for **external** plugins: their backend lives in another process and is
   * reachable only through `plugins.rpc` (the app document's IPC bridge allows
   * bundled plugin channels and nothing else). Without this the open/close
   * requests were silently dropped by the preload and the tab stayed black.
   */
  pluginId?: string | null;
};

export class PluginSession extends Session {
  private channels: PluginChannels;
  private profileData: any;
  private cleanupFns: (() => void)[] = [];
  private lastOpenData: any = null;

  constructor(
    profile: Profile,
    profileType: string,
    tabService: TabService,
    channels: PluginChannels,
    profileData: any,
    private secretStorage: SecretStorageService,
  ) {
    super(profile, profileType, tabService);
    this.channels = channels;
    this.profileData = profileData;
  }

  /** Route a plugin request through the gate that accepts external plugins. */
  private channelSend(channel: string, data: unknown): void {
    const ipc = (window as any).electronAPI;
    if (!ipc) return;
    if (this.channels.pluginId) {
      ipc.pluginRpcSend({pluginId: this.channels.pluginId, kind: 'send', channel, data});
      return;
    }
    ipc.send(channel, data);
  }

  private async channelInvoke(channel: string, data: unknown): Promise<any> {
    const ipc = (window as any).electronAPI;
    if (!ipc) return null;
    if (this.channels.pluginId) {
      const reply = await ipc.pluginRpc({pluginId: this.channels.pluginId, kind: 'invoke', channel, data});
      if (reply && reply.ok === false) {
        throw Object.assign(new Error((reply.error && reply.error.message) || 'plugin call failed'),
          {code: reply.error && reply.error.code});
      }
      return reply ? reply.data : null;
    }
    return ipc.invoke(channel, data);
  }

  override async open(): Promise<void> {
    const ipc = (window as any).electronAPI;
    if (ipc) {
      const config: any = {
        readyTimeout: 30000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 5,
      };

      Object.assign(config, this.profileData);

      if (!resolveSecretToConfig(config, this.profileData, this.secretStorage, (m) => console.log('[PluginSession]', m))) {
        console.error('[PluginSession] Secret resolution failed');
        return;
      }

      const data: any = {
        id: this.id,
        config,
      };
      // Forward the UI-captured pty size so the backend shell starts
      // with the real geometry instead of the 80x24 default.
      const pending = this.pendingTerminalSize;
      if (pending && pending.cols > 0 && pending.rows > 0) {
        data.cols = pending.cols;
        data.rows = pending.rows;
      }
      if (this.profile?.proxyId) {
        data.proxyId = this.profile.proxyId;
      }
      if (this.profileData.initPath) {
        data.initPath = this.profileData.initPath;
      }
      if (this.profileData.initCmd) {
        data.initCmd = this.profileData.initCmd;
      }
      if (this.profileData.jumper) {
        data.jumper = this.profileData.jumper;
      }
      this.lastOpenData = data;

      if (this.channels.openIsInvoke) {
        try {
          await this.channelInvoke(this.channels.open, data);
        } catch (e) {
          console.error('[PluginSession] Failed to open session:', e);
          this.tabService.removeById(this.id);
          return;
        }
      } else {
        this.channelSend(this.channels.open, data);
      }

      // Listen for disconnect events from the backend
      const disconnectHandler = (_event: any, resp: any) => {
        if (resp?.id === this.id) {
          this.tabService.disconnected(this.id);
        }
      };
      // External plugins get their events forwarded by the host process on the
      // core channels; their own channel names are not in the app document's
      // IPC allowlist, so subscribing here would just install a dead listener.
      if (!this.channels.pluginId) {
        ipc.on(this.channels.disconnect, disconnectHandler);
        this.cleanupFns.push(() => ipc.removeAllListeners(this.channels.disconnect));
      }

      // Listen for error events from the backend.
      // A3: host-key failures are owned by the HostKeyApprovalService modal
      // flow (approve → retry, deny → abort) — never tear down the tab here.
      const errorHandler = (_event: any, resp: any) => {
        if (resp?.category === this.channels.errorCategory && resp?.id === this.id) {
          if (resp?.code === 'HOST_KEY_UNKNOWN' || resp?.code === 'HOST_KEY_CHANGED') return;
          this.tabService.removeById(this.id);
        }
      };
      ipc.on('error', errorHandler);
      this.cleanupFns.push(() => ipc.removeAllListeners('error'));
    }
    super.open();
  }

  /**
   * Re-send the last open request (host-key approval retry), optionally
   * merged with extra fields such as a one-shot `trustOnce` key.
   */
  reopen(extra?: Record<string, unknown>): void {
    const ipc = (window as any).electronAPI;
    if (ipc && this.lastOpenData) {
      this.channelSend(this.channels.open, { ...this.lastOpenData, ...(extra || {}) });
    }
  }

  override close(): void {
    const ipc = (window as any).electronAPI;
    if (ipc) {
      this.channelSend(this.channels.close, {id: this.id});
    }
    // Clean up IPC listeners
    for (const fn of this.cleanupFns) fn();
    this.cleanupFns = [];
    super.close();
  }
}
