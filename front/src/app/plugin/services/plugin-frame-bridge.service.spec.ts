import {PluginFrameBridgeService, PluginFrameHandle, PluginFrameInit} from './plugin-frame-bridge.service';

/**
 * The iframe and `window` are the boundary here. A fake iframe whose
 * `contentWindow` is the test window lets real `MessageEvent`s flow through the
 * real `window.addEventListener('message')`, and `postMessage` is spied so the
 * replies the bridge sends back can be asserted.
 */
describe('PluginFrameBridgeService / PluginFrameHandle', () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const created: PluginFrameHandle[] = [];

  afterEach(() => {
    while (created.length) {
      try { created.pop()!.dispose(); } catch { /* already disposed */ }
    }
  });

  function makeIframe() {
    const postMessage = spyOn(window, 'postMessage') as jasmine.Spy;
    const iframe: any = {
      contentWindow: window,
      srcdoc: '',
      setAttribute: jasmine.createSpy('setAttribute'),
    };
    return {iframe, postMessage};
  }

  function send(data: any, opts: { origin?: string; source?: any } = {}) {
    window.dispatchEvent(new MessageEvent('message', {
      data,
      origin: opts.origin === undefined ? 'yaet-plugin://p' : opts.origin,
      source: opts.source === undefined ? window : opts.source,
    }));
  }

  function makeHandle(overrides: any = {}) {
    const {iframe, postMessage} = makeIframe();
    const options: any = {
      iframe,
      token: 'tok',
      init: {pluginId: 'p', element: 'p-form', mode: 'form'} as PluginFrameInit,
      pluginId: 'p',
      origin: 'yaet-plugin://p',
      zone: {run: (fn: () => void) => fn()},
      declared: jasmine.createSpy('declared').and.returnValue(true),
      rpc: jasmine.createSpy('rpc').and.resolveTo({ok: true, data: 'result'}),
      rpcSend: jasmine.createSpy('rpcSend'),
      subscribe: jasmine.createSpy('subscribe'),
      unsubscribe: jasmine.createSpy('unsubscribe'),
      platform: 'linux',
      ...overrides,
    };
    const handle = new PluginFrameHandle(options);
    created.push(handle);
    return {handle, options, iframe, postMessage};
  }

  afterEach(() => {
    delete (window as any).electronAPI;
  });

  describe('attach', () => {
    function makeElectron(manifest: any = { plugins: { p: { source: 'external', ipcChannels: {invoke: ['a.invoke'], send: ['a.send'], on: ['a.on']} } } }) {
      return {
        getPluginsManifest: jasmine.createSpy('getPluginsManifest').and.resolveTo(manifest),
        pluginFrameSession: jasmine.createSpy('pluginFrameSession').and.resolveTo({url: 'yaet-plugin://p/index.js', token: 'tok'}),
        pluginRpc: jasmine.createSpy('pluginRpc').and.resolveTo({ok: true, data: 1}),
        pluginRpcSend: jasmine.createSpy('pluginRpcSend'),
        onPluginChannel: jasmine.createSpy('onPluginChannel'),
        offPluginChannel: jasmine.createSpy('offPluginChannel'),
        pluginPlatform: 'linux',
      };
    }

    function makeService(electron: any) {
      return new PluginFrameBridgeService(electron, {run: (fn: () => void) => fn()} as any);
    }

    async function attachAndReady(service: PluginFrameBridgeService, iframe: any, init: PluginFrameInit) {
      const pending = service.attach(iframe, init);
      await flush();
      send({type: 'plugin:ready', token: 'tok'}, {origin: `yaet-plugin://${init.pluginId}`});
      const handle = await pending;
      created.push(handle);
      return handle;
    }

    it('rejects when the manifest does not know the plugin', async () => {
      const service = makeService(makeElectron({plugins: {}}));
      const {iframe} = makeIframe();
      await expectAsync(service.attach(iframe, {pluginId: 'p', element: 'e', mode: 'session'}))
        .toBeRejectedWithError("Plugin 'p' is not an installed external plugin.");
    });

    it('rejects a bundled plugin', async () => {
      const service = makeService(makeElectron({plugins: {p: {source: 'bundled'}}}));
      const {iframe} = makeIframe();
      await expectAsync(service.attach(iframe, {pluginId: 'p', element: 'e', mode: 'session'}))
        .toBeRejectedWithError("Plugin 'p' is not an installed external plugin.");
    });

    it('rejects when the frame session has no url', async () => {
      const electron = makeElectron();
      electron.pluginFrameSession.and.resolveTo({url: '', token: 'tok'} as any);
      const service = makeService(electron);
      const {iframe} = makeIframe();
      await expectAsync(service.attach(iframe, {pluginId: 'p', element: 'e', mode: 'session'}))
        .toBeRejectedWithError("Plugin 'p' has no frontend code.");
    });

    it('rejects when the frame session is null', async () => {
      const electron = makeElectron();
      electron.pluginFrameSession.and.resolveTo(null as any);
      const service = makeService(electron);
      const {iframe} = makeIframe();
      await expectAsync(service.attach(iframe, {pluginId: 'p', element: 'e', mode: 'session'}))
        .toBeRejectedWithError("Plugin 'p' has no frontend code.");
    });

    it('treats a failed manifest load as an empty manifest', async () => {
      const electron = makeElectron();
      electron.getPluginsManifest.and.rejectWith(new Error('no bridge'));
      const service = makeService(electron);
      const {iframe} = makeIframe();
      await expectAsync(service.attach(iframe, {pluginId: 'p', element: 'e', mode: 'session'}))
        .toBeRejectedWithError("Plugin 'p' is not an installed external plugin.");
    });

    it('sets up the sandboxed frame, resolves on ready and caches the manifest', async () => {
      const electron = makeElectron();
      const service = makeService(electron);
      const {iframe} = makeIframe();

      const handle = await attachAndReady(service, iframe, {
        pluginId: 'p', element: 'p-form', mode: 'form', profileType: 'SSH', sessionId: 's1',
      });

      expect(iframe.setAttribute).toHaveBeenCalledWith('sandbox', 'allow-scripts allow-same-origin');
      expect(iframe.setAttribute).toHaveBeenCalledWith('referrerpolicy', 'no-referrer');
      expect(iframe.setAttribute).toHaveBeenCalledWith('src', 'yaet-plugin://p/index.js');
      expect(handle.platform).toBe('linux');
      expect(handle.ready).toBeTrue();

      await attachAndReady(service, iframe, {pluginId: 'p', element: 'p-form', mode: 'form'});
      expect(electron.getPluginsManifest).toHaveBeenCalledTimes(1);
      expect(electron.pluginFrameSession).toHaveBeenCalledTimes(2);
    });

    it('honours ipcChannels and the legacy ipc shape when forwarding calls', async () => {
      const electron = makeElectron({
        plugins: {
          p: {source: 'external', ipcChannels: {invoke: ['new.invoke']}},
          q: {source: 'external', ipc: {send: ['old.send']}},
        },
      });
      const service = makeService(electron);
      const {iframe} = makeIframe();
      await attachAndReady(service, iframe, {pluginId: 'p', element: 'e', mode: 'session'});
      await attachAndReady(service, iframe, {pluginId: 'q', element: 'e', mode: 'session'});

      send({type: 'plugin:call', token: 'tok', id: 1, kind: 'invoke', channel: 'new.invoke'}, {origin: 'yaet-plugin://p'});
      await flush();
      expect(electron.pluginRpc).toHaveBeenCalled();

      send({type: 'plugin:call', token: 'tok', id: 2, kind: 'send', channel: 'old.send'}, {origin: 'yaet-plugin://q'});
      await flush();
      expect(electron.pluginRpcSend).toHaveBeenCalled();

      send({type: 'plugin:call', token: 'tok', id: 3, kind: 'invoke', channel: 'not.declared'}, {origin: 'yaet-plugin://p'});
      await flush();
      expect(electron.pluginRpc).toHaveBeenCalledTimes(1);
    });
  });

  describe('handle', () => {
    it('ignores messages from another source, origin or token', () => {
      const {handle, postMessage} = makeHandle();
      const otherSource = new MessageChannel().port1;

      send({type: 'plugin:ready', token: 'tok'}, {source: otherSource});
      send({type: 'plugin:ready', token: 'tok'}, {origin: 'https://evil.example'});
      send({type: 'plugin:ready', token: 'wrong'});

      expect(handle.ready).toBeFalse();
      expect(postMessage).not.toHaveBeenCalled();
    });

    it('posts init on booting, filling defaults', () => {
      const {postMessage} = makeHandle();
      send({type: 'plugin:booting', token: 'tok'});
      expect(postMessage).toHaveBeenCalledWith({
        type: 'plugin:init',
        pluginId: 'p',
        element: 'p-form',
        mode: 'form',
        profileType: '',
        sessionId: null,
        profileTypes: {},
        formValue: null,
        platform: 'linux',
        token: 'tok',
      }, '*');
    });

    it('posts init with the provided profile context', () => {
      const init: PluginFrameInit = {
        pluginId: 'p', element: 'p-session', mode: 'session', profileType: 'SSH_TERMINAL',
        sessionId: 's-1', profileTypes: {SSH_TERMINAL: {host: 'h'}}, formValue: {x: 1},
      };
      const {postMessage} = makeHandle({init});
      send({type: 'plugin:booting', token: 'tok'});
      expect(postMessage).toHaveBeenCalledWith(jasmine.objectContaining({
        profileType: 'SSH_TERMINAL', sessionId: 's-1',
        profileTypes: {SSH_TERMINAL: {host: 'h'}}, formValue: {x: 1},
      }), '*');
    });

    it('resolves waitForReady on plugin:ready', async () => {
      const {handle} = makeHandle();
      const ready = handle.waitForReady();
      send({type: 'plugin:ready', token: 'tok'});
      await expectAsync(ready).toBeResolved();
      expect(handle.ready).toBeTrue();
    });

    it('rejects waitForReady on plugin:error before ready', async () => {
      const {handle} = makeHandle();
      const ready = handle.waitForReady();
      send({type: 'plugin:error', token: 'tok', message: 'bundle crashed'});
      await expectAsync(ready).toBeRejectedWithError('bundle crashed');
    });

    it('does not reject after ready when a late error arrives', async () => {
      const {handle} = makeHandle();
      const ready = handle.waitForReady();
      send({type: 'plugin:ready', token: 'tok'});
      await expectAsync(ready).toBeResolved();
      expect(() => send({type: 'plugin:error', token: 'tok', message: 'late'})).not.toThrow();
    });

    it('notifies form-change handlers', () => {
      const {handle} = makeHandle();
      const cb = jasmine.createSpy('cb');
      handle.onFormChange(cb);
      send({type: 'plugin:form-changed', token: 'tok'});
      expect(cb).toHaveBeenCalled();
    });

    it('getFormValue posts a request and resolves with the plugin result', async () => {
      const {handle, postMessage} = makeHandle();
      const value = handle.getFormValue();
      const request = postMessage.calls.mostRecent().args[0];
      expect(request.type).toBe('plugin:form-value');

      send({type: 'plugin:form-result', token: 'tok', id: request.id, value: {name: 'x'}});
      await expectAsync(value).toBeResolvedTo({name: 'x'});
    });

    it('ignores a form result for an unknown request', () => {
      const {handle} = makeHandle();
      expect(() => send({type: 'plugin:form-result', token: 'tok', id: 'nope', value: 1})).not.toThrow();
      expect(handle).toBeTruthy();
    });

    it('setFormValue and resize post to the frame', () => {
      const {handle, postMessage} = makeHandle();
      handle.setFormValue({a: 1});
      handle.resize(320);
      expect(postMessage).toHaveBeenCalledWith({type: 'plugin:form-set', value: {a: 1}, token: 'tok'}, '*');
      expect(postMessage).toHaveBeenCalledWith({type: 'plugin:resize', height: 320, token: 'tok'}, '*');
    });

    it('dispose unsubscribes, clears the frame and stops posting', () => {
      const {handle, iframe, options, postMessage} = makeHandle();
      send({type: 'plugin:subscribe', token: 'tok', channel: 'evt'});
      expect(options.subscribe).toHaveBeenCalled();

      handle.dispose();

      expect(options.unsubscribe).toHaveBeenCalledWith('evt');
      expect(iframe.srcdoc).toBe('');
      postMessage.calls.reset();
      handle.resize(1);
      send({type: 'plugin:ready', token: 'tok'});
      expect(postMessage).not.toHaveBeenCalled();
      expect(handle.ready).toBeFalse();
    });

    it('refuses a call with no channel or an undeclared channel', async () => {
      const {handle, postMessage, options} = makeHandle({declared: jasmine.createSpy('declared').and.returnValue(false)});
      send({type: 'plugin:call', token: 'tok', id: 1, kind: 'invoke', channel: 'nope'});
      await flush();
      const reply = postMessage.calls.mostRecent().args[0];
      expect(reply.type).toBe('plugin:call-result');
      expect(reply.ok).toBeFalse();
      expect(reply.error.code).toBe('PLUGIN_CHANNEL_DENIED');
      expect(options.rpc).not.toHaveBeenCalled();

      send({type: 'plugin:call', token: 'tok', id: 2, kind: 'invoke'});
      await flush();
      expect(postMessage.calls.mostRecent().args[0].error.code).toBe('PLUGIN_CHANNEL_DENIED');
      expect(handle).toBeTruthy();
    });

    it('forwards a declared send without waiting for a reply', async () => {
      const {postMessage, options} = makeHandle();
      send({type: 'plugin:call', token: 'tok', id: 3, kind: 'send', channel: 'a.send', data: {x: 1}});
      await flush();
      expect(options.rpcSend).toHaveBeenCalledWith({pluginId: 'p', kind: 'send', channel: 'a.send', data: {x: 1}});
      expect(postMessage).toHaveBeenCalledWith({type: 'plugin:call-result', id: 3, ok: true, data: null, token: 'tok'}, '*');
    });

    it('forwards a declared invoke and posts the result', async () => {
      const {postMessage, options} = makeHandle();
      send({type: 'plugin:call', token: 'tok', id: 4, kind: 'invoke', channel: 'a.invoke', data: 7});
      await flush();
      expect(options.rpc).toHaveBeenCalledWith({pluginId: 'p', kind: 'invoke', channel: 'a.invoke', data: 7});
      expect(postMessage).toHaveBeenCalledWith({type: 'plugin:call-result', id: 4, ok: true, data: 'result', token: 'tok'}, '*');
    });

    it('normalises undefined rpc data to null', async () => {
      const {postMessage} = makeHandle({rpc: jasmine.createSpy('rpc').and.resolveTo({ok: true})});
      send({type: 'plugin:call', token: 'tok', id: 5, kind: 'invoke', channel: 'a.invoke'});
      await flush();
      expect(postMessage.calls.mostRecent().args[0].data).toBeNull();
    });

    it('reports a failed rpc with its error, or a generic one when absent', async () => {
      const rpc = jasmine.createSpy('rpc')
        .and.resolveTo({ok: false, error: {code: 'E1', message: 'first'}});
      const {postMessage} = makeHandle({rpc});
      send({type: 'plugin:call', token: 'tok', id: 6, kind: 'invoke', channel: 'a.invoke'});
      await flush();
      expect(postMessage.calls.mostRecent().args[0].error).toEqual({code: 'E1', message: 'first'});

      rpc.and.resolveTo({ok: false});
      send({type: 'plugin:call', token: 'tok', id: 7, kind: 'invoke', channel: 'a.invoke'});
      await flush();
      expect(postMessage.calls.mostRecent().args[0].error.code).toBe('PLUGIN_CALL_FAILED');

      rpc.and.resolveTo(null);
      send({type: 'plugin:call', token: 'tok', id: 8, kind: 'invoke', channel: 'a.invoke'});
      await flush();
      expect(postMessage.calls.mostRecent().args[0].error.code).toBe('PLUGIN_CALL_FAILED');
    });

    it('turns a thrown rpc error into a call-result', async () => {
      const rpc = jasmine.createSpy('rpc').and.rejectWith(Object.assign(new Error('kaboom'), {code: 'BOOM'}));
      const {postMessage} = makeHandle({rpc});
      send({type: 'plugin:call', token: 'tok', id: 8, kind: 'invoke', channel: 'a.invoke'});
      await flush();
      expect(postMessage.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({
        id: 8, ok: false, error: {code: 'BOOM', message: 'kaboom'},
      }));
    });

    it('subscribes once, only to declared string channels, and relays events', () => {
      const subscribe = jasmine.createSpy('subscribe');
      const declared = jasmine.createSpy('declared').and.callFake((_kind: string, channel: string) => channel === 'evt');
      const {postMessage} = makeHandle({subscribe, declared});

      send({type: 'plugin:subscribe', token: 'tok', channel: 42});
      send({type: 'plugin:subscribe', token: 'tok', channel: 'denied'});
      send({type: 'plugin:subscribe', token: 'tok', channel: 'evt'});
      send({type: 'plugin:subscribe', token: 'tok', channel: 'evt'});

      expect(subscribe).toHaveBeenCalledTimes(1);
      const relay = subscribe.calls.mostRecent().args[1];
      relay({payload: 1});
      expect(postMessage).toHaveBeenCalledWith({type: 'plugin:event', channel: 'evt', data: {payload: 1}, token: 'tok'}, '*');
    });

    it('ignores unknown message types', () => {
      const {postMessage} = makeHandle();
      send({type: 'plugin:whatever', token: 'tok'});
      expect(postMessage).not.toHaveBeenCalled();
    });

    it('tolerates a frame that has no contentWindow', () => {
      const iframe: any = {contentWindow: window, srcdoc: ''};
      const options: any = {
        iframe, token: 'tok', init: {pluginId: 'p', element: 'e', mode: 'form'},
        pluginId: 'p', origin: 'yaet-plugin://p', zone: {run: (fn: () => void) => fn()},
        declared: () => true, rpc: jasmine.createSpy('rpc'), rpcSend: jasmine.createSpy('rpcSend'),
        subscribe: jasmine.createSpy('subscribe'), unsubscribe: jasmine.createSpy('unsubscribe'), platform: 'linux',
      };
      const handle = new PluginFrameHandle(options);
      created.push(handle);
      iframe.contentWindow = null;
      expect(() => handle.resize(10)).not.toThrow();
      handle.dispose();
      expect(iframe.srcdoc).toBe('');
    });
  });
});
