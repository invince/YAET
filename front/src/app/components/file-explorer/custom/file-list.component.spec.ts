import {of} from 'rxjs';
import {FileListComponent} from './file-list.component';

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
      api, {} as any, local, {} as any, {} as any, {} as any, dialog, {} as any,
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
      api as any, {} as any, local as any, {} as any, {} as any, {} as any, dialog as any, notification as any,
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
