# YAET E2E Test Plan (Playwright + Electron)

> The real app, an isolated `userData` dir, the shipped renderer bundle.
> Framework: `playwright.config.ts` + `test/e2e/fixtures.ts` · rules: [`README.md`](README.md)
> Protocol layer (real servers, no UI) lives in [`Integration-TestPlan.md`](Integration-TestPlan.md).

**Runs on every push / PR to `master`** (`.github/workflows/e2e.yml`) and by hand
(`workflow_dispatch`, any ref that carries the workflow file). Locally: `npm run test:e2e`.

Current scale — **175 cases in 21 spec files** (`npx playwright test --list`). Last full
run on `master-2027` (`03337a1`): **170 passed · 1 flaky · 2 skipped · 0 failed**.

---

## 1. What each spec covers

| File | Cases | Covers |
|---|---|---|
| `app.spec.ts` | 4 | App launches, preload `electronAPI` exposed, platform reported, a bare IPC invoke does not reject |
| `_1_application_startup.spec.ts` | 7 | Fresh install creates `.yaet`, saved settings load, `dist` bundle (not dev server), startup toast, no JS errors |
| `_2_master_key_secrets.spec.ts` | 19 | Master key set/verify/change, guarded UI, secrets CRUD (password-only + login+password), encrypted at rest |
| `_3_settings_menu.spec.ts` | 29 | Settings tabs: General / UI / Groups / Tags / Terminal / Remote Desktop / AI, add/edit/delete rows |
| `_3_incompatible_settings.spec.ts` | 4 | Newer `compatibleVersion` in saved settings → warn + defaults, app still boots |
| `_4_profiles.spec.ts` | 11 | Profile CRUD, categories, quick-connect dialog, tags/groups assignment |
| `_5_local_terminal.spec.ts` | 4 | Local terminal tab opens, shell type/per-executable from settings, command output |
| `_5_masterkey_reencrypt.spec.ts` | 1 | Master-key re-encryption of the config store |
| `_6_ui_ux.spec.ts` | 10 | Themes, sidebar, split view (vertical/horizontal), tab switching, layout persistence |
| `_7_proxy.spec.ts` | 4 | Proxy CRUD and assignment |
| `_8_cloud.spec.ts` | 4 | Setting-sync (git) UI without a real remote |
| `_9_security_review.spec.ts` | 9 | P0 regression guards: terminal `onData` not duplicated, file-list subscription cleanup, SPICE ghost path gone, **startup error surfaced via notification** (9.4), Express `/api` per-launch token |
| `_10_ai_chat.spec.ts` | 22 | AI chat panel, history, approval flow, tool progress, context attach |
| `_11_ai_settings.spec.ts` | 18 | AI settings fields (context lines, timeouts, loop tokens, optimisation) |
| `_12_command_palette_search.spec.ts` | 6 | Ctrl+K palette, terminal search over a **real PTY** |
| `_13_tunnels.spec.ts` | 12 | SSH tunnel CRUD (create/edit/delete) through the manager |
| `_14_known_hosts.spec.ts` | 3 | Known-hosts UI: list, import, remove |
| `_15_profile_form_refactor.spec.ts` | 3 | Profile form after the refactor (fields, validation) |
| `_16_plugin_terminal.spec.ts` | 1 | External plugin terminal tab and its error surface |
| `_17_remote_desktop.spec.ts` | 2 | VNC via x11vnc and RDP via xrdp — **needs containers, gated** (see §2) |
| `_18_ssh_tab.spec.ts` | 3 | SSH tab against real sshd: prompt renders, random marker round-trips, 4–8 KiB paste is byte-identical, vi edits a remote file — **needs container, gated** (see §2) |
| `_31_custom_command.spec.ts` | 1 | Custom command profile: the configured command really launches, with `$login`/`$password` substituted (verified by a marker file) |
| `_32_plugin_manager.spec.ts` | 5 | Plugin manager: disabled (red, no green check), enable toast with the real name, On demand stays after reload, Running on first use, idle reap back to On demand, example-plugin install succeeds |

## 2. Gating rule: anything that needs a real server

