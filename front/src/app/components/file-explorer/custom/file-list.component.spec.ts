import {of, Subject, throwError} from 'rxjs';
import {FileListComponent} from './file-list.component';
import {FileOpsService} from './file-ops.service';
import {Profile, ProfileCategory} from '../../../domain/profile/Profile';

/**
 * Regression guards for the open/edit flow of the file list.
 *
 * The services are hand-rolled mocks rather than TestBed providers: the methods
 * under test only touch the fields the constructor assigns, so rendering the
 * Material table would add cost without adding coverage.
 */
describe('FileListComponent open/edit flow', () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 20));

  async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await flush();
    if (!predicate()) throw new Error('condition not met before timeout');
  }

  function makeComponent(overrides: {
    api?: any;
    local?: any;
    dialog?: any;
  } = {}) {
    const api = overrides.api || {
      download: jasmine.createSpy('download').and.returnValue(of(new Blob(['original']))),
      read: jasmine.createSpy('read').and.returnValue(of({cwd: {name: '/home/tester'}, files: []})),
    };
    const local = overrides.local || {
      saveToTemp: jasmine.createSpy('saveToTemp').and.resolveTo({success: true, path: '/tmp/yaet/a.txt'}),
      openFile: jasmine.createSpy('openFile').and.resolveTo({success: true}),
      watchFile: jasmine.createSpy('watchFile').and.resolveTo({success: true}),
      readFile: jasmine.createSpy('readFile').and.resolveTo({success: true, content: 'x'}),
      unwatchFile: jasmine.createSpy('unwatchFile').and.resolveTo({success: true}),
      fileChanges$: of(),
    };
    const dialog = overrides.dialog || {open: jasmine.createSpy('open')};
    const component = new FileListComponent(
      new FileOpsService(api), {} as any, local, {} as any, {} as any, {} as any, dialog, {} as any,
    );
    (component as any).ajaxSettings = {url: '/api/v1/scp/id', downloadUrl: '/api/v1/scp/download/id', uploadUrl: '/api/v1/scp/upload/id'};
    component.path = '/home/tester';
    return {component, api, local, dialog};
  }

  it('watches the temp file before opening it, and stops loading even if open never settles', async () => {
    const openFile = jasmine.createSpy('openFile').and.returnValue(new Promise(() => {}));
    const {component, local} = makeComponent({
      local: {
        saveToTemp: jasmine.createSpy('saveToTemp').and.resolveTo({success: true, path: '/tmp/yaet/a.txt'}),
        openFile,
        watchFile: jasmine.createSpy('watchFile').and.resolveTo({success: true}),
        unwatchFile: jasmine.createSpy('unwatchFile').and.resolveTo({success: true}),
        fileChanges$: of(),
      },
    });

    component.handleFileDoubleClick({name: 'a.txt', type: 'file', isFile: true, size: 1, dateModified: ''});
    await flush();

    // The watcher must exist even though openFile never resolves; otherwise a
    // save in the external editor is never uploaded.
    expect(local.watchFile).toHaveBeenCalledWith('/tmp/yaet/a.txt');
    expect(openFile).toHaveBeenCalledWith('/tmp/yaet/a.txt');
    expect(component.isLoading).toBeFalse();
  });

  it('overwrites the remote file in place instead of deleting it first', async () => {
    const deleteSpy = jasmine.createSpy('delete').and.returnValue(of({}));
    const uploadSpy = jasmine.createSpy('upload').and.returnValue(of({}));
    const {component, dialog} = makeComponent({
      api: {
        download: jasmine.createSpy('download').and.returnValue(of(new Blob(['old']))),
        read: jasmine.createSpy('read').and.returnValue(of({cwd: {name: '/home/tester'}, files: []})),
        delete: deleteSpy,
        upload: uploadSpy,
      },
      dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('new content')})},
    });

    component.editFile({name: 'a.txt', type: 'file', isFile: true, size: 3, dateModified: ''});
    await waitFor(() => uploadSpy.calls.count() > 0);

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(uploadSpy).toHaveBeenCalledWith('/api/v1/scp/upload/id', '/home/tester/', jasmine.any(File), true);
    expect((uploadSpy.calls.mostRecent().args[2] as File).name).toBe('a.txt');
    expect(dialog.open).toHaveBeenCalled();
  });
});

/**
 * Regression guards for "copy current path" (#322).
 *
 * Same hand-rolled style: `TestBed` would pull in `SessionService` →
 * `ElectronService`, which needs the preload bridge and throws in karma
 * (`Cannot read properties of undefined (reading 'on')`). Nothing here needs a
 * rendered template.
 */
describe('FileListComponent copyCurrentPath', () => {
  function makeComponent() {
    const api = {
      read: jasmine.createSpy('read').and.returnValue(of({cwd: {name: '/home/tester'}, files: []})),
      download: jasmine.createSpy('download').and.returnValue(of(new Blob(['x']))),
    };
    const local = {
      fileChanges$: of(),
      watchFile: jasmine.createSpy('watchFile').and.resolveTo({success: true}),
      saveToTemp: jasmine.createSpy('saveToTemp').and.resolveTo({success: true, path: '/tmp/yaet/a'}),
      openFile: jasmine.createSpy('openFile').and.resolveTo({success: true}),
      readFile: jasmine.createSpy('readFile').and.resolveTo({success: true, content: 'x'}),
      unwatchFile: jasmine.createSpy('unwatchFile').and.resolveTo({success: true}),
    };
    const dialog = {open: jasmine.createSpy('open')};
    const notification = {
      info: jasmine.createSpy('info'),
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
    };
    const component = new FileListComponent(
      new FileOpsService(api as any), {} as any, local as any, {} as any, {} as any, {} as any, dialog as any, notification as any,
    );
    return {component, notification};
  }

  function stubClipboard(writeText = jasmine.createSpy('writeText').and.resolveTo()) {
    Object.defineProperty(navigator, 'clipboard', {value: {writeText}, configurable: true});
    return writeText;
  }

  it('copies the current path into the clipboard', async () => {
    const writeText = stubClipboard();
    const {component, notification} = makeComponent();
    component.path = '/home/tester/sub';

    await component.copyCurrentPath();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('/home/tester/sub');
    expect(notification.success).toHaveBeenCalledWith('Path copied');
  });

  it('copies the root path as a single slash', async () => {
    const writeText = stubClipboard();
    const {component} = makeComponent();
    component.path = '/';

    await component.copyCurrentPath();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('/');
  });

  it('does not copy editPath while the breadcrumb is being edited', async () => {
    const writeText = stubClipboard();
    const {component} = makeComponent();
    component.path = '/a';
    component.isEditingPath = true;
    component.editPath = '/a/typing';

    await component.copyCurrentPath();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('/a');
  });

  it('falls back to the textarea trick when the clipboard API rejects', async () => {
    const writeText = stubClipboard();
    writeText.and.rejectWith(new Error('denied'));
    const execCommand = spyOn(document, 'execCommand').and.returnValue(true);
    const {component, notification} = makeComponent();
    component.path = '/fallback';

    await component.copyCurrentPath();

    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(notification.success).toHaveBeenCalledWith('Path copied');
  });
});

