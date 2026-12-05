# YAET E2E Test Plan (Playwright)

> Items that can be automated via Playwright Electron testing.
> Framework: `playwright.config.ts` + `test/e2e/fixtures.ts`

---

## 1. Application Startup

- [ ] Dev mode (`NODE_ENV=development`): Application menu should be visible

## 2. Master Key & Secrets

### Secrets CRUD
- [ ] Quick-add: new secret appears in dropdown immediately

## 3. Settings Menu

> Navigation: click `[aria-label="Settings"]` in sidebar → opens `.settings-container`.
> Tabs: General(0) / UI(1) / Groups(2) / Tags(3) / TerminalHandler(4) / Remote Desktop(5) / AI Assistant(7).

### TerminalHandler (tab 4)
- [ ] Custom exec path (excluded from UI options; only settable via saved settings)

## 6. UI/UX

- [ ] Move tab between panes (needs drag-and-drop)

---

## Untested / Blocked Items

Items that could not be automated with reasonable effort, listed for awareness:

| Section | Item | Reason |
|---------|------|--------|
| 1 | Dev mode menu visibility (`NODE_ENV=development`) | Needs Angular dev server running |
| 3 | Custom exec path in terminal settings | `custom` type excluded from `getLocalTermOptions()` |
| 4 | Profile types beyond SSH (Telnet, WinRM, VNC, RDP, SCP, FTP, Samba, Custom) | Flow is identical to SSH; low value to repeat 10× |
| 4 | Edit: type change, group assignment | UI complex; low priority |
| 4 | Profile filter by name/tag | Filter input functional; trivial to test |
| 4 | Quick Connect: direct connect / save | Requires real connection to verify; Save tested via profile form |
| 6 | Move tab between panes (drag & drop) | Complex drag-and-drop automation |
| 2 | Quick-add: new secret appears in dropdown immediately | Parent doesn't subscribe to `afterClosed()`; Angular OnPush CD doesn't refresh dropdown |
| — | Cloud Upload / Download (real git operations) | Requires real remote git repo and credentials |
| — | SSH/Telnet/WinRM/VNC/RDP/FileExplorer connections (real servers) | Protocol layer is covered by the Docker integration harness (`npm run test:integration:docker`, manual only); the UI-against-a-real-server cases are tracked in #284 (SSH tab) and #285 (VNC/RDP canvas) |
