<p align="center">
  <img src="public/logo.svg" width="88" alt="GitGlass logo" />
</p>

<h1 align="center">GitGlass</h1>

<p align="center"><strong>An open-source Git GUI for Windows that shows the commands behind your clicks.</strong></p>

<p align="center">Review diffs, stage individual hunks, manage branches, and browse commit history. GitGlass runs your local Git and records commands and results in the Command Ledger.</p>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://github.com/chukui2005/GitGlass/releases/latest">Download for Windows x64</a> · <a href="docs/assets/readme/workflow.mp4">Watch the 15-second demo</a></p>

<!-- section:hero -->

[![GitGlass reviewing a change to theme.ts](docs/assets/readme/workflow-cover.png)](docs/assets/readme/workflow.mp4)

**15 seconds · 1080p · 60 fps · MP4** — Click the cover to follow one change from the diff to the Command Ledger and into commit history. The demo uses a development build in Chinese. The stable release may look different.

<!-- section:why-gitglass -->
## Why GitGlass

Fixed a bug and added temporary logging in the same file? Stage just the hunk with the fix, then review the staged diff to see exactly what will go into the commit.

Wondering what **Pull** does? Preview the plan before running it, then inspect the arguments and output of `git pull --ff-only` in the Command Ledger. If the branches have diverged, the pull stops so you can decide how to reconcile them.

<!-- section:features -->
## Features

### Transparent execution

- Distinguish your actions from background reads. Inspect command arguments, working directory, output, and exit status.
- Expand a failed command to copy the command or diagnostic output for troubleshooting.

### Everyday workspace

- Open repositories in tabs. Use **Ctrl+Tab** to return to a draft, file or history view without disturbing staged changes.
- If a tab is offline or its folder was replaced, verify the path and use **Select draft** to copy the text manually. Reconnect the original worktree and choose **Retry opening**. Closing the tab never deletes the folder.
- Open **Manage worktrees** from the branch menu to check out another branch in a separate folder. Preview the command before creating, locking, unlocking or removing a worktree.
- For an unavailable worktree, check the original path and Git’s reason. Reconnect the drive or verify the link in Git, then choose **Recheck**. This rereads all entries without unlocking or removing anything.
- Stage selected lines, hunks, or entire files, select multiple files, unstage changes, and commit.
- With more than 100 files in a group, filter by relative path and press **Page Up / Page Down** in the filter to browse. **Select page** keeps earlier selections. **Stage selected** includes checked files on all pages, up to 200 files and 8,192 path characters per operation.
- Create, switch, and merge local branches. Preview fetch, pull, and push operations.
- Use Git stash to set unfinished changes aside and reapply them when you return.

### History and review

- Filter commit history by keyword, author, branch, or file. Follow the history of a single file.
- Compare two commits and inspect change statistics, file lists, and line-by-line diffs.

### Safety and recovery

- Review the diff and type the filename before discarding unstaged changes to a tracked file.
- Create a rescue branch from an earlier position in the Git reflog.
- GitGlass leaves force pushes, remote branch deletion, and `git reset --hard` out of the GUI.

<!-- section:download -->

## Download and install

The [latest stable release](https://github.com/chukui2005/GitGlass/releases/latest) includes a Windows x64 installer and a portable ZIP.

Git must be on your PATH. Windows builds are unsigned, so SmartScreen may show an “Unknown publisher” warning.

### NSIS installer

1. Download the Windows installer from the Releases page.
2. Run it and choose an installation directory if needed.
3. Start GitGlass from the Start menu or the desktop shortcut.

### ZIP package

1. Download the Windows ZIP package from the Releases page.
2. Extract it to a folder you control.
3. Double-click `GitGlass.exe`.

### Git prerequisite

Confirm Git is available before opening a repository:

```powershell
git --version
```

If Git is missing, GitGlass will prompt you to install Git. GitGlass does not bundle Git.

<!-- section:screenshots -->

## Command Ledger

![GitGlass Command Ledger showing a successful git add operation](docs/assets/readme/command-ledger.png)

After a user action, the Command Ledger keeps the actual command, its source, working directory, result, and exit status available for review. Technical output stays collapsed unless you need it.

<!-- section:development -->

## Development

Install Git and the Node.js version in [.node-version](.node-version). Run these commands from the repository root.

```powershell
npm ci
npm run prepare:electron
npm run dev
```

[Documentation](docs/README.md) · [Behavior specs](docs/README.md#功能索引) · [Contributing](CONTRIBUTING.md) · [Releasing](docs/releasing.md)

<!-- section:security -->
## Security boundaries

GitGlass runs Git locally without a GitGlass account. Fetch, pull, and push communicate with your configured remote. Check paths, remote URLs, and command output for sensitive information before sharing diagnostics.

Session restore is off by default. In Settings, enable **Restore repository tabs and views at startup** to save open paths, tab order and views. To keep commit drafts too, select **Also restore protected commit drafts**. Windows protects draft text for your current account. Keep the original GitGlass profile. Copying the session file alone to a new profile can leave drafts unreadable. Paths and views stay readable in the [local session file](docs/architecture.md#startup-and-workspace-state). Turning off draft restore removes saved session drafts and keeps your current edits in the window.

Please report security concerns through [GitHub Issues](https://github.com/chukui2005/GitGlass/issues).

<!-- section:license -->

## License

Licensed under the [Apache License 2.0](LICENSE).
