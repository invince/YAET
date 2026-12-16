import {of} from 'rxjs';
import {FileOpsService} from './file-ops.service';
import {FileItem} from '../../../services/file-system/file-system-api.service';

describe('FileOpsService', () => {
  let calls: any[];
  let service: FileOpsService;
  const file = {name: 'x'} as File;
  const row = {name: 'f', type: 'file'} as FileItem;

  beforeEach(() => {
    calls = [];
    const api: any = {
      read: (...a: any[]) => { calls.push(['read', ...a]); return of({}); },
      create: (...a: any[]) => { calls.push(['create', ...a]); return of({}); },
      delete: (...a: any[]) => { calls.push(['delete', ...a]); return of({}); },
      rename: (...a: any[]) => { calls.push(['rename', ...a]); return of({}); },
      download: (...a: any[]) => { calls.push(['download', ...a]); return of(new Blob()); },
      upload: (...a: any[]) => { calls.push(['upload', ...a]); return of({}); },
      copy: (...a: any[]) => { calls.push(['copy', ...a]); return of({}); },
      move: (...a: any[]) => { calls.push(['move', ...a]); return of({}); },
    };
    service = new FileOpsService(api);
  });

  it('normalizes the directory path exactly once', () => {
    expect(service.dirPath('/a/b')).toBe('/a/b/');
    expect(service.dirPath('/a/b/')).toBe('/a/b/');
    expect(service.dirPath('/')).toBe('/');
  });

  it('passes a folder-terminated path to every api call', () => {
    service.delete('u', '/dir', [row]).subscribe();
    service.create('u', '/dir', 'name', 'folder').subscribe();
    service.rename('u', '/dir', 'old', 'new').subscribe();
    service.download('d', '/dir', ['f']).subscribe();
    service.upload('up', '/dir', file).subscribe();
    service.copy('u', '/src', '/dst', ['f']).subscribe();
    service.move('u', '/src', '/dst', ['f']).subscribe();

    expect(calls[0]).toEqual(['delete', 'u', '/dir/', [row]]);
    expect(calls[1]).toEqual(['create', 'u', '/dir/', 'name', 'folder']);
    expect(calls[2]).toEqual(['rename', 'u', '/dir/', 'old', 'new']);
    expect(calls[3]).toEqual(['download', 'd', '/dir/', ['f']]);
    expect(calls[4]).toEqual(['upload', 'up', '/dir/', file]);
    expect(calls[5]).toEqual(['copy', 'u', '/src/', '/dst/', ['f']]);
    expect(calls[6]).toEqual(['move', 'u', '/src/', '/dst/', ['f']]);
  });

  it('saveBlob clicks a temporary anchor and revokes the object URL', () => {
    const created: any[] = [];
    const removed: any[] = [];
    const origCreate = document.createElement.bind(document);
    const origAppend = document.body.appendChild.bind(document.body);
    const origRemove = document.body.removeChild.bind(document.body);
    const revoke: string[] = [];
    const origRevoke = window.URL.revokeObjectURL.bind(window.URL);
    window.URL.createObjectURL = () => 'blob:fake';
    window.URL.revokeObjectURL = (u: string) => revoke.push(u);
    (document as any).createElement = (tag: string) => {
      const el: any = origCreate(tag);
      if (tag === 'a') { el.click = () => created.push(el); created.push(el); }
      return el;
    };
    (document.body as any).appendChild = (el: any) => { created.push(el); return origAppend(el); };
    (document.body as any).removeChild = (el: any) => { removed.push(el); return origRemove(el); };

    try {
      service.saveBlob(new Blob(['hi']), 'out.txt');
      expect(created[0].download).toBe('out.txt');
      expect(created[0].href).toBe('blob:fake');
      expect(revoke).toEqual(['blob:fake']);
    } finally {
      (document as any).createElement = origCreate;
      (document.body as any).appendChild = origAppend;
      (document.body as any).removeChild = origRemove;
      window.URL.revokeObjectURL = origRevoke;
    }
  });
});
