# Changelog

[Latest stable release](https://github.com/EddieTYP/image-prompt-library/releases/latest) · [All releases on GitHub](https://github.com/EddieTYP/image-prompt-library/releases)

## v0.14.0 · Batch Review

**[Stable release](https://github.com/EddieTYP/image-prompt-library/releases/tag/v0.14.0)** · [Release notes](docs/releases/v0.14.0.md) · [繁體中文](docs/releases/v0.14.0_zh-TW.md) · [简体中文](docs/releases/v0.14.0_zh-CN.md)

- Move between a result and its prompt without losing your place in a batch. The thumbnail strip keeps images in order as jobs finish.
- Mark results as you go or select several at once. Review the selection before discarding. The app skips results that have changed or are in use.
- Hide finished jobs in **Work queue** and bring them back at any time. Cancelling an OpenAI API batch leaves requests already sent to the provider running.
- A failed update check now shows an error and offers a fresh check. Windows uses the system certificate store for official release downloads unless you specify a CA file or directory.
- The macOS and Linux installer and custom sample importer now handle Python paths with spaces. [Updating from v0.13.1](docs/TROUBLESHOOTING.md#spaces-in-the-python-path-on-macos-and-linux)

## v0.13.1 · Library Upgrade Hotfix

[Download v0.13.1](https://github.com/EddieTYP/image-prompt-library/releases/tag/v0.13.1) · [Release notes](docs/releases/v0.13.1.md) · [繁體中文](docs/releases/v0.13.1_zh-TW.md) · [简体中文](docs/releases/v0.13.1_zh-CN.md)

A title and subtitle in a saved poster prompt could stop the backup that runs before an upgrade. The app now recognizes that layout and preserves the original prompt. [Recover a library that won't open](docs/INSTALLATION.md#when-a-layout-heading-blocks-an-upgrade).

Paper now uses the same desktop gallery width as Daylight and Darkroom, up to 1,800 pixels. Its centered masthead and mobile layout stay in place.

## v0.13.0 · The Studio Update

[GitHub release](https://github.com/EddieTYP/image-prompt-library/releases/tag/v0.13.0) · [Illustrated release notes](docs/releases/v0.13.0.md) · [繁體中文](docs/releases/v0.13.0_zh-TW.md) · [简体中文](docs/releases/v0.13.0_zh-CN.md)

> **Before updating**, stop the app and [make and verify a backup with v0.12.0](docs/BACKUP_AND_RESTORE.md#upgrading-to-migration-013). If imports are pending, also copy the whole library, including `import-staging`. Keep both outside the app and library. Migration 013 changes the database. Going back requires the pre-upgrade data.

### Added

- **Add to original** saves an edit on the same library card as its source. **Save as new** still makes a separate card.
- **Protect areas** preserves selected details during a whole-image edit. After a [Direct cutout](docs/GENERATION.md#remove-a-background), **Overlay original** can restore the subject’s original colors locally.
- [OpenAI API](docs/GENERATION.md#use-an-openai-api-project) is an optional, separately billed connection for generation and editing. Use a key in one tab or save it in the host’s credential store. Access requires a direct local connection to a server listening only on loopback.

### Changed

- Open **Config → Display** or press `T` while browsing to try **Paper**, **Darkroom** or **Daylight**. Each has its own [palette](docs/COLORS.md). The separate accent picker is gone.
- **Work queue** is now in the floating toolbar. On phones, the back arrow closes the search field and keeps your results.
- Move a **Note** pin or switch to **Mark** without rewriting the instruction. Subtract unwanted brush strokes from an **Erase** selection.
- [Results](docs/GENERATION.md#read-the-quality-and-size) show the requested quality, the provider’s report when available and the file’s dimensions. A mismatch never triggers an automatic retry.
- The library and queue load smaller previews as needed. Saves and downloads still use the full result.
- The [original sample packs](sample-data/README.md) now download on request. The 202 additions require [matching local files](sample-data/README.md#local-files).
- Compatible updates started from **Config** on the host verify a backup before switching versions. [The first upgrade from v0.12.0](docs/INSTALLATION.md#update-from-the-app) has different steps on Windows.

### Fixed

- Two tabs can merge changes to different fields. If both edit the same field, you can review the conflict. Batch deletions and collection moves skip works changed since selection.
- Lost the reply while creating a card or uploading an image? Retrying from the same form can recover the original save without creating a duplicate.
- Backups now include images needed by unfinished imports. [New default backups](docs/BACKUP_AND_RESTORE.md#default-location) live outside the installation. Existing archives stay where they are.
- Long notes scroll above the phone keyboard. Returning from search by touch clears the focus ring while keyboard focus stays visible.

## Earlier releases

| Version | Highlights |
| --- | --- |
| [v0.12.0](docs/releases/v0.12.0.md) | Edit a saved picture or a fresh result, compare versions and save each pick as a new work. |
| [v0.11.4](docs/releases/v0.11.4.md) | Generate from text or include the original picture. Browse beyond the first page of results. |
| [v0.11.3](docs/releases/v0.11.3.md) | Recover generation submissions after a lost reply. Introduced migration 012. |
| [v0.11.2](docs/releases/v0.11.2.md) | Generate and edit with ChatGPT without choosing a chat model. |
| [v0.11.0](docs/releases/v0.11.0.md) | Group images on a card, organize batches and connect Grok. |
