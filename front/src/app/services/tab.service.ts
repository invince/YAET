import {Injectable} from '@angular/core';
import {TabInstance} from '../domain/TabInstance';
import {ProfileCategory} from '../domain/profile/Profile';

@Injectable({
  providedIn: 'root'
})
export class TabService {

  private _tabs: TabInstance[] = [];

  public currentTabIndex = 0; // Deprecated, use paneTabIndices
  public paneTabIndices: number[] = [0, 0];
  public splitMode: boolean = false;
  public splitRatio: number = 50;
  public splitDirection: 'vertical' | 'horizontal' = 'vertical';
  public activePane: number = 0;
  /** C2: mirror keystrokes from the active terminal into every other
   *  connected terminal tab (both split panes). Runtime-only on purpose:
   *  a broadcast mode must never survive a restart silently. */
  public broadcastInput: boolean = false;

  constructor() { }


  get tabs(): TabInstance[] {
    return this._tabs;
  }

  getTabsForPane(paneId: number): TabInstance[] {
    return this._tabs.filter(t => t.paneId === paneId);
  }

  /**
   * Connected terminal tabs that should receive a broadcast keystroke:
   * every terminal session except the source. File explorers and remote
   * desktops are excluded - they have no keystroke stream to mirror.
   */
  broadcastTargets(sourceId: string): TabInstance[] {
    return this._tabs.filter(t =>
      t.id !== sourceId
      && t.category === ProfileCategory.TERMINAL
      && t.connected);
  }

  connected(id: string) {
    this._tabs.filter(one => one.id == id).forEach(one => one.connected = true);
  }

  disconnected(id: string) {
    this._tabs.filter(one => one.id == id).forEach(one => one.connected = false);
  }

  removeById(id: string) {
    this._tabs = this._tabs.filter(one => one.id != id);
  }

  addTab(tabInstance: TabInstance) {
    let allNames = this._tabs.map(one => one.name);
    if (allNames.includes(tabInstance.name)) {
      let index = 1;
      while (allNames.includes(tabInstance.name + '_' + index)) {
        index++;
      }
      tabInstance.name = tabInstance.name + '_' + index;
    }

    // Assign to active pane
    tabInstance.paneId = this.activePane;
    const targetPaneId = this.activePane;

    this._tabs.push(tabInstance);

    // Switch to the new tab in the active pane
    queueMicrotask(() => {
      const paneTabs = this.getTabsForPane(targetPaneId);
      this.paneTabIndices[targetPaneId] = paneTabs.length - 1;
    });
  }

  getSelectedTab() {
    // Return selected tab of active pane
    const paneTabs = this.getTabsForPane(this.activePane);
    if (paneTabs && paneTabs.length > 0) {
      return paneTabs[this.paneTabIndices[this.activePane]];
    }
    return undefined;
  }

  removeTab(index: number, paneId: number = 0) {
    const paneTabs = this.getTabsForPane(paneId);
    if (index >= 0 && index < paneTabs.length) {
      const tabToRemove = paneTabs[index];
      this._tabs = this._tabs.filter(t => t !== tabToRemove);

      // Adjust index if needed
      if (index <= this.paneTabIndices[paneId] && this.paneTabIndices[paneId] != 0) {
        this.paneTabIndices[paneId]--;
      }
    }
  }

  toggleSplit(direction: 'vertical' | 'horizontal' = 'vertical', ratio: number = 50) {
    if (!this.splitMode) {
      // Enable split mode
      this.splitMode = true;
      this.splitDirection = direction;
      this.splitRatio = ratio;
    } else {
      // Already in split mode
      if (this.splitDirection !== direction || this.splitRatio !== ratio) {
        // Change direction or ratio
        this.splitDirection = direction;
        this.splitRatio = ratio;
      } else {
        // Toggle off if clicking the same button
        this.splitMode = false;
        // Merge all tabs to pane 0
        this._tabs.forEach(t => t.paneId = 0);
        this.activePane = 0;
      }
    }
  }

  setActivePane(paneId: number) {
    this.activePane = paneId;
  }

  moveTabWithinPane(tab: TabInstance, fromIndex: number, toIndex: number, paneId: number) {
    const paneTabs = this.getTabsForPane(paneId);
    if (fromIndex < 0 || fromIndex >= paneTabs.length || toIndex < 0 || toIndex > paneTabs.length) {
      return;
    }
    if (fromIndex === toIndex) return;

    const globalIndices = this._tabs
      .map((t, i) => t.paneId === paneId ? i : -1)
      .filter(i => i !== -1);

    const fromGlobalIndex = globalIndices[fromIndex];
    const toGlobalIndex = toIndex < globalIndices.length ? globalIndices[toIndex] : this._tabs.length;

    const [removed] = this._tabs.splice(fromGlobalIndex, 1);
    const adjustedToIndex = fromGlobalIndex < toGlobalIndex ? toGlobalIndex - 1 : toGlobalIndex;
    this._tabs.splice(adjustedToIndex, 0, removed);

    const selectedIndex = this.paneTabIndices[paneId];
    if (fromIndex === selectedIndex) {
      this.paneTabIndices[paneId] = toIndex > fromIndex ? toIndex - 1 : toIndex;
    } else if (fromIndex < selectedIndex && toIndex >= selectedIndex) {
      this.paneTabIndices[paneId]--;
    } else if (fromIndex > selectedIndex && toIndex <= selectedIndex) {
      this.paneTabIndices[paneId]++;
    }
  }

  moveTabToPane(tab: TabInstance, targetPaneId: number) {
    const sourcePaneId = tab.paneId;

    if (sourcePaneId === targetPaneId) {
      return;
    }

    const sourcePaneTabs = this.getTabsForPane(sourcePaneId);
    const sourceIndex = sourcePaneTabs.indexOf(tab);

    tab.paneId = targetPaneId;

    if (sourceIndex !== -1 && sourceIndex <= this.paneTabIndices[sourcePaneId] && this.paneTabIndices[sourcePaneId] > 0) {
      this.paneTabIndices[sourcePaneId]--;
    }

    queueMicrotask(() => {
      const targetPaneTabs = this.getTabsForPane(targetPaneId);
      this.paneTabIndices[targetPaneId] = targetPaneTabs.length - 1;
      this.activePane = targetPaneId;
    });
  }
}
