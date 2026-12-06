import { test as base, _electron as electron, ElectronApplication, Page } from '@playwright/test';
import path from 'path';
import os from 'os';
import fs from 'fs';

export type E2EFixtures = {
  electronApp: ElectronApplication;
  mainWindow: Page;
  tempUserData: string;
  seedConfig: Record<string, string> | undefined;
  useRealPty: boolean;
};

export const test = base.extend<E2EFixtures>({
  tempUserData: async ({}, use) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-e2e-'));
    await use(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  },

  seedConfig: [undefined, { option: true }],

  useRealPty: [false, { option: true }],

  electronApp: async ({ tempUserData, seedConfig, useRealPty }, use) => {
    if (seedConfig) {
      const yaetDir = path.join(tempUserData, '.yaet');
      fs.mkdirSync(yaetDir, { recursive: true });
      for (const [file, content] of Object.entries(seedConfig)) {
        // Keys may be nested (`plugins/<id>/manifest.json`) so a spec can seed an
        // installed plugin without inventing a second install path.
        const target = path.join(yaetDir, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, 'utf-8');
      }
    }

    const entryPoint = useRealPty
      ? 'electronMain.e2e-pty.js'
      : 'electronMain.e2e.js';

    const electronApp = await electron.launch({
      args: [
        // test/e2e/ -> repo root is two levels up
        path.join(__dirname, '..', '..', 'back', 'src', 'host', 'electron', entryPoint),
      ],
      env: {
        ...process.env,
        NODE_ENV: 'e2e',
        YAET_HOME: tempUserData,
      },
    });
    await use(electronApp);
    await electronApp.close();
  },

  mainWindow: async ({ electronApp }, use) => {
    const window = await electronApp.firstWindow();
    await window.waitForLoadState('domcontentloaded');
    await use(window);
  },
});

export { expect } from '@playwright/test';
