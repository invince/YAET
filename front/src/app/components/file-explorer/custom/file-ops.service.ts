/**
 * Remote file operations for the file list (E3 split).
 *
 * Thin Injectable over FileSystemApiService that also owns the two pieces of
 * pure glue that were duplicated across the component: building the
 * folder-terminated path and turning a downloaded Blob into a browser save.
 * Callers keep the UI concerns (dialogs, confirm(), alerts, saving flags).
 */
import {Injectable} from '@angular/core';
import {Observable} from 'rxjs';
import {FileItem, FileSystemApiService, FileSystemResponse} from '../../../services/file-system/file-system-api.service';

@Injectable({providedIn: 'root'})
export class FileOpsService {
  constructor(private api: FileSystemApiService) {
  }

  /** '/a/b' -> '/a/b/' (root stays '/'). */
  dirPath(path: string): string {
    return path.endsWith('/') ? path : path + '/';
  }

  read(url: string, path: string): Observable<FileSystemResponse> {
    return this.api.read(url, path);
  }

  create(url: string, path: string, name: string, type: 'folder' | 'file'): Observable<FileSystemResponse> {
    return this.api.create(url, this.dirPath(path), name, type);
  }

  delete(url: string, path: string, items: FileItem[]): Observable<FileSystemResponse> {
    return this.api.delete(url, this.dirPath(path), items);
  }

  rename(url: string, path: string, name: string, newName: string): Observable<FileSystemResponse> {
    return this.api.rename(url, this.dirPath(path), name, newName);
  }

  download(downloadUrl: string, path: string, names: string[]): Observable<Blob> {
    return this.api.download(downloadUrl, this.dirPath(path), names);
  }

  upload(uploadUrl: string, path: string, file: File, overwrite = false): Observable<any> {
    // Pass the 4th argument only when it matters so the underlying call keeps
    // its original shape for the default case.
    const dir = this.dirPath(path);
    return overwrite ? this.api.upload(uploadUrl, dir, file, true) : this.api.upload(uploadUrl, dir, file);
  }

  copy(url: string, sourcePath: string, targetPath: string, names: string[]): Observable<FileSystemResponse> {
    return this.api.copy(url, this.dirPath(sourcePath), this.dirPath(targetPath), names);
  }

  move(url: string, sourcePath: string, targetPath: string, names: string[]): Observable<FileSystemResponse> {
    return this.api.move(url, this.dirPath(sourcePath), this.dirPath(targetPath), names);
  }

  /** Trigger a browser download for a Blob (anchor click + revoke). */
  saveBlob(blob: Blob, filename: string): void {
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  }
}
