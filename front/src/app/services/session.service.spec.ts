import {Profile, ProfileCategory} from '../domain/profile/Profile';
import {PluginSession} from '../domain/session/PluginSession';
import {LocalTerminalSession} from '../domain/session/LocalTerminalSession';
import {Session} from '../domain/session/Session';
import {SessionService} from './session.service';

describe('SessionService', () => {
  function makeDeps(overrides: any = {}) {
    const tabService = {
      tabs: [] as any[],
      connected: jasmine.createSpy('connected'),
      disconnected: jasmine.createSpy('disconnected'),
      removeById: jasmine.createSpy('removeById'),
      ...overrides.tabService,
    };
    const electronTerm = {
      openCustomSession: jasmine.createSpy('openCustomSession'),
      openLocalTerminalSession: jasmine.createSpy('openLocalTerminalSession'),
      closeLocalTerminalSession: jasmine.createSpy('closeLocalTerminalSession'),
      ...overrides.electronTerm,
    };
    const registry = {
      getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue(undefined),
      getExternalPlugin: jasmine.createSpy('getExternalPlugin').and.returnValue(undefined),
      ...overrides.registry,
    };
    const secretStorage = {
      findById: jasmine.createSpy('findById').and.returnValue(null),
      ...overrides.secretStorage,
    };
    const profileService = {
      profilesCopy: {profiles: []},
      save: jasmine.createSpy('save').and.resolveTo(),
      ...overrides.profileService,
    };
    const hostKeyApproval = {
      registerSession: jasmine.createSpy('registerSession'),
      unregisterSession: jasmine.createSpy('unregisterSession'),
      ...overrides.hostKeyApproval,
    };
    const service = new SessionService(
      tabService as any, electronTerm as any, registry as any, secretStorage as any,
      profileService as any, hostKeyApproval as any, {} as any,
    );
    return {service, tabService, electronTerm, registry, secretStorage, profileService, hostKeyApproval};
  }

  it('creates a local terminal session with the electron terminal service', () => {
    const {service, tabService, electronTerm} = makeDeps();
    const session = service.create(new Profile(), 'LOCAL_TERMINAL');
    expect(session instanceof LocalTerminalSession).toBeTrue();
    (session as LocalTerminalSession).open();
    expect(electronTerm.openLocalTerminalSession).toHaveBeenCalledWith(session);
    expect(tabService.connected).toHaveBeenCalled();
  });

  it('creates a plain session for CUSTOM and unknown types', () => {
    const {service} = makeDeps();
    expect(service.create(new Profile(), 'CUSTOM') instanceof Session).toBeTrue();
    expect(service.create(new Profile(), 'SOMETHING_NEW') instanceof Session).toBeTrue();
  });

  it('uses the bundled plugin session factory when there is one', () => {
    const factorySession = new Session(new Profile(), 'X', {} as any);
    const sessionFactory = jasmine.createSpy('sessionFactory').and.returnValue(factorySession);
    const {service, hostKeyApproval} = makeDeps({registry: {
      getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({sessionFactory, ipcChannels: {}}),
    }});

    expect(service.create(new Profile(), 'SSH_TERMINAL')).toBe(factorySession);
    expect(sessionFactory).toHaveBeenCalledWith(jasmine.any(Profile), 'SSH_TERMINAL');
    expect(hostKeyApproval.registerSession).not.toHaveBeenCalled();
  });

  it('creates and hooks a PluginSession for a bundled plugin without a factory', () => {
    const {service, hostKeyApproval} = makeDeps({registry: {
      getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({ipcChannels: {}}),
    }});

    const session = service.create(new Profile(), 'SSH_TERMINAL');

    expect(session instanceof PluginSession).toBeTrue();
    expect(hostKeyApproval.registerSession).toHaveBeenCalledWith(session.id, jasmine.objectContaining({
      retry: jasmine.any(Function), abort: jasmine.any(Function),
    }));
  });

  it('creates a plain Session for an external plugin that ships its own session element', () => {
    const {service} = makeDeps({registry: {
      getExternalPlugin: jasmine.createSpy('getExternalPlugin').and.returnValue({id: 'ext', sessionElement: 'ext-session'}),
    }});
    expect(service.create(new Profile(), 'EXT_TYPE') instanceof Session).toBeTrue();
    expect(service.create(new Profile(), 'EXT_TYPE') instanceof PluginSession).toBeFalse();
  });

  it('creates a hooked PluginSession with the plugin id for other external plugins', () => {
    const {service, hostKeyApproval} = makeDeps({registry: {
      getExternalPlugin: jasmine.createSpy('getExternalPlugin').and.returnValue({id: 'ext'}),
    }});

    const session = service.create(new Profile(), 'EXT_TYPE');

    expect(session instanceof PluginSession).toBeTrue();
    expect((session as any).channels.pluginId).toBe('ext');
    expect(hostKeyApproval.registerSession).toHaveBeenCalledWith(session.id, jasmine.any(Object));
  });

  it('derives open/close/disconnect channels from the manifest, with fallbacks', () => {
    const {service} = makeDeps({registry: {
      getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({
        ipcChannels: {send: ['open.x', 'close.x'], invoke: ['invoke.x'], on: ['disc.x']},
      }),
    }});
    const session = service.create(new Profile(), 'MY_TERMINAL') as PluginSession;
    expect((session as any).channels).toEqual(jasmine.objectContaining({
      open: 'open.x', close: 'close.x', disconnect: 'disc.x',
      errorCategory: 'my-terminal', openIsInvoke: false, pluginId: null,
    }));
  });

  it('falls back to generated channel names and invoke-style open', () => {
    const {service} = makeDeps({registry: {
      getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({ipcChannels: {invoke: ['open.invoke']}}),
    }});
    const session = service.create(new Profile(), 'MY_TERMINAL') as PluginSession;
    expect((session as any).channels).toEqual(jasmine.objectContaining({
      open: 'open.invoke',
      close: 'session.close.terminal.my-terminal',
      disconnect: 'session.disconnect.terminal.my-terminal',
      openIsInvoke: true,
    }));
  });

  it('flattens a jumper profile into the session profile data', () => {
    const jumper = new Profile();
    jumper.id = 'jumper-1';
    jumper.name = 'bastion';
    jumper.profileType = 'SSH_TERMINAL';
    jumper.setProfile('SSH_TERMINAL', {host: 'jump.example', port: 2222, authType: 'login', login: 'u', password: 'p'});

    const {service} = makeDeps({
      registry: {getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({ipcChannels: {}})},
      profileService: {profilesCopy: {profiles: [jumper]}},
    });
    const profile = new Profile();
    profile.id = 'self';
    profile.setProfile('SSH_TERMINAL', {host: 'target', jumperProfileId: 'jumper-1'});

    const session = service.create(profile, 'SSH_TERMINAL') as PluginSession;

    expect((session as any).profileData.jumper).toEqual(jasmine.objectContaining({
      host: 'jump.example', port: 2222, profileId: 'jumper-1', profileName: 'bastion',
    }));
    expect((session as any).profileData.jumper.username).toBe('u');
  });

  it('skips a missing, self-referencing or unusable jumper', () => {
    const {service} = makeDeps({
      registry: {getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({ipcChannels: {}})},
      profileService: {profilesCopy: {profiles: []}},
    });

    const self = new Profile();
    self.id = 'self';
    self.setProfile('SSH_TERMINAL', {jumperProfileId: 'self'});
    expect((service.create(self, 'SSH_TERMINAL') as PluginSession as any).profileData.jumper).toBeUndefined();

    const missing = new Profile();
    missing.setProfile('SSH_TERMINAL', {jumperProfileId: 'nope'});
    expect((service.create(missing, 'SSH_TERMINAL') as PluginSession as any).profileData.jumper).toBeUndefined();
  });

  it('refuses a jumper whose host is missing or whose secret cannot resolve', () => {
    const noHost = new Profile();
    noHost.id = 'j1';
    noHost.profileType = 'SSH_TERMINAL';
    noHost.setProfile('SSH_TERMINAL', {});

    const noSecret = new Profile();
    noSecret.id = 'j2';
    noSecret.profileType = 'SSH_TERMINAL';
    noSecret.setProfile('SSH_TERMINAL', {host: 'h', authType: 'secret', secretId: 'missing'});

    const {service} = makeDeps({
      registry: {getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({ipcChannels: {}})},
      profileService: {profilesCopy: {profiles: [noHost, noSecret]}},
    });

    for (const id of ['j1', 'j2']) {
      const profile = new Profile();
      profile.setProfile('SSH_TERMINAL', {jumperProfileId: id});
      expect((service.create(profile, 'SSH_TERMINAL') as PluginSession as any).profileData.jumper).toBeUndefined();
    }
  });

  it('ignores a jumper profile that is not SSH', () => {
    const notSsh = new Profile();
    notSsh.id = 'j3';
    notSsh.profileType = 'FTP_FILE_EXPLORER';
    notSsh.setProfile('SSH_TERMINAL', {host: 'h'});

    const {service} = makeDeps({
      registry: {getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({ipcChannels: {}})},
      profileService: {profilesCopy: {profiles: [notSsh]}},
    });
    const profile = new Profile();
    profile.setProfile('SSH_TERMINAL', {jumperProfileId: 'j3'});
    expect((service.create(profile, 'SSH_TERMINAL') as PluginSession as any).profileData.jumper).toBeUndefined();
  });

  it('host-key retry reopens the session; abort unregisters and closes the tab', () => {
    const {service, hostKeyApproval, tabService} = makeDeps({registry: {
      getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({ipcChannels: {}}),
    }});
    const session = service.create(new Profile(), 'SSH_TERMINAL') as PluginSession;
    spyOn(session, 'reopen');
    const hooks = hostKeyApproval.registerSession.calls.mostRecent().args[1];

    hooks.retry({trustOnce: true});
    expect(session.reopen).toHaveBeenCalledWith({trustOnce: true});

    hooks.abort();
    expect(hostKeyApproval.unregisterSession).toHaveBeenCalledWith(session.id);
    expect(tabService.removeById).toHaveBeenCalledWith(session.id);
  });

  it('openSessionWithoutTab opens a plugin factory session', () => {
    const open = jasmine.createSpy('open');
    const {service} = makeDeps({registry: {
      getBundledPlugin: jasmine.createSpy('getBundledPlugin').and.returnValue({
        sessionFactory: () => ({open}),
      }),
    }});
    service.openSessionWithoutTab(new Profile());
    expect(open).toHaveBeenCalled();
  });

  it('openSessionWithoutTab launches a custom executable, and ignores one without a path', () => {
    const {service, electronTerm} = makeDeps();
    const profile = new Profile();
    profile.profileType = 'CUSTOM';
    profile.setProfile('CUSTOM', {execPath: '/usr/bin/tool'});
    service.openSessionWithoutTab(profile);
    expect(electronTerm.openCustomSession).toHaveBeenCalledWith({execPath: '/usr/bin/tool'});

    profile.setProfile('CUSTOM', {});
    service.openSessionWithoutTab(profile);
    expect(electronTerm.openCustomSession).toHaveBeenCalledTimes(1);
  });

  it('openSessionWithoutTab tolerates a null profile', () => {
    const {service, electronTerm} = makeDeps();
    expect(() => service.openSessionWithoutTab(null as any)).not.toThrow();
    expect(electronTerm.openCustomSession).not.toHaveBeenCalled();
  });

  it('reconnect replaces the tab in place, keeping name, pane and connected state', () => {
    const oldSession = new Session(new Profile(), 'UNKNOWN', {} as any);
    const oldTab: any = {category: ProfileCategory.TERMINAL, session: oldSession, name: 'kept', paneId: 1, connected: true};
    const {service, tabService} = makeDeps({tabService: {tabs: [oldTab]}});

    service.reconnect(0);

    expect(tabService.tabs[0]).not.toBe(oldTab);
    expect(tabService.tabs[0].name).toBe('kept');
    expect(tabService.tabs[0].paneId).toBe(1);
    expect(tabService.tabs[0].connected).toBeTrue();
    expect(tabService.tabs[0].session).not.toBe(oldSession);
  });

  it('reconnect does nothing when there are no tabs', () => {
    const {service, tabService} = makeDeps({tabService: {tabs: null}});
    expect(() => service.reconnect(0)).not.toThrow();
  });
});
