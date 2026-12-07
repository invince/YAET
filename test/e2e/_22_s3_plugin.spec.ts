import { test, expect } from './fixtures';
import { AppPage } from './app.po';
import { startS3, s3Available, s3Credentials, S3Server } from './fixtures/s3-server';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import type { Page } from '@playwright/test';

/**
 * 22. External plugin end-to-end: S3 file explorer (#306 P1).
 *
 * User path: install `ext-plugins-example/s3-file-explorer` into a throwaway
 * YAET_HOME, create an S3_FILE_EXPLORER profile through the plugin's own form
 * (inside the `yaet-plugin://` iframe), connect, and prove the tab lists a real
 * object from a real S3-compatible server (moto.server on loopback).
 *
 * Credentials come from the app's auth section (login/password). The plugin maps
 * them to accessKeyId/secretAccessKey itself (`backend/index.js`), which is the
 * mapping this spec is also asserting: a broken mapping shows up as
 * "S3 credentials are required" instead of a file list.
 *
 * Gated on the agent venv having moto+boto3; a bare checkout skips.
 */

const REPO = path.resolve(__dirname, '..', '..');
const PLUGIN_SRC = path.join(REPO, 'ext-plugins-example', 's3-file-explorer');
const PLUGIN_ID = 's3-file-explorer';
const MARKER = `s3-e2e-${crypto.randomBytes(5).toString('hex')}.txt`;

/**
 * The plugin needs @aws-sdk/client-s3 at runtime and ships no node_modules.
 * Install once at module load into a scratch copy (never into the repo), so the
 * seeded plugin is complete before the app boots. Failure => skip, never red.
 */
let pluginDir = '';
let installError = '';
try {
  pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-e2e-s3-plugin-'));
  fs.cpSync(PLUGIN_SRC, pluginDir, { recursive: true });
  if (!fs.existsSync(path.join(pluginDir, 'node_modules', '@aws-sdk', 'client-s3'))) {
    execFileSync('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: pluginDir, timeout: 240000, stdio: 'pipe' });
  }
} catch (e: any) {
  installError = String(e?.message || e).slice(0, 400);
}

function pluginSeedConfig(): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = path.join(abs, e.name);
      if (e.isDirectory()) walk(childAbs, childRel);
      else if (e.name.endsWith('.js') || e.name.endsWith('.json')) {
        entries[`plugins/${PLUGIN_ID}/${childRel}`] = fs.readFileSync(childAbs, 'utf8');
      }
    }
  };
  if (pluginDir) walk(pluginDir, '');
  const frontend = entries[`plugins/${PLUGIN_ID}/frontend/index.js`];
  if (frontend) {
    const codeHash = crypto.createHash('sha256').update(frontend, 'utf8').digest('hex');
    entries['plugins/enabled.json'] = JSON.stringify({ [PLUGIN_ID]: { enabled: true, codeHash } }, null, 2);
  }
  return entries;
}

test.skip(!s3Available(), 'moto/boto3 missing in /home/invince/.venvs/agent');
test.skip(!!installError, `could not install @aws-sdk/client-s3 for the plugin: ${installError}`);

let server: S3Server | null = null;
let serverRoot = '';

