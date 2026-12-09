import {Page} from '@playwright/test';

export interface CapturedDownload {
  name: string;
  bytes: number[];
}

/**
 * The file explorers save downloads with an `<a download>` + blob URL, and
 * Electron's app-level download handling swallows the Playwright `download`
 * event. Capture the blob instead: stop the anchor from navigating and keep the
 * object URL alive so the test can read the exact bytes the UI produced.
 */
export async function captureDownloads(mainWindow: Page): Promise<void> {
  await mainWindow.evaluate(() => {
    const w = window as any;
    w.__yaetDownloads = [];
    w.__yaetBlobs = [];
    w.__yaetRestoreDownloads = () => {};
    const originalRevoke = URL.revokeObjectURL.bind(URL);
    const originalCreate = URL.createObjectURL.bind(URL);
    const originalClick = HTMLAnchorElement.prototype.click;
    URL.revokeObjectURL = () => {};
    URL.createObjectURL = (blob: Blob) => {
      w.__yaetBlobs.push(blob);
      return originalCreate(blob);
    };
    HTMLAnchorElement.prototype.click = function () {
      w.__yaetDownloads.push({href: this.href, name: this.download});
    };
    w.__yaetRestoreDownloads = () => {
      HTMLAnchorElement.prototype.click = originalClick;
      URL.revokeObjectURL = originalRevoke;
      URL.createObjectURL = originalCreate;
    };
  });
}

export async function restoreDownloads(mainWindow: Page): Promise<void> {
  await mainWindow.evaluate(() => (window as any).__yaetRestoreDownloads?.());
}

export async function capturedDownload(mainWindow: Page, index: number): Promise<CapturedDownload | null> {
  return mainWindow.evaluate(async (i) => {
    const entry = (window as any).__yaetDownloads?.[i];
    const blob = (window as any).__yaetBlobs?.[i];
    if (!entry || !blob) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return {name: entry.name, bytes: Array.from(bytes)};
  }, index);
}
