/**
 * Host side of a plugin's sandboxed iframe (#289).
 *
 * One instance per frame. Responsibilities, in order of importance:
 *
 *  1. build the frame document — plugin code + the frame client — so the plugin
 *     never shares the app's document, preload or `window.electronAPI`
 *  2. hold the per-frame token and drop any message that does not carry it, so
 *     one plugin cannot talk to another plugin's bridge
 *  3. check the requested channel against that plugin's manifest **before**
 *     forwarding, and let the main process check it again (`plugins.rpc`)
 *  4. relay events for the `on` channels the plugin subscribed to, and answer
 *     form value/validate requests
 *
 * The allowlist here is a convenience (fast, local refusal), not the security
 * boundary: `plugins.rpc` decides. Anything that only relies on this file is
 * decoration.
 */
import { Injectable, NgZone } from '@angular/core';
import { ElectronService } from '../../services/electron/electron.service';

export interface PluginFrameInit {
  pluginId: string;
  /** custom element the plugin defines, from its manifest.frontend */
  element: string;
  mode: 'session' | 'form';
  profileType?: string;
  sessionId?: string;
  /** plain-data profile bodies keyed by profile type (see plugin contract) */
  profileTypes?: Record<string, unknown>;
  formValue?: unknown;
}

interface MergedManifestPlugin {
  source?: string;
  ipc?: { send?: string[]; invoke?: string[]; on?: string[] };
  frontend?: { entry?: string; profileFormElement?: string; sessionElement?: string };
}

@Injectable({ providedIn: 'root' })
export class PluginFrameBridgeService {
  private manifest: Record<string, MergedManifestPlugin> | null = null;

  constructor(private electron: ElectronService, private zone: NgZone) {}

  private async loadManifest(): Promise<Record<string, MergedManifestPlugin>> {
    if (this.manifest) return this.manifest;
    try {
      const merged = await this.electron.getPluginsManifest();
      this.manifest = (merged && merged.plugins) || {};
    } catch {
      this.manifest = {};
    }
    return this.manifest!;
  }

  private declared(plugin: MergedManifestPlugin | undefined, kind: 'invoke' | 'send' | 'on', channel: string): boolean {
    // The merged manifest calls this `ipcChannels`; reading `ipc` here silently
    // refused every declared channel, which made every external plugin look like
    // it had failed to start. Accept both shapes: older manifest files exist.
    const source: any = (plugin as any)?.ipcChannels || (plugin as any)?.ipc;
    const list = source?.[kind];
    return Array.isArray(list) && list.includes(channel);
  }

  /**
   * Create a bridge bound to `iframe`, load the plugin into it, and resolve once
   * the plugin has mounted its element.
   */
  async attach(iframe: HTMLIFrameElement, init: PluginFrameInit): Promise<PluginFrameHandle> {
    const plugins = await this.loadManifest();
    const plugin = plugins[init.pluginId];
    if (!plugin || plugin.source !== 'external') {
      throw new Error(`Plugin '${init.pluginId}' is not an installed external plugin.`);
    }

    // The frame loads from `yaet-plugin://<id>/<token>/…`: the bundle is
    // hash-verified in main on every request and never enters this process, so
    // there is nothing here for a compromised renderer to rewrite.
    const frame = await this.electron.pluginFrameSession(init.pluginId);
    if (!frame || !frame.url) throw new Error(`Plugin '${init.pluginId}' has no frontend code.`);

    const token = frame.token;
    // allow-same-origin is what lets the frame load its own scripts — a custom
    // scheme in an opaque origin loads nothing at all. The origin is still
    // per-plugin, so `window.parent` and the app document stay unreadable.
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    iframe.setAttribute('referrerpolicy', 'no-referrer');

    const handle = new PluginFrameHandle({
      iframe,
      token,
      init,
      pluginId: init.pluginId,
      origin: `yaet-plugin://${init.pluginId}`,
      zone: this.zone,
      declared: (kind, channel) => this.declared(plugin, kind, channel),
      rpc: (request) => this.electron.pluginRpc(request),
      rpcSend: (request) => this.electron.pluginRpcSend(request),
      subscribe: (channel, cb) => this.electron.onPluginChannel(channel, cb),
      unsubscribe: (channel) => this.electron.offPluginChannel(channel),
      platform: this.electron.pluginPlatform,
    });

    iframe.setAttribute('src', frame.url);
    await handle.waitForReady();
    return handle;
  }
}

export class PluginFrameHandle {
  ready = false;
  readonly platform: string;

  private messageListener: (event: MessageEvent) => void;
  private subscriptions = new Map<string, (data: unknown) => void>();
  private formRequests = new Map<string, (value: unknown) => void>();
  private formChangeHandlers: Array<() => void> = [];
  private readyResolve!: () => void;
  private readyReject!: (err: Error) => void;
  private disposed = false;

  constructor(private options: {
    iframe: HTMLIFrameElement;
    token: string;
    init: PluginFrameInit;
    pluginId: string;
    /** The frame's own origin — the only sender whose messages we accept. */
    origin: string;
    zone: NgZone;
    declared: (kind: 'invoke' | 'send' | 'on', channel: string) => boolean;
    rpc: (request: any) => Promise<any>;
    rpcSend: (request: any) => void;
    subscribe: (channel: string, cb: (data: unknown) => void) => void;
    unsubscribe: (channel: string) => void;
    platform: string;
  }) {
    this.platform = options.platform;
    this.messageListener = (event: MessageEvent) => this.onMessage(event);
    window.addEventListener('message', this.messageListener);
  }

  waitForReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      setTimeout(() => {
        if (!this.ready) reject(new Error(`Plugin '${this.options.pluginId}' did not become ready.`));
      }, 15000);
    });
  }

  async getFormValue(): Promise<unknown> {
    const id = `form-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve) => {
      this.formRequests.set(id, resolve);
      this.post({ type: 'plugin:form-value', id });
      setTimeout(() => this.formRequests.delete(id), 5000);
    });
  }

  setFormValue(value: unknown): void {
    this.post({ type: 'plugin:form-set', value });
  }

  onFormChange(cb: () => void): void {
    this.formChangeHandlers.push(cb);
  }

  resize(height: number): void {
    this.post({ type: 'plugin:resize', height });
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener('message', this.messageListener);
    for (const channel of this.subscriptions.keys()) this.options.unsubscribe(channel);
    this.subscriptions.clear();
    this.formRequests.clear();
    this.formChangeHandlers = [];
    if (this.options.iframe) this.options.iframe.srcdoc = '';
  }

  private postInit(): void {
    const init = this.options.init;
    this.post({
      type: 'plugin:init',
      pluginId: init.pluginId,
      element: init.element,
      mode: init.mode,
      profileType: init.profileType || '',
      sessionId: init.sessionId || null,
      profileTypes: init.profileTypes || {},
      formValue: init.formValue ?? null,
      platform: this.options.platform,
    });
  }

  private post(message: Record<string, unknown>): void {
    if (this.disposed) return;
    try {
      this.options.iframe.contentWindow?.postMessage({ ...message, token: this.options.token }, '*');
    } catch {
      /* frame went away */
    }
  }

  private onMessage(event: MessageEvent): void {
    if (this.disposed) return;
    if (event.source !== this.options.iframe.contentWindow) return;
    if (event.origin !== this.options.origin) return;
    const data = event.data || {};
    if (data.token !== this.options.token) return;

    switch (data.type) {
      case 'plugin:booting':
        // The frame has evaluated the bundle and installed the client. Only now
        // can it act on an init message — posting earlier is dropped, because a
        // sandboxed frame has nothing listening until its scripts run.
        this.postInit();
        return;
      case 'plugin:ready':
        this.ready = true;
        this.options.zone.run(() => this.readyResolve?.());
        return;
      case 'plugin:error':
        this.options.zone.run(() => {
          if (!this.ready) this.readyReject?.(new Error(String(data.message || 'plugin failed')));
        });
        return;
      case 'plugin:form-changed':
        this.options.zone.run(() => this.formChangeHandlers.forEach((fn) => fn()));
        return;
      case 'plugin:form-result': {
        const resolve = this.formRequests.get(data.id);
        if (resolve) {
          this.formRequests.delete(data.id);
          this.options.zone.run(() => resolve(data.value));
        }
        return;
      }
      case 'plugin:call':
        void this.forwardCall(data);
        return;
      case 'plugin:subscribe':
        this.subscribe(data.channel);
        return;
      default:
        return;
    }
  }

  private async forwardCall(data: any): Promise<void> {
    const kind = data.kind === 'send' ? 'send' : 'invoke';
    const channel = typeof data.channel === 'string' ? data.channel : '';
    const reply = (payload: Record<string, unknown>) =>
      this.post({ type: 'plugin:call-result', id: data.id, ...payload });

    // Local refusal first (cheap and explicit); the main process is the judge.
    if (!channel || !this.options.declared(kind, channel)) {
      reply({
        ok: false,
        error: {
          code: 'PLUGIN_CHANNEL_DENIED',
          message: `Plugin '${this.options.pluginId}' did not declare '${channel}' in manifest.ipc.${kind}.`,
        },
      });
      return;
    }

    const request = { pluginId: this.options.pluginId, kind, channel, data: data.data };
    try {
      if (kind === 'send') {
        this.options.rpcSend(request);
        reply({ ok: true, data: null });
        return;
      }
      const result = await this.options.rpc(request);
      if (result && result.ok) reply({ ok: true, data: result.data === undefined ? null : result.data });
      else reply({ ok: false, error: (result && result.error) || { code: 'PLUGIN_CALL_FAILED', message: 'no response' } });
    } catch (err: any) {
      reply({ ok: false, error: { code: err?.code || 'PLUGIN_CALL_FAILED', message: err?.message || String(err) } });
    }
  }

  private subscribe(channel: string): void {
    if (typeof channel !== 'string' || this.subscriptions.has(channel)) return;
    if (!this.options.declared('on', channel)) return;
    const cb = (payload: unknown) => this.post({ type: 'plugin:event', channel, data: payload });
    this.subscriptions.set(channel, cb);
    this.options.subscribe(channel, cb);
  }
}


/**
 * The frame document. Inline everywhere: an opaque-origin frame cannot fetch from
 * the app, and keeping it self-contained means the app's CSP is untouched.
 */
