/**
 * Selection + clipboard state for the file list (E3 split).
 *
 * Plain class on purpose: no Angular, no DOM beyond the MouseEvent fields it
 * reads, so the range/toggle rules are unit-testable in isolation. The
 * component keeps the view state (dialogs, saving flags) and delegates here.
 *
 * Selection is tracked by file *name* (unique within the current folder) so it
 * survives a refresh that replaces the row objects. `lastSelected` stays a row
 * object but is always re-anchored by name.
 */
import {FileItem} from '../../../services/file-system/file-system-api.service';

export type ClipboardMode = 'copy' | 'cut';

export class FileSelectionStore {
  readonly selection = new Set<string>();
  lastSelected: FileItem | null = null;

  clipboard: FileItem[] = [];
  clipboardMode: ClipboardMode | null = null;
  clipboardSourcePath = '';

  isSelected(item: FileItem): boolean {
    return this.selection.has(item.name);
  }

  selectedItemsOf(rows: FileItem[]): FileItem[] {
    return rows.filter(item => this.selection.has(item.name));
  }

  /**
   * Row click: ctrl/cmd toggles one, shift extends from the anchor, plain click
   * replaces the selection with the clicked row.
   */
  onClick(event: MouseEvent, item: FileItem, rows: FileItem[]): void {
    if (event.ctrlKey || event.metaKey) {
      if (this.selection.has(item.name)) {
        this.selection.delete(item.name);
      } else {
        this.selection.add(item.name);
        this.lastSelected = item;
      }
      return;
    }

    if (event.shiftKey && this.lastSelected) {
      const index1 = rows.findIndex(f => f.name === this.lastSelected!.name);
      const index2 = rows.indexOf(item);
      if (index1 !== -1 && index2 !== -1) {
        const start = Math.min(index1, index2);
        const end = Math.max(index1, index2);
        this.selection.clear();
        for (let i = start; i <= end; i++) {
          this.selection.add(rows[i].name);
        }
      } else {
        this.selection.clear();
        this.selection.add(item.name);
        this.lastSelected = item;
      }
      return;
    }

    this.selection.clear();
    this.selection.add(item.name);
    this.lastSelected = item;
  }

  clear(): void {
    this.selection.clear();
    this.lastSelected = null;
  }

  copy(items: FileItem[], sourcePath: string): void {
    this.clipboard = items;
    this.clipboardMode = 'copy';
    this.clipboardSourcePath = sourcePath;
  }

  cut(items: FileItem[], sourcePath: string): void {
    this.clipboard = items;
    this.clipboardMode = 'cut';
    this.clipboardSourcePath = sourcePath;
  }

  /** After a successful cut+paste the clipboard no longer refers to real files. */
  clearClipboard(): void {
    this.clipboard = [];
    this.clipboardMode = null;
    this.clipboardSourcePath = '';
  }

  canPaste(): boolean {
    return this.clipboard.length > 0 && this.clipboardMode !== null;
  }
}
