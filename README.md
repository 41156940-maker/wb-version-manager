# wb-version-manager

[![Pages](https://img.shields.io/badge/docs-GitHub%20Pages-2563eb)](https://41156940-maker.github.io/wb-version-manager/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18.17-339933)](package.json)

WorkBuddy desktop client **version manager** for Windows: scan every installed version, audit disk usage and auto-update state, back up whole version directories, prune old builds under an explicit policy, launch a specific build with an isolated profile, and toggle the client's update check with a byte-length-preserving patch that can be rolled back.

Zero npm dependencies. Node 18.17+.

中文说明见文末。

```
$ wbvm scan

安装根：F:\Program Files\WorkBuddy
   版本    目录    体积    文件数  安装时间           自动更新
 *  5.12.3  5.12.3  1.2 GB  7466    2026-12-03 01:57   自动更新开启

  共 1 个版本，占用 1.2 GB；活跃版本（launcher 默认取最新）：5.12.3
```

## Why

Electron clients keep each build in `versions/<x.y.z>/`. Old builds are never removed, and a single WorkBuddy install is around **1.2 GB / 7,466 files**. Meanwhile the update check lives inside a 183 MB `app.asar`, so anything that wants to inspect or change it must not load the whole file into memory, and must not re-pack the archive (that breaks `unpacked` metadata and integrity blocks).

`wbvm` handles both: chunked streaming scan over the asar, and a 20-byte in-place substitution.

## Install

```bash
git clone https://github.com/41156940-maker/wb-version-manager.git
cd wb-version-manager
node bin/wbvm.mjs scan          # no npm install needed
```

Optional global command:

```bash
npm link        # then: wbvm scan
```

## Commands

| Command | What it does |
| --- | --- |
| `wbvm scan` | List every installed version: version, dir, size, file count, install time, auto-update state |
| `wbvm info <ver>` | One version in detail: manifest, Chromium build, asar size and patch state |
| `wbvm launch <ver>` | Start that build directly; `--user-data-dir <dir>` isolates the profile |
| `wbvm backup <ver>` | Copy the whole version dir into the backup area with metadata |
| `wbvm backups` | List backups |
| `wbvm restore <name>` | Restore a backup into `versions/` (refuses to overwrite without `--force`) |
| `wbvm prune --keep N` | Drop older builds; dry-run by default, `--yes` to execute, `--protect <ver>` to pin |
| `wbvm patch <ver> \| --all` | Disable the update check with an equal-length byte patch; `--dry-run` previews |
| `wbvm unpatch [ver]` | Restore `app.asar` from the latest backup |
| `wbvm lock [ver]` | Pin a version: patch if needed, record asar fingerprint and expectations |
| `wbvm lock --verify` | Re-check the lock: patch still applied, no newer version directory |
| `wbvm lock --config` | Configuration-only lock: write `startupForceAutoUpdate=false` into the client's own config (no asar write) |
| `wbvm lock --config --revert` | Remove that config switch again |
| `wbvm unlock` | Drop the lock record (does not restore asar) |
| `wbvm guard` | Zero-privilege watchdog: verify lock + UAC barrier, append `guard.log`, exit 2 when broken |
| `wbvm guard-log [n]` | Show the last n lines of the guard log |
| `wbvm block-download` | Deny-write the update download dirs so the download itself fails (`--status`, `--revert`) |
| `wbvm serve` | Local read-only dashboard at `127.0.0.1:4732` |
| `wbvm doctor` | Environment, install root and patch-state self check |

Global flags: `--root <install root>`, `--json`.

## How the patch works

The client builds its update feed URL as:

```
/v2/update?platform=<client>-<arch>&version=<current>
```

`wbvm` replaces the path segment in place:

```
/v2/update?platform=   →   /v2/updatx?platform=
```

Both strings are 20 bytes, so every downstream byte offset, the asar header and the integrity structure stay valid — no repacking. Writes use `pwrite` at the recorded offsets on a `r+` handle, after copying the original to `app.asar.bak-noautoupdate-<timestamp>`; any write error triggers an automatic full restore from that backup.

Because `wbvm` locates the string by scanning, it also reports the current state per version (`original` / `patched` / `unknown`), which is how you tell whether an official upgrade silently re-enabled updates.

## Locking a version

`wbvm lock` answers a different question than `patch`. `patch` changes bytes once; `lock` records **what the machine is supposed to look like** and lets you prove later that it still does:

```json
{
  "version": "5.12.3",
  "path": "F:\\Program Files\\WorkBuddy\\versions\\5.12.3",
  "asar": { "size": 183682347, "sha256": "8c2d0f60…", "state": "patched", "patched": true },
  "expected": { "mustStayPatched": true, "forbidNewerVersions": true }
}
```

`wbvm lock --verify` re-runs four checks — version directory present, patch still applied, asar fingerprint, and no newer version directory appeared — and prints a concrete fix for every failure. Exit code is `1` when the lock is broken, so it can be wired into a scheduled task or a startup script.

Worth knowing: a later `wbvm unpatch` (or a vendor reinstall) silently breaks the lock. That is exactly the case `--verify` exists for; it is not a background daemon and will not fight the client while it runs.

## Configuration-only lock (no file injection)

`wbvm lock --config` writes a single key into the client's own user-level config, `%USERPROFILE%\.workbuddy\app\app-config.json`:

```json
{ "startupForceAutoUpdate": false }
```

Why that works: `resolveStartupForceAutoPreference()` in `main/main-bootstrap.js` resolves this in strict precedence — **userSetting > remoteFeature > cachedSystemDefault > productBase**. With the user key present, the startup path logs `Startup force auto-update: enabled=false source=user-setting` and stops force-installing.

What it deliberately does not do:

- no byte written into `app.asar` (so integrity, file length and code signatures stay untouched);
- no ACL / ownership change on `versions\` (so `VersionsGC` keeps working);
- no service or scheduled task disabled.

What still happens, and why it is fine: this build schedules `checkForUpdates()` unconditionally (initial at +30 s, then hourly), so `status=204` lines keep showing up in `update/update-*.log`. Those are checks, not installs. Installing a new build writes into `Program Files`, the client probes `versions-writable` and, when it is not writable, goes through `needsElevation` → elevated staging, i.e. a UAC prompt you can decline.

`wbvm lock --verify` reports the config switch separately from the asar patch, and in config mode it judges the *log line* (`enabled=true|false source=…`) instead of expecting a 404.

## Blocking the download, not just the install

The UAC barrier stops the *install*, but the *download* is unrestricted: the update service writes the installer into `%TEMP%\<workbuddy-update-arch-appname>` (measured path: `%APPDATA%\WorkDaddy\client-tmp\workbuddy-cn\workbuddy-update-x64-workbuddy`), which is user-writable. Left alone, every new release costs a few hundred MB of traffic and ends in a UAC prompt.

`wbvm block-download` adds a deny ACE for the current user on those directories:

```
icacls "<dir>" /deny "<user>:(OI)(CI)(WD,AD)"
```

The rights letters matter. Use `WD,AD` (`FILE_WRITE_DATA` = create file, `FILE_APPEND_DATA` = create subdirectory) and **not** the shorthand `W`: `W` expands to `FILE_GENERIC_WRITE`, which also carries `READ_CONTROL` and `SYNCHRONIZE`, and denying those makes even `ls` on the directory fail with `Permission denied` — measured on the reference machine. `D` is deliberately left out so the client can still delete stale installers.

With `WD,AD` verified behaviour: enumerate ✔, read the existing installer ✔, create file ✘, create subdirectory ✘. The update then fails at the download step with `DOWNLOAD_ERROR`, the state machine goes to `error`, and no prompt appears. Verified on the reference machine: write denied, `mkdir` denied, client keeps running.

Scope is deliberately narrow: only the `workbuddy-update-*` children, never the parent `client-tmp`, because the client creates its own runtime temp files there.

```bash
wbvm block-download            # apply
wbvm block-download --status   # show per-dir deny ACE and live write probe
wbvm block-download --revert   # remove the deny ACE
```

`wbvm guard` reports this layer too, and returns exit code `2` if any of those directories becomes writable again.

## The real barrier: UAC, not a patch

Measured on the reference machine (WorkBuddy 5.12.3, Windows 10, Program Files install):

| Layer | Evidence | Consequence |
|---|---|---|
| Target dir | `versions\` and `versions\5.12.3\resources\` are `NOT_WRITABLE` for a normal user | A new build cannot land |
| Vendor code | update service logs `Install dir NOT writable, will elevate installer via ShellExecuteEx` → `needsElevation=true reason=not-writable` | It must ask for elevation |
| Elevation | `ShellExecuteEx` + `ConsentPromptBehaviorAdmin=5` + `PromptOnSecureDesktop=1` | A UAC prompt appears, and **no program can click it** |
| Fallback path | update service only ever builds `join(installRoot, "versions", …)` — no `%LOCALAPPDATA%` fallback anywhere in the file | No side door |
| Background channel | no WorkBuddy update service, no scheduled task; `WbXdeskSvc` is remote-control only | No silent installer |
| Client itself | started from `HKCU\…\Run` → `WorkBuddy.exe`, **no** `RUNASADMIN` layer | The client is not elevated |

So "never auto-upgrade" does not need a byte written anywhere: it needs the user to not approve an elevation prompt. Everything else in this repo is about **proving** that and catching it if it is ever violated.

## Zero-privilege guard

`wbvm guard` runs without administrator rights and checks, every time:

1. the locked version directory still exists;
2. asar fingerprint still matches the lock;
3. no version directory newer than the locked one appeared (**the real tell of an upgrade**);
4. the physical barrier itself — it *writes a probe file* into `versions\` rather than calling `access(W_OK)`, because on Windows `access()` only consults the ACL and ignores the mandatory integrity level, which makes Program Files look writable when it is not;
5. what the client's own update log says (`204`/`404`, `force=true|false source=…`).

Each run appends one line per finding to `%LOCALAPPDATA%\wb-version-manager\guard.log` (rotated at 2 MB). Exit code is `2` when the lock is broken or the barrier stops holding — usable directly as a scheduled-task condition.

Register it per-user, no elevation needed (`AtLogOn` triggers require admin, `-Once` + repetition does not):

```powershell
$action = New-ScheduledTaskAction -Execute '<path-to-node.exe>' `
  -Argument '"<repo>\bin\wbvm.mjs" guard --quiet' -WorkingDirectory '<repo>'
$trg = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) `
  -RepetitionInterval (New-TimeSpan -Minutes 60) -RepetitionDuration (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName 'WBVM-Guard' -Action $action -Trigger $trg -Force
```

## Design notes

- **Streaming, not slurping.** `findOccurrences()` reads the asar in 4 MB chunks with a `needle.length - 1` overlap, so hits that straddle a chunk boundary are still found. Peak memory stays at one chunk regardless of file size.
- **Deletion is two-phase.** `prune` renames a version dir to `.wbvm-trash-<stamp>` before removing it, so a locked file aborts the operation without leaving a half-deleted build.
- **Read-only by default.** `prune` without `--yes` only prints the plan. The dashboard binds to `127.0.0.1` only and exposes just report / backup / launch.
- **Nothing outside the install dir.** Session data, tokens and settings under `%APPDATA%\WorkBuddy` are never read.

## Layout

```
bin/wbvm.mjs        CLI entry (arg parsing, table output, dispatch)
src/scanner.mjs     install-root discovery, manifest parsing, per-version inspection
src/patcher.mjs     streaming search, byte patch, backup/restore of app.asar
src/backup.mjs      full-dir backup, listing, restore, policy prune
src/launcher.mjs    spawn a specific build with an optional isolated profile
src/server.mjs      zero-dependency HTTP server + JSON API for the dashboard
web/index.html      local dashboard (light/dark aware)
docs/index.html     GitHub Pages landing page
tests/run.mjs       node:test-free assertion suite (15 checks, temp fixtures)
```

## Tests

```bash
node tests/run.mjs
```

The suite builds a fake install root in the system temp dir (two versions, a synthetic asar with two needle hits), then verifies scanning, streaming offsets, patch idempotence, byte-length invariance, restore, backup metadata, overwrite protection and prune dry-run semantics. It never touches a real WorkBuddy installation.

## Caveats

- Windows-oriented: path discovery and launching assume the Windows layout. Read-only commands work elsewhere.
- Modifying the client binary affects its official update flow. Use it on machines you own, keep the backups, and respect the software license.

## 中文速览

- **用途**：清点本机 WorkBuddy 的所有版本，看体积 / 文件数 / 安装时间 / 自动更新状态；备份、恢复、按策略清理；隔离 profile 启动指定版本。
- **零依赖**：只要 Node 18.17+，`node bin/wbvm.mjs scan` 直接跑，无需 `npm install`。
- **补丁**：`wbvm patch --all` 把 `/v2/update?platform=` 等长改成 `/v2/updatx?platform=`，只覆盖 20 字节、不重打包 asar、先备份后写入、失败自动回滚；`wbvm unpatch` 一键还原。
- **安全**：删除默认预演，必须 `--yes`；面板只绑 `127.0.0.1`；不读账号与会话数据。
- **实测**：本机 5.12.3 版本目录 1.2 GB / 7,466 文件，183 MB 的 `app.asar` 扫描约 2.5 秒完成（含体积统计）。

MIT © 2026 41156940-maker
