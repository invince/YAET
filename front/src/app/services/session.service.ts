import {Injectable, Injector} from '@angular/core';
import {CUSTOM_PROFILE, LOCAL_TERMINAL, Profile, ProfileCategory} from '../domain/profile/Profile';
import {LocalTerminalSession} from '../domain/session/LocalTerminalSession';
import {PluginSession} from '../domain/session/PluginSession';
import {Session} from '../domain/session/Session';
import {TabInstance} from '../domain/TabInstance';
import {ElectronTerminalService} from './electron/electron-terminal.service';
import {PluginRegistryService} from '../plugin/services/plugin-registry.service';
import {getRegisteredPluginIds, loadBundledPluginModule} from '../plugin/services/plugin-import-registry';
import '../../../../plugins/generated-plugin-registry';
import {SecretStorageService} from './secret-storage.service';
import {TabService} from './tab.service';
import {ProfileService} from './profile.service';
import {HostKeyApprovalService} from './host-key-approval.service';
import {resolveSecretToConfig} from '../utils/SecretResolver';

@Injectable({
  providedIn: 'root'
})
export class SessionService {

  constructor(
    private tabService: TabService,
    private electronTerm: ElectronTerminalService,

    private registry: PluginRegistryService,
    private secretStorage: SecretStorageService,
    private profileService: ProfileService,
    private hostKeyApproval: HostKeyApprovalService,
    private injector: Injector,
  ) { }

  initSessionFactories(): void {
    this.loadBundledPlugins();
  }

  private loadBundledPlugins(): void {
    const pluginIds = getRegisteredPluginIds();

    for (const pluginId of pluginIds) {
      try {
        const module = loadBundledPluginModule(pluginId);
        if (module && typeof module.register === 'function') {
          module.register(this.registry, this.injector);
        }
      } catch (err) {
        console.error(`[SessionService] Failed to load plugin ${pluginId}:`, err);
      }
    }
  }

  create(profile: Profile, profileType: string): Session {
    // 1. Core built-in types
    if (profileType === LOCAL_TERMINAL) {
      return new LocalTerminalSession(profile, profileType, this.tabService, this.electronTerm);
    }
    if (profileType === CUSTOM_PROFILE) {
      return new Session(profile, profileType, this.tabService);
    }

    // 2. Bundled plugins — use sessionFactory if available, otherwise generic PluginSession
    const pluginInfo = this.registry.getBundledPlugin(profileType);
    if (pluginInfo) {
      if (pluginInfo.sessionFactory) {
        return pluginInfo.sessionFactory(profile, profileType);
      }
      return this.hookPluginSession(this.createPluginSession(profile, profileType, pluginInfo));
    }

    // 3. External plugins — use generic PluginSession (or simple Session if it provides its own session component)
    const externalPlugin = this.registry.getExternalPlugin(profileType);
    if (externalPlugin) {
      if (externalPlugin.sessionElement) {
        return new Session(profile, profileType, this.tabService);
      }
      // External plugin: its backend is out of process, so every request has to
      // carry the plugin id and go through `plugins.rpc`.
      return this.hookPluginSession(
        this.createPluginSession(profile, profileType, externalPlugin, externalPlugin.id),
      );
    }

    // 4. Unknown type — fallback
    return new Session(profile, profileType, this.tabService);
  }

  private createPluginSession(
    profile: Profile,
    profileType: string,
    plugin: any,
    externalPluginId: string | null = null,
  ): PluginSession {
    const profileData = profile.getProfile(profileType) || {};

    // Resolve bastion/jumper host (SSH): look up the referenced SSH profile
    // and flatten its connection + secret into a plain jumper config.
    if (profileData.jumperProfileId) {
      const jumper = this.resolveJumperConfig(profileData.jumperProfileId, profile.id);
      if (jumper) {
        profileData.jumper = jumper;
      }
    }

    const ipcChannels = plugin.ipcChannels || {};
    const sendOpen = ipcChannels.send?.[0];
    const invokeOpen = ipcChannels.invoke?.[0];
    const openIsInvoke = !sendOpen && !!invokeOpen;
    const openChannel = sendOpen || invokeOpen || `session.open.terminal.${profileType.toLowerCase().replace(/_/g, '-')}`;
    const channels = {
      open: openChannel,
      close: ipcChannels.send?.[1] || `session.close.terminal.${profileType.toLowerCase().replace(/_/g, '-')}`,
      disconnect: ipcChannels.on?.[0] || `session.disconnect.terminal.${profileType.toLowerCase().replace(/_/g, '-')}`,
      errorCategory: profileType.toLowerCase().replace(/_/g, '-'),
      openIsInvoke,
      pluginId: externalPluginId,
    };

    return new PluginSession(profile, profileType, this.tabService, channels, profileData, this.secretStorage);
  }

