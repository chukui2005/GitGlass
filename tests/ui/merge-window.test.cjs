const path = require('node:path')

// 真 Electron 窗口 + 真实临时 Git 仓库：预览并合并 → 冲突 → 重启窗口 → 恢复冲突视图 →
// 解决并继续；第二个场景：冲突后中止。探针复用生产 RepositoryService / MergeService，
// 每个检查点都用一次独立的 Git 读取核对真实状态。
const { buildApplication, runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

let summary
function readSummary() {
  if (summary) return summary
  buildApplication()
  summary = JSON.parse(runProbe('merge-window.cjs', '[MERGE-WINDOW] '))
  return summary
}

const shortHash = (value) => String(value || '').slice(0, 7)

describe('v0.6.11 merge and conflicts (real window)', () => {
  it('previews, conflicts, restarts, resolves and continues through the UI', () => {
    const { scenarioA } = readSummary()
    const fixture = scenarioA.fixture
    // 发起：计划里是固定 argv，预览同时记录双方提交 ID。
    expect(scenarioA.plannedCommand).toBe('git merge --no-edit --no-overwrite-ignore -- refs/heads/topic')
    expect(scenarioA.previewFacts).toEqual(expect.arrayContaining([shortHash(fixture.main), shortHash(fixture.topic)]))
    expect(scenarioA.headBeforeMerge).toBe(fixture.main)

    // 冲突：界面、通知与真实索引说的是同一件事。
    expect(scenarioA.conflictNotice).toContain('冲突面板')
    expect(scenarioA.conflictCodes).toContain('UU')
    expect(scenarioA.continueDisabled).toBe(true)
    expect(scenarioA.abortEnabled).toBe(true)
    expect(scenarioA.hintWhileConflicted).toContain('解决并暂存')
    expect(scenarioA.mergeHeadAfterConflict).toBe(fixture.topic)
    expect(scenarioA.unmergedAfterConflict).toEqual(['shared.txt'])

    // 重启窗口后冲突视图自己回来：状态来自 Git，不来自渲染层内存。
    expect(scenarioA.afterRestart).toEqual({ listed: true, continueDisabled: true, abortEnabled: true })
    // 从历史审查跳回冲突列表时，焦点落在第一个冲突文件上。
    expect(scenarioA.focusAfterJump).toBe('选择冲突文件 shared.txt')

    // 解决并暂存后索引真的干净了，继续合并才可用。
    expect(scenarioA.stagedNotice).toContain('已标记为已处理')
    expect(scenarioA.unmergedAfterStage).toBe('')
    expect(scenarioA.mergeCommit.message.startsWith('Merge branch ')).toBe(true)
    expect(scenarioA.mergeCommit.message).toContain('refs/heads/topic')
    expect(scenarioA.mergeCommit.parents).toHaveLength(3)
    expect(scenarioA.mergeCommit.parents[1]).toBe(fixture.main)
    expect(scenarioA.mergeCommit.parents[2]).toBe(fixture.topic)
    expect(scenarioA.mergeCommit.mergeHeadExists).toBe(false)
    expect(scenarioA.mergeCommit.status).toBe('')
    expect(scenarioA.conflictScreenshot).toBeGreaterThan(10_000)
    expect(scenarioA.finalScreenshot).toBeGreaterThan(10_000)
  }, 180_000)

  it('writes the merge and the staging into the ledger with their real argv', () => {
    const { scenarioA } = readSummary()
    // 「重启窗口」换了一个渲染进程，所以重启前的合并记录单独读一次。
    expect(scenarioA.mergeRecords).toEqual([
      { intent: 'Merge branch', argv: ['git', 'merge', '--no-edit', '--no-overwrite-ignore', '--', 'refs/heads/topic'], ok: false, rejected: false },
    ])
    const byIntent = (intent) => scenarioA.userRecords.filter((record) => record.intent === intent)
    expect(byIntent('Stage file').map((record) => record.argv)).toEqual([['git', 'add', '--', 'shared.txt']])
    expect(byIntent('Continue merge').map((record) => record.argv)).toEqual([['git', 'commit', '--no-edit', '--cleanup=strip']])
    for (const record of scenarioA.userRecords) {
      expect(record.rejected).toBe(false)
      expect(record.ok).toBe(true)
    }
  })

  it('aborts a conflicted merge back to the real pre-merge state', () => {
    const { scenarioB } = readSummary()
    const fixture = scenarioB.fixture
    expect(scenarioB.plannedCommand).toBe('git merge --no-edit --no-overwrite-ignore -- refs/heads/topic')
    expect(scenarioB.beforeAbort.head).toBe(fixture.main)
    expect(scenarioB.beforeAbort.mergeHead).toBe(fixture.topic)
    expect(scenarioB.beforeAbort.content).toContain('<<<<<<<')
    expect(scenarioB.beforeAbort.status).toContain('UU')

    // 中止先预览影响范围，确认后才执行固定命令。
    expect(scenarioB.abortCommand).toBe('git merge --abort')
    expect(scenarioB.abortPreview).toEqual(expect.arrayContaining([shortHash(fixture.main), shortHash(fixture.topic)]))
    // 中止结束这次合并：状态横幅收起，界面回到「仓库已回到正常状态」。
    expect(scenarioB.abortNotice).toContain('已回到正常状态')

    expect(scenarioB.afterAbort.head).toBe(scenarioB.beforeAbort.head)
    expect(scenarioB.afterAbort.status).toBe('')
    expect(scenarioB.afterAbort.content).toBe('main\n')
    expect(scenarioB.afterAbort.mergeHeadExists).toBe(false)
    expect(scenarioB.afterAbort.unmerged).toBe('')
    expect(scenarioB.abortRecords).toEqual([{ argv: ['git', 'merge', '--abort'], ok: true }])
    expect(scenarioB.screenshot).toBeGreaterThan(10_000)
  })
})
