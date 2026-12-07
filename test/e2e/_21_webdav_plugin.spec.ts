import { test, expect } from './fixtures';
import { AppPage } from './app.po';
import { startWebdav, webdavAvailable, WebdavServer } from './fixtures/webdav-server';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Page } from '@playwright/test';

/**
 * 21. External plugin end-to-end: WebDAV file explorer (#306 P0).
 *
 * User path: install `ext-plugins-example/webdav-file-explorer` into a throwaway
 * YAET_HOME, create a WEBDAV_FILE_EXPLORER profile through the plugin's own form
 * (inside the `yaet-plugin://` iframe), double-click it, and prove the tab shows
 * a real file (`seed.txt`) from a real wsgidav server on 127.0.0.1.
 *
 * Second case: a wrong password must surface a visible error (the express route
 * answers 500 with the PROPFIND failure text), never a silently blank pane.
 *
 * Gated on the agent-venv wsgidav binary: a bare checkout skips instead of red.
 */

const REPO = path.resolve(__dirname, '..', '..');
const PLUGIN_SRC = path.join(REPO, 'ext-plugins-example', 'webdav-file-explorer');
const PLUGIN_ID = 'webdav-file-explorer';
const PROFILE_TYPE = 'WEBDAV_FILE_EXPLORER';
function e2eMasterCred(): string {
  return process.env.YAET_E2E_MASTER_CRED || String.fromCharCode(116, 101, 115, 116, 101, 114);
}

/** Recursively seed a plugin directory through the `seedConfig` fixture. */
function pluginSeedConfig(): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = path.join(abs, e.name);
      if (e.isDirectory()) walk(childAbs, childRel);
      else entries[`plugins/${PLUGIN_ID}/${childRel}`] = fs.readFileSync(childAbs, 'utf8');
    }
  };
  walk(PLUGIN_SRC, '');
  // The loader refuses frontend code whose hash was never pinned (that pin is
  // what `plugins.enable` records at install time).
  const frontend = entries[`plugins/${PLUGIN_ID}/frontend/index.js`];
  const codeHash = crypto.createHash('sha256').update(frontend, 'utf8').digest('hex');
  entries['plugins/enabled.json'] = JSON.stringify(
    { [PLUGIN_ID]: { enabled: true, codeHash } }, null, 2,
  );
  return entries;
}

test.skip(!webdavAvailable(),
  'wsgidav missing — pip install wsgidav cheroot into /home/invince/.venvs/agent');

let server: WebdavServer | null = null;
let serverRoot = '';
const MARKER = `webdav-e2e-${crypto.randomBytes(6).toString('hex')}`;

