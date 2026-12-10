import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';

/**
 * 32. Plugin manager states (regression guards for the settings plugin list).
 *
 * A disabled external plugin used to draw a green check, the enable toast showed
 * the literal "{name}", and opening the manager turned every external plugin
 * green by forking idle backends. Each case pins one of those:
 *
 *   - disabled  → red "Disabled" (never a green check next to "Disabled")
 *   - enabled   → amber "On demand", still amber after 3 s (no fork on reload)
 *   - used once → green "Running"
 *   - idle      → back to amber after pluginIdleReapSeconds
 *
 * The plugin is a temp-home external plugin (same fixture shape as _19) with a
 * real Express route, so "used once" is a real HTTP request that starts its
 * out-of-process backend.
 */

const PLUGIN_ID = 'demo-manager';
const PLUGIN_NAME = 'Demo Manager';
const PROFILE_TYPE = 'DEMO_MANAGER';
const PASSWORD = 'test-password';

const FRONTEND = `
class DemoManagerForm extends HTMLElement {
  setForm() {}
  getForm() { return {}; }
}
customElements.define('demo-manager-form', DemoManagerForm);
`;

const BACKEND = `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.get('/api/v1/demo-manager/ping', (req, res) => res.json({ pong: true }));
  },
};
`;

const MANIFEST = JSON.stringify({
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: '1.0.0',
  description: 'Plugin-manager state fixture',
  category: 'FILE_EXPLORER',
  profileType: PROFILE_TYPE,
  expressPrefix: '/api/v1/demo-manager',
  enabled: true,
  ipc: {send: [], invoke: [], on: []},
  dependencies: [],
  frontend: {
    entry: './frontend/index.js',
    profileFormElement: 'demo-manager-form',
  },
}, null, 2);

const PLUGIN_FILES = {
  [`plugins/${PLUGIN_ID}/manifest.json`]: MANIFEST,
  [`plugins/${PLUGIN_ID}/frontend/index.js`]: FRONTEND,
  [`plugins/${PLUGIN_ID}/backend/index.js`]: BACKEND,
};

// Shape used by _5_local_terminal: enough of settings.json for the app to load
// it, plus the idle threshold under test.
const SETTINGS = {
  revision: Date.now(),
  general: {autoUpdate: true, proxyId: '', language: 'en', pluginIdleReapSeconds: 1},
  ui: {profileLabelLength: 10, profileSideNavType: 'flat', secretLabelLength: 10, secretLabelLengthInDropDown: 8, theme: 'pink-bluegrey'},
  groups: [], tags: [],
  terminal: {localTerminal: {type: process.platform === 'win32' ? 'cmd' : 'bash', execPath: '', defaultOpen: false}},
  fileExplorer: {},
  remoteDesktop: {vncClipboardCompatibleMode: false, vncCompressionLevel: 6, vncQuality: 7},
  ai: {mode: 'web', apiUrl: '', token: '', model: '', acpCommand: '', acpArgs: '', acpModel: '', useContext: true, agentMode: false},
  isNew: false, version: '4.0.2', compatibleVersion: '1.0.0',
};

function pluginRow(mainWindow: Page) {
  return mainWindow.locator(`.plugin-row[data-plugin-id="${PLUGIN_ID}"]`);
}

async function openPluginsTab(mainWindow: Page) {
  await mainWindow.locator('app-sidebar button[aria-label="Settings"]').click();
  await expect(mainWindow.locator('.settings-container')).toBeVisible({timeout: 5000});
  await mainWindow.locator('.settings-sidebar .sidebar-item:has(mat-icon:text-is("extension"))').click();
  await expect(pluginRow(mainWindow)).toBeVisible({timeout: 10000});
}

async function closeSettings(mainWindow: Page) {
  await mainWindow.locator('.settings-actions button').filter({hasText: /Cancel/i}).first().click();
  await expect(mainWindow.locator('.settings-container')).toHaveCount(0, {timeout: 5000});
}

async function enablePlugin(mainWindow: Page) {
  await pluginRow(mainWindow).locator('button').filter({hasText: /Enable/}).click();
  await expect(pluginRow(mainWindow).locator('.plugin-status')).toHaveText(/On demand/, {timeout: 15000});
}

async function pluginEntry(app: AppPage): Promise<any> {
  const list: any[] = (await app.invoke('plugins.list')) as any[];
  return list.find(entry => entry.id === PLUGIN_ID);
}

