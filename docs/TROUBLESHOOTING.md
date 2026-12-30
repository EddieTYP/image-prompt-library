# Troubleshooting

## Generation submission failed or its response was lost

Check the work queue first: the server may have created the job even if the browser did not receive its response. In the same browser tab, retrying the exact same content, settings, references, and count reuses the unacknowledged request ID, including after reloading the page. The server returns the original job or batch instead of creating another one. Conflicting content for an existing ID is rejected.

This protection covers job creation, not retries of a failed provider execution. A new tab/device, cleared browser storage, changed submission, or a new generation after an acknowledged response is a separate request and may incur another charge. Do not retry a provider timeout blindly; inspect its job and provider activity first. If browser session storage is unavailable, generation submission stops before sending the request.

## Could not check for updates

On the host computer, open **Config → Data & updates**. Select the refresh icon beside **App update** to **Check for updates** again. If you were waiting for generation to finish when the connection dropped, review the version and choose **Update and restart** again.

If the message returns, check whether the host can reach [GitHub Releases](https://github.com/EddieTYP/image-prompt-library/releases/latest) and download the release assets. On Windows, the app uses the system certificate store for official downloads. A custom release mirror or an explicit `SSL_CERT_FILE` or `SSL_CERT_DIR` keeps Python's normal certificate configuration. Check the host's proxy and certificate settings before retrying.

## Spaces in the Python path on macOS and Linux

If v0.13.1 says “The update didn’t finish. The previous version is still running,” check whether the installation path contains spaces. The old installer can cut off the Python path at the first space before the new version takes over. A terminal update may show the shortened path followed by `No such file or directory`.

Wait for the update to finish. If the app stays offline, follow [interrupted update recovery](#interrupted-in-app-update) first. Otherwise, finish any active jobs and stop the app. Run `image-prompt-library doctor` on the host. Confirm the install prefix and library match the app you stopped before you [create and verify a backup](BACKUP_AND_RESTORE.md#supported-commands).

Once v0.14.0 is available, replace the example path below with the absolute path to a working Python 3.10+ executable **with no spaces in its path**. This setting applies to one command only.

```bash
PYTHON=/path/to/python3.12 image-prompt-library update --version v0.14.0
image-prompt-library version
```

Confirm the version, restart the app as usual and check your images and pending imports. The v0.14.0 installer handles spaces in the Python path on subsequent updates.

## Windows: Python is missing or too old

Native Windows support begins with v0.8.0 and requires Python 3.10+. The installer does not install Python. Install a supported version from <https://www.python.org/downloads/windows/>, open a new PowerShell window, then run the installer again.

## Windows: `image-prompt-library` is not found

The installer adds `%LOCALAPPDATA%\ImagePromptLibrary\bin` to your user PATH. Close PowerShell, open a new window, and try the command again. The public command is a `.cmd`, so it remains callable when Windows PowerShell uses the `Restricted` execution policy. If PATH is still unavailable, run that public shim directly:

```powershell
& "$env:LOCALAPPDATA\ImagePromptLibrary\bin\image-prompt-library.cmd" status
```

Use `image-prompt-library doctor` to check the user PATH and selected version.

## Windows: the port is occupied

Do not stop unrelated processes. Start this install on an unused port instead:

```powershell
image-prompt-library start --port 8001
```

## Windows: stale runtime record or startup failure

Run:

```powershell
image-prompt-library doctor
image-prompt-library status
```

`doctor` distinguishes a stale runtime record from a live managed process. Do not delete a PID record while its matching process is live, and do not kill all Python processes. For startup or health failures, inspect `%LOCALAPPDATA%\ImagePromptLibrary\logs\app.err.log` and `app.out.log`; the preceding attempt is retained as `app.previous.err.log` and `app.previous.out.log`.

## Interrupted in-app update

A short disconnect is expected. Leave the update tab open. If it timed out, choose **Reconnect**. Check the version and library after it reconnects. A message that the previous version was restored means the updater checked the old server before reopening it.

If the app stays offline, run `image-prompt-library status` and `image-prompt-library doctor` on the host. Look in the installation folder, keeping the following files private.

1. **Check for ongoing work.** If the installer, launcher or backup is still running, let it finish. `app/update.json` shows the latest update ID and phase. Keep both reservations in place. The installation has `app/update.active` and the library has a sibling named `.<library name>.library-update.active`. They protect the same update, even when a second installation points to this library.
2. **After a crash**, keep the installation, library, backup archives and any sibling `.pre-restore-` or `.restore-` folders. `app/update-recovery.json` identifies the source version and backup only if its ID matches both the active marker and the update record. An older record can refer to a different library state.
3. **Recover separately.** Once the affected processes have stopped, install the recorded source version in a new folder with a separate empty library. Use `-Prefix`, `-LibraryPath`, `-SkipPath` and `-NoStart` on Windows, or `--prefix`, `--library-path` and `--no-shim` on Unix. Check the new installation’s library path with its own launcher before using it to [verify and restore the matching backup](BACKUP_AND_RESTORE.md#supported-commands). Start that copy and check the pictures, prompts and pending imports before relying on it.

If the IDs differ, the backup fails verification or the original library is missing, keep all copies and seek help before changing pointers. A command-line rollback alone cannot undo a database migration.

## Windows: update recovery or rollback

For a Windows command-line update, a handled failure restores the previous version and runtime when possible. A retry reconciles exact installer-owned `.staging-<GUID>` and `<version>.backup` remnants, and `doctor` reports unresolved exact remnants without deleting them. The controller does not provide a durable crash journal, so an OS or power interruption can still leave work for `doctor`. Check the selected version and health with `image-prompt-library version`, `image-prompt-library status`, and `image-prompt-library doctor`; then retry or use `image-prompt-library rollback` if the validated previous version is available. Do not manually remove a backup unless you have confirmed which copy is the transaction preimage.

## Windows: uninstall and private data

`image-prompt-library uninstall` preserves `%USERPROFILE%\ImagePromptLibrary`. Use `--delete-library` only when you intentionally want to remove private prompts and images too.

## `./scripts/start.sh` cannot find Python dependencies

Run setup first:

```bash
./scripts/setup.sh
```

Then restart:

```bash
./scripts/start.sh
```

## Port already in use

For source/development mode, change `.env`:

```bash
BACKEND_PORT=8001
FRONTEND_PORT=5178
```

Then restart the app.

For installed release mode, start on a different port:

```bash
image-prompt-library start --port 8001
```

## Empty library after first start

That is expected for a fresh install. A fresh local library starts empty. Click `+ Add` to create your first prompt card, or install the optional sample library if you want demo content first:

```bash
image-prompt-library sample-data en
```

To confirm the installed app is using the library path you expect, run:

```bash
image-prompt-library status
image-prompt-library doctor
```

## Images or database missing after moving folders

Check `IMAGE_PROMPT_LIBRARY_PATH` in `.env` or the installed app configuration. Your database and image folders must stay together.

## Command not found after install

If `image-prompt-library` is not found, add `~/.local/bin` to your shell `PATH`, or use the fallback command printed by the installer:

```bash
~/.image-prompt-library/app/current/scripts/appctl.sh start
```

## Unix/WSL: interrupted update or rollback

For Config updates, [check the update record first](#interrupted-in-app-update). For a terminal update, run the following commands.

```bash
image-prompt-library doctor
image-prompt-library update
```

Install, update, and rollback use one lock for each install prefix. A normal retry removes only exact installer-owned staging directories and reconciles a validated backup for the selected version. It refuses similarly named directories, symlinks, targets outside `~/.image-prompt-library/app/versions`, or a corrupt rollback payload. If the update was interrupted by `Ctrl-C`, `TERM`, or another handled failure, the old pointers are restored before the command exits.

There is no durable power-loss journal. After `SIGKILL`, an OS crash, or power loss, run `doctor` first. Retry the same update; if it still refuses an ambiguous remnant, preserve that directory and inspect it rather than deleting it broadly. Use `image-prompt-library rollback` only when `doctor` confirms that the previous payload and version-local Python are valid.

If update or uninstall reports an unsafe, overlapping, or symlinked install/library path, do not bypass the check. Use dedicated app and library directories; filesystem root and any delete target containing your home directory are intentionally rejected. Move the private library to a physical directory outside the app prefix, update `IMAGE_PROMPT_LIBRARY_PATH`, and retry. When `IMAGE_PROMPT_LIBRARY_PREFIX` itself is a symlink, run uninstall through the physical installed path so the command cannot follow an alias into unrelated data.

## LAN access does not work

By default, the app binds to `127.0.0.1`, which is local to the machine. For LAN access, explicitly bind to `0.0.0.0` only on a trusted machine/network:

```bash
image-prompt-library start --host 0.0.0.0
```

Then check your OS firewall and router/VPN settings.
