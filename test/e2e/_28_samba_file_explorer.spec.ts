import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';
import crypto from 'crypto';
import {execFileSync} from 'child_process';
import path from 'path';

/**
 * 28. Samba file explorer end-to-end against the containerized samba (issue #306, bundled half).
 *
 * Manual only (Electron + renderer + file list, no CI containers):
 *
 *   docker compose -f test/integration/docker-compose.yml \
 *                  -f test/integration/docker-compose.e2e.yml up -d --build --wait samba
 *   flock /tmp/yaet-e2e.lock -c 'YAET_E2E_FILE_CONTAINERS=1 xvfb-run -a npx playwright test test/e2e/_27_ftp_file_explorer.spec.ts'
 *   docker compose -f test/integration/docker-compose.yml -f test/integration/docker-compose.e2e.yml down -v
 *
 * The samba container is published on 127.0.0.1:1445 (control) + 127.0.0.1:30000-30010
 * (passive data) by test/integration/docker-compose.e2e.yml because Electron runs on the host.
 * Credentials are the harness ones: tester / tester.
 *
 * Gated on YAET_E2E_FILE_CONTAINERS like _17 is gated on its flag: without the
 * containers these cases are a permanent red that hides every real failure.
 */

const ENABLED = !!process.env.YAET_E2E_FILE_CONTAINERS;
const SMB_HOST = '127.0.0.1';
const SMB_PORT = process.env.YAET_E2E_SMB_PORT || '1445';
const SMB_USER = 'tester';
const SMB_PASSWORD = 'tester';
const PASSWORD = 'test-password';

const REPO_ROOT = path.join(__dirname, '..', '..');
const COMPOSE = [
  '-f', path.join(REPO_ROOT, 'test', 'integration', 'docker-compose.yml'),
  '-f', path.join(REPO_ROOT, 'test', 'integration', 'docker-compose.e2e.yml'),
];

/** Seed a uniquely-named file into the read-only samba share before connecting. */
function seedSmbFile(fileName: string): void {
  execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'ftp', 'sh', '-c', `echo ${fileName} > /data/smb/ro/${fileName}`], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
}

async function fileExplorerText(mainWindow: Page): Promise<string> {
  return mainWindow.locator('app-file-explorer .file-explorer-container').innerText();
}

async function createSmbProfile(mainWindow: Page, name: string, password: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /FILE EXPLORER/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /SAMBA/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-samba-form input[formControlName="port"]').fill(SMB_PORT);
  // The backend splits this field: <host>/<share>. Filling a bare 'ro' makes it
  // dial host 'ro', which fails and leaves an empty pane.
  await mainWindow.locator('app-samba-form input[formControlName="share"]').fill(`${SMB_HOST}/ro`);
  await mainWindow.locator('app-samba-form input[formControlName="domain"]').fill('WORKGROUP');
  await mainWindow.locator('app-samba-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({force: true});
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-samba-form app-auth-form input[formControlName="login"]').fill(SMB_USER);
  await mainWindow.locator('app-samba-form app-auth-form input[formControlName="password"]').fill(password);

  const saveBtn = mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'});
  await expect(saveBtn).toBeEnabled({timeout: 10000});
  await saveBtn.click();
  await mainWindow.waitForTimeout(500);
}

async function connectToSmbExplorer(mainWindow: Page, app: AppPage, name: string, password: string) {
  const container = mainWindow.locator('app-file-explorer .file-explorer-container');
  await createSmbProfile(mainWindow, name, password);

  const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: new RegExp(name, 'i')});
  await expect(profileButton).toBeVisible({timeout: 5000});
  // dblclick = connect (profiles-menu.component.html: (dblclick)="onTabConnect(profile)")
  await profileButton.dblclick();

  await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, {timeout: 10000});
  const fileExplorer = mainWindow.locator('app-file-explorer');
  const explorerContainer = fileExplorer.locator('.file-explorer-container');
  await expect(explorerContainer).toBeVisible({timeout: 25000});
  await expect(container).toBeVisible({timeout: 25000});
  return container;
}

test.skip(!ENABLED, 'file containers not started (see the compose command at the top of this file)');


test.describe('28. Samba file explorer against the containerized samba', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  // FIXME(#306): product limitation, not a fixture bug. Verified on this machine:
  //   * the seed DOES land (/data/smb/ro/e2e-*.txt exists, 644)
  //   * `smbclient -L localhost -U tester%tester` inside the container lists the
  //     shares and accepts the harness credentials
  //   * the bundled client (v9u-smb2) cannot authenticate: without
  //     --openssl-legacy-provider Node 22 refuses MD4 ("digital envelope routines
  //     ::unsupported"); with the flag it reaches session setup and Samba answers
  //     STATUS_INVALID_PARAMETER (v9u-smb2 only speaks NTLMv1, modern Samba
  //     rejects it). The failure is swallowed and the pane shows "No files found."
  // Fixing this needs a client upgrade or a deliberate security tradeoff
  // (process-wide legacy OpenSSL provider), so it stays out of an e2e commit.
  test.fixme('lists the seeded file through the Samba explorer over the containerized samba', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(6).toString('hex');
    const fileName = `e2e-${marker}.txt`;
    seedSmbFile(fileName);

    const container = await connectToSmbExplorer(mainWindow, app, 'SmbE2E', SMB_PASSWORD);
    await expect.poll(async () => (await container.innerText()).includes(fileName), {timeout: 45000}).toBe(true);
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  });
});
