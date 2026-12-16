import {Injectable} from '@angular/core';
import {MySettings} from '../domain/setting/MySettings';
import {GeneralSettings} from '../domain/setting/GeneralSettings';
import {Profile} from '../domain/profile/Profile';
import {ElectronService} from './electron/electron.service';
import {SETTINGS_LOADED} from './electron/ElectronConstant';
import {LocalTerminalType} from '../domain/profile/LocalTerminalProfile';
import {ReplaySubject} from 'rxjs';
import {SettingStorageService} from './setting-storage.service';
import {Tag} from '../domain/Tag';
import {ProfileService} from './profile.service';
import {Group} from '../domain/Group';
import packageJson from '../../../../package.json';
import {RemoteDesktopSettings} from '../domain/setting/RemoteDesktopSettings';
import {AiSettings, migrateAiProviders} from '../domain/setting/AiSettings';
import {FileExplorerSettings} from '../domain/setting/FileExplorerSettings';
import {TerminalSettings} from '../domain/setting/TerminalSettings';
import {LogService} from './log.service';
import {Compatibility} from '../compatibility';
import {compareVersions} from '../utils/VersionUtils';
import {NotificationService} from './notification.service';
import {ConfigStoreService} from './config-store.service';


@Injectable({
  providedIn: 'root'
})
export class SettingService extends ConfigStoreService<MySettings> {

  static CLOUD_OPTION = 'Setting';
  private settingLoadedSubject = new ReplaySubject<any>(1);
  settingLoadedEvent = this.settingLoadedSubject.asObservable(); // Expose as Observable

  constructor(
    log: LogService,
    electron: ElectronService,
    private settingStorage: SettingStorageService,
    private profileService: ProfileService,
    notification: NotificationService,
    ) {
    super(electron, log, notification, {
      loadedEvent: SETTINGS_LOADED,
      storeLabel: 'settings',
      reload: () => electron.reloadSettings(),
      // Fallback: settings may have been loaded before our IPC listener was registered
      snapshotProvider: () => electron.getSettings(),
    });
  }

  protected override apply(data: any) {
    if (this._loaded) return;
    if (data) {
      let dataObj: any;
      if (typeof data === "string") {
        dataObj = JSON.parse(data);
      } else {
        dataObj = data;
      }

      if (dataObj) {
        if (dataObj.compatibleVersion) {
          if (compareVersions(dataObj.compatibleVersion, packageJson.version) > 0) {
            let msg = "Your application is not compatible with saved settings, please update your app. For instance, we'll use default settings";
            this.log.warn(msg);
            this.notification.info(msg);
            dataObj = new MySettings();
          }
        }

        this.settingStorage.settings = dataObj;
      } else {
        this.settingStorage.settings = new MySettings();
      }


      this.validate(this.settingStorage.settings);
    }
    this.markLoaded();
    this.settingLoadedSubject.next({})
  }

  createLocalTerminalProfile() : Profile {
    let profile = new Profile();
    profile.setProfile('LOCAL_TERMINAL', this.settingStorage.settings.terminal.localTerminal);
    return profile;
  }

  save(settings: MySettings | undefined = undefined) {
    if (settings) {
      settings.isNew = false;
      settings.version = packageJson.version;
      settings.compatibleVersion = Compatibility.settings;
      settings.revision = Date.now();

      this.settingStorage.settings = settings;
    }
    this.electron.saveSetting(this.settingStorage.settings);
  }

  validate(_settings: MySettings) {
    if (_settings) {
      this.validateGeneralSettings(_settings.general);
      this.validateTerminalSettings(_settings.terminal);
      this.validateRemoteDesktopSettings(_settings.remoteDesktop);
      this.validateFileExplorerSettings(_settings.fileExplorer);
      this.validateAiSettings(_settings.ai);
    }
  }

  private validateGeneralSettings(general: GeneralSettings) {
    if (!general) return;
    // Older settings.json predates channels: default to stable.
    if (general.updateChannel !== 'beta') general.updateChannel = 'stable';
  }

  private validateAiSettings(ai: AiSettings) {
    if (!ai) return;
    if ((ai as any).provider && !ai.mode) {
      ai.mode = (ai as any).provider === 'acp' ? 'acp' : 'web';
    }
    if (!ai.mode) {
      ai.mode = 'web';
    }
    if (ai.useContext === undefined) ai.useContext = true;
    if (ai.agentMode === undefined) ai.agentMode = false;
    if (ai.crossSessionAccess === undefined) ai.crossSessionAccess = false;
    if (!ai.contextMaxLines || ai.contextMaxLines < 10) ai.contextMaxLines = 50;
    // P1-1: floor 10s — a hand-edited 0 must not lock the user out.
    if (!ai.requestTimeoutMs || ai.requestTimeoutMs < 10000) ai.requestTimeoutMs = 120000;
    // P1-1C: floor 4000 — below that normal agent runs would trip instantly.
    if (!ai.maxLoopTokens || ai.maxLoopTokens < 4000) ai.maxLoopTokens = 100000;
    if (!ai.contextOptimization) {
      ai.contextOptimization = { enabled: true, level: 2, idleSummary: true, maxContextTokens: 4000 };
    }
    // D2: upgrade the single-provider config into a provider list (idempotent)
    // and keep the mirror fields in sync with the active provider.
    migrateAiProviders(ai);
  }

