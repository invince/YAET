# YAET Manual Test Plan

> Items that require real remote servers, external infrastructure, human verification, or OS-level interaction.

---

## 1. Build & Package

- [ ] `npm run ng:serve` + `npm run electron:dev` works for local development
- [ ] `npm run start` works (concurrently runs both)
- [ ] `npm run build` produces a working installer
- [ ] `npm test` — all unit tests pass
- [ ] Release workflow creates GitHub release with artifacts

## 2. Auto Update

- [ ] **Settings > Check for Updates** button triggers update check
- [ ] When `autoUpdate` is enabled, app checks for updates at startup (production only)
- [ ] When `autoUpdate` is disabled, no automatic update check
- [ ] When an update is found, dialog prompts user to download
- [ ] After download completes, dialog prompts user to restart and install
- [ ] Proxy settings are respected during update check
- [ ] Dev mode does NOT trigger auto update

## 3. TerminalHandler — Remote Connections

### SSH
- [x] Connection succeeds *(automated: test/e2e/_18_ssh_tab.spec.ts)*
- [ ] Color scheme applied correctly
- [x] Commands execute *(automated: test/e2e/_18_ssh_tab.spec.ts)*
- [x] `vi` / `nano` editors work *(automated: test/e2e/_18_ssh_tab.spec.ts, vi)*
- [ ] Scrollbar works
- [ ] Clipboard: `Ctrl+Shift+C` copies selection, `Ctrl+V` / right-click pastes
- [x] Init path (`cd` on connect) works *(automated: test/integration/ssh/)*
- [x] Init command runs on connect *(automated: test/integration/ssh/)*
- [x] Resize propagates correctly to remote terminal *(automated: test/integration/ssh/)*
- [ ] Reconnect: after network interruption, reconnect button appears and works
- [ ] URL handling:
  - [ ] Click → copied to clipboard
  - [ ] Ctrl+Click → opened in external browser
- <img width="2819" height="1245" alt="image" src="https://github.com/user-attachments/assets/6636bca5-ded2-4659-81f2-115f8de9cc84" />

### Telnet
- [x] Configure telnet connection *(automated: test/e2e/_24_telnet_tab.spec.ts)*
- [x] Send commands *(automated: test/e2e/_24_telnet_tab.spec.ts)*
- <img width="1981" height="1073" alt="image" src="https://github.com/user-attachments/assets/c619d238-37b0-4f9e-b94c-560dc3bf0247" />

### WinRM (PowerShell Remoting)
- [ ] Configure WinRM connection
- [ ] PowerShell commands execute remotely
- <img width="2065" height="982" alt="image" src="https://github.com/user-attachments/assets/f2ddf406-f090-4b9f-81d5-069e25bcea33" />


## 4. Remote Desktop

### RDP
- [ ] Opens Microsoft Remote Desktop (mstsc) with configured host

### VNC
- [ ] Connection succeeds
- [ ] Copy/paste text works bidirectionally
- [ ] Resize works
- <img width="3201" height="1778" alt="image" src="https://github.com/user-attachments/assets/7990bfe9-48d3-4eed-bce7-8eaf3839b4df" />

## 5. File Explorer

