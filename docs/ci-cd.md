# GitHub CI/CD administrator setup

Repository files define the workflows, but GitHub branch protection and Auto-merge are repository settings. An administrator must complete the following in the GitHub web UI once.

## Protect `main`

In **Settings → Branches** (or **Settings → Rules → Rulesets**), create a rule for `main` that:

1. Requires a pull request before merging.
2. Requires at least **one approving review** from a maintainer. To make this enforceable, list the maintainers in `CODEOWNERS` and enable **Require review from Code Owners** for the protected paths.
3. Requires **`GitGlass CI / Quality (test and build)`**, with the branch up to date before merging. The same check lints, type-checks, tests with coverage, builds EXE/ZIP and verifies checksums and updater metadata on every PR; no additional required-check name is needed for packaging or for the quality gates.
4. Blocks direct pushes to `main`. If the UI offers it, restrict pushes so no ordinary contributor can push directly, and apply the rule to administrators / disallow bypassing.
5. Optionally requires resolved conversations; this is recommended for reviewable changes.

Release commits follow the same rule. See the [release PR and tagging instructions](releasing.md#end-to-end-flow).

Do not configure a bot account to bypass this rule. The repository workflow files cannot enforce these GitHub settings on their own.

## What the required check runs

The [CI workflow](../.github/workflows/ci.yml) runs on `windows-2022` for pull requests targeting `main` and pushes to `main`. The same checks cover documentation and code changes. Four independent Windows runners split the full Vitest suite. The [shard configuration](../tests/support/vitest-shard.config.mjs) uses file size within each test group to spread the largest Git fixtures across runners. Each shard uploads one Vitest blob for this run with one-day retention.

The required job runs even if a shard fails. It rejects an incomplete matrix first. The [inventory check](../tests/support/complete-suite.mjs) compares the reports with a fresh discovery of the full suite and rejects missing, duplicate or unexpected test files. Only the combined result is subject to the global coverage thresholds.

| Step | Command | What it checks |
| --- | --- | --- |
| Install | `npm ci` | Install dependencies from the lockfile. |
| Lint | `npm run lint` | ESLint reports zero errors. |
| Type-check | `npm run typecheck` | TypeScript checks the files in [tsconfig.json](../tsconfig.json). |
| Test shards | `npx vitest run --coverage --config tests/support/vitest-shard.config.mjs --shard=N/4` | Each runner executes its files once with V8 coverage. See the workflow for the report options. |
| Merge reports | `npx vitest run --coverage --mergeReports=output/reports` | Check the combined coverage without running tests again. Statements, branches, functions and lines must each reach 50%. |
| Package | `npm run dist:win` | Build the renderer, NSIS installer and ZIP, then generate checksums. |
| Verify | `npm run verify:release` | Check the artifacts, checksums and update metadata. |
| Smoke test | `npx vitest run tests/ui/electron-shell.test.cjs` | Launch the packaged application and check the Windows shell. |

## Enable native Auto-merge

In **Settings → General → Pull Requests**, enable **Allow auto-merge**. Then an author or maintainer can select Auto-merge on an individual PR. GitHub merges it only after the required approval and CI check pass; it does not force a merge or bypass the branch rule.

## Enable publishing

A maintainer pushes the [release tag](releasing.md#tag-the-merged-commit) after the PR merges. This triggers [Publish Release](../.github/workflows/publish-release.yml) without a separate personal access token.

Under **Settings → Actions → General**, allow repository Actions to run and do not grant broad default write permissions. The workflows request their own minimal permissions: CI reads contents, the Windows build job reads contents, and only the final GitHub Release job gets `contents: write`.

## Optional Windows signing

No signing secret is required: unsigned EXE/ZIP builds remain valid. When signing is introduced, add only encrypted Actions secrets such as `CSC_LINK` and `CSC_KEY_PASSWORD`; never commit a certificate, private key, password, or real local path. Update the release workflow in the same reviewed PR that enables signing.
