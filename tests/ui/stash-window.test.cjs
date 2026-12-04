const path = require('node:path')

// 真 Electron 窗口 + 真实临时仓库：保存 Stash（含未跟踪文件）→ 切到另一条分支
// → 切回 → 应用。探针复用生产 GitCommandService / RepositoryService / StashService，
// 因此界面走的是真实的校验、argv 构造与命令账本。
const { buildApplication, runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

let summary
function readSummary() {
  if (summary) return summary
  buildApplication()
  summary = JSON.parse(runProbe('stash-window.cjs', '[STASH-WINDOW] '))
  return summary
}

describe('v0.6.11 stash window probe (real Electron)', () => {
  it('saves, switches away and back, then applies the stash through the real UI', () => {
    const data = readSummary()

    // 保存：预览命令与真实执行的命令都带了说明与 --include-untracked。
    expect(data.saveCommand).toContain('stash push --include-untracked -m')
    expect(data.saveCommand).toContain(data.stashMessage)
    expect(data.savePreviewMentions).toEqual({ repository: true, untracked: true, message: true })

    // 应用：按完整提交 ID 寻址；勾选「恢复暂存状态」后命令带上 --index。
    expect(data.applyCommandWithoutIndex).toBe(`git stash apply ${data.stashId}`)
    expect(data.applyCommand).toBe(`git stash apply --index ${data.stashId}`)
    expect(data.applyCommand).not.toContain('stash@{')
    expect(data.applyFactsNameEntry).toBe(true)

    // 切分支往返后仍回到 main，应用后工作区与索引恢复到保存前。
    expect(data.branchAfterRoundTrip).toBe('main')
    expect(data.before.status).toBe('MM a.txt\n?? notes.md\n')
    expect(data.after.status).toBe(data.before.status)
    expect(data.applyNotice).toContain('已应用 Stash')
    expect(data.applyOk, data.applyError).toBe(true)
    expect(data.restored).toBe(true)
    expect(data.bytesRestored).toBe(true)
    // apply 保留条目：首版不做 drop。
    expect(data.entriesAfterApply).toEqual([data.stashId])
    expect(data.conflictedPathsRendered).toBe(0)

    // 账本：两次用户写入，argv 就是界面上核对过的那条命令。
    expect(data.ledger).toEqual([
      { intent: 'Apply stash', argv: ['git', 'stash', 'apply', '--index', data.stashId], ok: true, rejected: false },
      { intent: 'Save stash', argv: ['git', 'stash', 'push', '--include-untracked', '-m', data.stashMessage], ok: true, rejected: false },
    ])
    expect(data.userIntents).toEqual(expect.arrayContaining(['Save stash', 'Apply stash']))
    expect(data.screenshotBytes).toBeGreaterThan(10_000)
  }, 240_000)
})