### SCP/SFTP
- [x] Connect
- [x] List directory *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Navigate (cd) *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Download single file *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Download multiple files *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Upload file *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Drag & drop file to upload *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Copy/paste file *(automated: test/integration/files/)*
- [x] Cut/paste file *(automated: test/integration/files/)*
- [x] Copy/paste folder *(automated: test/integration/files/)*
- [x] Cut/paste folder *(automated: test/integration/files/)*
- [x] Create folder *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Create file *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Rename folder *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Rename file *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Delete file *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Delete folder (empty) *(automated: test/integration/files/)*
- [x] Delete folder containing files *(automated: test/integration/files/)*
- [ ] Double-click open file → downloaded to temp → opened in native app *(partially automated: temp download + watcher; the native launch itself is fire-and-forget)*
  - [x] Saving the file triggers re-upload to server *(automated: test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Copy current path *(automated: test/e2e/_25_sftp_file_explorer.spec.ts, test/e2e/_26_scp_file_explorer.spec.ts)*
- [x] Proxy support *(automated: test/integration/files/)*
<img width="3317" height="1345" alt="image" src="https://github.com/user-attachments/assets/c2f160e3-04d3-4fb7-845b-1750add53d14" />

### FTP
- [x] Connect *(automated: test/integration/files/)*
- [x] List directory *(automated: test/integration/files/)*
- [x] Navigate (cd) *(automated: test/integration/files/)*
- [x] Download single file *(automated: test/integration/files/)*
- [x] Download multiple files *(automated: test/e2e/_27_ftp_file_explorer.spec.ts)*
- [x] Upload file *(automated: test/integration/files/)*
- [ ] Drag & drop upload
- [x] Create folder *(automated: test/integration/files/)*
- [x] Rename folder/file *(automated: test/integration/files/)*
- [x] Delete file/folder *(automated: test/integration/files/)*
- [ ] Double-click open → edit → auto-upload
- [ ] Init path
- [ ] FTPS (secure) — *not yet implemented*
<img width="3377" height="1277" alt="image" src="https://github.com/user-attachments/assets/de93b9b3-d9a8-467d-a69e-15edbe6e994d" />

### SMB/Samba
- [x] Connect *(automated: integration `test/integration/files/fileExplorer.integration.spec.js` real Samba container; E2E+docker `test/e2e/_28_samba_file_explorer.spec.ts`, `YAET_E2E_FILE_CONTAINERS=1`)*
- [x] List directory *(automated: integration `test/integration/files/`; E2E+docker `_28_samba_file_explorer.spec.ts` lists seeded file via UI)*
- [x] Navigate (cd) *(automated: test/integration/files/ — path-based ops on real share)*
- [x] Download single file (read) *(automated: test/integration/files/)*
- [x] Download multiple files (UI batch) *(automated: E2E+docker `test/e2e/_28_samba_file_explorer.spec.ts` — multi-select + zip download, real Samba rw share)*
- [x] Upload (write) *(automated: test/integration/files/)*
- [x] Drag & drop upload *(automated: E2E+docker `test/e2e/_28_samba_file_explorer.spec.ts` — DataTransfer drop, server file verified)*
- [x] Copy/paste, cut/paste files and folders *(automated: test/integration/files/; includes recursive dir copy/move)*
- [x] Create folder *(automated: test/integration/files/)*
- [x] Rename folder/file *(automated: test/integration/files/)*
- [x] Delete file/folder (empty and with contents) *(automated: test/integration/files/)*
- [x] Double-click open → edit → auto-upload *(automated: E2E+docker `test/e2e/_28_samba_file_explorer.spec.ts` — temp download + local save triggers watcher re-upload; native OS app launch itself is not asserted)*
<img width="3297" height="1472" alt="image" src="https://github.com/user-attachments/assets/62ca7028-89d6-4cb8-933a-f91d80b1d552" />

## 6. Custom Commands

- [x] Custom command configured in profile *(automated: test/e2e/_31_custom_command.spec.ts)*
- [x] Custom command executes (e.g., launching RealVNC) *(automated: test/integration/ops/customCommand.integration.spec.js)*

## 7. Setting Sync

- [ ] Sync settings form validation — manual/Angular component test only (form validator in `front/src/app/components/menu/cloud/cloud.component.ts`); not integration-testable.
- [x] Authentication via login/password — automated: `npm run test:integration:cloud` (`test/integration/cloud/cloudSync.integration.spec.js`, real `git-http-backend` Basic auth; wrong password rejected and masked). `npm run test:integration:docker` includes it.
- [ ] Authentication via secret — not end-to-end: UI exposes `secretId`, but backend `CloudService`/IPC only reads `login/password` (no secret resolution); needs implementation before integration test.
- [x] Upload profiles/secrets/settings to remote git repo — automated: `npm run test:integration:cloud` (encrypted files pushed; remote commit/file list/content verified; secrets remain ciphertext).
- [x] Download profiles/secrets/settings from remote git repo — automated: `npm run test:integration:cloud` (clean `YAET_HOME` restore, byte-identical, decrypts to fixture).
- [ ] Backup checked items to a zip file — manual/E2E only (uses Electron save dialog in `back/src/adapter/ipc/settingBackup.js`); no headless integration test.

## 8. AI Chat

- [ ] AI settings configured (API URL, token, model)
- [ ] Send message and receive AI response
- [ ] Markdown rendering works (code blocks, lists, etc.)
- [ ] Context mode: includes current terminal output in prompt
- [ ] Agent mode: AI response sent directly to terminal
- [ ] Messages are scrollable
- [ ] Loading state shown during API call
- [ ] Ai Tools: using ssh
- <img width="1261" height="754" alt="image" src="https://github.com/user-attachments/assets/ec6c181e-274c-424b-a563-c14289668fc8" />
- [ ] Ai Tools: using winrm
- <img width="2065" height="1112" alt="image" src="https://github.com/user-attachments/assets/1eb8d91e-0512-4878-a900-6569baf9a3f0" />
- [ ] Ai Tools: using telnet
- <img width="1445" height="1058" alt="image" src="https://github.com/user-attachments/assets/b1518253-3bd7-462a-970b-2fa5db1a82d6" />
- [ ] Ai Tools: using scp
<img width="1345" height="1066" alt="image" src="https://github.com/user-attachments/assets/3c5ae059-6cf6-4974-ad85-0bed80be3b8c" />
- [ ] Ai Tools: using FTP
<img width="1548" height="687" alt="image" src="https://github.com/user-attachments/assets/0c63c798-258f-425b-a802-9d40f03c450a" />
- [ ] Ai Tools: using smb
<img width="1358" height="1183" alt="image" src="https://github.com/user-attachments/assets/4cb66605-916f-4229-bdea-4a9583d454cf" />

## 9. Security & Error Handling

- [x] CSP blocks inline scripts — automated static check (`front/src/index.html` CSP has no `unsafe-inline`/`unsafe-eval` in `script-src`; plugin shell CSP `script-src 'self'` in `back/src/adapter/protocol/pluginProtocol.js`); manual: confirm DevTools console blocks inline script in running app.
- [x] XSS: AI chat output does NOT execute HTML/scripts — automated static check (`front/src/app/components/ai-chat/ai-chat.component.ts` sanitizes with DOMPurify + URI allowlist); manual: paste `<img onerror=...>`/`<script>` in AI chat and confirm no execution.
- [x] IPC channels are whitelisted (unexpected channels are rejected) — automated: `node --test back/src/adapter/ipc/pluginRpc.spec.js` (undeclared/forbidden/unknown channels denied; handlers not invoked).
- [x] Corrupted JSON data does not crash the app — automated: `node --test back/src/runtime/services/configService.spec.js back/src/runtime/services/configService.atomic.spec.js` (corrupt manifest treated empty; corrupt config recovered from `.bak`); `proxyService.spec.js` covers proxy error handling. No dedicated corrupt-JSON spec for profile/secret services.
- [x] Express API requires valid token (403 on missing/invalid token) — automated: `initBackend()` check (`back/src/adapter/ipc/backend.js`) returns 403 for missing/bad `x-api-token`, 200 for valid token on `/api/health`.
- [ ] Proxy credentials are scoped to auto-updater lifecycle only — code audit only (`back/src/adapter/ipc/autoUpdater.js` applies proxy env on check/download and restores on decline/downloaded/error); no automated behavior test.
- [x] Command injection: shell commands use `spawn` with argument arrays — automated: `node --test back/src/runtime/exec/execShared.spec.js`; static check confirms `child_process.spawn` usage in `back/src/runtime/exec/execShared.js` (no `execSync`).
