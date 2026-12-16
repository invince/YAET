
import {
  AfterViewInit,
  Component,
  ElementRef,
  Input,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  ViewChild,
  ViewEncapsulation,
  ChangeDetectionStrategy
} from '@angular/core';
import {MatButtonModule} from '@angular/material/button';
import {MatIconModule} from '@angular/material/icon';
import {FitAddon} from '@xterm/addon-fit';
import {SearchAddon} from '@xterm/addon-search';
import {WebLinksAddon} from '@xterm/addon-web-links';
import {Terminal} from '@xterm/xterm';
import {Profile, ProfileCategory} from '../../domain/profile/Profile';
import {Session} from '../../domain/session/Session';
import {SessionService} from '../../services/session.service';
import {TabInstance} from '../../domain/TabInstance';
import {ElectronTerminalService} from '../../services/electron/electron-terminal.service';
import {TabService} from '../../services/tab.service';
import {TerminalInstanceService} from '../../services/terminal-instance.service';
import {NotificationService} from '../../services/notification.service';
import {SettingStorageService} from '../../services/setting-storage.service';
import {extractCompletionSignal, buildWebhookPayload, normalizeNotifyMode} from '../../services/completion-notify';

@Component({
  selector: 'app-terminal',
  templateUrl: './terminal.component.html',
  styleUrls: ['./terminal.component.scss'],
  standalone: true,
  imports: [MatButtonModule, MatIconModule],
  changeDetection: ChangeDetectionStrategy.Eager,
  encapsulation: ViewEncapsulation.ShadowDom
})
export class TerminalComponent implements AfterViewInit, OnChanges, OnDestroy {
  @Input() session!: Session;
  @ViewChild('term', { static: false }) terminalDiv!: ElementRef;
  @ViewChild('termContainer', { static: false }) termContainer!: ElementRef;
  @ViewChild('searchInput', { static: false }) searchInput!: ElementRef;

  // xterm's scrollbar is too hard to manipulate we create our own custom to override it
  @ViewChild('scrollbar', { static: false }) scrollbarRef!: ElementRef;
  @ViewChild('scrollbarThumb', { static: false }) scrollbarThumbRef!: ElementRef;

  private isViewInitialized = false;
  /** C1: a recording is in progress for this session. */
  isRecording = false;

  /** C1: the user can turn recording off entirely in Settings > Terminal. */
  get recordingAllowed(): boolean {
    return this.settingStorage.settings?.terminal?.recordingEnabled !== false;
  }

  private xtermUnderlying: Terminal;
  private fitAddon = new FitAddon();
  private searchAddon = new SearchAddon({ highlightLimit: 5000 });
  // Decorations are per-search options in xterm's SearchAddon — they must be
  // passed on every find*() call, and onDidChangeResults only fires while they
  // are enabled. Colors are #RRGGBB (addon requirement), tuned for the dark
  // terminal background.
  private static readonly SEARCH_DECORATIONS = {
    matchBackground: '#5c4a00',
    matchBorder: '#8a7300',
    matchOverviewRuler: '#b39400',
    activeMatchBackground: '#9a7b00',
    activeMatchBorder: '#e0b800',
    activeMatchColorOverviewRuler: '#e0b800',
  };
  private searchResultsDisposable: { dispose: () => void } | null = null;
  private searchRequestSubscription: { unsubscribe: () => void } | null = null;
  private resizeObserver: ResizeObserver | undefined;
  private contextMenuHandler: ((event: MouseEvent) => void) | null = null;
  private terminalOutputCleanup: (() => void) | null = null;
  // P0-R1: xterm.onData returns a disposable — re-registering per initTab
  // without disposing duplicates every keystroke per tab switch.
  private terminalOnDataDisposable: { dispose: () => void } | null = null;

  private scrollDisposable: { dispose: () => void } | null = null;
  private resizeRetryTimer: ReturnType<typeof setInterval> | null = null;
  private scrollResizeDisposable: { dispose: () => void } | null = null;
  private isDraggingScrollbar = false;
  private dragStartY = 0;
  private dragStartThumbTop = 0;
  private onScrollbarDragMove: ((event: MouseEvent) => void) | null = null;
  private onScrollbarDragEnd: ((event: MouseEvent) => void) | null = null;
  private onViewportScroll: (() => void) | null = null;

