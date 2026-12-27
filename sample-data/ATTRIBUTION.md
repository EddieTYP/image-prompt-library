# Credits for the sample packs

The [MIT License for the app](../LICENSE) covers the code. The Image Prompt Library code license does not apply to third-party pictures, prompts or gallery materials. Their original terms still apply. A source link identifies a reference. It does not establish who can license it.

The [online demo](https://eddietyp.github.io/image-prompt-library/) displays 735 entries from the two repositories below. For individual references, open a work or see the [full credits](https://eddietyp.github.io/image-prompt-library/demo-data/credits.txt). To correct a credit or request removal, [send the work link and requested change](https://github.com/EddieTYP/image-prompt-library/issues/new).

The [offline demo](../frontend/showcase/README.md) uses 30 images generated for the project. Its credits file lists the generation method and the parent image of each edit.

The full local sample preview lists credits in `demo-data/credits.txt`. Each local v2 image ZIP contains `CREDITS.txt` and the upstream repository's `LICENSE`. The source directory is a separate download containing only display titles, credits, identifiers and links.

## Starter pack

- **162 original entries** from [wuyoscar/gpt_image_2_skill at 74a6651](https://github.com/wuyoscar/GPT-Image2-Skill/tree/74a665173a19e461fa08f84ae76d800f85d2dd1e). The [original license](https://github.com/wuyoscar/GPT-Image2-Skill/blob/74a665173a19e461fa08f84ae76d800f85d2dd1e/LICENSE) is [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). See the [original copyright and attribution notice](licenses/wuyoscar-gpt_image_2_skill-v1-LICENSE) and the [scope for prompt patterns and gallery documentation](https://github.com/wuyoscar/GPT-Image2-Skill/blob/74a665173a19e461fa08f84ae76d800f85d2dd1e/skills/gpt-image/SKILL.md#L145-L147). The gallery credits [ZeroLu/awesome-gpt-image](https://github.com/ZeroLu/awesome-gpt-image) and individual contributors.
- **29 additions** from [wuyoscar/GPT-Image2-Skill at a43ac26](https://github.com/wuyoscar/GPT-Image2-Skill/tree/a43ac26e6bd26bd58fafefa49e789321c68192f4). The repository now carries an [MIT notice](licenses/wuyoscar-GPT-Image2-Skill-LICENSE). Keep the original CC BY attribution and any separate contributor terms with their respective material.

CC BY 4.0 includes a **No additional restrictions** condition. Preserve credit, link the license and indicate changes when redistributing that material.

## Second pack

[freestylefly/awesome-gpt-image-2](https://github.com/freestylefly/awesome-gpt-image-2) supplied [371 entries at 3b72a53](https://github.com/freestylefly/awesome-gpt-image-2/tree/3b72a5326010ffd9efedd3d57d2f292b13fff304) and [173 additions at 1622bb6](https://github.com/freestylefly/awesome-gpt-image-2/tree/1622bb6547f7044acfcc7391af548e72d1b47029). Keep its [MIT notice](licenses/freestylefly-awesome-gpt-image-2-LICENSE).

The [April 2026 project record](https://github.com/EddieTYP/image-prompt-library/blob/8c51ed96f0ec2dca820a3ac5a21bae781d30999e/sample-data/ATTRIBUTION.md) records permission from the maintainer to include an earlier collection as sample data. The maintainer also agreed in April 2026 to credited demo use. Coverage of later additions and of individual third-party works is unconfirmed. The [upstream statement](https://github.com/freestylefly/awesome-gpt-image-2/blob/1622bb6547f7044acfcc7391af548e72d1b47029/docs/disclaimer.md) identifies community sources, including YouMind and OpenNana, and reserves the rights of individual creators. Check the linked work's terms before reusing it elsewhere.

## Changes in Image Prompt Library

We selected examples, grouped them by subject, edited display titles and supplied translations. The sample packs preserve source prompts and image files. In the demo, images are resized and converted to WebP. The illustrated guides use crops and shorter captions. See the [screenshot credits](https://github.com/EddieTYP/image-prompt-library/blob/main/docs/assets/guide/CREDITS.md).

## Distribution review

Check the original author, any reference images, translations, screenshots and the intended use of each work. For new collections with unclear rights, share only the source directory. The website review is specific to the recorded collection and does not grant rights to reuse individual works. A repository license alone may leave individual works outside its scope.

Before committing, run `python scripts/check-sample-distribution.py source` against the proposed Git index. Keep local previews and installer manifests outside the tracked tree. The approved website text and source references live in `frontend/collection/`. Never include private library exports. Ignoring an existing file does not untrack it or change historical releases.

The public demo and installer have separate review records in `sample-data/distribution.json`. Check each surface before publication.

| Command | Scope |
| --- | --- |
| `python scripts/check-sample-distribution.py demo` after `npm run build:demo` | The 30-work offline demo |
| `python scripts/check-sample-distribution.py community` after the Pages build | The 735-work online collection, credits and web images |
| `python scripts/check-sample-distribution.py installer` | The installer’s sample notices and the importer that selects and verifies optional downloads |

Record the matching `sha256` and an HTTPS `evidence` link only after review. A pending record keeps the existing Pages site in place or stops the release before assets change. Keep private correspondence outside the repository. An installer review does not authorize republishing the optional packs. Review external archives, screenshots and any separate source directory before sharing them.