  private hookPluginSession(session: PluginSession): PluginSession {
    this.registerHostKeyHooks(session);
    return session;
  }

  /**
   * Wire a PluginSession into the host-key approval flow (A3): the service
   * shows the fingerprint modal on `ssh.hostkey.prompt` and drives these
   * hooks (retry the open / close the waiting tab).
   */
  registerHostKeyHooks(session: PluginSession): void {
    const sessionId = session.id;
    this.hostKeyApproval.registerSession(sessionId, {
      retry: (extra) => session.reopen(extra),
      abort: () => {
        this.hostKeyApproval.unregisterSession(sessionId);
        this.tabService.removeById(sessionId);
      },
    });
  }

  private resolveJumperConfig(jumperProfileId: string, selfId?: string): any | null {
    if (!jumperProfileId || jumperProfileId === selfId) return null;
    const all = this.profileService?.profilesCopy?.profiles || [];
    const found = all.find(p => p.id === jumperProfileId && p.profileType === 'SSH_TERMINAL');
    if (!found) return null;
    const jd: any = found.getProfile('SSH_TERMINAL') || {};
    // Prevent chained jumpers (single hop only)
    const jumperConfig: any = {
      host: jd.host,
      port: jd.port || 22,
      profileId: found.id,
      profileName: found.name,
      readyTimeout: 30000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 5,
    };
    if (!jumperConfig.host) return null;
    if (!resolveSecretToConfig(jumperConfig, jd, this.secretStorage, (m) => console.log('[SessionService][jumper]', m))) {
      return null;
    }
    return jumperConfig;
  }

  openSessionWithoutTab(profile: Profile) {
    if (!profile) return;
    // RDP and CUSTOM open external programs, not tabs
    // Plugins register sessionFactory that handles this via open() override
    const pluginInfo = this.registry.getBundledPlugin(profile.profileType);
    if (pluginInfo?.sessionFactory) {
      const session = pluginInfo.sessionFactory(profile, profile.profileType);
      session.open();
      return;
    }
    if (profile.profileType === CUSTOM_PROFILE) {
      const customProfile = profile.getProfile('CUSTOM');
      if (customProfile?.execPath) {
        this.electronTerm.openCustomSession(customProfile);
      }
    }
  }

  /**
   * C2: clone a session into a new tab. The new Session comes from the same
   * factory as a fresh open, so it gets its own id/connection - the clone
   * never shares the original's PTY or state.
   */
  cloneSession(session: Session): Session | null {
    if (!session?.profile) return null;
    const tab = this.tabService.tabs.find(t => t.id === session.id);
    const cloned = this.create(session.profile, session.profileType);
    const newTab = new TabInstance(tab ? tab.category : ProfileCategory.TERMINAL, cloned);
    if (tab) newTab.name = tab.name;
    this.tabService.addTab(newTab);
    return cloned;
  }

  reconnect(i: number) {
    if (this.tabService.tabs) {
      let oldTab = this.tabService.tabs[i];
      let oldSession = oldTab.session;
      let newSession = this.create(oldSession.profile, oldSession.profileType);
      let newTab = new TabInstance(oldTab.category, newSession);
      newTab.name = oldTab.name;
      newTab.paneId = oldTab.paneId;
      newTab.connected = true;
      this.tabService.tabs[i] = newTab;
    }
  }
}