  constructor(
    private electron: ElectronTerminalService,
    private tabService: TabService,
    private sessionService: SessionService,
    private terminalInstanceService: TerminalInstanceService,
    private notification: NotificationService,
    private settingStorage: SettingStorageService,
  ) {
    const isWin = (window as any).electronAPI?.platform === 'win32';
    this.xtermUnderlying = new Terminal({
      // Block elements (█▀▄) show hairline gaps under Cascadia which blurs QR codes,
      // DejaVu / Noto fill the cell solid, so prefer them.
      fontFamily: '"DejaVu Sans Mono", "Noto Sans Mono", "Cascadia Code", Menlo, monospace',
      fontSize: 14,
      // QR / half-block chars (▀▄█) need lineHeight close to 1 and letterSpacing 0,
      // otherwise the QR code gets stretched/squashed and becomes unscannable.
      // lineHeight=1.0 clips the descenders of _ / g y p q, 1.15 is the compromise.
      lineHeight: 1.15,
      letterSpacing: 0,
      allowProposedApi: true,
      // theme: {
      //   background: 'rgba(0, 0, 0, 0)' // Fully transparent background
      // },
      convertEol: false,
      cursorBlink: true,
      windowsMode: false,
      ...(isWin ? { windowsPty: { backend: 'conpty' } } : {})
    });


  }

