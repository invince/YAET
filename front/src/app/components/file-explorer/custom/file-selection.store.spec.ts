import {FileSelectionStore} from './file-selection.store';
import {FileItem} from '../../../services/file-system/file-system-api.service';

function item(name: string): FileItem {
  return {name, type: 'file', isFile: true, size: 0, dateModified: ''} as FileItem;
}

function click(opts: {ctrl?: boolean; shift?: boolean; meta?: boolean} = {}): MouseEvent {
  return {ctrlKey: !!opts.ctrl, shiftKey: !!opts.shift, metaKey: !!opts.meta} as MouseEvent;
}

describe('FileSelectionStore', () => {
  let rows: FileItem[];

  beforeEach(() => {
    rows = [item('a'), item('b'), item('c'), item('d')];
  });

  it('plain click selects only the clicked row', () => {
    const store = new FileSelectionStore();
    store.onClick(click(), rows[0], rows);
    store.onClick(click(), rows[2], rows);
    expect([...store.selection]).toEqual(['c']);
    expect(store.isSelected(rows[2])).toBe(true);
    expect(store.isSelected(rows[0])).toBe(false);
  });

  it('ctrl/cmd toggles one row and keeps the anchor', () => {
    const store = new FileSelectionStore();
    store.onClick(click(), rows[0], rows);
    store.onClick(click({ctrl: true}), rows[2], rows);
    expect([...store.selection].sort()).toEqual(['a', 'c']);
    store.onClick(click({ctrl: true}), rows[0], rows);
    expect([...store.selection]).toEqual(['c']);
    store.onClick(click({meta: true}), rows[1], rows);
    expect([...store.selection].sort()).toEqual(['b', 'c']);
  });

  it('shift extends from the anchor regardless of direction', () => {
    const store = new FileSelectionStore();
    store.onClick(click(), rows[1], rows);
    store.onClick(click({shift: true}), rows[3], rows);
    expect([...store.selection]).toEqual(['b', 'c', 'd']);

    store.onClick(click({shift: true}), rows[0], rows);
    expect([...store.selection]).toEqual(['a', 'b']);
  });

  it('shift with a stale anchor falls back to selecting the clicked row', () => {
    const store = new FileSelectionStore();
    store.lastSelected = item('gone');
    store.onClick(click({shift: true}), rows[2], rows);
    expect([...store.selection]).toEqual(['c']);
  });

  it('clear drops the selection and the anchor', () => {
    const store = new FileSelectionStore();
    store.onClick(click(), rows[1], rows);
    store.clear();
    expect(store.selection.size).toBe(0);
    expect(store.lastSelected).toBeNull();
  });

  it('clipboard: copy/cut, canPaste, selectedItemsOf, clearClipboard', () => {
    const store = new FileSelectionStore();
    expect(store.canPaste()).toBe(false);

    store.copy([rows[0], rows[1]], '/src/');
    expect(store.clipboardMode).toBe('copy');
    expect(store.clipboardSourcePath).toBe('/src/');
    expect(store.canPaste()).toBe(true);

    store.cut([rows[2]], '/other/');
    expect(store.clipboardMode).toBe('cut');
    expect(store.clipboard.map(i => i.name)).toEqual(['c']);

    store.onClick(click(), rows[3], rows);
    expect(store.selectedItemsOf(rows).map(i => i.name)).toEqual(['d']);

    store.clearClipboard();
    expect(store.canPaste()).toBe(false);
    expect(store.clipboard).toEqual([]);
  });
});