A case that needs a container **must** skip unless its flag is set, otherwise CI is
permanently red and the real failure next to it is invisible (this is exactly what
happened: `_17`'s two cases masked everything else for 22 consecutive runs).

```bash
# integration stack + the loopback ports the spec expects (15900 / 13389)
docker compose -f test/integration/docker-compose.yml \
               -f test/integration/docker-compose.e2e.yml up -d --build --wait vnc rdp
YAET_E2E_DESKTOP_CONTAINERS=1 npx playwright test test/e2e/_17_remote_desktop.spec.ts
docker compose -f test/integration/docker-compose.yml \
               -f test/integration/docker-compose.e2e.yml down -v
```

Without the flag the two cases report `skipped`, not `failed`. Verify the gate itself
when you touch it: no flag → `2 skipped`; flag on with no containers → `2 failed`.

The SSH tab spec (`_18`) follows the same rule with its own flag and container:

```bash
npm run test:e2e:ssh:up   # sshd published on 127.0.0.1:2222
YAET_E2E_SSH_CONTAINER=1 xvfb-run npx playwright test test/e2e/_18_ssh_tab.spec.ts
npm run test:e2e:ssh:down
```

It reads the container host key and pins it through `known-hosts.add`, so the
connection exercises the real fail-closed host-key path instead of trusting on
first use. Mutation check (DoD of #284): revert the pluginHost `createRoutes`
fix and both cases must go red (the tab renders but never shows output).

## 3. Known flaky cases (retry-covered, tracked, not ignored)

CI retries once (`retries: 1`). These pass on retry and must not be treated as green
work — they are timing bugs waiting for a deterministic wait:

| Case | Symptom |
|---|---|
| `_1_application_startup.spec.ts:34` `creates .yaet config directory` | flaky in 18 of 22 runs before the fix round |
| `_12_command_palette_search.spec.ts:7` `Ctrl+K opens the palette and Escape closes it` | same |
| `_10_ai_chat.spec.ts:68` `bottom toolbar AI button opens the chat panel` | same |
| `_12_command_palette_search.spec.ts:110` `search finds text echoed by the real shell` | real PTY echo timing |
| `_13_tunnels.spec.ts:144` `edit tunnel renames it` | last seen in the green run |

## 4. Open items (automatable, not written yet)

- [ ] Dev mode (`NODE_ENV=development`) — application menu visible. Needs the Angular dev server.
- [ ] Terminal settings `CUSTOM` exec path (excluded from `getLocalTermOptions()`, only settable via saved settings).
- [ ] Move a tab **between** panes (drag & drop). Switching tabs is covered; dragging across panes is not.
- [ ] Secrets quick-add → the new entry appears in the dropdown without reopening the panel (parent does not subscribe to `afterClosed()`).

## 5. Untested / blocked

| Area | Item | Reason |
|---|---|---|
| Startup | Dev-mode menu visibility | Needs `ng serve`; CI runs the built bundle |
| Settings | `CUSTOM` terminal exec path | Not offered by the UI, would test a path a user cannot reach |
| Profiles | ~~Every profile type beyond SSH~~ | Superseded by §6: Telnet/SCP/FTP/WinRM and the external plugins now have GUI e2e; SFTP list, Samba list and Serial are still `test.fixme` |
| Profiles | Edit → type change, group assignment | Low value, verbose UI steps |
| UI | Drag & drop across split panes | Drag automation is brittle in Playwright-Electron |
| Secrets | Dropdown refresh after quick-add | Product gap (`afterClosed()` not subscribed), not a test gap |
| Cloud | Real upload/download | Needs a reachable git remote + credentials |
| Remote desktop | RDP with NLA (CredSSP) | xrdp 0.9.21 offers TLS only; the container logs in over TLS with real PAM |
| SSH tab | Terminal against the containerised sshd (#284) | Queued — `_17` did the same for VNC/RDP first |

## 6. Profile types and external plugins (container-backed, gated)

Each spec skips cleanly when its gate is unset, so a bare checkout stays green.

| Spec | Gate | Covers |
|---|---|---|
| `_21_webdav_plugin.spec.ts` | wsgidav in `/home/invince/.venvs/agent` | external WebDAV plugin: profile form inside the plugin frame, real listing, failed listing on bad auth |
| `_22_s3_plugin.spec.ts` | moto+boto3 in the same venv | external S3 plugin: real bucket listing, missing-bucket failure |
| `_23_spice_plugin.spec.ts` | — (`test.fixme`) | blocked: the external-plugin session frame renders nothing at all (blank tab) |
| `_24_telnet_tab.spec.ts` | `YAET_E2E_TELNET_CONTAINER=1` | telnet login + shell, refused port shows an error |
| `_25_sftp_file_explorer.spec.ts` | `YAET_E2E_SSH_CONTAINER=1` | SFTP real listing + failed-listing path |
| `_26_scp_file_explorer.spec.ts` | `YAET_E2E_SSH_CONTAINER=1` | SCP listing, failed listing, navigate, single/multi download, folder+file create/rename/delete, in-app edit save, drag-drop upload, open-to-temp re-upload |
| `_27_ftp_file_explorer.spec.ts` | `YAET_E2E_FILE_CONTAINERS=1` | FTP listing and multi-file download as a zip (passive range published on loopback; override with `YAET_E2E_FTP_PASSIVE_MIN/MAX` if taken) |
| `_28_samba_file_explorer.spec.ts` | `YAET_E2E_FILE_CONTAINERS=1` | lists the seeded file over the containerized Samba (client is `@winlinux/smb2`: SMB 2/3 + NTLMv2) |
| `_29_serial_terminal.spec.ts` | `YAET_E2E_SERIAL=1` | **`fixme`**: pty master marker never reaches xterm |
| `_30_winrm_terminal.spec.ts` | — | negative only: no WinRM server on a Linux dev box; failure must be visible |

Servers come from `test/integration/docker-compose.yml` + the `.e2e.yml` overlay, which
publishes `sshd 2222`, `ftp 2021` + passive `30000-30010`, `samba 1445`, `telnetd 2323`.
**Recreate the containers after editing the overlay** (`up -d --force-recreate`): port
mappings are only applied at container creation.
