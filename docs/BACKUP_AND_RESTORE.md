# Backup and Restore

[Upgrading from v0.12.0?](#upgrading-to-migration-013) Keep a verified copy that the old app can read. The archive contains your database and library media. You may need to reconnect your providers after a move.

## Before backup or restore

Stop the app first. Backup and restore share a library operation lock with the running app, so the command fails closed if another app, backup, or restore process is using that library.

- Windows: `image-prompt-library stop`
- macOS service: `image-prompt-library service stop`
- Foreground macOS/Linux: press `Ctrl-C` in the terminal that is running the app

The commands do not automatically stop or restart the app because doing so could interrupt generation work without consent.

## Supported commands

**Keep your backup outside both the installation and the library.** The v0.12.0 installer put its default `backups` folder inside the app folder. Uninstalling that version can remove those backups even when you keep the library. Use a new filename each time.

### Windows

```powershell
$archive = Join-Path $HOME "ipl-before-upgrade.tar.gz"
image-prompt-library backup --output $archive
image-prompt-library verify-backup $archive
```

### macOS, Linux and WSL 2

```bash
archive="$HOME/ipl-before-upgrade.tar.gz"
image-prompt-library backup --output "$archive"
image-prompt-library verify-backup "$archive"
```

Keep the file in a private folder. Look for `Backup verified` before proceeding. The app refuses to overwrite an existing archive.

### Default location

`image-prompt-library backup` without an output path uses `BACKUP_DIR` and makes a dated filename. Check the path printed after `Backup created`.

- Fresh installations with the [new installer](releases/unreleased.md) default to a sibling directory. A Windows installation named `ImagePromptLibrary` uses `ImagePromptLibrary.backups`. The default Unix path is `~/.image-prompt-library.backups`.
- After an upgrade, the development build writes new backups to that sibling folder when it sees the old default. It leaves the existing `.env` and earlier backups untouched. Copy and verify older archives elsewhere before uninstalling or rolling back. After a rollback, the old app can again write backups inside the installation. Use `--output` with an absolute path outside the app. The old uninstaller can remove everything in its folder.
- To choose a different destination, use `--output` for a filename or `--backup-dir` for a folder. Keep both outside installed app folders. The development build resolves relative archive paths from the terminal’s current directory. For older versions, use full paths.
- From a source checkout, `./scripts/backup.sh` uses the same archive format.

### Restore a verified archive

Stop the app. Check the library path and choose the correct app version from the [compatibility table](#upgrading-to-migration-013). The command below replaces the active library with the contents of your backup. Substitute the full archive path.

```text
image-prompt-library restore "/path/to/ipl-before-upgrade.tar.gz" --yes
```

On Windows, if you still have `$archive` set in the same PowerShell window, run `image-prompt-library restore $archive --yes`.

## Portable archive contract

The `.tar.gz` archive has a fixed, versioned layout:

- `manifest.json`
- `library/db.sqlite`
- `library/originals/**`
- `library/thumbs/**`
- `library/previews/**`
- `library/generation-results/**`
- `library/generation-references/**`
- `library/import-staging/**` only for files referenced by pending imports in the development build

The manifest records the archive format version, app version, required storage roots, SQLite migration ledger, and every file's relative path, size, and SHA-256. Paths never contain the local library location, machine username, or hostname. Empty storage roots are recreated during restore.

SHA-256 detects accidental corruption; it is not a signature. Someone who can deliberately rewrite an archive can also rewrite its manifest.

Backup uses SQLite's snapshot API rather than copying a potentially live `db.sqlite` byte-for-byte. It validates SQLite integrity, foreign keys, migrations, library-owned media references, paths, links, file types, and size limits before publishing the archive. A handled write or validation failure never publishes a partial archive under the requested final name. On POSIX, both the in-progress and final archive are created owner-only (`0600`); on Windows, choose a backup directory whose ACL is private to the intended account.

## Safe restore behavior

Restore validates the complete archive and extracts it into a fresh sibling staging directory before touching the active library. Validation reads the gzip stream through its CRC and size trailer, so truncated or container-corrupt archives fail before restore. It also rejects unsupported format versions, old manifest-less archives, checksum mismatches, unknown or divergent database migrations, absolute or traversing paths, links, special files, duplicate/case-conflicting names, extra payload files, and missing referenced media.

If the archived database is an older known migration prefix, only the staged copy is migrated. The active library remains unchanged if validation or migration fails.

After successful validation, restore over an existing library:

1. renames the current library to a sibling named like `.ImagePromptLibrary.pre-restore-<timestamp>-<id>`;
2. renames the staged library into the configured active path; and
3. leaves the preserved pre-restore library in place for manual removal after review.

If the second rename fails during a handled error, restore attempts to put the preserved original back. A sudden power loss between the two directory renames cannot be made transactionally atomic across every filesystem; the preserved original and staging paths are therefore never silently deleted.

On a fresh machine, restore may publish directly to a configured active-library path that does not exist yet. There is no previous library to preserve in that case. Its parent directory must be writable, and the same credential-path boundary still applies.

Full abrupt power-loss reconciliation is not part of this release. If a power loss leaves the active library path missing, stop using the app. Inspect the sibling `.pre-restore-*` and `.restore-*` directories, keep both, and restore the original path manually before retrying. Normal handled failures perform automatic rollback.

Archives made by the former `backup.sh` format have no manifest, use machine-dependent paths, and omit generation storage. They are deliberately rejected rather than guessed at. Keep them for manual recovery, or open the old library with the current app stopped and create a new portable backup.

## Upgrading to migration 013

On Windows, the updated installer can undo an unsuccessful first launch before any new writes are accepted. It keeps your existing files and pending imports in place. A later manual `rollback` to v0.12.0 stops if the library is still on 013. Use the recovery steps below to work with an older copy.

The next installed release makes and verifies a backup of an existing 012 database and its library files before migrating them, including pending imports. If verification fails, startup stops before migration. Keep an independent copy from v0.12.0 so you can also restore with the older app. [Updates from Config](INSTALLATION.md#update-from-the-app) verify a backup before every switch, including updates without a schema change.

1. **Before updating**, finish pending imports in v0.12.0 if possible. Wait for generation and saves to finish, then [stop the app](#before-backup-or-restore). If any imports are unfinished, make a separate copy of the entire library, including `import-staging`. A v0.12.0 archive can pass verification without those images.
2. **Keep an older backup.** [Make a backup and verify it](#supported-commands) with v0.12.0. Keep both the archive and any folder copy outside the app and library.
3. **Open the same library** in the development build. Check `image-prompt-library status` for the version and path. Open a picture, a saved prompt and any pending imports. Stop the app again to make and verify a new backup. Keep the older one for as long as you might go back.

| Backup | Restore with | What happens |
| --- | --- | --- |
| v0.12.0 (012) | v0.12.0 | The restored library stays at 012. |
| v0.12.0 (012) | Development build (013) | The app upgrades a temporary copy to 013 before putting it in place. |
| Development build (013) | Development build (013) | The restored library stays at 013. |
| Development build (013) | v0.12.0 | Verification and restore stop. The older app cannot read this backup. |

**To go back**, stop the app and preserve the upgraded library separately. If imports were complete, use v0.12.0 to restore the verified 012 backup. If imports were pending, use a working copy of the entire stopped v0.12.0 library you kept, including `import-staging`. Point v0.12.0 at that copy and check the pending images. An archive alone may be missing those files. Later work stays in the upgraded copy. Keep the newer app to access it. Changing the app version alone leaves the database unchanged. Never edit the migration ledger.

**If verification fails**, keep the original installation. The new backup includes images required by pending imports. If a legacy archive lacks a required draft image, recover it from the original library and make a fresh backup. Verification stops before replacing the library.

<details>
<summary>What migration 013 adds</summary>

When a save confirmation is lost, retrying from the same form can find the original result without duplicating it or putting back a removed image. The new receipt table stores request and result IDs, a payload digest and the time of the write. It contains no prompt text or image bytes. An older app cannot back up a migrated library.

</details>

## Version rollback and migration 012

Application rollback changes the executable, not the Library's database schema. The v0.11.3 release added migration 012. Its backup engine accepts v0.11.2 backups and migrates restored copies in staging, but v0.11.2 rejects both a migrated Library when creating a backup and a schema-012 archive when verifying or restoring it.

Keep a verified pre-upgrade backup outside the Library. To return fully to v0.11.2, stop the app, preserve the upgraded Library and newer backups, and restore that pre-upgrade snapshot with v0.11.2. Later changes are not merged into the old snapshot. Keep the `.pre-restore-*` copy; use the newer version to read newer backups. Do not remove migration ledger entries to bypass validation. See the [v0.11.3 preparation notes](releases/v0.11.3.md) for the tested compatibility matrix and remaining installer acceptance.

## Privacy boundary

OAuth tokens, provider config, device-login/session state, logs, installer state, and `BACKUP_DIR` are outside the payload allowlist and are not traversed. The same credential-path boundary used at app startup rejects `IMAGE_PROMPT_LIBRARY_AUTH_PATH`, `IMAGE_PROMPT_LIBRARY_GROK_AUTH_PATH` and `IMAGE_PROMPT_LIBRARY_CONFIG_PATH` if any resolves inside the active library.

This is an allowlist, not a content scrubber. Prompts, notes, generation history, provenance, imported source paths, and other values deliberately stored in `db.sqlite` remain in the private recovery archive. Do not put secrets in library content, do not publish backup archives, and keep them outside both the repository and active library.

Restore from the command line while the app is stopped. The archive is unencrypted. Store it somewhere private.
