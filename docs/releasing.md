# Releasing GitGlass

[Documentation](README.md) · [CI and repository settings](ci-cd.md) · [Application updates](updates.md)

Merging a PR updates `main`. Pushing a `v*` tag starts publishing. The release commit goes through a PR like any other change.

## End-to-end flow

### Prepare the release PR

Start with a clean working tree. Choose a [version](#version-policy) higher than the one in `package.json`. Replace the example value below before running the commands.

```powershell
$version = '0.6.14'
git fetch origin main --tags
if ($LASTEXITCODE -ne 0) { throw 'Fetch failed' }
git switch -c "chore/release-$version" origin/main
if ($LASTEXITCODE -ne 0) { throw 'Could not create the release branch' }
npm run release -- $version --no-tag --dry-run
```

Review the proposed version, previous tag and changelog. For an explicit Beta, set `$version` to a value such as `0.6.14-beta.1` before creating the branch. For a dated Beta, use a plain version and add `--beta` to both release commands. Combining `--beta` with an explicit prerelease fails validation.

```powershell
npm run release -- $version --no-tag
if ($LASTEXITCODE -ne 0) { throw 'Release preparation failed' }
git show --stat HEAD
git push -u origin HEAD
```

The [release helper](../scripts/release.mjs) updates `package.json`, `package-lock.json` and `CHANGELOG.md`, then commits `chore(release): <version>`. With `--no-tag`, it leaves tagging to the maintainer. Open a PR against `main`, wait for approval and the [required check](ci-cd.md#what-the-required-check-runs), then use **Rebase and merge**.

### Tag the merged commit

Copy the full commit hash from the merged PR. Use the exact version in that commit, including any generated Beta suffix. Check both the commit and version before tagging. If another PR has landed since the release PR, the release commit may be behind the tip of `main`.

```powershell
git fetch origin main --tags
if ($LASTEXITCODE -ne 0) { throw 'Fetch failed' }
$commit = Read-Host 'Merged release commit SHA'
$version = Read-Host 'Released package version without v'
if ($commit -notmatch '^[0-9a-f]{40}$') { throw 'Expected a full commit SHA' }
git merge-base --is-ancestor $commit origin/main
if ($LASTEXITCODE -ne 0) { throw 'Release commit missing from origin/main' }
$package = git show "${commit}:package.json" | ConvertFrom-Json
if ($package.version -cne $version) { throw 'Release version mismatch' }
git show -s --format='%h %s' $commit
```

Once the subject and version match the merged release PR, push only its annotated tag. Avoid `--follow-tags` here because it can include other tags.

```powershell
git tag -a "v$version" -m "GitGlass v$version" $commit
if ($LASTEXITCODE -ne 0) { throw 'Tag creation failed' }
git push origin "refs/tags/v$version"
```

### Verify publication

Watch [Publish Release](../.github/workflows/publish-release.yml). Its Windows job builds and verifies five non-empty assets, the tag/package version, EXE and ZIP checksums, and the installer metadata in `latest.yml`. The publishing job uploads the verified assets to a draft before making it public. Tags with a prerelease suffix produce GitHub prereleases.

The published assets are:

- `GitGlass-Setup-<version>-x64.exe`
- `GitGlass-<version>-win-x64.zip`
- `GitGlass-Setup-<version>-x64.exe.blockmap`
- `latest.yml`
- `SHA256SUMS.txt`

The package command retains `--publish never`; electron-builder never uploads artifacts directly.

`latest.yml` and the EXE must come from the same build. The Windows NSIS updater reads the manifest and checks SHA-512 before offering installation. Keep the blockmap with the release so differential downloads work; the updater can fall back to a full download. GitHub provider prereleases use the GitHub release flag; `latest.yml` is intentionally also included in Beta releases (the provider supports this fallback). Do not change the installed application ID, owner/repository or artifact naming without planning compatibility for existing clients.

The first version with an updater must be installed manually once. Previous builds have no update code. Windows ZIP builds remain manual downloads; only NSIS installs receive the `resources/gitglass-installed` marker required to enable in-app updates. See [in-app updates and acceptance](updates.md).

## Version policy

Maintainers choose the version. The release helper reads `package.json` and updates the lockfile to match.

1. GitGlass stays on `0.x`. Increment the patch number for ordinary releases. Reserve a minor version change such as `0.6 → 0.7` for breaking changes. Moving to `1.0.0` requires an explicit project decision.
2. Each release includes the changes merged through its release commit. The number of features does not affect the size of the version increment.
3. Leave version fields and `CHANGELOG.md` to the release helper in the release PR.
4. Never reuse a tag that has produced release assets. Fix build issues through a PR and cut the next version. Only a tag with no release and no artifacts may be removed.
5. Choose one Beta format. An explicit version such as `0.6.14-beta.1` preserves the requested number. The `--beta` flag generates `<version>-beta.<YYYYMMDD>.<n>` using the UTC date and existing tags.

## One-time administrator checklist

Complete the repository settings in [CI/CD setup](ci-cd.md) before relying on this flow. In particular:

- Protect `main`, require `GitGlass CI / Quality (test and build)`, and PR-only merges. With PR-only merges the release commit itself must travel through a pull request; see [the release PR](#prepare-the-release-pr).
- Enable GitHub native Auto-merge if you want it per PR.
- No release token is required. The tag is pushed from a developer machine, so `Publish Release` is triggered by a normal push event.
- Keep Actions workflow permissions limited. The publishing workflow is read-only by default: its Windows build job has read-only access, and only the final job that creates the GitHub Release gets `contents: write`.

## Local Windows package check

Before changing packaging-related code, validate locally:

```powershell
npm ci
npm run dist:win
npm run verify:release
```

This creates the same ignored `release/` files listed above but does not tag, publish, or upload anything. Do not commit `dist/`, `release/`, or `node_modules/`.

Electron downloads its runtime lazily. `pretest` and `prepack:win` run `npm run prepare:electron` (`install-electron`) before tests or packaging, because electron-builder uses the pinned runtime in `node_modules/electron/dist`, which `npm ci` alone does not populate.

## Optional code signing

Unsigned Windows builds remain supported. Code signing is an optional future enhancement, not a requirement for CI success. When a certificate is available, store it only as GitHub Actions secrets such as `CSC_LINK` and `CSC_KEY_PASSWORD`, and update the publishing workflow to pass them to electron-builder. Never commit certificates, private keys, real certificate paths, or their passwords.

## Troubleshooting

- **A normal PR did not publish:** expected. Publishing only happens when a `v*` tag is pushed.
- **`npm run release` refuses to run** — Check for uncommitted files, a version at or below the current one, or an existing tag. On a release branch, include `--no-tag` even for a dry run.
- **Tag exists but no GitHub Release:** inspect the `Publish Release` run for that tag. The workflow refuses to continue when the tag and `package.json` version differ.
- **The tag points at the wrong commit** — Compare the tag’s commit hash with the merged release PR. Follow the [tag policy](#version-policy) before correcting an unpublished tag.
- **A tag’s build failed** — Inspect the failed step. Re-running the same tag builds the same source. If a source change is needed, merge a fix and release the next version.
- **Release creation is forbidden:** verify the job-level `contents: write` permission and the repository Actions policy. Do not broaden permissions for the PR CI workflow.
- **electron.exe is missing:** check the `prepare:electron` / `prepack:win` logs. Run `npm run prepare:electron` before packaging; do not assume `npm ci` downloaded it.
- **The publishing job cannot find an asset:** reproduce with `npm ci` and `npm run dist:win`, then check that electron-builder emits the EXE, ZIP, blockmap and `latest.yml`, and that the checksum script writes `SHA256SUMS.txt`.
- **Release notes look wrong** — The changelog uses Conventional Commit subjects since the highest version tag at or below the current package version, including prereleases. Check the fetched tags and dry-run output. GitHub generates the public release notes separately.
