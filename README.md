# Image Prompt Library

[![CI](https://github.com/EddieTYP/image-prompt-library/workflows/CI/badge.svg)](https://github.com/EddieTYP/image-prompt-library/actions/workflows/ci.yml)
[![GitHub Pages demo](https://github.com/EddieTYP/image-prompt-library/workflows/Deploy%20GitHub%20Pages%20demo/badge.svg)](https://github.com/EddieTYP/image-prompt-library/actions/workflows/pages.yml)
[![Release](https://img.shields.io/github/v/release/EddieTYP/image-prompt-library?label=release)](https://github.com/EddieTYP/image-prompt-library/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**English** · [繁體中文](README_zh-TW.md) · [简体中文](README_zh-CN.md)

**Find a prompt by its picture.** Save an image, its prompt and the source together. Next time, search for a detail you remember, open the picture and copy the words that made it.

[Browse the read-only demo](https://eddietyp.github.io/image-prompt-library/) · [Download the stable release](https://github.com/EddieTYP/image-prompt-library/releases/latest) · [Illustrated guide](docs/GUIDE.md)

[![Paper gallery with a fishing boat in Madeira, a cedar study and a blue hat portrait](docs/assets/demo/en/gallery.jpg)](docs/assets/demo/en/gallery.jpg)

*Paper in v0.13.0. [Installed app in Darkroom](docs/assets/guide/en/library.jpg) · [Artwork credits](docs/assets/guide/CREDITS.md)*

Editing, private-library management, and generation are available only in a local install. The demo uses existing images and sends no generation requests.

## Quick start

`v0.14.0` is the current stable release. [Batch Review](docs/releases/v0.14.0.md) · [Library Upgrade Hotfix](docs/releases/v0.13.1.md) · [The Studio Update](docs/releases/v0.13.0.md) · [Upgrade guide](docs/releases/unreleased.md) · [v0.12.0](docs/releases/v0.12.0.md)

**Update stopped at the backup check?** Keep your generation history and [follow the recovery steps](docs/INSTALLATION.md#when-a-layout-heading-blocks-an-upgrade).

**Already have a library?** [Make and verify a backup](docs/BACKUP_AND_RESTORE.md#upgrading-to-migration-013) with your current version first. Opening a pre-v0.13 library applies migration 013. If imports are unfinished, stop the app and keep a separate copy of the whole library, including `import-staging`. Rolling back the app leaves the database at its newer version.

Install **Python 3.10+** first. Normal release installs do not require Node.js. You can [inspect the installer](docs/INSTALLATION.md) before running it.

### Windows

Windows 10 or 11 with PowerShell 5.1 or later

```powershell
irm https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.ps1 | iex
```

The app opens in your browser. It keeps running until you use `image-prompt-library stop`.

### macOS, Linux or WSL 2

Bash and `curl`

```bash
curl -fsSL https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.sh | bash
image-prompt-library start
```

Open [127.0.0.1:8000](http://127.0.0.1:8000). Keep the terminal open. Press `Ctrl+C` to stop.

## Save a picture and find it again

A fresh local library starts empty. Choose **New reference**. Add a picture, title and prompt, then save. Try searching for a word from the prompt, such as *fishing boat*. Open the result and choose **Copy**.

[Follow the Madeira poster example](docs/GUIDE.md) to send just the text, include a reference image, or [edit a version before saving](docs/GENERATION.md#edit-a-result-before-saving).

## Sample data and attribution

The [read-only demo](https://eddietyp.github.io/image-prompt-library/) opens with **22 picks**. Search all **735 works** in English, Traditional Chinese or Simplified Chinese. [Credits and removal requests](docs/releases/v0.13.0-distribution.md#community-gallery)

| Two results from one prompt | Before and after the winter edit |
| --- | --- |
| [![Two sets of hand-drawn otter stickers](docs/assets/demo/en/results.jpg)](docs/assets/demo/en/results.jpg) | [![A chessboard before and after the winter edit](docs/assets/demo/en/compare.jpg)](docs/assets/demo/en/compare.jpg) |
| Compare the otters’ expressions with the same prompt. | Slide from a summer afternoon to a snowy night. |

The two optional sample bundles install independently. To try the starter pack, choose **one** command for your preferred language.

```text
image-prompt-library sample-data en
image-prompt-library sample-data zh_hant
image-prompt-library sample-data zh_hans
```

For the second pack use `image-prompt-library sample-data zh_hant awesome-gpt-image-2`. These commands download the original packs on request. In v0.13.0, `--update` imports just the 29 or 173 additions from a matching [local manifest and ZIP](sample-data/README.md#local-files). It preserves edits and deletions.

[Source credits](sample-data/ATTRIBUTION.md) · [wuyoscar/gpt_image_2_skill](https://github.com/wuyoscar/GPT-Image2-Skill) (CC BY 4.0, later MIT) · [freestylefly/awesome-gpt-image-2](https://github.com/freestylefly/awesome-gpt-image-2) (MIT). Individual works may have separate terms.

## Privacy

Your pictures and SQLite database stay on the host. Keep the default `127.0.0.1` address for private use. There’s no built-in sign-in screen for other people on your network.

Cloud generation and editing send the prompt and selected images to the chosen provider. Title suggestions send only prompt text. OpenAI API usage is billed separately from Codex. Credentials are excluded from portable backups.

## Documentation

[v0.14.0 · Batch Review](docs/releases/v0.14.0.md) covers picking results, revising a prompt and finding unfinished work.

If the app won’t start, run `image-prompt-library status` and `image-prompt-library doctor`. [Troubleshooting](docs/TROUBLESHOOTING.md) · [Installation](docs/INSTALLATION.md) · [Generation and editing](docs/GENERATION.md) · [Backups](docs/BACKUP_AND_RESTORE.md) · [Development](docs/DEVELOPMENT.md) · [Contributing](CONTRIBUTING.md) · [Roadmap](ROADMAP.md)

[MIT License](LICENSE) for the app · [Third-party notices](NOTICE) · [Sample credits](sample-data/ATTRIBUTION.md)
