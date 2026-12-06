import { CommonModule, DOCUMENT } from '@angular/common';
import {Component, Inject, NgZone, OnDestroy, OnInit, Renderer2, ChangeDetectionStrategy} from '@angular/core';
import {MatButtonModule} from '@angular/material/button';
import {MatDialog} from '@angular/material/dialog';
import {MatIcon} from '@angular/material/icon';
import {MatSidenavModule} from '@angular/material/sidenav';
import {MatTabsModule} from '@angular/material/tabs';
import {MatTooltipModule} from '@angular/material/tooltip';
import {TranslateModule, TranslateService} from '@ngx-translate/core';
import {NgxSpinnerModule} from 'ngx-spinner';
import {Subscription} from 'rxjs';
import {listAnimation, menuAnimation} from './animations/menuAnimation';
import {AiChatComponent} from './components/ai-chat/ai-chat.component';
import {BottomToolbarComponent} from './components/bottom-toolbar/bottom-toolbar.component';
import {FileExplorerComponent} from './components/file-explorer/file-explorer.component';
import {ProfilesMenuComponent} from './components/menu/profiles-menu/profiles-menu.component';
import {ProxyMenuComponent} from './components/menu/proxy-menu/proxy-menu.component';
import {QuickconnectMenuComponent} from "./components/menu/quickconnect-menu/quickconnect-menu.component";
import {SecretsMenuComponent} from './components/menu/secrets-menu/secrets-menu.component';
import {SettingMenuComponent} from './components/menu/setting-menu/setting-menu.component';
import {TunnelsMenuComponent} from './components/menu/tunnels-menu/tunnels-menu.component';
import {RemoteDesktopComponent} from './components/remote-desktop/remote-desktop.component';
import {SidebarComponent} from './components/sidebar/sidebar.component';
import {TerminalComponent} from './components/terminal/terminal.component';
import {MenuConsts} from './domain/MenuConsts';
import {LOCAL_TERMINAL, ProfileCategory} from './domain/profile/Profile';
import {TabInstance} from './domain/TabInstance';
import {CloudService} from './services/cloud.service';
import {LogService} from './services/log.service';
import {ShortcutService} from './services/shortcut.service';
import {TunnelApprovalService} from './services/tunnel-approval.service';
import {HostKeyApprovalService} from './services/host-key-approval.service';
import {MasterKeyService} from './services/master-key.service';
import { ElectronService } from './services/electron/electron.service';
import {ModalControllerService} from './services/modal-controller.service';
import {NotificationService} from './services/notification.service';
import {ProfileService} from './services/profile.service';
import {ProxyService} from './services/proxy.service';
import {SecretService} from './services/secret.service';
import {SessionService} from './services/session.service';
import {SettingStorageService} from './services/setting-storage.service';
import {SettingService} from './services/setting.service';
import {TabService} from './services/tab.service';
import {PluginLoaderService} from './plugin/services/plugin-loader.service';
import {PluginRegistryService} from './plugin/services/plugin-registry.service';

@Component({
  selector: 'app-root',
  imports: [
    TerminalComponent,
    MatSidenavModule,
    MatTabsModule,
    MatButtonModule,
    NgxSpinnerModule,
    MatIcon,
    CommonModule,
    SettingMenuComponent,
    RemoteDesktopComponent,
    FileExplorerComponent,
    SecretsMenuComponent,
    ProxyMenuComponent,
    TunnelsMenuComponent,
    ProfilesMenuComponent,
    QuickconnectMenuComponent,
    SidebarComponent,
    BottomToolbarComponent,
    AiChatComponent,
    MatTooltipModule,
    TranslateModule,
  ],
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss',
  changeDetection: ChangeDetectionStrategy.Eager,
  animations: [
    menuAnimation,
    listAnimation,
  ]
})
export class AppComponent implements OnInit, OnDestroy {

  MENU_ADD: string = MenuConsts.MENU_ADD;
  MENU_PROFILE: string = MenuConsts.MENU_PROFILE;
  MENU_SECURE: string = MenuConsts.MENU_SECURE;
  MENU_PROXY: string = MenuConsts.MENU_PROXY;
  MENU_CLOUD: string = MenuConsts.MENU_CLOUD;
  MENU_SETTING: string = MenuConsts.MENU_SETTING;
  MENU_TUNNELS: string = MenuConsts.MENU_TUNNELS;

  title = 'yetAnotherElectronTerm';

  subscriptions: Subscription[] = [];

  settingInitialized = false;

  // Drag and drop state for pane-level (split mode)
  draggedTab: { tab: TabInstance, index: number, paneId: number } | null = null;
  dragOverPane: number | null = null;