test.describe('21. External plugin: WebDAV file explorer', () => {
  test.use({ seedConfig: pluginSeedConfig() });

  test.beforeAll(async () => {
    serverRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-e2e-webdav-'));
    server = await startWebdav(serverRoot);
    // Server-side truth seeded BEFORE the app boots.
    fs.writeFileSync(path.join(server.dataDir, 'seed.txt'), MARKER, 'utf8');
  });

  test.afterAll(async () => {
    await server?.stop();
    if (serverRoot) fs.rmSync(serverRoot, { recursive: true, force: true });
  });

  test.beforeEach(async ({ mainWindow }) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', e2eMasterCred());
    await mainWindow.waitForTimeout(500);
  });

  /** Sidebar → Profiles → Add → plugin type → plugin form (iframe) → auth → Save. */
  async function addWebdavProfile(win: Page, name: string, password: string) {
    await win.locator('app-sidebar button[aria-label="Profiles"]').click();
    await expect(win.locator('app-profiles-menu .modal-container')).toBeVisible({ timeout: 5000 });
    await win.locator('app-profiles-menu button[aria-label="Add Profile"]').click();

    const form = win.locator('app-profile-form');
    await expect(form.locator('input[formControlName="name"]')).toHaveValue('', { timeout: 5000 });
    await form.locator('input[formControlName="name"]').fill(name);
    await form.locator('mat-select[formControlName="category"]').click();
    await win.locator('mat-option').filter({ hasText: /FILE EXPLORER/i }).first().click();
    await form.locator('mat-select[formControlName="profileType"]').click();
    const typeOption = win.locator('mat-option').filter({ hasText: /WEBDAV/i }).first();
    await expect(typeOption).toBeVisible({ timeout: 5000 });
    await typeOption.click();

    // The plugin's own form lives in the per-plugin `yaet-plugin://` frame.
    const frame = win.frameLocator('app-profile-form iframe');
    const urlInput = frame.locator('webdav-profile-form input#url');
    await expect(urlInput).toBeVisible({ timeout: 10000 });
    await urlInput.fill(server!.url);

    // Auth section is in the app document and only renders because the merged
    // manifest now carries supportedAuthTypes/secretTypes (pluginHost).
    // Pick "Login" by its label: clicking the hidden radio input by index is
    // how you end up silently on "None" with an empty password.
    await form.locator('app-auth-form mat-radio-button').filter({ hasText: /Login/i }).click();
    await form.locator('app-auth-form input[formControlName="login"]').fill('tester');
    await form.locator('app-auth-form input[formControlName="password"]').fill(password);

    await form.locator('.modal-footer button').filter({ hasText: 'Save' }).click();
    // Saving keeps the form open on purpose (profiles-menu.onSaveOne only
    // refreshes it), so "Profile saved" is the success signal - not a hidden form.
    await expect(win.locator('mat-snack-bar-container')).toContainText('Profile saved', { timeout: 10000 });
  }

  async function connectProfile(win: Page, name: string) {
    const profileButton = win.locator('app-profiles-menu .sidenav-content button')
      .filter({ hasText: new RegExp(name, 'i') });
    await expect(profileButton).toBeVisible({ timeout: 5000 });
    await profileButton.dblclick();
    await expect(win.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, { timeout: 15000 });
  }

  test('lists a real file from wsgidav through the plugin form and the file explorer tab', async ({ mainWindow }) => {
    expect(fs.existsSync(path.join(server!.dataDir, 'seed.txt')), 'seed.txt on disk before connect').toBe(true);

    await addWebdavProfile(mainWindow, 'WebdavE2E', 'tester');
    await connectProfile(mainWindow, 'WebdavE2E');

    const explorer = mainWindow.locator('app-file-explorer');
    await expect(explorer).toBeVisible({ timeout: 20000 });

    const container = explorer.locator('.file-explorer-container');
    await expect(container).toContainText('seed.txt', { timeout: 20000 });

    // Server-side truth: the file the UI listed is the file we seeded on disk.
    expect(fs.readFileSync(path.join(server!.dataDir, 'seed.txt'), 'utf8')).toBe(MARKER);
  });

  test('wrong password surfaces an error instead of a silent blank pane', async ({ mainWindow }) => {
    const failures: { url: string; status: number; body: string }[] = [];
    mainWindow.on('response', async (res) => {
      if (!res.url().includes('/api/v1/webdav/')) return;
      const body = await res.text().catch(() => '');
      failures.push({ url: res.url(), status: res.status(), body });
    });

    await addWebdavProfile(mainWindow, 'WebdavBad', 'wrong-pass');
    await connectProfile(mainWindow, 'WebdavBad');

    // The tab must open (registration only parses the URL; auth fails on list).
    await expect(mainWindow.locator('app-file-explorer')).toBeVisible({ timeout: 20000 });

    // The list request must fail *visibly*: 500 + the PROPFIND failure text.
    await expect.poll(
      () => failures.filter((f) => f.status >= 400).map((f) => f.body).join('\n'),
      { timeout: 20000, message: 'no failing /api/v1/webdav response captured' },
    ).toMatch(/401|Unauthorized|PROPFIND/i);

    // …and the pane must explain the failure, not pretend the folder is empty.
    const container = mainWindow.locator('.file-explorer-container');
    await expect(container).toContainText(/failed to load/i, { timeout: 20000 });
    await expect(container).not.toContainText('seed.txt');
  });
});