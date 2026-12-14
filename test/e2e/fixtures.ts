import { test as base, _electron as electron, ElectronApplication, Page } from '@playwright/test';
import path from 'path';
import os from 'os';
import fs from 'fs';
import net from 'net';

/**
 * The app binds 127.0.0.1:13012 by default. A copy of YAET that is already
 * running (the developer's own window) owns that port, and a spec-run app that
 * cannot bind silently talks to it — every request then fails with 403 because
 * the token is per-launch. Pick a free port per launch instead.
 */
async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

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

    const apiPort = await freePort();
    // Specs that talk to the local API directly read this (see _9_security_review).
    process.env.YAET_E2E_API_PORT = String(apiPort);

    // `spawn ETXTBSY` on a fresh checkout: several workers launch the same
    // electron binary at once while the first one is still being written, and
    // the kernel refuses to exec a file open for writing. It is a launch race,
    // not a test failure — retrying the launch is the whole fix (CI otherwise
    // reports these as "flaky" and burns a retry each).
    const launch = () => electron.launch({
      args: [
        // test/e2e/ -> repo root is two levels up
        path.join(__dirname, '..', '..', 'back', 'src', 'host', 'electron', entryPoint),
      ],
      env: {
        ...process.env,
        NODE_ENV: 'e2e',
        YAET_HOME: tempUserData,
        YAET_API_PORT: String(apiPort),
      },
    });

    let electronApp;
    for (let attempt = 1; ; attempt++) {
      try {
        electronApp = await launch();
        break;
      } catch (err: any) {
        const transient = /ETXTBSY/.test(String(err && err.message));
        if (!transient || attempt >= 5) throw err;
        await new Promise((r) => setTimeout(r, 250 * attempt));
      }
    }
    await use(electronApp);
    // A real PTY (or a renderer that never unloads) can keep the Electron main
    // process alive until Playwright's test timeout expires, which turns a
    // passing spec into a flaky one. Close politely, then kill the process so
    // teardown is bounded.
    const closed = await Promise.race([
      electronApp.close().then(() => true, () => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 15000)),
    ]);
    if (!closed) {
      try { electronApp.process().kill('SIGKILL'); } catch { /* already gone */ }
    }
  },

  mainWindow: async ({ electronApp }, use) => {
    const window = await electronApp.firstWindow();
    await window.waitForLoadState('domcontentloaded');
    await use(window);
  },
});

export { expect } from '@playwright/test';