  constructor(
    private log: LogService,

    private settingService: SettingService,
    private settingStorage: SettingStorageService,
    private profileService: ProfileService,
    private secretService: SecretService,
    private sessionService: SessionService,
    private masterKeyService: MasterKeyService,
    private electron: ElectronService,
    private cloudService: CloudService,
    private proxyService: ProxyService,
    public tabService: TabService,

    public modalControl: ModalControllerService,

    private notification: NotificationService,
    public dialog: MatDialog,
    @Inject(TranslateService) private translate: TranslateService,
    @Inject(DOCUMENT) private document: Document,
    private renderer: Renderer2,
    private ngZone: NgZone,
    private shortcut: ShortcutService,
    private tunnelApproval: TunnelApprovalService,
    private hostKeyApproval: HostKeyApprovalService,
    private pluginLoader: PluginLoaderService,
    private pluginRegistry: PluginRegistryService,
  ) { }

  ngOnInit() {
    this.pluginLoader.loadExternalPlugins().then(() => {
      return this.sessionService.initSessionFactories();
    }).then(() => {
      // Plugin factories ready
    });
    this.shortcut.init();
    // Incoming-connection approvals for publicly-bound tunnels must work
    // even when the tunnel manager is closed.
    this.tunnelApproval.ensureListening();
    // SSH host-key approvals must work for any tab, at any time.
    this.hostKeyApproval.ensureListening();
    this.subscriptions.push(
      this.profileService.connectionEvent$.subscribe(
        profile => {
          if (!profile) {
            this.notification.error('Empty Connection found');
            return;
          }
          this.modalControl.closeModal([this.MENU_PROFILE, this.MENU_ADD]);
          if (this.pluginRegistry.getProfileOpenNewTab(profile.profileType)) {
            const tab = new TabInstance(profile.category, this.sessionService.create(profile, profile.profileType));
            this.tabService.addTab(tab); // Adds a new terminal identifier
            // Note: session.open() is called by TerminalComponent.initTab() after view init
            // Do NOT call it here — it would open SSH connections twice
          } else {
            this.sessionService.openSessionWithoutTab(profile);
          }
        }
      )
    );

    this.subscriptions.push(
      this.settingService.settingLoadedEvent.subscribe(
        evt => {
          // ngZone.run() ensures changes are detected when the event fires outside
          // Angular's zone (e.g. from a raw ipcRenderer.on callback).
          // Without it, addTab() doesn't trigger change detection and the UI stays stale.
          this.ngZone.run(() => {
            if (!this.settingInitialized &&
              this.settingStorage.settings.terminal?.localTerminal?.defaultOpen) {
              this.modalControl.closeModal();
              const tab = new TabInstance(ProfileCategory.TERMINAL,
                this.sessionService.create(this.settingService.createLocalTerminalProfile(), LOCAL_TERMINAL));
              this.tabService.addTab(tab);
            }

            this.settingInitialized = true;

            // Legacy (v0/v1) ciphertext still decrypts, but it is AES-CBC without
            // a MAC. Offer the upgrade once per session; the CLI equivalent is
            // `yaet masterkey upgrade`.
            this.maybeOfferCipherUpgrade();

            // Initialize language
            this.translate.setDefaultLang('en');
            const savedLang = this.settingStorage.settings.general?.language || 'en';
            this.translate.use(savedLang);

            // Apply theme
            this.applyTheme(this.settingStorage.settings.ui?.theme);
          });
        }
      )
    );

  }

  private cipherUpgradeChecked = false;

  private maybeOfferCipherUpgrade(): void {
    if (this.cipherUpgradeChecked) return;
    this.cipherUpgradeChecked = true;
    this.electron.getCipherStatus()
      .then(status => {
        if (!status || !status.legacy || status.legacy.length === 0) return;
        const files = status.legacy.map(f => `${f.file} (v${f.version})`).join(', ');
        this.ngZone.run(() => this.notification.warn(
          `Stored files still use the legacy ciphertext format: ${files}. ` +
          'Upgrading makes them tamper-evident.',
          'Upgrade',
          () => { this.runCipherUpgrade(); },
          20000,
        ));
      })
      .catch(() => { /* status is advisory: never block startup on it */ });
  }

  private async runCipherUpgrade(): Promise<void> {
    try {
      const result = await this.electron.upgradeCipher(false);
      if (!result) return;
      const failed = (result.results || []).filter((r: any) => r.status === 'failed' || r.status === 'unreadable');
      if (result.ok) {
        const upgraded = (result.results || []).filter((r: any) => r.status === 'upgraded').length;
        this.notification.success(`Ciphertext upgraded: ${upgraded} file(s) now v${result.current}.`);
      } else {
        this.notification.error(
          `Ciphertext upgrade incomplete: ${failed.map((f: any) => `${f.file} (${f.error || f.status})`).join(', ')}`,
          'OK',
          () => {},
          15000,
        );
      }
    } catch (e: any) {
      this.notification.error('Ciphertext upgrade failed: ' + (e?.message || e), 'OK', () => {}, 15000);
    }
  }

