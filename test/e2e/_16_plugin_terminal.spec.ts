import {expect, test} from './fixtures';
import {AppPage} from './app.po';

/**
 * 16. Plugin-backed terminal (regression for the 2026-12-05 "black tab" incident)
 *
 * Every other terminal test opens the *local* terminal, which goes through
 * `adapter/ipc/terminal/localHandler.js` and never touches plugin IPC routes.
 * SSH/telnet/serial/winrm sessions are built by plugins, so a pluginHost
 * regression (routes never registered) produced a tab that opened, rendered
 * black and did nothing at all — silently, with no console error.
 *
 * This test does not need a real SSH server: it points a profile at
 * 127.0.0.1:1 (nothing listening). The plugin backend must *answer* — either
 * ECONNREFUSED or the fail-closed unknown-host-key error — and the renderer
 * turns that into an "ERROR: …" notification. If the plugin routes are missing,
 * nothing happens and this test times out.
 */

const PASSWORD = 'test-password';

async function createSshProfile(mainWindow: any, name: string, host: string, port: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({ timeout: 5000 });

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', { timeout: 5000 });

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({ hasText: /TERMINAL/i }).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({ hasText: /SSH/i }).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="host"]').fill(host);
  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="port"]').fill(port);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({ force: true });
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="login"]').fill('user');
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="password"]').fill('pass');

  await mainWindow.locator('app-profile-form .modal-footer button').filter({ hasText: 'Save' }).click();
  await mainWindow.waitForTimeout(500);
}

test.describe('16. Plugin terminal (real plugin routes)', () => {

  test.beforeEach(async ({ mainWindow }) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('SSH profile reaches the plugin backend: failure surfaces as an error, not a silent black tab', async ({ mainWindow }) => {
    await createSshProfile(mainWindow, 'PluginE2E', '127.0.0.1', '1');

    const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({ hasText: /PluginE2E/i });
    await expect(profileButton).toBeVisible({ timeout: 5000 });

    // dblclick = connect (profiles-menu.component.html: (dblclick)="onTabConnect(profile)")
    await profileButton.dblclick();

    // A tab must appear — this is what the user sees as "全黑" when routes are dead.
    await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, { timeout: 10000 });

    // The plugin backend must have answered. electron.service.ts:126 renders
    // `notification.error('ERROR: ' + data.error)` from the ssh connector's
    // 'error' event (ECONNREFUSED, or the fail-closed unknown-host-key error).
    await expect(mainWindow.locator('mat-snack-bar-container')).toContainText(/ERROR/i, { timeout: 30000 });
  });
});
