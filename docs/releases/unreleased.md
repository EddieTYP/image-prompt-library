# Upgrading from v0.12.0

See [v0.14.0](v0.14.0.md) for the current stable release. The steps below apply to upgrades from [v0.12.0](v0.12.0.md).

[繁體中文](v0.14.0_zh-TW.md) · [简体中文](v0.14.0_zh-CN.md) · [Changelog](../../CHANGELOG.md) · [Illustrated guide](../GUIDE.md)

## Before updating

If a backup reports a credential warning in generation metadata, [check the recovery steps](../INSTALLATION.md#when-a-layout-heading-blocks-an-upgrade) before retrying.

1. Finish imports if you can. Wait for saves and generation to finish, then stop the app.
2. [Make and verify a backup](../BACKUP_AND_RESTORE.md#supported-commands) with v0.12.0. Save it outside the installation and library folders.
3. **Still importing?** Copy the whole stopped library to a separate location too. Include `import-staging`. A v0.12.0 archive can pass verification even when those images are missing.

Migration 013 lets the app recognize a retried save or upload. It also changes which versions can read your backups. **Keep the pre-upgrade copy.** Changing the app version leaves the database at 013. To return to v0.12.0, preserve the upgraded library separately. [Restore the older backup](../BACKUP_AND_RESTORE.md#upgrading-to-migration-013) if imports were complete. For unfinished imports, use a working copy of the whole v0.12.0 library instead.

## The first update on the host

Follow the [steps for your installation](../INSTALLATION.md#update-from-the-app).

- **Native Windows** with the command on PATH and an ASCII-only installation path. Run the PowerShell command shown in Config, then `image-prompt-library start`.
- **Native Windows** with a non-ASCII path, a command off PATH or a [stale record](../INSTALLATION.md#windows-reports-a-stale-record-while-the-app-is-open). Use the [updated installer](../INSTALLATION.md#keep-a-windows-installation-off-path) with the same installation folder and `-SkipPath`.
- **macOS, Linux or WSL**. Use the update button. If prompted to restart, stop the app and run `image-prompt-library start` from the same installation.

After the first upgrade, check the version and library path, open a saved picture and confirm any pending imports. For later compatible updates, use **Config → Data & updates → Update and restart** directly on the host.

**Before uninstalling**, [check where your backups live](../BACKUP_AND_RESTORE.md#default-location). New default backups go to a separate folder ending in `.backups`. Existing archives stay where they are, including any inside older installations.

## Earlier changes

Backup compatibility in [v0.11.3](v0.11.3.md) · [v0.11.4](v0.11.4.md) · [v0.11.2](v0.11.2.md) · [v0.11.0](v0.11.0.md) · [v0.11.1](https://github.com/EddieTYP/image-prompt-library/releases/tag/v0.11.1)