  ngOnDestroy() {
    this.subscriptions.forEach(one => one.unsubscribe());
    this.shortcut.destroy();
  }

  allSettingLoaded() {
    return this.settingService.isLoaded
      && this.profileService.isLoaded
      && this.secretService.isLoaded
      && this.masterKeyService.isMasterKeyLoaded
      && this.cloudService.isLoaded
      ;
  }

  reconnect(tab: TabInstance) {
    // Find the global index of this tab
    const globalIndex = this.tabService.tabs.indexOf(tab);
    if (globalIndex !== -1) {
      this.sessionService.reconnect(globalIndex);
    }
  }

  removeTab(index: number, paneId: number = 0) {
    this.tabService.removeTab(index, paneId);
  }

  onTabLabelMouseDown($event: MouseEvent, index: number, paneId: number = 0) {
    // Only handle middle button (close tab) - don't interfere with left button drag
    if ($event.button === 1) { // middle button
      $event.preventDefault();
      this.removeTab(index, paneId);
    }
  }

  setActivePane(paneId: number) {
    this.tabService.setActivePane(paneId);
  }

  // Drag and drop handlers
  onTabDragStart(event: DragEvent, tab: TabInstance, index: number, paneId: number) {
    this.draggedTab = { tab, index, paneId };
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', tab.id);
    }
  }

  onTabDragEnd() {
    this.draggedTab = null;
    this.dragOverPane = null;
  }

  onPaneDragOver(event: DragEvent, paneId: number) {
    if (!this.draggedTab || !this.tabService.splitMode) {
      return;
    }

    if (this.draggedTab.paneId !== paneId) {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
      this.dragOverPane = paneId;
    }
  }

  onPaneDragLeave(paneId: number) {
    if (this.dragOverPane === paneId) {
      this.dragOverPane = null;
    }
  }

  onPaneDrop(event: DragEvent, targetPaneId: number) {
    event.preventDefault();

    if (!this.draggedTab || !this.tabService.splitMode) {
      return;
    }

    if (this.draggedTab.paneId !== targetPaneId) {
      this.tabService.moveTabToPane(this.draggedTab.tab, targetPaneId);
    }

    this.draggedTab = null;
    this.dragOverPane = null;
  }

  onTabGroupDragOver(event: DragEvent, paneId: number) {
    if (!this.draggedTab) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
  }

  onTabGroupDrop(event: DragEvent, paneId: number) {
    event.preventDefault();
    event.stopPropagation();

    if (!this.draggedTab) return;

    if (this.draggedTab.paneId === paneId) {
      const tabGroupEl = (event.target as HTMLElement).closest('mat-tab-group');
      if (tabGroupEl) {
        const tabLabels = tabGroupEl.querySelectorAll('.mdc-tab');
        const mouseX = event.clientX;
        const groupLeft = tabGroupEl.getBoundingClientRect().left;
        let dropIndex = tabLabels.length;

        if (mouseX < groupLeft) {
          dropIndex = 0;
        } else {
          tabLabels.forEach((label, index) => {
            const rect = label.getBoundingClientRect();
            if (mouseX >= rect.left && mouseX <= rect.right) {
              dropIndex = mouseX < rect.left + rect.width / 2 ? index : index + 1;
            }
          });
        }

        if (dropIndex >= 0 && dropIndex <= tabLabels.length) {
          this.tabService.moveTabWithinPane(this.draggedTab.tab, this.draggedTab.index, dropIndex, paneId);
        }
      }
    } else if (this.tabService.splitMode) {
      this.tabService.moveTabToPane(this.draggedTab.tab, paneId);
    }

    this.draggedTab = null;
    this.dragOverPane = null;
  }

  applyTheme(theme: string | undefined) {
    if (!theme) {
      theme = 'pink-bluegrey';
    }
    // remove old theme classes
    const classes = this.document.body.classList;
    const toRemove: string[] = [];
    for (let i = 0; i < classes.length; i++) {
      const cls = classes.item(i);
      if (cls && cls.startsWith('theme-')) {
        toRemove.push(cls);
      }
    }
    toRemove.forEach(c => this.renderer.removeClass(this.document.body, c));

    // add new theme class
    this.renderer.addClass(this.document.body, 'theme-' + theme);
  }
}
