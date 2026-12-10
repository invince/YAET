import {ElectronService} from './electron.service';

describe('ElectronService (tunnels + common IPC, fake window.electronAPI)', () => {
  let service: ElectronService;
  let ipc: {
    sent: { channel: string; data: unknown }[];
    invoked: { channel: string; data: unknown }[];
    listened: string[];
    send: jasmine.Spy; invoke: jasmine.Spy; on: jasmine.Spy; removeAllListeners: jasmine.Spy;
  };

  beforeEach(() => {
    ipc = {
      sent: [], invoked: [], listened: [],
      send: jasmine.createSpy('send').and.callFake((channel: string, data: unknown) => {
        ipc.sent.push({ channel, data });
      }),
      invoke: jasmine.createSpy('invoke').and.callFake(async (channel: string, data: unknown) => {
        ipc.invoked.push({ channel, data });
        if (channel === 'tunnels.list') return [{ tunnelId: 't1' }];
        if (channel === 'tunnels.start') return { tunnelId: 't1', status: 'active' };
        if (channel === 'tunnels.stop') return true;
        return undefined;
      }),
      on: jasmine.createSpy('on').and.callFake((channel: string) => {
        ipc.listened.push(channel);
      }),
      removeAllListeners: jasmine.createSpy('removeAllListeners'),
    };
    (window as unknown as { electronAPI: unknown }).electronAPI = ipc;
    service = new ElectronService({} as never, {} as never, {} as never);
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('sends log and open-url through common channels', () => {
    service.log({ level: 'info', message: 'hi' } as never);
    service.openUrl('https://example.com');
    expect(ipc.sent.map(s => s.channel)).toEqual(['log', 'open-url']);
  });

  it('listTunnels returns the list, start/stop/stopAll round-trip', async () => {
    expect(await service.listTunnels()).toEqual([{ tunnelId: 't1' }]);
    expect(await service.startTunnel('t1')).toEqual({ tunnelId: 't1', status: 'active' });
    expect(await service.stopTunnel('t1')).toBeTrue();
    await service.stopAllTunnels();
    // initCommonListener() pulls a possibly-missed startup error on a microtask,
    // so the absolute call list depends on when that flush lands. Assert the
    // tunnel traffic, which is what this case is about.
    const tunnelCalls = ipc.invoked.filter(c => c.channel.startsWith('tunnels.'));
    expect(tunnelCalls.map(c => c.channel)).toEqual([
      'tunnels.list', 'tunnels.start', 'tunnels.stop', 'tunnels.stop-all',
    ]);
    expect(tunnelCalls[1]).toEqual({ channel: 'tunnels.start', data: { tunnelId: 't1' } });
  });

  it('listTunnels tolerates non-array payloads', async () => {
    ipc.invoke.and.callFake(async () => 'oops');
    expect(await service.listTunnels()).toEqual([]);
  });

  it('status listener registration and removal', () => {
    service.onTunnelStatusChanged(() => {});
    expect(ipc.listened).toContain('tunnels.status-changed');
    service.removeTunnelStatusChangedListeners();
    expect(ipc.removeAllListeners).toHaveBeenCalledWith('tunnels.status-changed');
  });

  it('proxies save/reload use their channels', async () => {
    await service.saveProxies({} as never);
    service.reloadProxies();
    expect(ipc.sent.map(s => s.channel)).toEqual(['proxies.save', 'proxies.reload']);
  });

  it('cancelAiChat fire-and-forget with and without session id', () => {
    service.cancelAiChat(null);
    service.cancelAiChat('chat-1');
    const cancels = ipc.sent.filter(s => s.channel === 'ai.cancel-chat');
    expect(cancels.length).toBe(2);
    expect(cancels[1]).toEqual({ channel: 'ai.cancel-chat', data: { chatSessionId: 'chat-1' } });
  });
});

/**
 * Full-surface coverage of the IPC wrappers.
 *
 * `window.electronAPI` is the boundary mocked here (the preload bridge is not
 * loaded in karma); everything below it is the real service. Handlers
 * registered with `ipc.on` are captured so tests can drive them like the main
 * process would, instead of asserting only that registration happened.
 */
describe('ElectronService (all IPC wrappers)', () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  type Handler = (...args: any[]) => void;

  function makeIpc() {
    const handlers = new Map<string, Handler[]>();
    const sent: { channel: string; data: any }[] = [];
    const invoked: { channel: string; data: any }[] = [];
    const removed: string[] = [];
    const ipc: any = {
      handlers, sent, invoked, removed, platform: 'linux',
      send: jasmine.createSpy('send').and.callFake((channel: string, data: any) => {
        sent.push({ channel, data });
      }),
      invoke: jasmine.createSpy('invoke').and.callFake(async (channel: string, data: any) => {
        invoked.push({ channel, data });
        switch (channel) {
          case 'settings.get': return { theme: 'dark' };
          case 'masterkey.exists': return true;
          case 'masterkey.match': return true;
          case 'masterkey.change': return { ok: true };
          case 'crypto.encrypt': return 'encrypted';
          case 'crypto.decrypt': return 'decrypted';
          case 'cloud.download': return { ok: true, data: 'downloaded' };
          case 'cloud.upload': return { ok: true, data: 'uploaded' };
          case 'setting.backup': return { ok: true };
          case 'cipher.status': return { current: 2, files: [], legacy: [] };
          case 'cipher.upgrade': return { upgraded: 1 };
          case 'policy.get': return { rules: [] };
          case 'policy.set-builtin-decision': return { ok: true };
          case 'policy.revoke-grant': return { ok: true };
          case 'policy.revoke-grant-prefix': return { ok: true };
          case 'known-hosts.list': return [{ host: 'h' }];
          case 'known-hosts.add': return { ok: true };
          case 'known-hosts.remove': return { ok: true };
          case 'known-hosts.import': return { added: 1, skipped: 0, file: 'f' };
          case 'plugins.frameSession': return { url: 'yaet-plugin://p', token: 'tok' };
          case 'plugins.readFrontend': return 'code';
          case 'plugins.getMergedManifest': return { plugins: {} };
          case 'plugins.rpc': return { ok: true, data: 42 };
          case 'acp.send': return 'acp reply';
          case 'ai.fetch-models': return ['m1'];
          case 'acp.fetch-models': return ['m2'];
          case 'ai.send-chat': return { content: 'hi' };
          case 'ai.read-context-file': return { success: true, content: 'ctx' };
          case 'ai.send-with-tools': return { content: 'tools' };
          case 'ai.send-chat-stream': return { content: 'stream' };
          case 'tunnels.list': return [{ tunnelId: 't' }];
          case 'tunnels.start': return { tunnelId: 't', status: 'active' };
          case 'tunnels.stop': return true;
          default: return undefined;
        }
      }),
      on: jasmine.createSpy('on').and.callFake((channel: string, cb: Handler) => {
        const list = handlers.get(channel) || [];
        list.push(cb);
        handlers.set(channel, list);
      }),
      removeAllListeners: jasmine.createSpy('removeAllListeners').and.callFake((channel: string) => {
        removed.push(channel);
      }),
    };
    return ipc;
  }

  function emit(ipc: any, channel: string, ...args: any[]) {
    for (const handler of ipc.handlers.get(channel) || []) handler(...args);
  }

  function makeService(ipc: any, overrides: { notification?: any; tabService?: any; secretStorage?: any } = {}) {
    (window as any).electronAPI = ipc;
    const notification = overrides.notification || {
      info: jasmine.createSpy('info'), warn: jasmine.createSpy('warn'),
      success: jasmine.createSpy('success'), error: jasmine.createSpy('error'),
    };
    const tabService = overrides.tabService || { connected: jasmine.createSpy('connected'), disconnected: jasmine.createSpy('disconnected') };
    const secretStorage = overrides.secretStorage || { findById: jasmine.createSpy('findById').and.returnValue(null) };
    const service = new ElectronService(secretStorage, notification, tabService);
    return { service, notification, tabService, secretStorage, ipc };
  }

  let ipc: any;
  let ctx: ReturnType<typeof makeService>;

  beforeEach(() => {
    ipc = makeIpc();
    ctx = makeService(ipc);
  });

  afterEach(() => {
    delete (window as any).electronAPI;
  });

  it('routes the ERROR channel: settings shows the long-lived startup error once', async () => {
    emit(ipc, 'error', {}, { category: 'settings', error: 'config unreadable' });
    emit(ipc, 'error', {}, { category: 'settings', error: 'config unreadable again' });

    expect(ctx.notification.error).toHaveBeenCalledTimes(1);
    expect(ctx.notification.error).toHaveBeenCalledWith('ERROR: config unreadable', 'OK', jasmine.any(Function), 15000);
    expect(ipc.sent.some((s: any) => s.channel === 'log')).toBeTrue();
  });

  it('routes the ERROR channel: other categories are a plain error notification', () => {
    emit(ipc, 'error', {}, { category: 'tunnel', error: 'boom' });
    expect(ctx.notification.error).toHaveBeenCalledWith('ERROR: boom');
  });

  it('marks a winrm tab connected when the ERROR payload names it', () => {
    emit(ipc, 'error', {}, { category: 'winrm', id: 'tab-7', error: 'x' });
    expect(ctx.tabService.connected).toHaveBeenCalledWith('tab-7');
  });

  it('pulls a startup error main kept because the listener was registered too late', async () => {
    ipc.invoke.and.callFake(async (channel: string) => channel === 'app.startup-error'
      ? { category: 'settings', error: 'missed push' }
      : undefined);
    const fresh = makeService(ipc);
    await flush();
    expect(fresh.notification.error).toHaveBeenCalledWith('ERROR: missed push', 'OK', jasmine.any(Function), 15000);
  });

  it('swallows a rejected startup-error pull', async () => {
    ipc.invoke.and.callFake(async (channel: string) => {
      if (channel === 'app.startup-error') throw new Error('gone');
      return undefined;
    });
    expect(() => makeService(ipc)).not.toThrow();
    await flush();
  });

  it('wires onLoadedEvent to the named channel and forwards only the payload', () => {
    const cb = jasmine.createSpy('cb');
    ctx.service.onLoadedEvent('profiles.loaded', cb);
    emit(ipc, 'profiles.loaded', { event: true }, 'payload');
    expect(cb).toHaveBeenCalledWith('payload');
  });

  it('settings save/reload/get/check-for-updates use their channels', async () => {
    ctx.service.saveSetting({} as any);
    ctx.service.reloadSettings();
    expect(await ctx.service.getSettings()).toEqual({ theme: 'dark' });
    ctx.service.checkForUpdates();
    expect(ipc.sent.map((s: any) => s.channel)).toEqual(['settings.save', 'settings.reload', 'check-for-updates']);
    expect(ipc.invoked.map((c: any) => c.channel)).toContain('settings.get');
  });

  it('ACP calls: send, fetch models, close (including a swallowed close failure)', async () => {
    expect(await ctx.service.sendAcpChat('cmd', '--args', 'model', [{ role: 'user' }])).toBe('acp reply');
    expect(await ctx.service.fetchAcpModels('cmd', '--args')).toEqual(['m2']);
    await ctx.service.closeAcpSession('cmd', '--args', 'model');
    expect(ipc.invoked.map((c: any) => c.channel)).toEqual(
      jasmine.arrayContaining(['acp.send', 'acp.fetch-models', 'acp.close']));
    expect(ipc.invoked.find((c: any) => c.channel === 'acp.send').data)
      .toEqual({ command: 'cmd', args: '--args', model: 'model', messages: [{ role: 'user' }] });

    ipc.invoke.and.rejectWith(new Error('backend gone'));
    await expectAsync(ctx.service.closeAcpSession('cmd', '--args', 'model')).toBeResolved();
  });

  it('AI calls: models, chat, context file, tools (defaults and explicit flags), stream', async () => {
    expect(await ctx.service.fetchAiModels('http://ai', 'tok')).toEqual(['m1']);
    expect(await ctx.service.sendAiChat('http://ai', 'tok', 'm', [], null)).toEqual({ content: 'hi' });
    expect(await ctx.service.readContextFile('/tmp/a.txt')).toEqual({ success: true, content: 'ctx' });
    expect(await ctx.service.sendAiWithTools('http://ai', 'tok', 'm', [])).toEqual({ content: 'tools' });
    expect(await ctx.service.sendAiWithTools('http://ai', 'tok', 'm', [], true, false, 'chat-1', 'tab-1'))
      .toEqual({ content: 'tools' });
    expect(await ctx.service.sendAiChatStream('http://ai', 'tok', 'm', [], 'chat-2')).toEqual({ content: 'stream' });

    const toolCalls = ipc.invoked.filter((c: any) => c.channel === 'ai.send-with-tools');
    expect(toolCalls[0].data).toEqual(jasmine.objectContaining({
      crossSessionAccess: false, useContext: true, chatSessionId: undefined, activeTabId: null,
    }));
    expect(toolCalls[1].data).toEqual(jasmine.objectContaining({
      crossSessionAccess: true, useContext: false, chatSessionId: 'chat-1', activeTabId: 'tab-1',
    }));
    expect(ipc.invoked.find((c: any) => c.channel === 'ai.send-chat').data.chatSessionId).toBeNull();
  });

  it('streaming listeners: onWebChunk forwards data and removeWebChunkListeners cleans up', () => {
    const cb = jasmine.createSpy('cb');
    ctx.service.onWebChunk(cb);
    emit(ipc, 'ai.web-chunk', {}, { chunk: 'a', done: false });
    expect(cb).toHaveBeenCalledWith({ chunk: 'a', done: false });
    ctx.service.removeWebChunkListeners();
    expect(ipc.removed).toContain('ai.web-chunk');
  });

  it('profiles save (awaited send) and reload', async () => {
    await ctx.service.saveProfiles('ciphertext');
    ctx.service.reloadProfiles();
    expect(ipc.sent).toEqual([
      { channel: 'profiles.save', data: { data: 'ciphertext' } },
      { channel: 'profiles.reload', data: {} },
    ]);
  });

  it('master-key operations use the expected channels', async () => {
    expect(await ctx.service.masterKeyExists()).toBeTrue();
    expect(await ctx.service.matchMasterKey('pw')).toBeTrue();
    expect(await ctx.service.changeMasterKey('old', 'new')).toEqual({ ok: true });
    expect(await ctx.service.encrypt({ a: 1 })).toBe('encrypted');
    expect(await ctx.service.decrypt('cipher')).toBe('decrypted');
    await ctx.service.setPassword('master');
    await ctx.service.deletePassword();

    expect(ipc.invoked.map((c: any) => c.channel)).toEqual(jasmine.arrayContaining([
      'masterkey.exists', 'masterkey.match', 'masterkey.change',
      'crypto.encrypt', 'crypto.decrypt', 'masterkey.save', 'masterkey.delete',
    ]));
    expect(ipc.invoked.find((c: any) => c.channel === 'masterkey.match').data).toBe('pw');
    expect(ipc.invoked.find((c: any) => c.channel === 'masterkey.change').data)
      .toEqual({ oldPassword: 'old', newPassword: 'new' });
  });

  it('onMasterKeyChanged invokes the callback and returns a cleanup that removes the channel', () => {
    const cb = jasmine.createSpy('cb');
    const dispose = ctx.service.onMasterKeyChanged(cb);
    emit(ipc, 'masterkey-changed');
    expect(cb).toHaveBeenCalledTimes(1);
    dispose();
    expect(ipc.removeAllListeners).toHaveBeenCalledWith('masterkey-changed');
  });

  it('secrets save/reload', async () => {
    await ctx.service.saveSecrets('sec');
    ctx.service.reloadSecrets();
    expect(ipc.sent).toEqual([
      { channel: 'secrets.save', data: { data: 'sec' } },
      { channel: 'secrets.reload', data: {} },
    ]);
  });

  it('cloud save/reload/download/upload/backup', async () => {
    await ctx.service.saveCloud('cloud-cipher');
    ctx.service.reloadCloud();
    expect(await ctx.service.downloadCloud({} as any)).toEqual({ ok: true, data: 'downloaded' } as any);
    expect(await ctx.service.uploadCloud({} as any)).toEqual({ ok: true, data: 'uploaded' } as any);
    expect(await ctx.service.backupSettings(['profiles', 'secrets'])).toEqual({ ok: true } as any);

    expect(ipc.sent.map((s: any) => s.channel)).toEqual(['cloud.save', 'cloud.reload']);
    expect(ipc.invoked.find((c: any) => c.channel === 'cloud.upload').data)
      .toEqual({ data: jasmine.objectContaining({}) });
  });

  it('cloud upload/download refuse when the secret cannot be resolved', async () => {
    const secretStorage = { findById: jasmine.createSpy('findById').and.returnValue(null) };
    const fresh = makeService(ipc, { secretStorage });
    const settings = { authType: 'secret', secretId: 'missing' } as any;

    expect(await fresh.service.downloadCloud(settings)).toBeUndefined();
    expect(await fresh.service.uploadCloud(settings)).toBeUndefined();
    expect(ipc.invoked.some((c: any) => c.channel === 'cloud.download')).toBeFalse();
    expect(ipc.sent.filter((s: any) => s.channel === 'log').length).toBe(4);
  });

  it('ACP chunk + tool progress listeners wire, forward and clean up', () => {
    const acp = jasmine.createSpy('acp');
    const tool = jasmine.createSpy('tool');
    ctx.service.onAcpChunk(acp);
    ctx.service.onToolProgress(tool);
    emit(ipc, 'acp.chunk', {}, { chunk: 'x' });
    emit(ipc, 'ai.tool-progress', {}, { tool: 'read' });
    expect(acp).toHaveBeenCalledWith({ chunk: 'x' });
    expect(tool).toHaveBeenCalledWith({ tool: 'read' });

    ctx.service.removeAcpChunkListeners();
    ctx.service.removeToolProgressListeners();
    expect(ipc.removed).toEqual(jasmine.arrayContaining(['acp.chunk', 'ai.tool-progress']));
  });

  it('dispatches policy approval events to tool and tunnel listeners separately', () => {
    const tool = jasmine.createSpy('tool');
    const tunnel = jasmine.createSpy('tunnel');
    ctx.service.onCommandPending(tool);
    ctx.service.onTunnelApprovalRequest(tunnel);

    emit(ipc, 'policy.approval-pending', {}, { kind: 'tool', requestId: 'r1' });
    expect(tool).toHaveBeenCalledWith({ kind: 'tool', requestId: 'r1' });
    expect(tunnel).not.toHaveBeenCalled();

    emit(ipc, 'policy.approval-pending', {}, { kind: 'tunnel', requestId: 'r2' });
    expect(tunnel).toHaveBeenCalledWith({ kind: 'tunnel', requestId: 'r2' });

    ctx.service.removeCommandPendingListeners();
    ctx.service.removeTunnelApprovalRequestListeners();
    tool.calls.reset();
    tunnel.calls.reset();
    emit(ipc, 'policy.approval-pending', {}, { kind: 'tool' });
    emit(ipc, 'policy.approval-pending', {}, { kind: 'tunnel' });
    expect(tool).not.toHaveBeenCalled();
    expect(tunnel).not.toHaveBeenCalled();
  });

  it('one throwing approval listener does not break the others', () => {
    const second = jasmine.createSpy('second');
    ctx.service.onCommandPending(() => { throw new Error('consumer bug'); });
    ctx.service.onCommandPending(second);
    emit(ipc, 'policy.approval-pending', {}, { kind: 'tool' });
    expect(second).toHaveBeenCalled();
  });

  it('approve/reject command and tunnel decisions go out on the policy channels', () => {
    ctx.service.approveCommand('r1');
    ctx.service.approveCommand('r2', true);
    ctx.service.rejectCommand('r3');
    ctx.service.resolveTunnelApproval('r4', true, true);
    ctx.service.resolveTunnelApproval('r5', false);
    expect(ipc.sent).toEqual([
      { channel: 'policy.approval-approved', data: { requestId: 'r1', trustSource: false } },
      { channel: 'policy.approval-approved', data: { requestId: 'r2', trustSource: true } },
      { channel: 'policy.approval-rejected', data: { requestId: 'r3' } },
      { channel: 'policy.approval-approved', data: { requestId: 'r4', trustSource: true } },
      { channel: 'policy.approval-rejected', data: { requestId: 'r5', trustSource: false } },
    ]);
  });

  it('cancelAiChat tolerates a send that throws', () => {
    ipc.send.and.throwError('channel gone');
    expect(() => ctx.service.cancelAiChat('chat-1')).not.toThrow();
  });

  it('tunnel wrappers: list non-array, start/stop/stopAll, status listener', async () => {
    expect(await ctx.service.listTunnels()).toEqual([{ tunnelId: 't' }]);
    expect(await ctx.service.startTunnel('t')).toEqual({ tunnelId: 't', status: 'active' });
    expect(await ctx.service.stopTunnel('t')).toBeTrue();
    await ctx.service.stopAllTunnels();

    ipc.invoke.and.callFake(async (channel: string) => channel === 'tunnels.list' ? 'nope' : 0);
    expect(await ctx.service.listTunnels()).toEqual([]);
    expect(await ctx.service.stopTunnel('t')).toBeFalse();

    const cb = jasmine.createSpy('cb');
    ctx.service.onTunnelStatusChanged(cb);
    emit(ipc, 'tunnels.status-changed', {}, [{ id: 1 }]);
    expect(cb).toHaveBeenCalledWith([{ id: 1 }]);
    ctx.service.removeTunnelStatusChangedListeners();
    expect(ipc.removed).toContain('tunnels.status-changed');
  });

  it('plugin surface: platform, frame session, frontend, manifest, rpc, channels', async () => {
    expect(ctx.service.pluginPlatform).toBe('linux');
    expect(await ctx.service.pluginFrameSession('p')).toEqual({ url: 'yaet-plugin://p', token: 'tok' });
    expect(await ctx.service.readPluginFrontend('p')).toBe('code');
    expect(await ctx.service.getPluginsManifest()).toEqual({ plugins: {} });
    expect(await ctx.service.pluginRpc({ pluginId: 'p', kind: 'invoke', channel: 'c' }))
      .toEqual({ ok: true, data: 42 });
    ctx.service.pluginRpcSend({ pluginId: 'p', kind: 'send', channel: 'c' });
    expect(ipc.sent).toContain({ channel: 'plugins.rpcSend', data: { pluginId: 'p', kind: 'send', channel: 'c' } });

    const cb = jasmine.createSpy('cb');
    ctx.service.onPluginChannel('plugin.event', cb);
    emit(ipc, 'plugin.event', {}, { hello: 1 });
    expect(cb).toHaveBeenCalledWith({ hello: 1 });
    ctx.service.offPluginChannel('plugin.event');
    expect(ipc.removeAllListeners).toHaveBeenCalledWith('plugin.event');
  });

  it('cipher status: returns payload, or null when the bridge throws', async () => {
    expect(await ctx.service.getCipherStatus()).toEqual({ current: 2, files: [], legacy: [] });
    ipc.invoke.and.rejectWith(new Error('nope'));
    expect(await ctx.service.getCipherStatus()).toBeNull();
  });

  it('cipher upgrade passes dryRun both ways', async () => {
    expect(await ctx.service.upgradeCipher()).toEqual({ upgraded: 1 });
    await ctx.service.upgradeCipher(true);
    const calls = ipc.invoked.filter((c: any) => c.channel === 'cipher.upgrade');
    expect(calls[0].data).toEqual({ dryRun: false });
    expect(calls[1].data).toEqual({ dryRun: true });
  });

  it('policy wrappers use their channels', async () => {
    expect(await ctx.service.getPolicy()).toEqual({ rules: [] });
    expect(await ctx.service.setBuiltinPolicyDecision('rule-1', 'deny')).toEqual({ ok: true });
    expect(await ctx.service.revokeGrant('grant-1')).toEqual({ ok: true });
    expect(await ctx.service.revokeGrantPrefix('prefix-1')).toEqual({ ok: true });
    expect(ipc.invoked.find((c: any) => c.channel === 'policy.set-builtin-decision').data)
      .toEqual({ id: 'rule-1', decision: 'deny' });
    expect(ipc.invoked.find((c: any) => c.channel === 'policy.revoke-grant-prefix').data)
      .toEqual({ prefix: 'prefix-1' });
  });

  it('tunnels persistence and known hosts wrappers', async () => {
    await ctx.service.saveTunnels('cipher');
    ctx.service.reloadTunnels();
    expect(ipc.sent).toEqual([
      { channel: 'tunnels.save', data: { data: 'cipher' } },
      { channel: 'tunnels.reload', data: {} },
    ]);

    expect(await ctx.service.listKnownHosts()).toEqual([{ host: 'h' }]);
    expect(await ctx.service.addKnownHost({ host: 'h', port: 22, keyType: 'ssh-ed25519', base64: 'AAA' }))
      .toEqual({ ok: true });
    expect(await ctx.service.removeKnownHost({ host: 'h', port: 22 })).toEqual({ ok: true });
    expect(await ctx.service.importKnownHosts()).toEqual({ added: 1, skipped: 0, file: 'f' });

    ipc.invoke.and.resolveTo('not-a-list');
    expect(await ctx.service.listKnownHosts()).toEqual([]);
  });

  it('host-key prompt listener wires and cleans up', () => {
    const cb = jasmine.createSpy('cb');
    ctx.service.onHostKeyPrompt(cb);
    emit(ipc, 'ssh.hostkey.prompt', {}, { host: 'h', port: 22 });
    expect(cb).toHaveBeenCalledWith({ host: 'h', port: 22 });
    ctx.service.removeHostKeyPromptListeners();
    expect(ipc.removeAllListeners).toHaveBeenCalledWith('ssh.hostkey.prompt');
  });

  describe('without the preload bridge', () => {
    let service: ElectronService;

    beforeEach(() => {
      service = ctx.service;
      (service as any).ipc = undefined;
    });

    it('every wrapper degrades to its no-op default', async () => {
      service.log({ level: 'info', message: 'x' } as any);
      service.openUrl('https://example.com');
      service.saveSetting({} as any);
      service.reloadSettings();
      expect(await service.getSettings()).toBeUndefined();
      service.checkForUpdates();
      await expectAsync(service.sendAcpChat('c', 'a', 'm', [])).toBeRejectedWithError('Electron IPC not available');
      await expectAsync(service.fetchAiModels('u', 't')).toBeRejectedWithError('Electron IPC not available');
      await expectAsync(service.fetchAcpModels('c', 'a')).toBeRejectedWithError('Electron IPC not available');
      await service.closeAcpSession('c', 'a', 'm');
      await expectAsync(service.sendAiChat('u', 't', 'm', [])).toBeRejectedWithError('Electron IPC not available');
      await expectAsync(service.readContextFile('/f')).toBeRejectedWithError('Electron IPC not available');
      await expectAsync(service.sendAiWithTools('u', 't', 'm', [])).toBeRejectedWithError('Electron IPC not available');
      await expectAsync(service.sendAiChatStream('u', 't', 'm', [])).toBeRejectedWithError('Electron IPC not available');
      service.onWebChunk(() => {});
      service.removeWebChunkListeners();

      await service.saveProfiles('x');
      service.reloadProfiles();
      expect(await service.masterKeyExists()).toBeFalse();
      expect(await service.matchMasterKey('x')).toBeFalse();
      expect(await service.changeMasterKey('a', 'b')).toEqual({ ok: false, reason: 'no-ipc' });
      expect(await service.encrypt({})).toBeNull();
      expect(await service.decrypt('x')).toBeNull();
      await service.setPassword('x');
      await service.deletePassword();
      expect(typeof service.onMasterKeyChanged(() => {})).toBe('function');
      await service.saveSecrets('x');
      service.reloadSecrets();

      await service.saveCloud('x');
      service.reloadCloud();
      expect(await service.downloadCloud({} as any)).toBeUndefined();
      expect(await service.uploadCloud({} as any)).toBeUndefined();
      expect(await service.backupSettings([])).toBeUndefined();

      await service.saveProxies({});
      service.reloadProxies();

      service.onAcpChunk(() => {});
      service.removeAcpChunkListeners();
      service.onToolProgress(() => {});
      service.removeToolProgressListeners();

      service.onCommandPending(() => {});
      service.removeCommandPendingListeners();
      service.approveCommand('r');
      service.rejectCommand('r');
      service.cancelAiChat('c');

      expect(await service.listTunnels()).toEqual([]);
      expect(await service.startTunnel('t')).toBeUndefined();
      expect(await service.stopTunnel('t')).toBeFalse();
      await service.stopAllTunnels();
      service.onTunnelStatusChanged(() => {});
      service.removeTunnelStatusChangedListeners();
      service.onTunnelApprovalRequest(() => {});
      service.removeTunnelApprovalRequestListeners();
      service.resolveTunnelApproval('r', true);

      expect(service.pluginPlatform).toBe('unknown');
      expect(await service.pluginFrameSession('p')).toBeNull();
      expect(await service.readPluginFrontend('p')).toBeNull();
      expect(await service.getPluginsManifest()).toBeNull();
      expect(await service.pluginRpc({ pluginId: 'p', kind: 'invoke', channel: 'c' }))
        .toEqual({ ok: false, error: { code: 'NO_BRIDGE', message: 'IPC unavailable' } });
      service.pluginRpcSend({ pluginId: 'p', kind: 'send', channel: 'c' });
      service.onPluginChannel('c', () => {});
      service.offPluginChannel('c');

      expect(await service.getCipherStatus()).toBeNull();
      expect(await service.upgradeCipher()).toBeNull();
      expect(await service.getPolicy()).toBeNull();
      expect(await service.setBuiltinPolicyDecision('id', 'ask')).toBeNull();
      expect(await service.revokeGrant('id')).toBeNull();
      expect(await service.revokeGrantPrefix('id')).toBeNull();

      await service.saveTunnels('x');
      service.reloadTunnels();
      expect(await service.listKnownHosts()).toEqual([]);
      expect(await service.addKnownHost({ host: 'h', port: 1, keyType: 'k', base64: 'b' })).toBeUndefined();
      expect(await service.removeKnownHost({})).toBeUndefined();
      expect(await service.importKnownHosts()).toEqual({ added: 0, skipped: 0, file: null });
      service.onHostKeyPrompt(() => {});
      service.removeHostKeyPromptListeners();
    });
  });
});