  ngAfterViewInit(): void {
    this.xtermUnderlying.open(this.terminalDiv.nativeElement);
    this.injectScrollbarStyles();
    this.initScrollbar();

    this.terminalInstanceService.register(this.session.id, this.xtermUnderlying);

    this.xtermUnderlying.loadAddon(new WebLinksAddon((event: MouseEvent, uri: string) => {
      if (event.button === 0 && event.ctrlKey) { // ctrl + click = open link in web browser
        this.electron.openUrl(uri);
      }
      if (event.button === 0) { // ctrl + right click = copy the url
        navigator.clipboard.writeText(uri);
      }
    }));
    this.xtermUnderlying.loadAddon(this.fitAddon);
    this.xtermUnderlying.loadAddon(this.searchAddon);
    this.searchResultsDisposable = this.searchAddon.onDidChangeResults(event => {
      this.searchResultIndex = event.resultIndex;
      this.searchResultCount = event.resultCount;
    });

    this.scrollResizeDisposable = this.xtermUnderlying.onResize(() => {
      this.updateScrollbarThumb();
    });

    this.xtermUnderlying.onResize(size => {
      console.log(`[terminal] resize ${this.session.id}: cols=${size.cols} rows=${size.rows}`);
      this.electron.sendTerminalResize(this.session.id, size.cols, size.rows);
    });

    const doFit = () => {
      try { this.fitAddon.fit(); } catch (_) { }
    };

    requestAnimationFrame(() => doFit());

    const interval = setInterval(doFit, 300);
    setTimeout(() => clearInterval(interval), 3000);

    this.resizeObserver = new ResizeObserver(() => {
      doFit();
      this.updateScrollbarThumb();
      clearInterval(interval);
    });
    this.resizeObserver.observe(this.termContainer.nativeElement);

    //  ctrl + shift + c for copy when selecting data, default otherwise
    this.xtermUnderlying.attachCustomKeyEventHandler((arg) => {
      if (arg.ctrlKey && arg.shiftKey && arg.code === "KeyC" && arg.type === "keydown") {
        const selection = this.xtermUnderlying?.getSelection();
        if (selection) {
          navigator.clipboard.writeText(selection);
          return false;
        }
      }
      return true;
    });

    // right click for paste. NOTE: ctrl + v should work natively
    this.contextMenuHandler = (event: MouseEvent) => {
      event.preventDefault(); // Prevent the default context menu
      const selection = this.xtermUnderlying?.getSelection();
      if (selection) {
        navigator.clipboard.writeText(selection);
      } else {
        navigator.clipboard.readText()
          .then(text => {
            // Route through xterm so bracketed-paste wrapping, newline
            // normalization and the onData pipeline all apply — injecting
            // raw text straight into the pty makes multi-line pastes execute
            // line by line and desyncs the cursor/line editor.
            this.xtermUnderlying?.paste(text);
          })
      }
    };
    this.termContainer.nativeElement.addEventListener('contextmenu', this.contextMenuHandler);

    // Global Ctrl+Shift+F — only the terminal of the active tab reacts.
    this.searchRequestSubscription = this.terminalInstanceService.searchRequest$.subscribe(() => {
      const selected = this.tabService.getSelectedTab();
      if (!selected || selected.id === this.session.id) {
        this.openSearch();
      }
    });

    this.initTab();

    this.isViewInitialized = true;
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['session'] && this.isViewInitialized) {
      this.initTab();
    }
  }

  initTab() {
    if (!this.session) {
      throw new Error("Invalid tab");
    }

    this.xtermUnderlying?.clear();

    // Fit BEFORE opening the session so the geometry captured below (and
    // the onResize event fit() emits) reflects the real container size.
    // Otherwise the backend starts the pty at the 80x24 default and every
    // wrapped line desyncs until a later refit.
    try { this.fitAddon.fit(); } catch (_) { }
    try {
      if (this.xtermUnderlying.cols > 0 && this.xtermUnderlying.rows > 0) {
        this.session.pendingTerminalSize = {
          cols: this.xtermUnderlying.cols,
          rows: this.xtermUnderlying.rows,
        };
      }
    } catch (_) { }

    // Set up data listeners and communication with the Electron main process
    this.session.open();

    // Listen to output from Electron and display in xterm
    this.terminalOutputCleanup?.();
    this.terminalOutputCleanup = this.electron.onTerminalOutput(this.session.id, (data) => {
      this.xtermUnderlying?.write(data.data);
      this.maybeNotifyCompletion(data.data);
    });

    // Send user input back to Electron main process (dispose previous:
    // initTab runs on every session switch, onData would stack otherwise).
    this.terminalOnDataDisposable?.dispose();
    this.terminalOnDataDisposable = this.xtermUnderlying.onData(data => this.sendInput(data));

    // Push current pty size immediately: the SSH backend defaults to 80x24
    // when cols/rows are absent, which desyncs wrapping (long lines overwrite
    // the line start and the cursor lands mid-text).
    //
    // A single send is NOT enough: the backend registers its session
    // asynchronously, so this (and xterm's onResize) can land in the
    // "session not created yet" placeholder and be dropped for good —
    // xterm only emits onResize when its geometry CHANGES, so nothing
    // would ever correct it afterwards. Retry briefly and idempotently.
    this.stopResizeRetry();
    let resizeAttempts = 0;
    const sendResize = () => {
      try {
        const cols = this.xtermUnderlying?.cols;
        const rows = this.xtermUnderlying?.rows;
        if (cols > 0 && rows > 0) {
          this.electron.sendTerminalResize(this.session.id, cols, rows);
        }
      } catch (_) { /* terminal torn down */ }
    };
    sendResize();
    this.resizeRetryTimer = setInterval(() => {
      // stop if the tab switched away underneath us
      if (resizeAttempts++ >= 8) { this.stopResizeRetry(); return; }
      sendResize();
    }, 250);
  }

  /**
   * Roadmap C3: surface a completion signal (BEL / OSC 9 / OSC 777) from the
   * output stream. Mode comes from TerminalSettings: 'off' ignores, 'toast'
   * shows an in-app notification, 'full' also forwards to main for an OS
   * notification + webhook POST (renderer CSP forbids arbitrary connects).
   */
  /** C2: send a keystroke to this terminal, and to every other connected
   *  terminal when broadcast is on (split panes / cluster-wide commands). */
  private sendInput(data: string): void {
    this.electron.sendTerminalInput(this.session.id, data);
    if (!this.tabService.broadcastInput) return;
    for (const target of this.tabService.broadcastTargets(this.session.id)) {
      this.electron.sendTerminalInput(target.id, data);
    }
  }

  /** C2: toggle input broadcast; runtime-only, resets on restart. */
  toggleBroadcast(): void {
    this.tabService.broadcastInput = !this.tabService.broadcastInput;
    if (this.tabService.broadcastInput) {
      this.notification.warn('Input broadcast ON: keystrokes go to every connected terminal');
    } else {
      this.notification.info('Input broadcast off');
    }
  }

  get broadcastInput(): boolean {
    return this.tabService.broadcastInput;
  }

  /** C2: open an independent session for the same profile (no shared state:
   *  a new Session means a new terminal id and a new backend connection). */
  cloneSession(): void {
    if (!this.session) return;
    const cloned = this.sessionService.cloneSession(this.session);
    if (!cloned) this.notification.error('Could not clone this session');
  }

  /**
   * Roadmap C1: record this terminal to an asciinema .cast. Output/input/
   * resize are captured in the main process; this only toggles the session id.
   */
  async toggleRecording(): Promise<void> {
    if (this.isRecording) {
      const res = await this.electron.stopRecording(this.session.id);
      this.isRecording = false;
      if (res?.path) this.notification.success(`Recording saved: ${res.path}`);
      else this.notification.info('Recording stopped');
      return;
    }
    const cols = this.xtermUnderlying?.cols || 80;
    const rows = this.xtermUnderlying?.rows || 24;
    const label = this.session?.profile?.name || this.session?.id || 'terminal';
    const res = await this.electron.startRecording(this.session.id, cols, rows, label);
    this.isRecording = !!res?.recording;
    if (this.isRecording) this.notification.info(`Recording ${label} → ${res.file}`);
    else this.notification.error('Could not start recording');
  }

  private maybeNotifyCompletion(raw: string): void {
    const mode = normalizeNotifyMode(this.settingStorage.settings?.terminal?.completionNotifyMode);
    if (mode === 'off') return;
    const signal = extractCompletionSignal(typeof raw === 'string' ? raw : '');
    if (!signal) return;
    const label = this.session?.profile?.name || this.session?.profileType || 'terminal';
    const payload = buildWebhookPayload(label, signal);
    this.notification.info(signal.text ? `${label}: ${signal.text}` : `${label}: command finished`);
    if (mode === 'full') {
      this.electron.notifyCompletion({ title: payload.title, text: payload.text, session: payload.session });
    }
  }

  private stopResizeRetry() {
    if (this.resizeRetryTimer !== null) {
      clearInterval(this.resizeRetryTimer);
      this.resizeRetryTimer = null;
    }
  }

  ngOnDestroy() {
    // C1: never leave a recording stream open when the tab goes away.
    if (this.isRecording) {
      this.electron.stopRecording(this.session.id);
      this.isRecording = false;
    }
    this.stopResizeRetry();
    // Cleanup contextmenu listener
    if (this.contextMenuHandler && this.termContainer?.nativeElement) {
      this.termContainer.nativeElement.removeEventListener('contextmenu', this.contextMenuHandler);
      this.contextMenuHandler = null;
    }

    // Cleanup terminal output listener
    this.terminalOutputCleanup?.();
    this.terminalOutputCleanup = null;

    // P0-R1: cleanup input listener
    this.terminalOnDataDisposable?.dispose();
    this.terminalOnDataDisposable = null;

    // Only close the session if the tab is actually removed from the service
    // If the tab still exists (e.g. moving between panes), don't close the session
    const isTabStillActive = this.tabService.tabs.some(t => t.id === this.session.id);
    if (!isTabStillActive) {
      this.session.close();
      this.terminalInstanceService.unregister(this.session.id);
    }

    this.scrollDisposable?.dispose();
    this.scrollDisposable = null;
    this.scrollResizeDisposable?.dispose();
    this.scrollResizeDisposable = null;

    if (this.onScrollbarDragMove) {
      document.removeEventListener('mousemove', this.onScrollbarDragMove);
      this.onScrollbarDragMove = null;
    }
    if (this.onScrollbarDragEnd) {
      document.removeEventListener('mouseup', this.onScrollbarDragEnd);
      this.onScrollbarDragEnd = null;
    }

    if (this.onViewportScroll) {
      const viewport = this.terminalDiv?.nativeElement.querySelector('.xterm-viewport');
      if (viewport) {
        viewport.removeEventListener('scroll', this.onViewportScroll);
      }
      this.onViewportScroll = null;
    }

    this.fitAddon?.dispose();
    this.resizeObserver?.disconnect();
    this.searchResultsDisposable?.dispose();
    this.searchResultsDisposable = null;
    this.searchRequestSubscription?.unsubscribe();
    this.searchRequestSubscription = null;
    try {
      this.searchAddon.dispose();
    } catch (_) { }
  }

  get isSsh(): boolean {
    return this.session?.profileType === 'SSH_TERMINAL';
  }

  // ---- Terminal search (Ctrl+Shift+F) ----

  searchVisible = false;
  searchQuery = '';
  searchCaseSensitive = false;
  searchRegex = false;
  searchWholeWord = false;
  searchResultIndex = -1;
  searchResultCount = 0;

  openSearch() {
    if (this.searchVisible) {
      requestAnimationFrame(() => this.searchInput?.nativeElement?.select());
      return;
    }
    this.searchVisible = true;
    requestAnimationFrame(() => this.searchInput?.nativeElement?.focus());
  }

  closeSearch() {
    this.searchVisible = false;
    this.searchResultIndex = -1;
    this.searchResultCount = 0;
    try {
      this.searchAddon.clearDecorations();
    } catch (_) { /* terminal torn down */ }
  }

  onSearchInputChange() {
    this.runSearch('next', false);
  }

  onSearchInput(value: string) {
    this.searchQuery = value;
    this.onSearchInputChange();
  }

  onSearchKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) {
        this.findPrevious();
      } else {
        this.findNext();
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.closeSearch();
    }
  }

  findNext() {
    this.runSearch('next', true);
  }

  findPrevious() {
    this.runSearch('previous', true);
  }

  toggleSearchOption(option: 'case' | 'regex' | 'word') {
    if (option === 'case') this.searchCaseSensitive = !this.searchCaseSensitive;
    if (option === 'regex') this.searchRegex = !this.searchRegex;
    if (option === 'word') this.searchWholeWord = !this.searchWholeWord;
    if (this.searchQuery) {
      this.runSearch('next', true);
    }
  }

  private runSearch(direction: 'next' | 'previous', fromCurrentPosition: boolean) {
    const term = this.searchQuery;
    if (!term) {
      this.searchResultIndex = -1;
      this.searchResultCount = 0;
      try { this.searchAddon.clearDecorations(); } catch (_) { }
      return;
    }
    const options = {
      caseSensitive: this.searchCaseSensitive,
      regex: this.searchRegex,
      wholeWord: this.searchWholeWord,
      decorations: TerminalComponent.SEARCH_DECORATIONS,
      // Typing keeps the caret and re-anchors from it; buttons / option flips
      // restart from the beginning so "next" always finds something.
      incremental: !fromCurrentPosition,
    };
    try {
      const found = direction === 'next'
        ? this.searchAddon.findNext(term, options)
        : this.searchAddon.findPrevious(term, options);
      if (!found && !this.searchRegex) {
        // Plain text search from the very start wraps around
        const wrapOptions = { ...options, incremental: false };
        if (direction === 'next') {
          this.searchAddon.findNext(term, wrapOptions);
        } else {
          this.searchAddon.findPrevious(term, wrapOptions);
        }
      }
    } catch (_) {
      // invalid regex typed by the user — ignore until it becomes valid
    }
  }

  get searchResultLabel(): string {
    if (!this.searchQuery) return '';
    if (this.searchResultCount === 0) return 'no results';
    return `${this.searchResultIndex + 1}/${this.searchResultCount}`;
  }

  openScpExplorer(event?: MouseEvent) {
    if (event) {
      event.stopPropagation();
    }
    if (!this.session?.profile) return;

    // Clone the profile
    const scpProfile = Profile.clone(this.session.profile);
    scpProfile.category = ProfileCategory.FILE_EXPLORER;
    scpProfile.profileType = 'SCP_FILE_EXPLORER';

    if (this.tabService.splitMode) {
      const currentTab = this.tabService.tabs.find(t => t.id === this.session?.id);
      if (currentTab) {
        this.tabService.activePane = currentTab.paneId === 0 ? 1 : 0;
      } else {
        this.tabService.activePane = this.tabService.activePane === 0 ? 1 : 0;
      }
    }

    // Create new session via plugin
    const session = this.sessionService.create(scpProfile, 'SCP_FILE_EXPLORER');

    // Create and add new tab instance
    const tabInstance = new TabInstance(ProfileCategory.FILE_EXPLORER, session);
    this.tabService.addTab(tabInstance);
  }


  private injectScrollbarStyles() {
    try {
      const viewport = this.terminalDiv.nativeElement.querySelector('.xterm-viewport');
      if (!viewport) return;
      viewport.style.setProperty('scrollbar-width', 'none');

      const style = document.createElement('style');
      style.textContent = `
        .xterm-viewport::-webkit-scrollbar {
          display: none !important;
          width: 0 !important;
          height: 0 !important;
        }
      `;
      viewport.appendChild(style);
    } catch (e) {
      console.error('Failed to inject scrollbar styles:', e);
    }
  }

  private initScrollbar() {
    this.updateScrollbarThumb();

    this.scrollDisposable = this.xtermUnderlying.onScroll(() => {
      this.updateScrollbarThumb();
    });

    const viewport = this.terminalDiv.nativeElement.querySelector('.xterm-viewport');
    if (viewport) {
      this.onViewportScroll = () => {
        requestAnimationFrame(() => this.updateScrollbarThumb());
      };
      viewport.addEventListener('scroll', this.onViewportScroll);
    }

    this.onScrollbarDragMove = (event: MouseEvent) => {
      if (!this.isDraggingScrollbar) return;
      const track = this.scrollbarRef?.nativeElement;
      const thumb = this.scrollbarThumbRef?.nativeElement;
      if (!track || !thumb) return;

      const trackHeight = track.clientHeight;
      const thumbHeight = thumb.clientHeight;
      const maxThumbTop = trackHeight - thumbHeight;
      if (maxThumbTop <= 0) return;

      const deltaY = event.clientY - this.dragStartY;
      const newThumbTop = Math.max(0, Math.min(maxThumbTop, this.dragStartThumbTop + deltaY));
      const scrollRatio = newThumbTop / maxThumbTop;
      const baseY = this.xtermUnderlying.buffer.active.baseY;
      if (baseY <= 0) return;

      this.xtermUnderlying.scrollToLine(Math.round(scrollRatio * baseY));
    };

    this.onScrollbarDragEnd = () => {
      if (!this.isDraggingScrollbar) return;
      this.isDraggingScrollbar = false;
      const thumb = this.scrollbarThumbRef?.nativeElement;
      if (thumb) thumb.classList.remove('dragging');
    };

    document.addEventListener('mousemove', this.onScrollbarDragMove);
    document.addEventListener('mouseup', this.onScrollbarDragEnd);
  }

  private updateScrollbarThumb() {
    const thumb = this.scrollbarThumbRef?.nativeElement;
    const track = this.scrollbarRef?.nativeElement;
    if (!thumb || !track) return;

    const baseY = this.xtermUnderlying.buffer.active.baseY;
    const rows = this.xtermUnderlying.rows;
    const trackHeight = track.clientHeight;

    if (baseY <= 0 || trackHeight <= 0) {
      thumb.style.height = Math.min(24, trackHeight) + 'px';
      thumb.style.top = '0';
      return;
    }

    const thumbRatio = rows / (baseY + rows);
    const thumbHeight = Math.max(24, Math.min(trackHeight, trackHeight * thumbRatio));
    const maxThumbTop = trackHeight - thumbHeight;

    thumb.style.height = thumbHeight + 'px';

    const viewportY = this.xtermUnderlying.buffer.active.viewportY;
    const scrollRatio = viewportY / baseY;
    thumb.style.top = (scrollRatio * maxThumbTop) + 'px';
  }

  onScrollbarThumbMouseDown(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();

    this.isDraggingScrollbar = true;
    this.dragStartY = event.clientY;
    this.dragStartThumbTop = parseInt(this.scrollbarThumbRef.nativeElement.style.top || '0', 10);
    this.scrollbarThumbRef.nativeElement.classList.add('dragging');
  }

  onScrollbarTrackMouseDown(event: MouseEvent) {
    if ((event.target as HTMLElement).classList.contains('terminal-scrollbar-thumb')) return;

    const track = this.scrollbarRef.nativeElement;
    const thumb = this.scrollbarThumbRef.nativeElement;
    const trackRect = track.getBoundingClientRect();
    const clickY = event.clientY - trackRect.top;
    const thumbTop = parseInt(thumb.style.top || '0', 10);
    const rows = this.xtermUnderlying.rows;

    if (clickY < thumbTop) {
      this.xtermUnderlying.scrollLines(-Math.max(1, rows - 1));
    } else {
      this.xtermUnderlying.scrollLines(Math.max(1, rows - 1));
    }
  }
}
