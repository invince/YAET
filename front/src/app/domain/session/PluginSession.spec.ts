import {Profile} from '../profile/Profile';
import {PluginSession} from './PluginSession';

/**
 * `window.electronAPI` is the boundary mocked here: PluginSession talks to the
 * preload bridge directly and nothing else. Handlers registered with `ipc.on`
 * are captured so the disconnect/error flows can be driven like the backend
 * would.
 */
describe('PluginSession', () => {
  type Handler = (...args: any[]) => void;

  function makeIpc() {
    const handlers = new Map<string, Handler[]>();
    const sent: { channel: string; data: any }[] = [];
    const rpcSent: any[] = [];
    const removed: string[] = [];
    const ipc: any = {
      handlers, sent, rpcSent, removed,
      send: jasmine.createSpy('send').and.callFake((channel: string, data: any) => sent.push({channel, data})),
      invoke: jasmine.createSpy('invoke').and.resolveTo('invoked'),
      on: jasmine.createSpy('on').and.callFake((channel: string, cb: Handler) => {
        const list = handlers.get(channel) || [];
        list.push(cb);
        handlers.set(channel, list);
      }),
      removeAllListeners: jasmine.createSpy('removeAllListeners').and.callFake((channel: string) => removed.push(channel)),
      pluginRpc: jasmine.createSpy('pluginRpc').and.resolveTo({ok: true, data: 'rpc-data'}),
      pluginRpcSend: jasmine.createSpy('pluginRpcSend').and.callFake((request: any) => rpcSent.push(request)),
    };
    return ipc;
  }

  function emit(ipc: any, channel: string, ...args: any[]) {
    for (const handler of ipc.handlers.get(channel) || []) handler(...args);
  }

  function makeSession(overrides: {
    channels?: any;
    profileData?: any;
    secretStorage?: any;
    ipc?: any;
  } = {}) {
    const tabService = {
      connected: jasmine.createSpy('connected'),
      disconnected: jasmine.createSpy('disconnected'),
      removeById: jasmine.createSpy('removeById'),
    };
    const secretStorage = overrides.secretStorage || {
      findById: jasmine.createSpy('findById').and.returnValue(null),
    };
    const ipc = overrides.ipc === undefined ? makeIpc() : overrides.ipc;
    if (ipc) (window as any).electronAPI = ipc;

    const channels = overrides.channels || {
      open: 'session.open.test', close: 'session.close.test',
      disconnect: 'session.disconnect.test', errorCategory: 'test',
    };
    const session = new PluginSession(
      new Profile(), 'TEST_TERMINAL', tabService as any, channels,
      overrides.profileData || {}, secretStorage as any,
    );
    return {session, tabService, secretStorage, ipc};
  }

  afterEach(() => {
    delete (window as any).electronAPI;
  });

  it('open without the bridge still marks the tab connected', async () => {
    const {session, tabService} = makeSession({ipc: null});
    await session.open();
    expect(tabService.connected).toHaveBeenCalledWith(session.id);
  });

  it('open sends the merged config and registers disconnect/error listeners', async () => {
    const {session, tabService, ipc} = makeSession({profileData: {host: 'h', port: 2222}});
    session.pendingTerminalSize = {cols: 120, rows: 40};
    session.profile.proxyId = 'proxy-1';

    await session.open();

    const open = ipc.sent.find((s: any) => s.channel === 'session.open.test');
    expect(open.data).toEqual(jasmine.objectContaining({
      id: session.id, cols: 120, rows: 40, proxyId: 'proxy-1',
      config: jasmine.objectContaining({host: 'h', port: 2222, readyTimeout: 30000}),
    }));
    expect(ipc.handlers.get('session.disconnect.test')?.length).toBe(1);
    expect(ipc.handlers.get('error')?.length).toBe(1);
    expect(tabService.connected).toHaveBeenCalledWith(session.id);
  });

  it('open forwards initPath, initCmd and jumper, and ignores a zero-sized pty', async () => {
    const {session, ipc} = makeSession({profileData: {initPath: '/srv', initCmd: 'cd /srv', jumper: {host: 'j'}}});
    session.pendingTerminalSize = {cols: 0, rows: 0};

    await session.open();

    const open = ipc.sent.find((s: any) => s.channel === 'session.open.test');
    expect(open.data.initPath).toBe('/srv');
    expect(open.data.initCmd).toBe('cd /srv');
    expect(open.data.jumper).toEqual({host: 'j'});
    expect(open.data.cols).toBeUndefined();
    expect(open.data.rows).toBeUndefined();
  });

  it('open stops when the secret cannot be resolved', async () => {
    const consoleError = spyOn(console, 'error');
    const {session, tabService} = makeSession({profileData: {authType: 'secret', secretId: 'missing'}});

    await session.open();

    expect(consoleError).toHaveBeenCalled();
    expect(tabService.connected).not.toHaveBeenCalled();
  });

  it('open sends through plugins.rpc for an external plugin and skips its disconnect listener', async () => {
    const {session, ipc} = makeSession({channels: {
      open: 'session.open.ext', close: 'session.close.ext',
      disconnect: 'session.disconnect.ext', errorCategory: 'ext', pluginId: 'ext-1',
    }});

    await session.open();

    expect(ipc.pluginRpcSend).toHaveBeenCalledWith(jasmine.objectContaining({
      pluginId: 'ext-1', kind: 'send', channel: 'session.open.ext',
    }));
    expect(ipc.send).not.toHaveBeenCalled();
    expect(ipc.handlers.get('session.disconnect.ext')).toBeUndefined();
    expect(ipc.handlers.get('error')?.length).toBe(1);
  });

  it('open awaits an invoke-style open and closes the tab when it fails', async () => {
    const consoleError = spyOn(console, 'error');
    const {session, tabService, ipc} = makeSession({
      channels: {
        open: 'session.open.invoke', close: 'session.close.invoke',
        disconnect: 'session.disconnect.invoke', errorCategory: 'inv', openIsInvoke: true,
      },
    });

    await session.open();

    expect(ipc.invoke).toHaveBeenCalledWith('session.open.invoke', jasmine.any(Object));
    expect(tabService.connected).toHaveBeenCalled();

    ipc.invoke.and.rejectWith(new Error('cannot connect'));
    await session.open();

    expect(consoleError).toHaveBeenCalled();
    expect(tabService.removeById).toHaveBeenCalledWith(session.id);
  });

  it('invoke-style external open uses plugins.rpc and throws its error code back', async () => {
    const consoleError = spyOn(console, 'error');
    const {session, tabService, ipc} = makeSession({
      channels: {
        open: 'session.open.ext', close: 'session.close.ext',
        disconnect: 'session.disconnect.ext', errorCategory: 'ext', openIsInvoke: true, pluginId: 'ext-1',
      },
    });
    ipc.pluginRpc.and.resolveTo({ok: false, error: {code: 'PLUGIN_TIMEOUT', message: 'timed out'}});

    await session.open();

    expect(ipc.pluginRpc).toHaveBeenCalledWith({pluginId: 'ext-1', kind: 'invoke', channel: 'session.open.ext', data: jasmine.any(Object)});
    expect(consoleError).toHaveBeenCalled();
    expect(tabService.removeById).toHaveBeenCalledWith(session.id);
    expect(tabService.connected).not.toHaveBeenCalled();
  });

  it('invoke-style external open tolerates a null rpc reply', async () => {
    const {session, tabService, ipc} = makeSession({
      channels: {
        open: 'session.open.ext', close: 'session.close.ext',
        disconnect: 'session.disconnect.ext', errorCategory: 'ext', openIsInvoke: true, pluginId: 'ext-1',
      },
    });
    ipc.pluginRpc.and.resolveTo(null);

    await session.open();

    expect(tabService.connected).toHaveBeenCalled();
  });

  it('disconnect events only affect this session', async () => {
    const {session, tabService, ipc} = makeSession();
    await session.open();

    emit(ipc, 'session.disconnect.test', {}, {id: 'other'});
    expect(tabService.disconnected).not.toHaveBeenCalled();

    emit(ipc, 'session.disconnect.test', {}, {id: session.id});
    expect(tabService.disconnected).toHaveBeenCalledWith(session.id);
  });

  it('error events remove the tab, except host-key failures', async () => {
    const {session, tabService, ipc} = makeSession();
    await session.open();

    emit(ipc, 'error', {}, {category: 'other', id: session.id});
    expect(tabService.removeById).not.toHaveBeenCalled();

    emit(ipc, 'error', {}, {category: 'test', id: 'other'});
    expect(tabService.removeById).not.toHaveBeenCalled();

    emit(ipc, 'error', {}, {category: 'test', id: session.id, code: 'HOST_KEY_UNKNOWN'});
    emit(ipc, 'error', {}, {category: 'test', id: session.id, code: 'HOST_KEY_CHANGED'});
    expect(tabService.removeById).not.toHaveBeenCalled();

    emit(ipc, 'error', {}, {category: 'test', id: session.id, code: 'CONNECTION_REFUSED'});
    expect(tabService.removeById).toHaveBeenCalledWith(session.id);
  });

  it('reopen re-sends the last open payload merged with extras, and is a no-op before open', () => {
    const {session, ipc} = makeSession();

    session.reopen({trustOnce: true});
    expect(ipc.sent.length).toBe(0);

    session.open();
    session.reopen({trustOnce: true});

    const sentOpen = ipc.sent.filter((s: any) => s.channel === 'session.open.test');
    expect(sentOpen.length).toBe(2);
    expect(sentOpen[1].data.trustOnce).toBeTrue();
    expect(sentOpen[1].data.id).toBe(session.id);
  });

  it('close sends the close request, runs cleanups and disconnects the tab', async () => {
    const {session, tabService, ipc} = makeSession();
    await session.open();

    session.close();

    expect(ipc.sent).toContain({channel: 'session.close.test', data: {id: session.id}});
    expect(ipc.removeAllListeners).toHaveBeenCalledWith('session.disconnect.test');
    expect(ipc.removeAllListeners).toHaveBeenCalledWith('error');
    expect(tabService.disconnected).toHaveBeenCalledWith(session.id);
  });

  it('close without the bridge still disconnects the tab', () => {
    const {session, tabService} = makeSession({ipc: null});
    session.close();
    expect(tabService.disconnected).toHaveBeenCalledWith(session.id);
  });
});