  private validateFileExplorerSettings(fileExplorer: FileExplorerSettings) {

  }

  private validateRemoteDesktopSettings(remoteDesk: RemoteDesktopSettings) {

  }

  validateTerminalSettings(terminalSettings: TerminalSettings) {
    if (terminalSettings.localTerminal) {
      const platform = (window as any).electronAPI?.platform;
      const isUnix = platform === 'darwin' || platform === 'linux';
      // Migrate Windows-only defaults on macOS/Linux (e.g. fresh default is CMD)
      if (isUnix && (
        terminalSettings.localTerminal.type === LocalTerminalType.CMD ||
        terminalSettings.localTerminal.type === LocalTerminalType.POWERSHELL ||
        terminalSettings.localTerminal.type === LocalTerminalType.POWERSHELL_7
      )) {
        terminalSettings.localTerminal.type = platform === 'darwin' ? LocalTerminalType.ZSH : LocalTerminalType.BASH;
      }
      // Migrate old relative execPaths saved before absolute-path fix
      if (isUnix && terminalSettings.localTerminal.execPath === 'bash') {
        terminalSettings.localTerminal.execPath = '/bin/bash';
      }
      if (!terminalSettings.localTerminal.type) {
        terminalSettings.localTerminal.type = LocalTerminalType.CMD;
      }
      switch (terminalSettings.localTerminal.type) {
        case LocalTerminalType.CMD:
          terminalSettings.localTerminal.execPath = 'cmd.exe'; break;
        case LocalTerminalType.POWERSHELL:
          terminalSettings.localTerminal.execPath = 'powershell.exe'; break;
        case LocalTerminalType.POWERSHELL_7:
          terminalSettings.localTerminal.execPath = 'pwsh.exe'; break;
        case LocalTerminalType.BASH: {
          const isWin32 = (window as any).electronAPI?.platform === 'win32';
          if (isWin32) {
            terminalSettings.localTerminal.execPath = 'wsl.exe';
          } else {
            terminalSettings.localTerminal.execPath = '/bin/bash';
          }
        } break;
        case LocalTerminalType.ZSH:
          terminalSettings.localTerminal.execPath = '/bin/zsh';
          break;
        case LocalTerminalType.SH:
          terminalSettings.localTerminal.execPath = '/bin/sh';
          break;
        // CUSTOM: keep user-entered execPath untouched
      }
    }
  }

  findGroupById(id: string): Group | undefined {
    return this.settingStorage.settings.groups
      .find(one => one.id == id)
  }

  findTagById(id: string): Tag | undefined {
    return this.settingStorage.settings.tags
      .find(one => one.id == id)
  }

  existGroup(value: string, excludeId: string = '') {
    if (!value) {
      return true; // exclude invalid case
    }
    return this.settingStorage.settings.groups
      .find(one => one.id != excludeId && one.name == value);
  }

  addGroup(value: string) {
    this.settingStorage.settings.groups.push(new Group(value));
    this.save();
  }


  updateGroup(group: Group, value: string) {
    if (!value || !group) {
      return;
    }
    this.settingStorage.settings.groups
      .forEach(one => {
        if (one.id == group.id) {
          one.name = value;
        }
      });
    this.save();
  }

  async removeGroup(group: Group) {
    if (group) {
      await this.profileService.removeGroup(group);
      this.settingStorage.settings.groups = this.settingStorage.settings.groups.filter(one => one.id != group.id);
    }
    this.save();
  }

  existTag(value: string, excludeId: string = '') {
    if (!value) {
      return true; // exclude invalid case
    }
    return this.settingStorage.settings.tags
      .find(one => one.id != excludeId && one.name == value);
  }

  addTag(value: string) {
    this.settingStorage.settings.tags.push(new Tag(value));
    this.save();
  }


  updateTag(tag: Tag, value: string) {
    if (!value || !tag) {
      return;
    }
    this.settingStorage.settings.tags
      .forEach(one => {
        if (one.id == tag.id) {
          one.name = value;
        }
      });
    this.save();
  }

  updateTagColor(tag: Tag, value: string) {
    if (!value || !tag) {
      return;
    }
    this.settingStorage.settings.tags
      .forEach(one => {
        if (one.id == tag.id) {
          one.color = value;
        }
      });
    this.save();
  }

  async removeTag(tag: Tag) {
    if (tag) {
      await this.profileService.removeTag(tag);
      this.settingStorage.settings.tags = this.settingStorage.settings.tags.filter(one => one.id != tag.id);
    }
    this.save();
  }

  updateGroupColor(group: Group, color: string) {
    if (!color || !group) {
      return;
    }
    this.settingStorage.settings.groups
      .forEach(one => {
        if (one.id == group.id) {
          one.color = color;
        }
      });
    this.save();
  }



}