/**
 * Behavioural coverage of the file list: browsing, transfers, selection,
 * favourites, the local-file watcher and column resizing.
 *
 * Same hand-rolled-constructor style as above; every collaborator is a spy so
 * the assertions are about what the component asked for, and the observable
 * fakes let each async branch be driven deliberately.
 */
describe('FileListComponent behaviour', () => {
  const flush = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

  function item(name: string, type: 'file' | 'folder' = 'file') {
    return {name, type, isFile: type === 'file', size: 1, dateModified: ''};
  }

  function make(overrides: any = {}) {
    const fileChanges = new Subject<string>();
    const api = {
      read: jasmine.createSpy('read').and.callFake((_url: string, path: string) => of({cwd: {name: path}, files: []})),
      download: jasmine.createSpy('download').and.returnValue(of(new Blob(['data']))),
      upload: jasmine.createSpy('upload').and.returnValue(of({})),
      delete: jasmine.createSpy('delete').and.returnValue(of({})),
      rename: jasmine.createSpy('rename').and.returnValue(of({})),
      create: jasmine.createSpy('create').and.returnValue(of({})),
      copy: jasmine.createSpy('copy').and.returnValue(of({})),
      move: jasmine.createSpy('move').and.returnValue(of({})),
      ...overrides.api,
    };
    const local = {
      fileChanges$: fileChanges.asObservable(),
      saveToTemp: jasmine.createSpy('saveToTemp').and.resolveTo({success: true, path: '/tmp/yaet/f.txt'}),
      openFile: jasmine.createSpy('openFile').and.resolveTo({success: true}),
      watchFile: jasmine.createSpy('watchFile').and.resolveTo({success: true}),
      readFile: jasmine.createSpy('readFile').and.resolveTo({success: true, content: 'edited'}),
      unwatchFile: jasmine.createSpy('unwatchFile').and.resolveTo({success: true}),
      ...overrides.local,
    };
    const dragDrop = {
      getDragData: jasmine.createSpy('getDragData').and.returnValue(null),
      canTransfer: jasmine.createSpy('canTransfer').and.returnValue(false),
      startDrag: jasmine.createSpy('startDrag'),
      endDrag: jasmine.createSpy('endDrag'),
      ...overrides.dragDrop,
    };
    const tabService = {
      tabs: [], splitMode: false, activePane: 0,
      addTab: jasmine.createSpy('addTab'),
      connected: jasmine.createSpy('connected'),
      disconnected: jasmine.createSpy('disconnected'),
      ...overrides.tabService,
    };
    const sessionService = {
      create: jasmine.createSpy('create').and.returnValue({id: 'new-session', profile: {name: 'p'}, profileType: 'SSH_TERMINAL'}),
      ...overrides.sessionService,
    };
    const profileService = {
      profiles: {profiles: []},
      save: jasmine.createSpy('save').and.resolveTo(),
      ...overrides.profileService,
    };
    const dialog = {
      open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of(null)}),
      ...overrides.dialog,
    };
    const notification = {
      info: jasmine.createSpy('info'), success: jasmine.createSpy('success'), error: jasmine.createSpy('error'),
      ...overrides.notification,
    };
    const component = new FileListComponent(
      new FileOpsService(api as any), dragDrop as any, local as any, tabService as any,
      sessionService as any, profileService as any, dialog as any, notification as any,
    );
    component.ajaxSettings = overrides.ajaxSettings === undefined
      ? {url: '/api/fs', downloadUrl: '/api/fs/download', uploadUrl: '/api/fs/upload'}
      : overrides.ajaxSettings;
    component.path = overrides.path === undefined ? '/home/tester' : overrides.path;
    return {component, api, local, dragDrop, tabService, sessionService, profileService, dialog, notification, fileChanges};
  }

  describe('refresh and error reporting', () => {
    it('does nothing without an ajax url', () => {
      const {component, api} = make({ajaxSettings: {}});
      component.refresh();
      expect(api.read).not.toHaveBeenCalled();
    });

    it('loads files and adopts a cwd normalised by the server', () => {
      const {component, api} = make({
        api: {read: jasmine.createSpy('read').and.returnValue(of({cwd: {name: '/normalised'}, files: [item('a')]}))},
      });
      const emitted: string[] = [];
      component.pathChange.subscribe((p: string) => emitted.push(p));

      component.refresh();

      expect(component.dataSource.data.map(f => f.name)).toEqual(['a']);
      expect(component.path).toBe('/normalised');
      expect(emitted).toEqual(['/normalised']);
      expect(component.isLoading).toBeFalse();
    });

    it('keeps the path when cwd did not change', () => {
      const {component} = make();
      component.path = '/p';
      component.refresh();
      expect(component.path).toBe('/p');
    });

    it('surfaces an error payload in the response body', () => {
      const {component, api, notification} = make({
        api: {read: jasmine.createSpy('read').and.returnValue(of({cwd: {name: '/'}, files: [item('stale')], error: {code: 1, message: 'disk full'}}))},
      });
      component.refresh();
      expect(component.dataSource.data).toEqual([]);
      expect(component.loadError).toContain('disk full');
      expect(component.loadError).toContain('Files failed to load');
      expect(notification.error).toHaveBeenCalledWith(component.loadError, 'OK', jasmine.any(Function), 8000);
    });

    it('names the protocol in the error and clears stale rows on a transport failure', () => {
      const {component, api, notification} = make({
        api: {read: jasmine.createSpy('read').and.returnValue(throwError(() => ({status: 500, statusText: 'Server Error', error: {message: 'exploded'}})))},
      });
      component.session = {profileType: 'SCP_FILE_EXPLORER'} as any;
      component.dataSource.data = [item('stale')];
      spyOn(console, 'error');

      component.refresh();

      expect(component.dataSource.data).toEqual([]);
      expect(component.loadError).toBe('SCP failed to load: 500 Server Error: exploded');
      expect(notification.error).toHaveBeenCalled();
    });

    it('falls back to the profile type, then to "Files"', () => {
      const {component} = make({
        api: {read: jasmine.createSpy('read').and.returnValue(throwError(() => ({error: 'plain body'})))},
      });
      component.session = {profile: {profileType: 'FTP_FILE_EXPLORER'}} as any;
      component.refresh();
      expect(component.loadError).toContain('FTP failed to load: plain body');

      component.session = null;
      component.refresh();
      expect(component.loadError).toContain('Files failed to load');
    });

    it('redacts credentials and truncates a long error', () => {
      const longTail = 'x'.repeat(400);
      const {component} = make({
        api: {
          read: jasmine.createSpy('read').and.returnValue(throwError(() => ({
            error: {error: {message: `ssh://user:secret@host password=hunter2 Authorization: Bearer tok ${longTail}`}},
          }))),
        },
      });
      component.refresh();
      expect(component.loadError).not.toContain('secret');
      expect(component.loadError).not.toContain('hunter2');
      expect(component.loadError).not.toContain('Bearer tok');
      expect(component.loadError).toContain('[redacted]');
      expect(component.loadError!.endsWith('…')).toBeTrue();
      expect(component.loadError!.length).toBeLessThanOrEqual('Files failed to load: '.length + 301);
    });

    it('reports an unknown error without detail', () => {
      const {component} = make({
        api: {read: jasmine.createSpy('read').and.returnValue(throwError(() => ({})))},
      });
      component.refresh();
      expect(component.loadError).toBe('Files failed to load: unknown error');
    });
  });

  describe('navigation', () => {
    it('enters a folder, joining the path with exactly one slash', () => {
      const {component, api} = make({path: '/a/'});
      component.navigate(item('b', 'folder'));
      expect(component.path).toBe('/a/b');
      expect(api.read).toHaveBeenCalled();

      component.path = '/a';
      component.navigate(item('c', 'folder'));
      expect(component.path).toBe('/a/c');
    });

    it('clears selection and emits the new path when entering a folder', () => {
      const {component} = make();
      const emitted: string[] = [];
      component.pathChange.subscribe((p: string) => emitted.push(p));
      component.selection.add('x');
      component.lastSelected = item('x');
      component.isEditingPath = true;

      component.navigate(item('dir', 'folder'));

      expect(component.selection.size).toBe(0);
      expect(component.lastSelected).toBeNull();
      expect(component.isEditingPath).toBeFalse();
      expect(emitted).toEqual(['/home/tester/dir']);
    });

    it('opens a file and ignores anything else', () => {
      const {component, api} = make();
      component.navigate(item('a.txt', 'file'));
      expect(api.download).toHaveBeenCalled();

      api.download.calls.reset();
      component.navigate({...item('odd'), type: 'symlink'} as any);
      expect(api.download).not.toHaveBeenCalled();
    });

    it('navigateUp pops one segment and stops at the root', () => {
      const {component, api} = make({path: '/a/b/c'});
      component.navigateUp();
      expect(component.path).toBe('/a/b');

      component.path = '/a';
      component.navigateUp();
      expect(component.path).toBe('/');

      api.read.calls.reset();
      component.navigateUp();
      expect(component.path).toBe('/');
      expect(api.read).not.toHaveBeenCalled();
    });

    it('navigateUp clears selection and emits', () => {
      const {component} = make({path: '/a/b'});
      const emitted: string[] = [];
      component.pathChange.subscribe((p: string) => emitted.push(p));
      component.selection.add('x');
      component.navigateUp();
      expect(component.selection.size).toBe(0);
      expect(emitted).toEqual(['/a']);
    });

    it('formats sizes', () => {
      const {component} = make();
      expect(component.formatSize(0)).toBe('0 B');
      expect(component.formatSize(1024)).toBe('1 KB');
      expect(component.formatSize(1536)).toBe('1.5 KB');
      expect(component.formatSize(1048576)).toBe('1 MB');
    });
  });

  describe('path editing and favourites', () => {
    it('enablePathEdit seeds editPath and filters favourites', () => {
      const {component} = make({path: '/srv'});
      component.session = {profile: {favoritePaths: ['/srv', '/home']}} as any;
      component.enablePathEdit();
      expect(component.editPath).toBe('/srv');
      expect(component.isEditingPath).toBeTrue();
      expect(component.filteredFavorites).toEqual(['/srv']);
    });

    it('navigateToPath ignores empty input and commits a trimmed path', () => {
      const {component, api} = make();
      const emitted: string[] = [];
      component.pathChange.subscribe((p: string) => emitted.push(p));

      component.editPath = '   ';
      component.navigateToPath();
      expect(component.path).toBe('/home/tester');

      component.editPath = '  /target  ';
      component.navigateToPath();
      expect(component.path).toBe('/target');
      expect(component.isEditingPath).toBeFalse();
      expect(emitted).toEqual(['/target']);
      expect(api.read).toHaveBeenCalled();
    });

    it('cancelPathEdit closes the editor after the blur grace period', async () => {
      const {component} = make();
      component.isEditingPath = true;
      component.editPath = '/typing';
      component.cancelPathEdit();
      expect(component.isEditingPath).toBeTrue();
      await flush(180);
      expect(component.isEditingPath).toBeFalse();
      expect(component.editPath).toBe('');
    });

    it('cancelPathEdit does nothing when editing already stopped', async () => {
      const {component} = make();
      component.isEditingPath = false;
      component.editPath = '/kept';
      component.cancelPathEdit();
      await flush(180);
      expect(component.editPath).toBe('/kept');
    });

    it('isFavorite reflects the session profile', () => {
      const {component} = make({path: '/a'});
      expect(component.isFavorite()).toBeFalse();
      component.session = {profile: {favoritePaths: ['/a']}} as any;
      expect(component.isFavorite()).toBeTrue();
    });

    it('toggleFavorite adds, then removes, and mirrors into the stored profile', async () => {
      const {component, profileService} = make({path: '/a'});
      const stored = {id: 'p1', favoritePaths: [] as string[]};
      profileService.profiles.profiles = [stored];
      component.session = {profile: {id: 'p1', favoritePaths: undefined}} as any;

      await component.toggleFavorite();
      expect(component.session!.profile.favoritePaths).toEqual(['/a']);
      expect(stored.favoritePaths).toEqual(['/a']);
      expect(profileService.save).toHaveBeenCalled();

      await component.toggleFavorite();
      expect(component.session!.profile.favoritePaths).toEqual([]);
    });

    it('toggleFavorite is a no-op without a profile', async () => {
      const {component, profileService} = make();
      await component.toggleFavorite();
      expect(profileService.save).not.toHaveBeenCalled();
    });

    it('filterFavorites clears without a profile and filters by editPath', () => {
      const {component} = make();
      component.session = null;
      component.filteredFavorites = ['/stale'];
      component.filterFavorites();
      expect(component.filteredFavorites).toEqual([]);

      component.session = {profile: {favoritePaths: ['/Home', '/srv']}} as any;
      component.editPath = '/home';
      component.filterFavorites();
      expect(component.filteredFavorites).toEqual(['/Home']);
    });

    it('onFavoriteSelected navigates only when an option value exists', () => {
      const {component, api} = make();
      component.onFavoriteSelected({option: {value: ''}});
      expect(api.read).not.toHaveBeenCalled();

      component.onFavoriteSelected({option: {value: '/fav'}});
      expect(component.path).toBe('/fav');
    });

    it('removeFavorite stops propagation and removes the entry', async () => {
      const {component, profileService} = make();
      const stored = {id: 'p1', favoritePaths: ['/a', '/b']};
      profileService.profiles.profiles = [stored];
      component.session = {profile: {id: 'p1', favoritePaths: ['/a', '/b']}} as any;
      const event = {stopPropagation: jasmine.createSpy('stopPropagation')} as any;

      await component.removeFavorite('/a', event);

      expect(event.stopPropagation).toHaveBeenCalled();
      expect(component.session!.profile.favoritePaths).toEqual(['/b']);
      expect(stored.favoritePaths).toEqual(['/b']);
      expect(profileService.save).toHaveBeenCalled();
    });

    it('removeFavorite ignores unknown paths and missing profiles', async () => {
      const {component, profileService} = make();
      const event = {stopPropagation: jasmine.createSpy('stopPropagation')} as any;

      await component.removeFavorite('/a', event);
      expect(profileService.save).not.toHaveBeenCalled();

      component.session = {profile: {id: 'p1', favoritePaths: ['/a']}} as any;
      await component.removeFavorite('/other', event);
      expect(profileService.save).not.toHaveBeenCalled();
    });
  });

  describe('downloads and remote mutations', () => {
    beforeEach(() => {
      spyOn(window.URL, 'createObjectURL').and.returnValue('blob:x');
      spyOn(window.URL, 'revokeObjectURL');
      spyOn(HTMLAnchorElement.prototype, 'click');
    });

    it('download does nothing without a download url', () => {
      const {component, api} = make({ajaxSettings: {url: '/u'}});
      component.download(item('a'));
      expect(api.download).not.toHaveBeenCalled();
    });

    it('download saves the blob through a temporary anchor', () => {
      const {component, api} = make();
      component.download(item('a.txt'));
      expect(api.download).toHaveBeenCalledWith('/api/fs/download', '/home/tester/', ['a.txt']);
      expect(window.URL.createObjectURL).toHaveBeenCalled();
      expect(window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:x');
    });

    it('download reports a failure', () => {
      spyOn(window, 'alert');
      const {component} = make({
        api: {download: jasmine.createSpy('download').and.returnValue(throwError(() => ({error: {error: {message: 'gone'}}})))},
      });
      component.download(item('a'));
      expect(window.alert).toHaveBeenCalledWith('Failed to download file: gone');
    });

    it('deleteItem asks first and refreshes on success', () => {
      spyOn(window, 'confirm').and.returnValue(false);
      const {component, api} = make();

      component.deleteItem(item('a'));
      expect(api.delete).not.toHaveBeenCalled();

      (window.confirm as jasmine.Spy).and.returnValue(true);
      component.deleteItem(item('a'));
      expect(api.delete).toHaveBeenCalledWith('/api/fs', '/home/tester/', [item('a')]);
      expect(api.read).toHaveBeenCalled();
    });

    it('deleteItem reports a failure', () => {
      spyOn(window, 'confirm').and.returnValue(true);
      spyOn(window, 'alert');
      const {component} = make({
        api: {delete: jasmine.createSpy('delete').and.returnValue(throwError(() => ({message: 'busy'})))},
      });
      component.deleteItem(item('a'));
      expect(window.alert).toHaveBeenCalledWith('Failed to delete item: busy');
    });

    it('renameItem does nothing when the dialog is cancelled', () => {
      const {component, api} = make();
      component.renameItem(item('a'));
      expect(api.rename).not.toHaveBeenCalled();
    });

    it('renameItem saves and refreshes', () => {
      const {component, api, dialog} = make({dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('b.txt')})}});
      component.renameItem(item('a.txt'));
      expect(dialog.open).toHaveBeenCalled();
      expect(api.rename).toHaveBeenCalledWith('/api/fs', '/home/tester/', 'a.txt', 'b.txt');
      expect(component.isSaving).toBeFalse();
      expect(api.read).toHaveBeenCalled();
    });

    it('renameItem reports a failure and clears the saving flag', () => {
      spyOn(window, 'alert');
      const {component} = make({
        api: {rename: jasmine.createSpy('rename').and.returnValue(throwError(() => ({message: 'locked'})))},
        dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('b')})},
      });
      component.isSaving = true;
      component.renameItem(item('a'));
      expect(component.isSaving).toBeFalse();
      expect(window.alert).toHaveBeenCalledWith('Failed to rename item: locked');
    });

    it('createFolder creates a folder and refreshes', () => {
      const {component, api} = make({dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('newdir')})}});
      component.createFolder();
      expect(api.create).toHaveBeenCalledWith('/api/fs', '/home/tester/', 'newdir', 'folder');
      expect(api.read).toHaveBeenCalled();
    });

    it('createFolder reports a failure and ignores cancellation', () => {
      spyOn(window, 'alert');
      const {component, api} = make({
        api: {create: jasmine.createSpy('create').and.returnValue(throwError(() => new Error('nope')))},
        dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('newdir')})},
      });
      component.createFolder();
      expect(window.alert).toHaveBeenCalledWith('Failed to create folder');

      api.create.calls.reset();
      (component as any).dialog.open.and.returnValue({afterClosed: () => of(null)});
      component.createFolder();
      expect(api.create).not.toHaveBeenCalled();
    });

    it('createFile saves a temp file, watches it and opens it', async () => {
      const {component, local} = make({dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('note.txt')})}});
      component.createFile();
      await flush();

      expect(local.saveToTemp).toHaveBeenCalledWith('note.txt', jasmine.any(ArrayBuffer), jasmine.any(String));
      expect(local.watchFile).toHaveBeenCalledWith('/tmp/yaet/f.txt');
      expect(local.openFile).toHaveBeenCalledWith('/tmp/yaet/f.txt');
      expect((component as any).activeWatchers.get('/tmp/yaet/f.txt').isNew).toBeTrue();
    });

    it('createFile alerts when the temp file cannot be written', async () => {
      spyOn(window, 'alert');
      const {component, local} = make({
        local: {saveToTemp: jasmine.createSpy('saveToTemp').and.resolveTo({success: false, error: 'disk full'})},
        dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('note.txt')})},
      });
      component.createFile();
      await flush();
      expect(window.alert).toHaveBeenCalledWith('Failed to create local file: disk full');
      expect(local.watchFile).not.toHaveBeenCalled();
    });

    it('createFile logs a failed watch and survives an exception', async () => {
      const consoleError = spyOn(console, 'error');
      const {component} = make({
        local: {
          saveToTemp: jasmine.createSpy('saveToTemp').and.resolveTo({success: true, path: '/tmp/x'}),
          watchFile: jasmine.createSpy('watchFile').and.resolveTo({success: false, error: 'denied'}),
          openFile: jasmine.createSpy('openFile').and.resolveTo({success: true}),
        },
        dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('note.txt')})},
      });
      component.createFile();
      await flush();
      expect(consoleError).toHaveBeenCalledWith('Failed to watch file:', 'denied');

      const second = make({
        local: {saveToTemp: jasmine.createSpy('saveToTemp').and.rejectWith(new Error('boom'))},
        dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('note.txt')})},
      });
      second.component.createFile();
      await flush();
      expect(consoleError).toHaveBeenCalledWith('Error creating file:', jasmine.any(Error));
    });

    it('createFile stops when the component was destroyed meanwhile', async () => {
      const {component, local} = make({dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of('note.txt')})}});
      local.saveToTemp.and.callFake(async () => {
        component.ngOnDestroy();
        return {success: true, path: '/tmp/x'};
      });
      component.createFile();
      await flush();
      expect(local.watchFile).not.toHaveBeenCalled();
    });

    it('editFile does nothing without a download url', () => {
      const {component, api} = make({ajaxSettings: {url: '/u'}});
      component.editFile(item('a'));
      expect(api.download).not.toHaveBeenCalled();
    });

    it('editFile skips the upload when the editor returns null', async () => {
      const {component, api} = make({dialog: {open: jasmine.createSpy('open').and.returnValue({afterClosed: () => of(null)})}});
      component.editFile(item('a.txt'));
      await flush();
      expect(api.upload).not.toHaveBeenCalled();
    });
  });

  describe('clipboard', () => {
    it('copy/cut fill the clipboard and canPaste tracks it', () => {
      const {component} = make();
      expect(component.canPaste()).toBeFalse();

      component.copyItems([item('a')]);
      expect(component.clipboardMode).toBe('copy');
      expect(component.clipboardSourcePath).toBe('/home/tester');
      expect(component.canPaste()).toBeTrue();

      component.cutItems([item('b')]);
      expect(component.clipboardMode).toBe('cut');
      expect(component.clipboard.map(i => i.name)).toEqual(['b']);
    });

    it('pasteItems is a no-op with an empty clipboard', () => {
      const {component, api} = make();
      component.pasteItems();
      expect(api.copy).not.toHaveBeenCalled();
      expect(api.move).not.toHaveBeenCalled();
    });

    it('pasteItems copies into the current folder', () => {
      const {component, api} = make();
      component.clipboard = [item('a')];
      component.clipboardMode = 'copy';
      component.clipboardSourcePath = '/src';
      component.pasteItems();
      expect(api.copy).toHaveBeenCalledWith('/api/fs', '/src/', '/home/tester/', ['a']);
      expect(component.isSaving).toBeFalse();
      expect(api.read).toHaveBeenCalled();
    });

    it('pasteItems moves and clears the clipboard on success', () => {
      const {component, api} = make();
      component.clipboard = [item('a')];
      component.clipboardMode = 'cut';
      component.clipboardSourcePath = '/src';
      component.pasteItems();
      expect(api.move).toHaveBeenCalledWith('/api/fs', '/src/', '/home/tester/', ['a']);
      expect(component.clipboard).toEqual([]);
      expect(component.clipboardMode).toBeNull();
    });

    it('pasteItems reports copy and move failures', () => {
      spyOn(window, 'alert');
      const {component} = make({
        api: {
          copy: jasmine.createSpy('copy').and.returnValue(throwError(() => ({}))),
          move: jasmine.createSpy('move').and.returnValue(throwError(() => ({}))),
        },
      });
      component.clipboard = [item('a')];
      component.clipboardMode = 'copy';
      component.clipboardSourcePath = '/src';
      component.pasteItems();
      expect(window.alert).toHaveBeenCalledWith('Failed to copy items');
      expect(component.isSaving).toBeFalse();

      component.clipboardMode = 'cut';
      component.pasteItems();
      expect(window.alert).toHaveBeenCalledWith('Failed to move items');
      expect(component.isSaving).toBeFalse();
    });
  });

  describe('drag and drop', () => {
    function dragEvent(overrides: any = {}) {
      return {
        preventDefault: jasmine.createSpy('preventDefault'),
        stopPropagation: jasmine.createSpy('stopPropagation'),
        dataTransfer: null,
        ...overrides,
      } as any;
    }

    it('onDragOver marks the drop zone and detects a cross-tab drag', () => {
      const dragDrop = {
        getDragData: jasmine.createSpy('getDragData').and.returnValue({files: [item('a')]}),
        canTransfer: jasmine.createSpy('canTransfer').and.returnValue(true),
      };
      const {component} = make({dragDrop});
      const event = dragEvent();
      component.onDragOver(event);
      expect(event.preventDefault).toHaveBeenCalled();
      expect(component.isDraggingOver).toBeTrue();
      expect(component.isDraggingFromAnotherTab).toBeTrue();
    });

    it('onDragOver without drag data is a plain hover', () => {
      const {component} = make();
      component.onDragOver(dragEvent());
      expect(component.isDraggingOver).toBeTrue();
      expect(component.isDraggingFromAnotherTab).toBeFalse();
    });

    it('onDragLeave resets both flags', () => {
      const {component} = make();
      component.isDraggingOver = true;
      component.isDraggingFromAnotherTab = true;
      const event = dragEvent();
      component.onDragLeave(event);
      expect(event.preventDefault).toHaveBeenCalled();
      expect(component.isDraggingOver).toBeFalse();
      expect(component.isDraggingFromAnotherTab).toBeFalse();
    });

    it('onDrop routes an internal drag to the cross-tab transfer', () => {
      const dragDrop = {
        getDragData: jasmine.createSpy('getDragData').and.returnValue({files: [item('a')], path: '/src', ajaxSettings: {downloadUrl: '/d'}}),
        canTransfer: jasmine.createSpy('canTransfer').and.returnValue(true),
      };
      const {component, api} = make({dragDrop});
      const event = dragEvent({dataTransfer: {files: null}});
      component.onDrop(event);
      expect(event.preventDefault).toHaveBeenCalled();
      expect(api.download).toHaveBeenCalledWith('/d', '/src/', ['a']);
    });

    it('onDrop uploads local files', () => {
      const {component, api} = make();
      const file = new File(['x'], 'x.txt');
      component.onDrop(dragEvent({dataTransfer: {files: [file]}}));
      expect(api.upload).toHaveBeenCalledWith('/api/fs/upload', '/home/tester/', file);
    });

    it('uploadFiles is a no-op without an upload url', () => {
      const {component, api} = make({ajaxSettings: {url: '/u'}});
      component.uploadFiles([new File(['x'], 'x.txt')] as any);
      expect(api.upload).not.toHaveBeenCalled();
    });

    it('uploadFiles refreshes after the last upload settles', () => {
      const {component, api} = make();
      const files = [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')];
      component.uploadFiles(files as any);
      expect(api.upload).toHaveBeenCalledTimes(2);
      expect(component.isSaving).toBeFalse();
      expect(api.read).toHaveBeenCalledTimes(1);
    });

    it('uploadFiles alerts on failure and still refreshes at the end', () => {
      spyOn(window, 'alert');
      const {component, api} = make({
        api: {upload: jasmine.createSpy('upload').and.returnValue(throwError(() => ({})))},
      });
      component.uploadFiles([new File(['a'], 'a.txt')] as any);
      expect(window.alert).toHaveBeenCalledWith('Failed to upload a.txt');
      expect(component.isSaving).toBeFalse();
      expect(api.read).toHaveBeenCalled();
    });

    it('onRowDragStart stores the drag and fills the data transfer', () => {
      const {component, dragDrop} = make();
      const dataTransfer = {effectAllowed: '', setData: jasmine.createSpy('setData')};
      component.onRowDragStart(dragEvent({dataTransfer}) as DragEvent, item('a'));
      expect(component.draggedItem!.name).toBe('a');
      expect(dragDrop.startDrag).toHaveBeenCalled();
      expect(dataTransfer.effectAllowed).toBe('move');
      expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'a');
      expect(dataTransfer.setData).toHaveBeenCalledWith('application/x-yaet-file', jasmine.any(String));
    });

    it('onRowDragStart tolerates a missing data transfer', () => {
      const {component} = make();
      expect(() => component.onRowDragStart(dragEvent() as DragEvent, item('a'))).not.toThrow();
      expect(component.draggedItem!.name).toBe('a');
    });

    it('onRowDragEnd clears the drag state', () => {
      const {component, dragDrop} = make();
      component.draggedItem = item('a');
      component.dragOverFolder = item('dir', 'folder');
      component.onRowDragEnd();
      expect(component.draggedItem).toBeNull();
      expect(component.dragOverFolder).toBeNull();
      expect(dragDrop.endDrag).toHaveBeenCalled();
    });

    it('onFolderDragOver only highlights a different folder', () => {
      const {component} = make();
      const event = dragEvent();
      component.draggedItem = item('a');

      component.onFolderDragOver(event, item('file'));
      expect(event.preventDefault).not.toHaveBeenCalled();

      component.onFolderDragOver(event, item('a', 'folder'));
      expect(event.preventDefault).not.toHaveBeenCalled();

      const dataTransfer = {dropEffect: ''};
      const event2 = dragEvent({dataTransfer});
      component.onFolderDragOver(event2, item('dir', 'folder'));
      expect(event2.preventDefault).toHaveBeenCalled();
      expect(dataTransfer.dropEffect).toBe('move');
      expect(component.dragOverFolder!.name).toBe('dir');
    });

    it('onFolderDragLeave only clears the highlighted folder', () => {
      const {component} = make();
      component.dragOverFolder = item('dir', 'folder');

      component.onFolderDragLeave(item('other', 'folder'));
      expect(component.dragOverFolder!.name).toBe('dir');

      component.onFolderDragLeave(item('file'));
      expect(component.dragOverFolder!.name).toBe('dir');

      component.onFolderDragLeave(component.dragOverFolder!);
      expect(component.dragOverFolder).toBeNull();
    });

    it('onFolderDrop moves the dragged item into the folder', () => {
      const {component, api} = make();
      component.draggedItem = item('a');
      const event = dragEvent();
      component.onFolderDrop(event, item('dir', 'folder'));
      expect(event.preventDefault).toHaveBeenCalled();
      expect(api.move).toHaveBeenCalledWith('/api/fs', '/home/tester/', '/home/tester/dir/', ['a']);
      expect(component.draggedItem).toBeNull();
      expect(api.read).toHaveBeenCalled();
    });

    it('onFolderDrop ignores files, self-drops and reports failures', () => {
      spyOn(window, 'alert');
      const {component, api} = make({
        api: {move: jasmine.createSpy('move').and.returnValue(throwError(() => ({message: 'denied'})))},
      });

      component.onFolderDrop(dragEvent(), item('file'));
      component.draggedItem = item('a');
      component.onFolderDrop(dragEvent(), item('a', 'folder'));
      expect(api.move).not.toHaveBeenCalled();

      component.draggedItem = item('a');
      component.onFolderDrop(dragEvent(), item('dir', 'folder'));
      expect(window.alert).toHaveBeenCalledWith('Failed to move item: denied');
    });

    it('onCrossTabDrop ignores empty or unavailable transfers', () => {
      const {component, api} = make();
      (component as any).onCrossTabDrop(null);
      (component as any).onCrossTabDrop({files: []});
      (component as any).onCrossTabDrop({files: [item('a')], ajaxSettings: {}});
      component.ajaxSettings = {url: '/u'};
      (component as any).onCrossTabDrop({files: [item('a')], ajaxSettings: {downloadUrl: '/d'}});
      expect(api.download).not.toHaveBeenCalled();
    });

    it('onCrossTabDrop refuses a folder-only drag', () => {
      spyOn(window, 'alert');
      const {component, api} = make();
      (component as any).onCrossTabDrop({
        files: [item('dir', 'folder')], path: '/src', ajaxSettings: {downloadUrl: '/d'},
      });
      expect(window.alert).toHaveBeenCalledWith('Folder drag-and-drop is not supported yet. Please drag files only.');
      expect(component.isSaving).toBeFalse();
      expect(api.download).not.toHaveBeenCalled();
    });

    it('onCrossTabDrop downloads then uploads each file', () => {
      const {component, api} = make();
      (component as any).onCrossTabDrop({
        files: [item('a'), item('dir', 'folder')], path: '/src', ajaxSettings: {downloadUrl: '/d'},
      });
      expect(api.download).toHaveBeenCalledWith('/d', '/src/', ['a']);
      expect(api.upload).toHaveBeenCalledWith('/api/fs/upload', '/home/tester/', jasmine.any(File));
      expect(component.isSaving).toBeFalse();
      expect(api.read).toHaveBeenCalled();
    });

    it('onCrossTabDrop reports upload and download failures', () => {
      spyOn(window, 'alert');
      const {component} = make({
        api: {
          download: jasmine.createSpy('download').and.returnValue(of(new Blob(['x']))),
          upload: jasmine.createSpy('upload').and.returnValue(throwError(() => ({error: {error: {message: 'full'}}}))),
        },
      });
      (component as any).onCrossTabDrop({
        files: [item('a')], path: '/src', ajaxSettings: {downloadUrl: '/d'},
      });
      expect(window.alert).toHaveBeenCalledWith('Failed to upload a: full');
      expect(component.isSaving).toBeFalse();

      const second = make({
        api: {download: jasmine.createSpy('download').and.returnValue(throwError(() => ({message: 'offline'})))},
      });
      (second.component as any).onCrossTabDrop({
        files: [item('b')], path: '/src', ajaxSettings: {downloadUrl: '/d'},
      });
      expect(window.alert).toHaveBeenCalledWith('Failed to download b: offline');
      expect(second.component.isSaving).toBeFalse();
    });
  });

  describe('selection', () => {
    function withRows() {
      const ctx = make();
      ctx.component.dataSource.data = [item('a'), item('b'), item('c')];
      return ctx;
    }

    it('isSelected tracks names', () => {
      const {component} = withRows();
      component.selection.add('b');
      expect(component.isSelected(item('b'))).toBeTrue();
      expect(component.isSelected(item('a'))).toBeFalse();
    });

    it('a plain click replaces the selection', () => {
      const {component} = withRows();
      component.selection.add('a');
      component.onRowClick({} as MouseEvent, item('b'));
      expect(Array.from(component.selection)).toEqual(['b']);
      expect(component.lastSelected!.name).toBe('b');
    });

    it('ctrl-click toggles and updates the anchor', () => {
      const {component} = withRows();
      component.onRowClick({ctrlKey: true} as MouseEvent, item('a'));
      expect(component.selection.has('a')).toBeTrue();
      expect(component.lastSelected!.name).toBe('a');

      component.onRowClick({metaKey: true} as MouseEvent, item('a'));
      expect(component.selection.has('a')).toBeFalse();
    });

    it('shift-click selects the inclusive range', () => {
      const {component} = withRows();
      const rows = component.dataSource.data;
      component.onRowClick({} as MouseEvent, rows[0]);
      component.onRowClick({shiftKey: true} as MouseEvent, rows[2]);
      expect(Array.from(component.selection)).toEqual(['a', 'b', 'c']);
    });

    it('shift-click selects backwards too', () => {
      const {component} = withRows();
      const rows = component.dataSource.data;
      component.onRowClick({} as MouseEvent, rows[2]);
      component.onRowClick({shiftKey: true} as MouseEvent, rows[0]);
      expect(Array.from(component.selection)).toEqual(['a', 'b', 'c']);
    });

    it('shift-click falls back to the clicked row when the anchor is gone', () => {
      const {component} = withRows();
      const rows = component.dataSource.data;
      component.lastSelected = item('missing');
      component.selection.add('b');
      component.onRowClick({shiftKey: true} as MouseEvent, rows[2]);
      expect(Array.from(component.selection)).toEqual(['c']);
      expect(component.lastSelected!.name).toBe('c');
    });

    it('clearSelection empties both selection and anchor', () => {
      const {component} = withRows();
      component.selection.add('a');
      component.lastSelected = item('a');
      component.clearSelection();
      expect(component.selection.size).toBe(0);
      expect(component.lastSelected).toBeNull();
    });

    it('copySelected and cutSelected act on the selected rows', () => {
      const {component} = withRows();
      component.selection.add('a');
      component.selection.add('c');
      component.copySelected();
      expect(component.clipboard.map(i => i.name)).toEqual(['a', 'c']);
      expect(component.clipboardMode).toBe('copy');
      expect(component.selection.size).toBe(0);

      component.selection.add('b');
      component.cutSelected();
      expect(component.clipboard.map(i => i.name)).toEqual(['b']);
      expect(component.clipboardMode).toBe('cut');
    });

    it('copySelected and cutSelected do nothing with an empty selection', () => {
      const {component} = withRows();
      component.copySelected();
      component.cutSelected();
      expect(component.clipboard).toEqual([]);
      expect(component.clipboardMode).toBeNull();
    });

    it('renameSelected renames only a single selected item', () => {
      const {component} = withRows();
      (component as any).renameItem = jasmine.createSpy('renameItem');

      component.selection.add('a');
      component.selection.add('b');
      component.renameSelected();
      expect((component as any).renameItem).not.toHaveBeenCalled();

      component.selection.delete('b');
      component.renameSelected();
      expect((component as any).renameItem).toHaveBeenCalled();
      expect(component.selection.size).toBe(0);
    });
  });

  describe('bulk actions', () => {
    beforeEach(() => {
      spyOn(window.URL, 'createObjectURL').and.returnValue('blob:y');
      spyOn(window.URL, 'revokeObjectURL');
      spyOn(HTMLAnchorElement.prototype, 'click');
    });

    it('downloadSelected requires a url and a selection', () => {
      const {component, api} = make();
      component.downloadSelected();
      expect(api.download).not.toHaveBeenCalled();

      component.ajaxSettings = {downloadUrl: '/d'};
      component.selection.add('a');
      component.downloadSelected();
      expect(api.download).toHaveBeenCalledWith('/d', '/home/tester/', ['a']);
    });

    it('downloadSelected names the archive for multiple files and reports failure', () => {
      spyOn(window, 'alert');
      const {component, api} = make();
      component.selection.add('a');
      component.selection.add('b');
      component.downloadSelected();
      expect(api.download).toHaveBeenCalledWith('/api/fs/download', '/home/tester/', ['a', 'b']);

      api.download.and.returnValue(throwError(() => ({message: 'gone'})));
      component.downloadSelected();
      expect(window.alert).toHaveBeenCalledWith('Failed to download selected files: gone');
    });

    it('deleteSelected needs a selection and confirmation', () => {
      spyOn(window, 'confirm').and.returnValue(false);
      const {component, api} = make();
      component.deleteSelected();
      expect(window.confirm).not.toHaveBeenCalled();

      component.selection.add('a');
      component.deleteSelected();
      expect(window.confirm).toHaveBeenCalledWith('Are you sure you want to delete a?');
      expect(api.delete).not.toHaveBeenCalled();
    });

    it('deleteSelected uses the plural message and clears on success', () => {
      spyOn(window, 'confirm').and.returnValue(true);
      const {component, api} = make();
      component.dataSource.data = [item('a'), item('b')];
      component.selection.add('a');
      component.selection.add('b');
      component.deleteSelected();
      expect(window.confirm).toHaveBeenCalledWith('Are you sure you want to delete 2 items?');
      expect(api.delete).toHaveBeenCalledWith('/api/fs', '/home/tester/', [item('a'), item('b')]);
      expect(component.selection.size).toBe(0);
      expect(api.read).toHaveBeenCalled();
    });

    it('deleteSelected reports a failure', () => {
      spyOn(window, 'confirm').and.returnValue(true);
      spyOn(window, 'alert');
      const {component} = make({
        api: {delete: jasmine.createSpy('delete').and.returnValue(throwError(() => ({message: 'locked'})))},
      });
      component.selection.add('a');
      component.deleteSelected();
      expect(window.alert).toHaveBeenCalledWith('Failed to delete selected items: locked');
    });
  });

  describe('open in SSH terminal', () => {
    it('does nothing without a session profile', () => {
      const {component, sessionService} = make();
      component.openSshTerminal();
      expect(sessionService.create).not.toHaveBeenCalled();
    });

    it('clones the profile, seeds the path and adds a tab', () => {
      const {component, sessionService, tabService} = make({path: '/srv/data'});
      const profile = new Profile();
      profile.name = 'box';
      profile.profileType = 'SCP_FILE_EXPLORER';
      profile.setProfile('SSH_TERMINAL', {initPath: ''});
      component.session = {id: 's1', profile} as any;
      tabService.splitMode = true;
      tabService.tabs = [{id: 's1', paneId: 0}];

      component.openSshTerminal({stopPropagation: jasmine.createSpy('stopPropagation')} as any);

      const createdProfile = sessionService.create.calls.mostRecent().args[0] as Profile;
      expect(createdProfile.profileType).toBe('SSH_TERMINAL');
      expect(createdProfile.category).toBe(ProfileCategory.TERMINAL);
      expect(createdProfile.getProfile('SSH_TERMINAL').initPath).toBe('/srv/data');
      expect(tabService.activePane).toBe(1);
      expect(tabService.addTab).toHaveBeenCalled();
    });

    it('toggles the active pane when split mode has no matching tab', () => {
      const {component, tabService} = make();
      const profile = new Profile();
      component.session = {id: 's1', profile} as any;
      tabService.splitMode = true;
      tabService.tabs = [];
      tabService.activePane = 1;

      component.openSshTerminal();

      expect(tabService.activePane).toBe(0);
    });

    it('does not touch panes outside split mode', () => {
      const {component, tabService} = make();
      component.session = {id: 's1', profile: new Profile()} as any;
      component.openSshTerminal();
      expect(tabService.activePane).toBe(0);
    });
  });

  describe('opening and watching local files', () => {
    it('registers a watcher only for text files', async () => {
      const {component, local} = make();
      component.handleFileDoubleClick(item('a.bin'));
      await flush();
      expect(local.watchFile).not.toHaveBeenCalled();
      expect(local.openFile).toHaveBeenCalled();

      local.watchFile.calls.reset();
      component.handleFileDoubleClick(item('README'));
      await flush();
      expect(local.watchFile).toHaveBeenCalled();
    });

    it('alerts when the file cannot be written locally', async () => {
      spyOn(window, 'alert');
      const {component} = make({
        local: {saveToTemp: jasmine.createSpy('saveToTemp').and.resolveTo({success: false, error: 'read-only'})},
      });
      component.handleFileDoubleClick(item('a.txt'));
      await flush();
      expect(window.alert).toHaveBeenCalledWith('Failed to save file locally.');
    });

    it('alerts when the download fails', () => {
      spyOn(window, 'alert');
      const {component} = make({
        api: {download: jasmine.createSpy('download').and.returnValue(throwError(() => ({})))},
      });
      component.isLoading = false;
      component.handleFileDoubleClick(item('a.txt'));
      expect(window.alert).toHaveBeenCalledWith('Failed to download file.');
      expect(component.isLoading).toBeFalse();
    });

    it('logs an exception while preparing the file and stops loading', async () => {
      const consoleError = spyOn(console, 'error');
      const {component} = make();
      const blob = {arrayBuffer: () => Promise.reject(new Error('gone'))} as any;
      (component as any).fileOps.api.download.and.returnValue(of(blob));

      component.handleFileDoubleClick(item('a.txt'));
      await flush();

      expect(consoleError).toHaveBeenCalledWith('Error handling file open:', jasmine.any(Error));
      expect(component.isLoading).toBeFalse();
    });

    it('stops after saving when the component was destroyed', async () => {
      const {component, local} = make();
      local.saveToTemp.and.callFake(async () => {
        component.ngOnDestroy();
        return {success: true, path: '/tmp/gone'};
      });
      component.handleFileDoubleClick(item('a.txt'));
      await flush();
      expect(local.openFile).not.toHaveBeenCalled();
    });

    it('logs a failed watcher registration', async () => {
      const consoleError = spyOn(console, 'error');
      const {component} = make({
        local: {watchFile: jasmine.createSpy('watchFile').and.resolveTo({success: false, error: 'denied'})},
      });
      component.handleFileDoubleClick(item('a.txt'));
      await flush();
      expect(consoleError).toHaveBeenCalledWith('Failed to watch file:', 'denied');
    });

    it('uploads local edits for a known watcher', async () => {
      const {component, api} = make();
      (component as any).activeWatchers.set('/tmp/w', {
        uploadUrl: '/up', remotePath: '/remote/', item: item('a.txt'), isNew: true,
      });

      component.handleLocalFileChange('/tmp/w');
      await flush();

      expect(api.upload).toHaveBeenCalledWith('/up', '/remote/', jasmine.any(File), true);
      expect(api.read).toHaveBeenCalled();
    });

    it('ignores unknown paths, failed reads and non-string content', async () => {
      const {component, local} = make();
      component.handleLocalFileChange('/unknown');
      await flush();
      expect(local.readFile).not.toHaveBeenCalled();

      (component as any).activeWatchers.set('/tmp/w', {uploadUrl: '/up', remotePath: '/r', item: item('a')});
      local.readFile.and.resolveTo({success: false});
      component.handleLocalFileChange('/tmp/w');
      await flush();

      local.readFile.and.resolveTo({success: true, content: new Blob(['x'])});
      component.handleLocalFileChange('/tmp/w');
      await flush();
    });

    it('logs an auto-upload failure', async () => {
      const consoleError = spyOn(console, 'error');
      const {component} = make({
        api: {upload: jasmine.createSpy('upload').and.returnValue(throwError(() => ({})))},
      });
      (component as any).activeWatchers.set('/tmp/w', {uploadUrl: '/up', remotePath: '/r', item: item('a')});
      component.handleLocalFileChange('/tmp/w');
      await flush();
      expect(consoleError).toHaveBeenCalledWith('Auto-upload failed', jasmine.anything());
    });
  });

  describe('column resizing', () => {
    it('starts resizing and clamps to the minimum width', () => {
      const {component} = make();
      spyOn(document, 'addEventListener');
      component.onResizeStart({preventDefault: jasmine.createSpy(), stopPropagation: jasmine.createSpy(), pageX: 100} as any, 'name');
      expect(component.isResizing).toBeTrue();
      expect(component.resizingColumn).toBe('name');
      expect(component.startWidth).toBe(400);
      expect(document.addEventListener).toHaveBeenCalledWith('mousemove', component.onResizeMove);
      expect(document.addEventListener).toHaveBeenCalledWith('mouseup', component.onResizeEnd);

      component.onResizeMove({pageX: 130} as any);
      expect(component.columnWidths['name']).toBe(430);

      component.onResizeMove({pageX: -1000} as any);
      expect(component.columnWidths['name']).toBe(50);
    });

    it('ignores movement when not resizing', () => {
      const {component} = make();
      component.onResizeMove({pageX: 10} as any);
      expect(component.columnWidths['name']).toBe(400);
    });

    it('ends resizing and removes the listeners', () => {
      const {component} = make();
      spyOn(document, 'removeEventListener');
      component.isResizing = true;
      component.resizingColumn = 'name';
      component.onResizeEnd();
      expect(component.isResizing).toBeFalse();
      expect(component.resizingColumn).toBeNull();
      expect(document.removeEventListener).toHaveBeenCalledWith('mousemove', component.onResizeMove);
      expect(document.removeEventListener).toHaveBeenCalledWith('mouseup', component.onResizeEnd);
    });

    it('reports the configured width', () => {
      const {component} = make();
      expect(component.getColumnWidth('size')).toBe('120px');
    });
  });

  describe('lifecycle', () => {
    it('ngOnInit loads and reacts to local file changes', async () => {
      const {component, api, fileChanges} = make();
      (component as any).activeWatchers.set('/tmp/w', {uploadUrl: '/up', remotePath: '/r', item: item('a')});
      component.ngOnInit();
      expect(api.read).toHaveBeenCalled();
      fileChanges.next('/tmp/w');
      await flush();
      expect((component as any).fileOps.api.upload).toHaveBeenCalled();
    });

    it('ngOnDestroy unsubscribes, unwatches and removes resize listeners', () => {
      const {component, local} = make();
      spyOn(document, 'removeEventListener');
      component.ngOnInit();
      (component as any).watchedFiles.add('/tmp/a');
      (component as any).watchedFiles.add('/tmp/b');
      component.isResizing = true;

      component.ngOnDestroy();

      expect(local.unwatchFile).toHaveBeenCalledWith('/tmp/a');
      expect(local.unwatchFile).toHaveBeenCalledWith('/tmp/b');
      expect(component.isResizing).toBeFalse();
      expect(document.removeEventListener).toHaveBeenCalledWith('mousemove', component.onResizeMove);
      expect((component as any).destroyed).toBeTrue();
    });

    it('ngAfterViewInit wires the sort', () => {
      const {component} = make();
      const sort = {sortChange: new Subject(), initialized: new Subject()} as any;
      component.sort = sort;
      component.ngAfterViewInit();
      expect(component.dataSource.sort).toBe(sort);
    });
  });
});
