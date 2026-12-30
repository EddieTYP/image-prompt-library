# Contributing

Thanks for considering a contribution to Image Prompt Library.

This project is a Local-first prompt/image reference manager. Please preserve the privacy-first design: user runtime data belongs on the user's device and should not be committed, uploaded, or sent to third-party services by default.

## License model

By submitting code, you agree to license your contribution under the [MIT License](LICENSE). Only contribute code you have the right to license.

Sample data and third-party assets are licensed separately. Include the original source, credit, terms and evidence of permission for each intended use. If permission is unclear, submit a source link only.


## Local setup

```bash
./scripts/setup.sh
./scripts/dev.sh
```

For single-service local mode:

```bash
./scripts/start.sh
```

## Run tests

Before opening a PR, run:

```bash
source .venv/bin/activate
python -m pytest -q
npm run test:frontend
npm run build
```

If you have a running local server, also run:

```bash
./scripts/smoke-test.sh
```

## Release assets

### Prepare the release notes

Update [the changelog](CHANGELOG.md) and the links in all three READMEs. For a curated GitHub release, follow [the v0.13.0 example](docs/releases/v0.13.0.md). Start the heading with the exact tag. Keep preview status above `<!-- release-notes -->` and put the publishable copy below it. Use simple inline Markdown links and images with descriptive alt text.

The release workflow pins relative links and images to the verified source commit. Readers will still see those files after promotion. In translations and the changelog, link to the [latest stable release](https://github.com/EddieTYP/image-prompt-library/releases/latest) instead of hard-coding the current release status.

The workflow compares the draft and published title and body with the reviewed text. Versions v0.13.0, v0.13.1 and v0.14.0 require reviewed notes. Other tags without a marked page keep GitHub's generated notes.

### Verify the candidate

Release tags must use `v<major>.<minor>.<patch>` with an optional SemVer prerelease suffix, such as `v1.2.3` or `v1.2.3-rc.1`. Build metadata (`+...`) is excluded from release asset filenames. Use a bare tag for a candidate intended for promotion.

Manual release workflow dispatches are candidate-only and must run from `main`. The workflow verifies the package and source commit before creating the exact tag. It uploads the archive, checksum and schema-v2 manifest to a draft. After checking the downloads and release text, it publishes a prerelease and leaves GitHub Latest unchanged.

If interrupted, rerun the same tag. A matching draft can replace only its expected assets. A complete, published prerelease gets a read-only verification. Resolve unexpected assets, incomplete published releases and tag mismatches before retrying.

Before promotion, run `Release candidate install update rollback smoke` with the current stable baseline. Windows, macOS and Ubuntu use default installation paths and compare both downloads with the verified release files. For v0.12.0, the test opens a saved card in the running candidate, verifies its automatic backup with v0.12.0 and checks the original picture and prompt again after recovery.

Leave the release marked as a prerelease if any platform fails. After every job passes, confirm the reviewed copy, file digests and release status. With release approval, promote the existing release with `prerelease=false` and `make_latest=true`. Verify that `/releases/latest` points to the same release ID and do not retag or re-upload the assets. Update the stable labels in the changelog, READMEs and guides.

Manual `scripts/package-release.sh --skip-build` runs must set `IMAGE_PROMPT_LIBRARY_SOURCE_SHA` to the exact 40-character commit for the controlled frontend build being packaged; normal release workflow runs set this automatically after building.

## Development guidelines

- Keep runtime data out of git:
  - `library/db.sqlite`
  - `library/db.sqlite-*`
  - `library/originals/`
  - `library/thumbs/`
  - `library/previews/`
  - `backups/`
- Avoid hardcoded absolute paths in public docs or scripts.
- Keep local agent state, QA captures, generated artifacts, machine-specific paths, usernames, credentials, and private prompts/images out of git.
- Treat `.agents/`, `.codex/`, `.codex-qa-*`, `.codebase-memory/`, `.qa-*`, `.superpowers/`, `docs/plans/`, and `docs/qa/` as local-only.
- Stage explicit paths only; never use `git add .` or `git add -A`.
- Before committing, inspect `git status --short`, `git diff --cached --name-status`, and `git diff --cached`.
- Before pushing, inspect `git diff --name-status origin/main...HEAD`.
- Keep `/media` limited to intended image media directories; never expose the SQLite DB or internal files.
- Prefer small, tested changes.
- Add regression tests for bug fixes and public-install behavior.
- Preserve the accepted browsing model: Explore is a Collection directory leading to natural-ratio discovery feeds; Library is adaptive masonry and owns selection and batch management.

## Reporting issues

When reporting a bug, include:

- OS and browser
- Python and Node versions
- Whether you use dev mode or `scripts/start.sh`
- Steps to reproduce
- Console/server error output if available
- Whether your library is empty, manually created, or imported

Do not attach private prompt/image data unless you intentionally want it public.
