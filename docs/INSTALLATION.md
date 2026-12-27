# Installation and Runtime Guide

Choose [Windows](#native-windows-powershell-v080) or [macOS, Linux and WSL 2](#unix-and-wsl-2). Already installed? [Back up your library](BACKUP_AND_RESTORE.md#upgrading-to-migration-013) before you update.

## Update from the app

From [v0.13.0](releases/v0.13.0.md) onward, open the installed app **on the host** at its local address, for example `http://localhost:8000`. Go to **Config → Data & updates → Update and restart**. Save any edits in other tabs first. LAN browsers can see the version. Only a direct local browser can start installation.

- If jobs are running, choose **Update when finished** and leave the panel open. Closing the panel cancels the wait. A submitted paid request must finish.
- The app checks the release, briefly goes offline, makes and verifies a library backup, then restarts. The tab reconnects automatically. Finish unsaved edits before reloading.
- If the new app fails its startup check, the updater attempts to restore the previous app and its library together. If reconnection fails, [check the update record](TROUBLESHOOTING.md#interrupted-in-app-update) before retrying.

**Coming from v0.12.0?** [Keep a pre-upgrade copy](BACKUP_AND_RESTORE.md#upgrading-to-migration-013). Choose by the computer running the app.

| Host | First upgrade |
| --- | --- |
| macOS, Linux or WSL | Use the existing update button. If prompted to restart, stop the running app and run `image-prompt-library start` from the same installation. Refresh the tab and check the version in Config. |
| Native Windows with the command on PATH and an ASCII-only installation path | Run the PowerShell command shown in Config on the host, then run `image-prompt-library start`. The v0.12.0 updater leaves this first upgrade stopped so it cannot launch an older app against a newer database. |
| Native Windows with a non-ASCII path, a [stale record](#windows-reports-a-stale-record-while-the-app-is-open) or a command kept off PATH | Use the [updated installer](#keep-a-windows-installation-off-path) with the original installation folder and `-SkipPath`. |

On WSL 2, the Windows browser may take a moment to reach the restarted app. If the first refresh says “Connection refused”, wait a few seconds and reload the same tab. Check the version before running the update again.

The updated Windows installer checks the running app's version and library before stopping it. If the library differs, compare the path in **Config** with `IMAGE_PROMPT_LIBRARY_PATH` in the installation's `.env` file. A setting in the shell that started the app can override that file. Confirm which library to keep before retrying.

The installer restarts a running host automatically. If the first launch fails after migration 013, it checks that the new process has exited and no new write receipts exist before reversing the migration. It verifies both version pointers before restarting the previous app. If it cannot verify recovery, leave the app stopped and [check the update record](TROUBLESHOOTING.md#interrupted-in-app-update).

After this upgrade, start the app through the installed launcher to use **Update and restart** for later compatible releases. A phone connected over LAN or VPN can check the version. Start updates on the host itself. Source checkouts stay manual.

### When a layout heading blocks an upgrade

If an older version reports `legacy credential-like data in generation_jobs.metadata` while creating a backup, starting up or updating, a saved poster heading may have triggered the check. **Keep your generation history.** This message can also indicate a real credential. Never post your database or prompt text in an issue.

The v0.13.0 in-app updater checks the backup before it can switch versions. If that check fails, or if v0.11.4 or v0.12.0 cannot create a pre-upgrade archive because of this error, follow these steps on the host.

1. On the host, stop the app and any automatic restarts. For a managed macOS service, use `image-prompt-library service stop`. If you set a custom service label, append `--label <your-label>` to each service command. Confirm the app has stopped before copying files.
2. Make a private copy of the **whole library** outside the installation and library folders. Include `db.sqlite`, any SQLite sidecar files and `import-staging`. Keep your earlier backups too.
3. With v0.13.1 available, run `image-prompt-library update --version v0.13.1` from the same installation. On older Windows installations with a non-ASCII path or stale record, use the [updated installer](#keep-a-windows-installation-off-path) with the original installation folder. Append `-Version v0.13.1` to the PowerShell installer command for this fix.
4. Start the app the same way as before. For a managed macOS service, use `image-prompt-library service start`. Check the version and library path and open a saved picture.
5. Stop the app again to [create and verify a fresh backup](BACKUP_AND_RESTORE.md#supported-commands), then restart it.

The fix recognizes title and subtitle fields in specific poster layouts, including bilingual titles and lists of subtitles. Other layouts can still trigger the check. If it stops again, keep the original library and the copy. Review the flagged field privately before retrying. Do not disable backup verification.

## Native Windows PowerShell (v0.8.0+)

Native Windows support begins with v0.8.0.

### Prerequisites

- Windows 10 or 11
- Windows PowerShell 5.1 or newer
- Python 3.10+ available through `py -3` or `python`

The installer does not install Python. If Python is missing or too old, install a current version from <https://www.python.org/downloads/windows/> and run the installer again. No administrator access, Git, Node.js, WSL, or machine-wide PATH changes are required.

### Install

For a new installation, open PowerShell and run the command below. To leave your user PATH unchanged, [follow the separate steps](#keep-a-windows-installation-off-path) instead.

```powershell
irm https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.ps1 | iex
```

The installer downloads a release only when its manifest advertises the `windows-powershell-v1` capability, verifies the release checksum before extraction, creates a version-local Python runtime, starts the app in the background, and opens the browser.

Without `-Version`, the installer selects the newest compatible stable release, currently `v0.13.1`, and skips drafts and prereleases. Use `-Version` only when you want to pin a specific release.

The public bare command resolves to `%LOCALAPPDATA%\ImagePromptLibrary\bin\image-prompt-library.cmd`. The CMD shim launches its differently named internal PowerShell delegate with `-NoProfile -ExecutionPolicy Bypass -File`, so normal commands continue to work when the caller's Windows PowerShell execution policy is `Restricted`.

To review the installer before running it, download it in PowerShell and open it in a text editor.

```powershell
$installer = Join-Path $env:TEMP "image-prompt-library-install.ps1"
Invoke-WebRequest https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.ps1 -OutFile $installer
notepad $installer
```

After reviewing the file, run the command below for a standard installation. To select a particular release, append `-Version v0.13.1`.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer
```

### Keep a Windows installation off PATH

Download and review the script in [Install](#install). Skip the standard installation command. Use the same PowerShell window and set `$prefix` to the installation folder. Your pictures live in a separate folder. The example uses the default app folder.

```powershell
$prefix = Join-Path $env:LOCALAPPDATA "ImagePromptLibrary"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -Prefix $prefix -SkipPath
```

Check which app and library opened. Use this full command path whenever a bare command would select a different installation.

```powershell
$ipl = Join-Path $prefix "bin\image-prompt-library.cmd"
& $ipl status
& $ipl doctor
```

`-SkipPath` leaves existing entries untouched. The v0.12.0 updater can register an installation even if you originally skipped PATH. Use the downloaded installer with `-SkipPath` for the first upgrade from that version. After [upgrading from v0.12.0](releases/unreleased.md), `& $ipl update` preserves the registration. Downloading the script alone does not upgrade the controller.

For local development, the installer accepts release files from local directories, `file:` URLs and loopback HTTP servers. Remote sources require HTTPS.

### Windows reports a stale record while the app is open

On v0.12.0, Windows PowerShell can misread an installation path containing characters such as `圖庫` or `é`. The browser can still reach the app while `status` reports `stale runtime record`. Never delete `server.json` or stop a process based only on its PID.

Before [upgrading from v0.12.0](releases/unreleased.md), finish active jobs and [verify a pre-upgrade backup](BACKUP_AND_RESTORE.md#upgrading-to-migration-013). If `stop` fails and you need a backup, restart Windows after saving your work and make the backup before starting the app again.

Use the [downloaded installer](#keep-a-windows-installation-off-path) with the **same installation folder** and `-SkipPath` for this upgrade. The old `update` command still uses the old installer. The updated installer checks the running process before switching versions and reuses its host and port. If you later launch v0.12.0 again, its original path issue can return.

### Layout and private data

Replaceable app code, shims, logs, and runtime metadata live under:

```text
%LOCALAPPDATA%\ImagePromptLibrary
```

Your private library defaults to:

```text
%USERPROFILE%\ImagePromptLibrary
```

The private library is separate from versioned app code, so updates and rollbacks do not replace its SQLite database or images.

### Lifecycle, diagnostics, and logs

```powershell
image-prompt-library status
image-prompt-library doctor
image-prompt-library stop
image-prompt-library start
```

`start` runs in the background and opens the browser. `status` reports the selected version, library, URL, app state, item count, and generation state. `doctor` checks the version pointer, runtime, user PATH, logs, database, and provider state.

The current logs are `%LOCALAPPDATA%\ImagePromptLibrary\logs\app.out.log` and `app.err.log`. The previous startup logs are `app.previous.out.log` and `app.previous.err.log` in the same directory.

### Update, rollback, sample data, and uninstall

**Before uninstalling**, [save and verify your backup outside the app folder](BACKUP_AND_RESTORE.md#supported-commands). The v0.12.0 default backup folder is inside the installation. Even a normal uninstall can remove it.

1. Use the account that started the app. Check the version and library with `image-prompt-library status`. Clear any shell overrides that point elsewhere.
2. Wait for jobs and saves to finish. [Back up your library and any pending imports](BACKUP_AND_RESTORE.md#upgrading-to-migration-013). Keep that copy until you no longer need the older version.
3. Run `image-prompt-library update` or [use the installer with `-SkipPath`](#keep-a-windows-installation-off-path). Recheck the library path and open an existing picture.

| Task | Windows command |
| --- | --- |
| Install a particular version | `image-prompt-library update --version v0.13.1` |
| Select the previous app version | `image-prompt-library rollback` |
| Add the starter pack | `image-prompt-library sample-data en` |
| Add the second pack | `image-prompt-library sample-data zh_hant awesome-gpt-image-2` |
| Remove the app and keep your library | `image-prompt-library uninstall` |

**Rolling back the app leaves the database at its newer version.** To return to an older database, [restore the earlier backup](BACKUP_AND_RESTORE.md#upgrading-to-migration-013) with the matching app.

**Existing library.** Omit `-LibraryPath` when rerunning the installer. It reuses the location in the installation’s `.env`. A relative path or a conflicting argument cancels the update while the running app stays open. To move a library, stop the app, back it up, move the entire folder and set `IMAGE_PROMPT_LIBRARY_PATH` to its full path in `.env`. Check `status` before updating.

**Interrupted update.** For an update from Config, [check the in-app recovery record](TROUBLESHOOTING.md#interrupted-in-app-update) first. For a command-line update, run `image-prompt-library doctor` and `image-prompt-library status`. Check the selected version and database before starting again. If the original version is still selected and the database is unchanged, `image-prompt-library start` can reopen it. Retry the installer with the original prefix and options when ready. If the selected version or database is unclear, keep both copies and review the [recovery steps](TROUBLESHOOTING.md).

<details>
<summary>What the installer can recover</summary>

Updates, rollback, startup, shutdown and uninstall share a lock for each installation. Backup and restore require the app to stop first. The installer can restore the previous application and runtime after a handled setup, switch or health failure. A retry checks exact installer-owned `.staging-<GUID>` and `<version>.backup` paths and preserves ambiguous matches. `doctor` lists remnants. These checks do not guarantee durable recovery from power loss. Rollback validates the previous app and its Python runtime before switching versions.

</details>

**Deleting the library.** [Check your backup location first](#uninstall). Only use `image-prompt-library uninstall --delete-library` if you intend to remove your pictures and database as well. It asks for confirmation unless you pass `--yes`.

## Unix and WSL 2

macOS and Linux use the Bash installer below. Windows users who prefer Linux tooling can use the same path through **WSL 2**.

If the server starts in WSL but the Windows browser cannot open `http://127.0.0.1:8000/`, stop the server with Ctrl-C and run:

```bash
image-prompt-library start --host 0.0.0.0
```

Then open <http://localhost:8000/>. Binding to `0.0.0.0` can expose the app outside WSL, so use it only on a trusted machine/network.

Localhost and literal LAN IP addresses work without additional configuration. If you use a custom hostname, set `IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS` before starting the server, for example `IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS=library.home`. Multiple names are comma-separated; use exact names without a scheme, port, or wildcard. Only add names you control. This setting does not enable authentication or make public internet access safe.

Installed apps also read this setting from the install prefix's `.env` file. A nonempty process environment value takes precedence. On macOS, `service install` captures the current value for launchd; after changing a captured value, run `image-prompt-library service install --replace` with your usual host and port options.

## Requirements

For normal Unix/WSL release installs:

- Python 3.10+
- `curl` or a browser to download the installer

For source/development installs:

- Python 3.10+
- Node.js 20+ recommended
- npm

Normal release installs do not require Node.js because tagged release assets include the built frontend.

## Install the latest release

```bash
curl -fsSL https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.sh | bash
image-prompt-library start
```

`image-prompt-library start` runs the local server in the current terminal. Keep it open, then visit <http://127.0.0.1:8000/> in your browser. Press `Ctrl-C` in that terminal to stop the server.

The command above selects the newest compatible stable release, currently `v0.13.1`, and skips drafts and prereleases. Use `--version` only when you want to pin a specific release.

## First run

A fresh local library starts empty. Click `+ Add` in the app to create your first prompt card, or import the optional starter sample library:

```bash
image-prompt-library sample-data en
```

Check the short runtime summary and detailed diagnostics with:

```bash
image-prompt-library status
image-prompt-library doctor
```

## Install a specific release

```bash
curl -fsSL https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.sh | bash -s -- --version <version>
image-prompt-library start
```

The selected release must have matching GitHub Release assets:

- `image-prompt-library-<version>.tar.gz`
- `image-prompt-library-<version>.tar.gz.sha256`
- `image-prompt-library-<version>.manifest.json`

Release tags use `v<major>.<minor>.<patch>` with an optional SemVer prerelease suffix; build-metadata suffixes (`+...`) are not accepted so GitHub asset filenames stay exact. The release workflow binds a schema-v2 manifest to the exact tag commit. The installer verifies the manifest identity and schema, exact checksum sidecar filename, archive SHA256, required payload, and safe archive-member rules before switching `app/current` to the new version.

Publishing a release as a prerelease does not make it the default update. After the same tag and assets pass the Windows, macOS, and Linux release gate, that existing GitHub release can be promoted to stable without retagging or re-uploading it.

On Unix/WSL, custom install-prefix and private-library paths must be dedicated Image Prompt Library directories. The private library must be a physical directory separate from the install prefix; a symlinked path, either directory nested inside the other, filesystem root, or any delete target that contains your home directory is rejected. If an older local configuration uses one of those layouts, move the app and library to separate dedicated physical directories, update `IMAGE_PROMPT_LIBRARY_PATH`, and rerun the update. Uninstall also refuses an `IMAGE_PROMPT_LIBRARY_PREFIX` symlink; invoke it through the physical installed path instead.

## Data locations

The installer keeps replaceable app code under:

```text
~/.image-prompt-library/app/versions/<version>
```

Your private prompt library defaults to:

```text
~/ImagePromptLibrary
```

That data directory is separate from app code, so updates or rollbacks should not overwrite your private SQLite database or images.

## Portable backup and restore (v0.9.0+)

Stop the app. Use an absolute path outside the installation and the library. [See the Windows and Unix examples](BACKUP_AND_RESTORE.md#supported-commands).

```text
image-prompt-library backup --output <archive>
image-prompt-library verify-backup <archive>
```

`image-prompt-library restore <archive> --yes` replaces the active library after validation and keeps the previous folder for review. Check [version compatibility](BACKUP_AND_RESTORE.md#upgrading-to-migration-013) before restoring.

## Sample data

Sample data is optional. Install a starter sample library only if you want demo references in a fresh local library:

```bash
image-prompt-library sample-data en
```

Other languages:

```bash
image-prompt-library sample-data zh_hans
image-prompt-library sample-data zh_hant
```

For the larger collection, use the following command. In v0.12.0 the second pack uses Traditional Chinese.

```bash
image-prompt-library sample-data zh_hant awesome-gpt-image-2
```

v0.13.0 downloads the original prompts and pictures only when you request a sample pack. Some originals in the second pack have Chinese prompts only. With the [matching local manifest and ZIP](../sample-data/README.md#local-files), these commands add only new cards and preserve edits and deletions. They work offline without the original pack.

```bash
image-prompt-library sample-data en --update
image-prompt-library sample-data en awesome-gpt-image-2 --update
```

## Health check

```bash
image-prompt-library status
image-prompt-library doctor
```

`image-prompt-library status` prints a short local summary. `image-prompt-library doctor` prints deeper diagnostics for the installed app, library path, database, and generation provider state.

## Update and rollback

Before upgrading from v0.12.0, [protect unfinished imports and keep a rollback copy](BACKUP_AND_RESTORE.md#upgrading-to-migration-013).

Update to the latest release:

```bash
image-prompt-library update
```

This selects the newest compatible stable release, currently `v0.13.1`. Use `--version` only when you want to pin a specific release.

Install or switch to a specific version:

```bash
image-prompt-library update --version <version>
```

Rollback to the previous installed version:

```bash
image-prompt-library rollback
```

Install, update, and rollback share a per-prefix lock. The updater keeps the selected old runtime available until the candidate payload, version-local Python, and an offline health check pass. It publishes `current` and `previous` with atomic symlink replacements and restores their prior values after a handled error, `HUP`, `INT`, or `TERM`. Exact installer-owned staging and backup remnants are reconciled on retry; ambiguous names, symlinks, or paths outside `app/versions` are retained and rejected.

These command-line operations have no durable journal. For updates started in Config, [check the in-app recovery record](TROUBLESHOOTING.md#interrupted-in-app-update). `SIGKILL`, an OS crash, or power loss between the two pointer replacements can still require `image-prompt-library doctor`, followed by a normal update retry or a validated rollback. The updater never treats a similarly named user directory as safe cleanup work.

When a POSIX rollback target is exactly `v0.8.0`, v0.8.2 first checks the legacy files and runtime. A first migration is allowed only when `scripts/load-env.sh` is absent and the three public v0.8.0 management scripts match their shipped SHA256 fingerprints; an existing migration is allowed only when its marker and file hashes prove a valid complete or safely resumable state. The controller then overlays only the four installed-command management scripts (`scripts/install.sh`, `scripts/load-env.sh`, `scripts/install-sample-data.sh`, and `scripts/appctl.sh`). Writes stay anchored to already-open physical directories, use no-follow same-directory temporaries and atomic replacement, and replace `appctl.sh` last. A `prepared` marker is fsynced before the first overlay write so an interrupted migration can safely reconcile on retry; it becomes `complete` only after all four files are durable. The app backend, frontend, `VERSION`, `.venv`, private library, auth/config files, and `current`/`previous` pointers are unchanged by this compatibility migration. The literal allow-listed environment loader prevents controller `.env` values from being evaluated as shell code. Other incomplete, modified, or ambiguous targets fail closed, and the migration does not copy `backup.sh` or development-only scripts.

## macOS launchd service

Install/manage a user launchd service for a long-running local instance:

```bash
image-prompt-library service install --host 127.0.0.1 --port 8000
image-prompt-library service status
image-prompt-library service restart
image-prompt-library service stop
image-prompt-library service start
image-prompt-library service uninstall
```

Service install refuses to overwrite an existing plist for the same label unless you pass `--replace`, so a managed service is not silently replaced during reinstall.

Use `--host 0.0.0.0` only when you intentionally want LAN access and understand the firewall exposure.

## PATH fallback

If the `image-prompt-library` command is not found, add `~/.local/bin` to your shell `PATH`, or use the fallback command printed by the installer:

```bash
~/.image-prompt-library/app/current/scripts/appctl.sh start
```

## Uninstall

**Check your backups first.** Older installations use a `backups` directory inside the app folder. Copy those files to a private location outside the installation and library. [Verify them](BACKUP_AND_RESTORE.md#supported-commands) there. A v0.12.0 uninstaller can remove its backup folder.

[v0.13.0](releases/v0.13.0.md) checks for possible archives before removal. If it stops, inspect the reported file and verify a safe copy before moving the file out of the installation. Even `--yes` keeps this check. Fresh installs with the new installer use a sibling folder ending in `.backups`. After an upgrade, the new controller redirects the old default to the sibling folder for new backups. It leaves previous archives and your `.env` in place.

To keep your library, run

```bash
image-prompt-library uninstall
```

This removes the app files but keeps your prompts and images in `~/ImagePromptLibrary`, so you can reinstall later.

To also delete the private library, use the following command only after confirming the path and verifying an external backup.

```bash
image-prompt-library uninstall --delete-library
```

If you run that from a script or non-interactive shell, add `--yes`:

```bash
image-prompt-library uninstall --delete-library --yes
```