/** Wake the lazy backend through its real HTTP route (the "use it once" path). */
async function pingPlugin(mainWindow: Page, app: AppPage): Promise<void> {
  const token = await app.invoke('get-api-token');
  const port = process.env.YAET_E2E_API_PORT;
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/demo-manager/ping`, {
    headers: {'x-api-token': String(token)},
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({pong: true});
}

test.describe('32. plugin manager states', () => {
  test.use({seedConfig: PLUGIN_FILES});

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('a disabled plugin is red "Disabled" and never a green check', async ({mainWindow}) => {
    await openPluginsTab(mainWindow);
    const row = pluginRow(mainWindow);

    await expect(row.locator('.plugin-status')).toHaveText(/Disabled/);
    await expect(row.locator('.plugin-status')).toHaveClass(/disabled/);
    await expect(row.locator('.plugin-state-icon')).toHaveClass(/disabled/);
    await expect(row.locator('.plugin-state-icon')).not.toHaveClass(/running/);
    await expect(row.locator('button').filter({hasText: /Enable/})).toBeVisible();
    await expect(row.locator('button').filter({hasText: /Disable/})).toHaveCount(0);
  });

  test('enabling shows the real name in the toast and stays "On demand"', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await openPluginsTab(mainWindow);

    await pluginRow(mainWindow).locator('button').filter({hasText: /Enable/}).click();

    const snackbar = mainWindow.locator('mat-snack-bar-container');
    await expect(snackbar).toContainText(PLUGIN_NAME, {timeout: 8000});
    await expect(snackbar).not.toContainText('{name}');

    const status = pluginRow(mainWindow).locator('.plugin-status');
    await expect(status).toHaveText(/On demand/, {timeout: 15000});
    await expect(status).toHaveClass(/lazy/);
    await expect(pluginRow(mainWindow).locator('.plugin-state-icon')).toHaveClass(/lazy/);

    // Enabling/reloading must not fork the backend: after a few seconds it is
    // still amber and the product says loaded=false.
    await mainWindow.waitForTimeout(3000);
    await expect(status).toHaveText(/On demand/);
    expect((await pluginEntry(app)).loaded).toBe(false);
  });

  test('using the plugin turns it green "Running"', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await openPluginsTab(mainWindow);
    await enablePlugin(mainWindow);

    await pingPlugin(mainWindow, app);
    await expect.poll(async () => (await pluginEntry(app)).loaded, {timeout: 15000}).toBe(true);

    await closeSettings(mainWindow);
    await openPluginsTab(mainWindow);
    const row = pluginRow(mainWindow);
    await expect(row.locator('.plugin-status')).toHaveText(/Running/);
    await expect(row.locator('.plugin-status')).toHaveClass(/running/);
    await expect(row.locator('.plugin-state-icon')).toHaveClass(/running/);
  });

  test('installs the shipped example plugins as disabled', async ({mainWindow}) => {
    await openPluginsTab(mainWindow);

    await mainWindow.locator('button').filter({hasText: /Install Example Plugins/}).click();
    const dialog = mainWindow.locator('app-example-plugin-install');
    await expect(dialog).toBeVisible({timeout: 5000});
    // Loading finished when the select-all checkbox renders.
    await expect(dialog.locator('mat-checkbox').first()).toBeVisible({timeout: 10000});

    await dialog.locator('button').filter({hasText: /Install/}).click();

    // The toast must report success, not the "3 plugins failed" the packaged
    // app showed when fs.cpSync could not read app.asar (pluginHandler.spec.js
    // covers the copy helper itself).
    const snackbar = mainWindow.locator('mat-snack-bar-container');
    await expect(snackbar).toContainText(/Installed \d+ example plugin/i, {timeout: 15000});
    await expect(snackbar).not.toContainText(/failed/i);

    for (const id of ['s3-file-explorer', 'spice-remote-desktop', 'webdav-file-explorer']) {
      const row = mainWindow.locator(`.plugin-row[data-plugin-id="${id}"]`);
      await expect(row).toBeVisible({timeout: 10000});
      await expect(row.locator('.plugin-status')).toHaveText(/Disabled/);
    }
  });
});

test.describe('32. plugin manager idle reap', () => {
  test.use({seedConfig: {...PLUGIN_FILES, 'settings.json': JSON.stringify(SETTINGS)}});

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('an idle backend is reaped and the row returns to "On demand"', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await openPluginsTab(mainWindow);
    await enablePlugin(mainWindow);

    await pingPlugin(mainWindow, app);
    await expect.poll(async () => (await pluginEntry(app)).loaded, {timeout: 15000}).toBe(true);

    // pluginIdleReapSeconds = 1: the reaper stops the child once it is idle.
    await expect.poll(async () => (await pluginEntry(app)).loaded, {timeout: 20000}).toBe(false);

    await closeSettings(mainWindow);
    await openPluginsTab(mainWindow);
    const row = pluginRow(mainWindow);
    await expect(row.locator('.plugin-status')).toHaveText(/On demand/);
    await expect(row.locator('.plugin-status')).toHaveClass(/lazy/);
  });
});
