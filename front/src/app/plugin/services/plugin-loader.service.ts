import {Injectable} from '@angular/core';
import {PluginRegistryService} from './plugin-registry.service';

declare const window: any;

/**
 * PluginLoaderService — Dynamically loads external plugin frontend bundles.
 *
 * External plugins ship a pre-built JS file (frontend/index.js) that:
 *   1. Registers Web Components via customElements.define()
 *   2. Exposes plugin metadata on window.__<PLUGIN_ID>_PLUGIN__
 *
 * This service:
 *   1. Reads the merged manifest to discover external plugins
 *   2. Reads each plugin's frontend JS via IPC (avoids CSP file:// restriction)
 *   3. Executes it via blob URL (CSP-safe, no unsafe-inline needed)
 *   4. Registers the plugin in the PluginRegistryService
 */
@Injectable({providedIn: 'root'})
export class PluginLoaderService {
  private loadedPlugins = new Set<string>();

  constructor(
    private registry: PluginRegistryService,
  ) {}

  /**
   * Load all external plugin frontends.
   * Call this once at app startup.
   */
  async loadExternalPlugins(): Promise<void> {
    const manifest = await this.readMergedManifest();
    if (!manifest) return;

    for (const [id, plugin] of Object.entries(manifest.plugins as Record<string, any>)) {
      if (this.loadedPlugins.has(id)) continue;

      if (plugin.source === 'external') {
        // #289: the plugin bundle is NOT executed here any more. It runs inside a
        // sandboxed iframe (see PluginFrameBridgeService), which is what keeps it
        // away from this document's window.electronAPI. All the host needs is the
        // metadata — the element names and the declared channels — and the merged
        // manifest already carries it.
        try {
          this.registerExternalFromManifest(id, plugin);
          this.loadedPlugins.add(id);
          console.log(`[PluginLoader] Registered external plugin (sandboxed): ${id}`);
        } catch (err) {
          console.error(`[PluginLoader] Failed to register plugin ${id}:`, err);
        }
      } else if (plugin.source === 'bundled' && plugin.ipcChannels) {
        if (plugin.category === 'TERMINAL' || plugin.category === 'REMOTE_DESKTOP' || plugin.category === 'FILE_EXPLORER') {
          this.registry.registerBundledPlugin({
            id,
            name: plugin.name,
            category: plugin.category,
            profileType: plugin.profileType,
            profileFormElement: '',
            openNewTab: plugin.openNewTab,
            ipcChannels: plugin.ipcChannels,
            frontendEntry: plugin.frontendEntry || '',
          });
          this.loadedPlugins.add(id);
          console.log(`[PluginLoader] Registered bundled plugin: ${id}`);
        }
      }
    }
  }

  /**
   * Reload external plugins:
   *   1. Tells the backend to rescan and reload external plugins
   *   2. Clears the loaded set so frontend code is re-evaluated
   *   3. Re-reads the merged manifest and reloads frontends
   */
  async reloadExternalPlugins(): Promise<void> {
    await window.electronAPI.invoke('plugins.reloadExternal');
    this.loadedPlugins.clear();
    await this.loadExternalPlugins();
  }

  private async readMergedManifest(): Promise<any> {
    try {
      return await window.electronAPI.invoke('plugins.getMergedManifest');
    } catch {
      return null;
    }
  }

  /**
   * Register an external plugin from its manifest entry.
   *
   * Its code is not evaluated here — the iframe loads it — so the manifest is the
   * only source of truth for the element names. A plugin without a form element
   * and without a session element is unusable and is skipped loudly rather than
   * silently rendering nothing.
   */
  private registerExternalFromManifest(pluginId: string, entry: any): void {
    const frontend = entry?.frontend || {};
    const profileFormElement = frontend.profileFormElement || '';
    const sessionElement = frontend.sessionElement || '';

    if (!profileFormElement && !sessionElement) {
      console.warn(`[PluginLoader] Plugin ${pluginId} declares no frontend elements; skipped`);
      return;
    }

    this.registry.registerExternalPlugin({
      id: pluginId,
      name: entry.name || pluginId,
      category: entry.category,
      profileType: entry.profileType,
      profileFormElement,
      sessionElement,
      ipcChannels: entry.ipcChannels || entry.ipc,
      supportedAuthTypes: entry.supportedAuthTypes,
      secretTypes: entry.secretTypes,
    });
  }
}
