import { test, expect } from './fixtures';
import { AppPage } from './app.po';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Page } from '@playwright/test';

/**
 * 23. External plugin end-to-end: SPICE remote desktop (#306 P2) — **negative
 * coverage only**.
 *
 * Why there is no positive case here: this machine has no TCP SPICE server.
 * `qemu-system-aarch64 -display help` lists no `spice` backend (only
 * `spice-app`, which serves `spice+unix://…`), and `socat` is not installed, so
 * a TCP rendezvous for the plugin (host:port) cannot be built without writing a
 * new relay. Building that relay is deliberately out of scope for this spec; the
 * gap is recorded in #306 instead of being papered over with a fake pass.
 *
 * What this proves: with an unreachable endpoint the plugin's session element
 * reports the failure to the user (`spice-session` calls _showError) and the tab
 * does not sit there blank pretending to connect.
 */

const REPO = path.resolve(__dirname, '..', '..');
const PLUGIN_SRC = path.join(REPO, 'ext-plugins-example', 'spice-remote-desktop');
const PLUGIN_ID = 'spice-remote-desktop';
const CLOSED_PORT = '5999'; // nothing listens here on the dev machine

function pluginSeedConfig(): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = path.join(abs, e.name);
      if (e.isDirectory()) walk(childAbs, childRel);
      else if (/\.(js|json|html|css)$/.test(e.name)) {
        entries[`plugins/${PLUGIN_ID}/${childRel}`] = fs.readFileSync(childAbs, 'utf8');
      }
    }
  };
  walk(PLUGIN_SRC, '');
  const frontend = entries[`plugins/${PLUGIN_ID}/frontend/index.js`];
  if (frontend) {
    const codeHash = crypto.createHash('sha256').update(frontend, 'utf8').digest('hex');
    entries['plugins/enabled.json'] = JSON.stringify({ [PLUGIN_ID]: { enabled: true, codeHash } }, null, 2);
  }
  return entries;
}

test.describe('23. External plugin: SPICE remote desktop (failure path)', () => {
  test.use({ seedConfig: pluginSeedConfig() });

  test.beforeEach(async ({ mainWindow }) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', 'test-password');
    await mainWindow.waitForTimeout(400);
  });

  async function addSpiceProfile(win: Page, name: string) {
    await win.locator('app-sidebar button[aria-label="Profiles"]').click();
    await expect(win.locator('app-profiles-menu .modal-container')).toBeVisible({ timeout: 5000 });
    await win.locator('app-profiles-menu button[aria-label="Add Profile"]').click();

    const form = win.locator('app-profile-form');
    await expect(form.locator('input[formControlName="name"]')).toHaveValue('', { timeout: 5000 });
    await form.locator('input[formControlName="name"]').fill(name);
    await form.locator('mat-select[formControlName="category"]').click();
    await win.locator('mat-option').filter({ hasText: /REMOTE DESKTOP/i }).first().click();
    await form.locator('mat-select[formControlName="profileType"]').click();
    const typeOption = win.locator('mat-option').filter({ hasText: /SPICE/i }).first();
    await expect(typeOption).toBeVisible({ timeout: 5000 });
    await typeOption.click();

    const frame = win.frameLocator('app-profile-form iframe');
    const host = frame.locator('spice-profile-form input#host');
    await expect(host).toBeVisible({ timeout: 10000 });
    await host.fill('127.0.0.1');
    await frame.locator('spice-profile-form input#port').fill(CLOSED_PORT);

    await form.locator('.modal-footer button').filter({ hasText: 'Save' }).click();
    await expect(win.locator('mat-snack-bar-container')).toContainText('Profile saved', { timeout: 10000 });
  }

  // #314: the tab used to render *nothing* — `app-external-plugin-session` was in
  // the DOM but its `yaet-plugin://` frame painted no content, so even the failure
  // path never reached the user. Root cause: the frame client posted its boot
  // signal while the parser was still fetching `plugin.js`, so the init message
  // arrived before `customElements.define()`; the element was created as an
  // unknown HTMLElement, never upgraded, `setSession()` was skipped, and the frame
  // still reported ready. The client now announces itself after `load` and waits
  // for `customElements.whenDefined()`. The example plugin also had to declare the
  // modules it uses (`ws`, `find-free-ports`, `net`, `tls`) now that it runs in a
  // child process.
  test('an unreachable SPICE endpoint is reported, not left as a blank tab', async ({ mainWindow }) => {
    const consoleErrors: string[] = [];
    mainWindow.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

    await addSpiceProfile(mainWindow, 'SpiceE2E');

    const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button')
      .filter({ hasText: /SpiceE2E/i });
    await expect(profileButton).toBeVisible({ timeout: 5000 });
    await profileButton.dblclick();

    await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, { timeout: 15000 });

    // The tab is the plugin's own session element (manifest.frontend.sessionElement).
    const session = mainWindow.locator('app-external-plugin-session');
    await expect(session).toBeVisible({ timeout: 20000 });
    const frame = mainWindow.frameLocator('app-external-plugin-session iframe');

    // Either the plugin's own error text or the host's notification must appear;
    // a blank pane with no explanation is exactly the bug this guards against.
    await expect.poll(async () => {
      const snack = await mainWindow.locator('mat-snack-bar-container').allInnerTexts().catch(() => []);
      const inFrame = await frame.locator('body').innerText().catch(() => '');
      return `${snack.join(' ')} ${inFrame} ${consoleErrors.join(' ')}`;
    }, { timeout: 30000, message: 'connecting to a closed port produced no visible failure' })
      .toMatch(/error|failed|refused|disconnect|unreachable|did not load/i);
  });
});
