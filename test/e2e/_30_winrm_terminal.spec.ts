import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';

/**
 * 30. WinRM terminal against a not-listening target (issue #306, bundled half).
 *
 * Negative coverage only: there is no WinRM server in the e2e host, so connecting
 * must surface a visible error (the WinRM connector refuses to run on non-Windows)
 * instead of leaving a silently black terminal tab behind.
 *
 *   flock /tmp/yaet-e2e.lock -c 'xvfb-run -a npx playwright test test/e2e/_30_winrm_terminal.spec.ts --reporter=list'
 */

const ENABLED = true;
const WINRM_HOST = '127.0.0.1';
const WINRM_PORT = '5985';
const WINRM_USER = 'tester';
const WINRM_PASSWORD = 'tester';
const PASSWORD = 'test-password';

async function createWinrmProfile(mainWindow: Page, name: string, password: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /TERMINAL/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /WinRM/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="host"]').fill(WINRM_HOST);
  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="port"]').fill(WINRM_PORT);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({force: true});
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="login"]').fill(WINRM_USER);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="password"]').fill(password);

  const saveBtn = mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'});
  await expect(saveBtn).toBeEnabled({timeout: 10000});
  await saveBtn.click();
  await mainWindow.waitForTimeout(1500);
}

test.skip(!ENABLED, 'winrm negative coverage');

test.describe('30. WinRM terminal against a not-listening target', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('surfaces a visible error instead of a silently black pane', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await createWinrmProfile(mainWindow, 'WrmBadE2E', WINRM_PASSWORD);

    const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: new RegExp('WrmBadE2E', 'i')});
    await expect(profileButton).toBeVisible({timeout: 10000});
    await profileButton.dblclick();

    await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, {timeout: 15000});
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(1, {timeout: 30000});
  });
});
