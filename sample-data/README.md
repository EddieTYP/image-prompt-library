# Sample packs

Start with [the demo](https://eddietyp.github.io/image-prompt-library/) to browse public examples without adding anything to your library. The two optional packs can be installed independently.

| Pack | Original | Added in v2 | Total |
| --- | ---: | ---: | ---: |
| Starter · `gpt-image-2-skill` | 162 | 29 | 191 |
| Second · `awesome-gpt-image-2` | 371 | 173 | 544 |

The installed app starts empty. In v0.12.0 the original prompt files ship with the app. v0.13.0 includes credits and license files only. Running `sample-data` downloads the requested v1 manifest and images from the project's existing GitHub files. The 202 additions and extra translations require [local files](#local-files).

## Install or update

Choose `en`, `zh_hant` or `zh_hans` for the initial prompt language. Without local translations, the original titles stay as published and 102 cards in the second pack have Chinese prompts only. The additions have all three languages.

| Task | Installed app |
| --- | --- |
| Install the starter pack | `image-prompt-library sample-data en` |
| Install the second sample package | `image-prompt-library sample-data zh_hant awesome-gpt-image-2` |
| Add only the 29 new starter examples | `image-prompt-library sample-data en --update` |
| Add only the 173 new examples from the second pack | `image-prompt-library sample-data zh_hans awesome-gpt-image-2 --update` |

Use the same library path as the app. A normal v2 install adds missing packs in full and skips completed parts. `--update` skips the original pack even in an empty library. It does not update the application.

The installer preserves existing titles, prompts, favorites, edits and deletions. Rerun a failed v2 command to resume it. An interrupted **v1** import lacks a reliable deletion history. If the installer warns about this, use a separate empty library to inspect the missing originals.

From a source checkout, run `./scripts/install-sample-data.sh en` or `./scripts/install-sample-data.sh zh_hant awesome-gpt-image-2 --update`. In PowerShell use `.\scripts\install-sample-data.ps1 zh_hant awesome-gpt-image-2 -UpdateOnly`.

## Local files

For offline use, set `SAMPLE_DATA_WORK_DIR` to the folder containing your ZIPs and a `manifests` subfolder. Keep each archive intact. The installer checks the SHA256 of each requested input before writing cards. A missing or changed file stops that request. The original image ZIPs contain no prompts.

| What you want | Files under `manifests/` | Images |
| --- | --- | --- |
| Original starter pack | `en.json`, `zh_hans.json` or `zh_hant.json` for the chosen language | Starter v1 ZIP |
| Original second pack | `awesome-gpt-image-2/zh_hant.json` for any language | Second v1 ZIP |
| Additions only | `v2/<pack>.json` | `<pack>-additions-v2.zip` |
| Extra translations for new v1 imports | `v2/<pack>-locales.json` plus the original manifest | Original v1 ZIP |

Use the pack identifiers from the table above. For example, to add 29 works from local files in PowerShell, put `gpt-image-2-skill-additions-v2.zip` and `manifests/v2/gpt-image-2-skill.json` in the same working folder, then run these commands there.

```powershell
$env:SAMPLE_DATA_WORK_DIR = $PWD.Path
image-prompt-library sample-data zh_hant --update
```

In Bash use `SAMPLE_DATA_WORK_DIR="$PWD" image-prompt-library sample-data en --update`. For the original manifests, use the [published v1 files](https://github.com/EddieTYP/image-prompt-library/tree/f1952d5a3d9128ac9bf886677da2313250aef27a/sample-data/manifests) or the `sample-data/manifests` folder from v0.12.0. Keep the additions with their matching local files. They have no public download.

<details>
<summary>Other folder layouts and custom imports</summary>

- Set `SAMPLE_DATA_MANIFEST_DIR` to a separate manifests folder. Set `SAMPLE_DATA_IMAGE_ZIP` for the original ZIP or `SAMPLE_DATA_UPDATE_ZIP` for the additions. Supplying only the original ZIP installs v1. Use `--update` to skip v1.
- Managed installs with any of these explicit local paths run offline. Relative paths start where you run the command. ZIPs may also be grouped by pack identifier under the work folder. A source checkout uses `.local-work/sample-data-installer/` for grouped ZIPs and manifests.
- With no overrides, a cached v1 ZIP can be reused. The installer requests the pinned v1 manifest if missing. Existing installations keep their original cards, even if the local files are gone.
- Custom imports use `SAMPLE_DATA_MANIFEST` with `SAMPLE_DATA_IMAGE_DIR` or with `SAMPLE_DATA_IMAGE_ZIP` and `SAMPLE_DATA_IMAGE_ZIP_SHA256`. A local manifest without explicit images looks for the original ZIP in the work folder. If missing, the import stops. Only set `SAMPLE_DATA_RELEASE_BASE_URL` or `SAMPLE_DATA_RELEASE_ASSET_NAME` if you want a download. Use your own bundle IDs. Check [attribution and usage terms](ATTRIBUTION.md) before sharing examples.

</details>

<details>
<summary>Archive filenames and SHA256 checksums</summary>

| Release tag | Filename | SHA256 |
| --- | --- | --- |
| `sample-data-v1` | `image-prompt-library-sample-images-v1.zip` | `8a458f6c8c96079f40fbc46c689e7de0bd2eb464ee7f800f94f3ca60131d5035` |
| `sample-data-awesome-gpt-image-2-v1` | `image-prompt-library-awesome-gpt-image-2-sample-images-v1.zip` | `153714b7611524d7b98b4b0452baa86c8d05053477bb670b731953e8d26a8c9c` |
| `sample-data-v2` | `gpt-image-2-skill-additions-v2.zip` | `3879bea3154271b7ab3c7af8581ee8c52b1cf75ad9e617b5ef809d8e288ab2ec` |
| `sample-data-v2` | `awesome-gpt-image-2-additions-v2.zip` | `c1dcd9d9cec1c0177f96e696f2972644ccdecfcef660473eaed39d1335b00e39` |

</details>

## Rebuild local addition archives

This requires the verified local v2 manifests and the two source revisions in [ATTRIBUTION.md](ATTRIBUTION.md). Use the project environment and an empty output folder. The builder verifies every image and the final ZIP.

```bash
python scripts/build-sample-update.py gpt-image-2-skill --source ../GPT-Image2-Skill --output .local-work/packs
python scripts/build-sample-update.py awesome-gpt-image-2 --source ../awesome-gpt-image-2 --output .local-work/packs
```

Keep the pinned manifests intact. The historical `fill_sample_manifest_translations.py` tool edits working copies under `.local-work/curation/` and can send text for translation. It is unnecessary for installation or preview.

## Share a source directory

With the verified local manifests and translations, run `python scripts/export-sample-links.py --output .local-work/references` from the repository root with the project environment active. Open `.local-work/references/index.html` or share `.local-work/references/sample-sources.zip`. Search by author, work or number. The page runs offline and only opens external sources when you follow a link. The ZIP contains no images or prompt text and cannot be installed as an image pack.

## Build the full preview locally

Place the two original ZIPs alongside the additions in `.local-work/packs/` and choose an empty output directory.

```bash
python scripts/export-demo-data.py \
  --sample-images .local-work/packs/image-prompt-library-sample-images-v1.zip \
  --awesome-images .local-work/packs/image-prompt-library-awesome-gpt-image-2-sample-images-v1.zip \
  --sample-update .local-work/packs/gpt-image-2-skill-additions-v2.zip \
  --awesome-update .local-work/packs/awesome-gpt-image-2-additions-v2.zip
```

The exporter checks all four archives, builds a temporary library and writes the preview to `.local-work/catalog-input/demo-data/`. It ignores `IMAGE_PROMPT_LIBRARY_PATH` and refuses to overwrite an existing preview. Use `--output` to compare a second export in an empty folder.

Run `npm run build:catalog` to build the local preview in `.local-work/catalog/`. [Test the preview](../docs/DEVELOPMENT.md#test-the-public-demo) before use. Keep both folders local. The [online gallery](../docs/releases/v0.13.0-distribution.md#community-gallery) builds separately from pinned sources.
