import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * 31. Custom command profile.
 *
 * Configuring a custom command in a profile and connecting must really launch
 * it (back/src/adapter/ipc/customSession.js → runtime/ops/exec.js). The command
 * writes a marker file, which the test reads back, so this asserts the executed
 * program, not just that the dialog closed. `$login` / `$password` are part of
 * the feature (the form hint says so): the command echoes them into the file.
 *
 * No container needed: the custom command is a local process.
 */

const LOGIN = 'custom-user';
const CUSTOM_PASSWORD = 'custom-pass';
const PASSWORD = 'test-password';

test.describe('31. custom command profile', () => {
  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('a custom command configured in a profile is launched with $login/$password substituted', async ({mainWindow}) => {
    const marker = crypto.randomBytes(6).toString('hex');
    const target = path.join(os.tmpdir(), `yaet-custom-e2e-${marker}.txt`);
    const name = `CC${marker.slice(0, 6)}`;

    await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
    await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});
    await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
    await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

    await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
    await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
    // The CUSTOM category is labelled "Command" in the dropdown.
    await mainWindow.locator('mat-option').filter({hasText: /command/i}).first().click();

    const customForm = mainWindow.locator('app-custom-profile-form');
    await expect(customForm).toBeVisible({timeout: 5000});
    await customForm.locator('textarea[formControlName="customExecPath"]')
      .fill(`sh -c 'printf "%s:%s" $login $password > "${target}"'`);

    await customForm.locator('app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({force: true});
    await customForm.locator('app-auth-form input[formControlName="login"]').fill(LOGIN);
    await customForm.locator('app-auth-form input[formControlName="password"]').fill(CUSTOM_PASSWORD);

    const saveBtn = mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'});
    await expect(saveBtn).toBeEnabled({timeout: 10000});
    await saveBtn.click();
    await mainWindow.waitForTimeout(500);

    const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: new RegExp(name, 'i')});
    await expect(profileButton).toBeVisible({timeout: 5000});
    await profileButton.dblclick();

    try {
      await expect.poll(() => fs.existsSync(target), {timeout: 15000}).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe(`${LOGIN}:${CUSTOM_PASSWORD}`);
    } finally {
      fs.rmSync(target, {force: true});
    }
  });
});