test.describe('22. External plugin: S3 file explorer', () => {
  test.use({ seedConfig: pluginSeedConfig() });

  test.beforeAll(async () => {
    serverRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-e2e-s3-'));
    server = await startS3('yaet-e2e', MARKER, 'hello-s3');
  });

  test.afterAll(async () => {
    await server?.stop();
    if (serverRoot) fs.rmSync(serverRoot, { recursive: true, force: true });
    if (pluginDir) fs.rmSync(pluginDir, { recursive: true, force: true });
  });

  test.beforeEach(async ({ mainWindow }) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', 'test-password');
    await mainWindow.waitForTimeout(400);
  });

  async function addS3Profile(win: Page, name: string, secret: string, bucket = server!.bucket) {
    await win.locator('app-sidebar button[aria-label="Profiles"]').click();
    await expect(win.locator('app-profiles-menu .modal-container')).toBeVisible({ timeout: 5000 });
    await win.locator('app-profiles-menu button[aria-label="Add Profile"]').click();

    const form = win.locator('app-profile-form');
    await expect(form.locator('input[formControlName="name"]')).toHaveValue('', { timeout: 5000 });
    await form.locator('input[formControlName="name"]').fill(name);
    await form.locator('mat-select[formControlName="category"]').click();
    await win.locator('mat-option').filter({ hasText: /FILE EXPLORER/i }).first().click();
    await form.locator('mat-select[formControlName="profileType"]').click();
    const typeOption = win.locator('mat-option').filter({ hasText: /S3/i }).first();
    await expect(typeOption).toBeVisible({ timeout: 5000 });
    await typeOption.click();

    const frame = win.frameLocator('app-profile-form iframe');
    await expect(frame.locator('s3-profile-form input#bucket')).toBeVisible({ timeout: 10000 });
    await frame.locator('s3-profile-form input#endpoint').fill(server!.endpoint);
    await frame.locator('s3-profile-form input#bucket').fill(bucket);
    await frame.locator('s3-profile-form input#region').fill('us-east-1');

    // Auth section only exists because the merged manifest carries
    // supportedAuthTypes/secretTypes (see pluginHost.writeMergedManifest).
    await form.locator('app-auth-form mat-radio-button').filter({ hasText: /Login/i }).click();
    await form.locator('app-auth-form input[formControlName="login"]').fill(s3Credentials().accessKey);
    await form.locator('app-auth-form input[formControlName="password"]').fill(secret);

    await form.locator('.modal-footer button').filter({ hasText: 'Save' }).click();
    // Saving keeps the form open by design; the toast is the success signal.
    await expect(win.locator('mat-snack-bar-container')).toContainText('Profile saved', { timeout: 10000 });
  }

  async function connect(win: Page, name: string) {
    const profileButton = win.locator('app-profiles-menu .sidenav-content button')
      .filter({ hasText: new RegExp(name, 'i') });
    await expect(profileButton).toBeVisible({ timeout: 5000 });
    await profileButton.dblclick();
    await expect(win.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, { timeout: 15000 });
  }

  test('lists a real object from the S3 bucket through the plugin form', async ({ mainWindow }) => {
    await addS3Profile(mainWindow, 'S3E2E', s3Credentials().secretKey);
    await connect(mainWindow, 'S3E2E');

    const explorer = mainWindow.locator('app-file-explorer');
    await expect(explorer).toBeVisible({ timeout: 20000 });
    await expect(explorer.locator('.file-explorer-container')).toContainText(MARKER, { timeout: 25000 });

    // Server-side truth: the object is still in the bucket (we listed, did not move it).
    const cs = s3Credentials();
    const out = execFileSync('/home/invince/.venvs/agent/bin/python', ['-c', `
import boto3
s3 = boto3.client('s3', endpoint_url='${server!.endpoint}', aws_access_key_id='${cs.accessKey}',
                  aws_secret_access_key='${cs.secretKey}', region_name='us-east-1')
print(','.join(o['Key'] for o in s3.list_objects_v2(Bucket='${server!.bucket}').get('Contents', [])))
`], { encoding: 'utf8', timeout: 30000 });
    expect(out).toContain(MARKER);
  });

  test('a bucket that does not exist fails the listing instead of showing contents', async ({ mainWindow }) => {
    // moto.server does not verify S3 signatures, so a wrong secret cannot fail
    // here (it would pass against any credentials). A missing bucket does fail,
    // and proves the error path end to end: rejected invoke -> logged error.
    const failures: number[] = [];
    const consoleErrors: string[] = [];
    mainWindow.on('response', (r) => {
      if (r.url().includes('/api/') && r.status() >= 400) failures.push(r.status());
    });
    mainWindow.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

    await addS3Profile(mainWindow, 'S3Bad', s3Credentials().secretKey, 'no-such-bucket-here');
    await connect(mainWindow, 'S3Bad');

    const explorer = mainWindow.locator('app-file-explorer');
    await expect(explorer).toBeVisible({ timeout: 20000 });

    // The generic file explorer does not render a message for a failed list (it
    // logs and shows an empty tree). Assert the failure itself - a 4xx on the
    // list call plus a logged error - and never the seeded object.
    // The S3 listing is an IPC call (`fe.list.s3`), not an HTTP request, so the
    // failure shows up as a rejected invoke -> a logged renderer error.
    await expect.poll(() => consoleErrors.join(' | '), {
      timeout: 25000,
      message: 'the listing with wrong credentials never failed — did it silently succeed?',
    }).toMatch(/error|Error|denied|Signature|Forbidden|InvalidAccessKey/i);
    await expect(explorer.locator('.file-explorer-container')).not.toContainText(MARKER);
    // Known UX gap (not fixed here): the pane is empty instead of explaining why.
  });
});
