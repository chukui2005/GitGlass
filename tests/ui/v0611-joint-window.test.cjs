const path = require('node:path')

// v0.6.11 联合验收：真 Electron 窗口 + 真实临时仓库，同时驱动 Stash 与合并/冲突。
//
// 只有两条线合并之后才会出现的那一段是重点：Stash 应用造成的索引冲突**没有**
// MERGE_HEAD，共用冲突视图必须能列出并解决它，同时不出现「继续合并 / 中止合并」；
// 真实进行中的合并则两者都在，继续前必须索引干净，中止必须回到合并前。
// 探针复用生产 GitCommandService / RepositoryService / StashService / MergeService。
const { buildApplication, runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

let summary
function readSummary() {
  if (summary) return summary
  buildApplication()
  summary = JSON.parse(runProbe('v0611-joint-window.cjs', '[V0611-JOINT] '))
  return summary
}

describe('v0.6.11 joint acceptance (real Electron)', () => {
  it('resolves a merge conflict after a restart and a stash conflict through the shared view', () => {
    const data = readSummary()

    // ---- A. 合并：计划是完整引用，执行后产生真实冲突，MERGE_HEAD 与未合并索引同时存在。
    expect(data.merge.plannedCommand).toBe('git merge --no-edit --no-overwrite-ignore -- refs/heads/topic')
    expect(data.merge.previewNamesCommitIds).toBe(true)
    expect(data.merge.afterConflict.codes).toEqual(['UU'])
    expect(data.merge.afterConflict.names).toEqual(['选择冲突文件 shared.txt'])
    expect(data.merge.afterConflict.continueDisabled).toBe(true)
    expect(data.merge.afterConflict.abortDisabled).toBe(false)
    expect(data.merge.mergeHeadAfterConflict).not.toBe('')
    // 重启后冲突视图自己恢复，可用性仍然来自真实状态。
    expect(data.merge.afterRestart.codes).toEqual(['UU'])
    expect(data.merge.afterRestart.names).toEqual(['选择冲突文件 shared.txt'])
    expect(data.merge.afterRestart.continueDisabled).toBe(true)
    expect(data.merge.afterRestart.abortDisabled).toBe(false)
    // 解决并暂存后才可以继续：合并提交有两个父提交，工作区干净，MERGE_HEAD 消失。
    expect(data.merge.continueEnabled).toBe(true)
    expect(data.merge.mergeCommit.parents).toEqual([data.mainHeadBeforeMerge, data.topicHead])
    expect(data.merge.mergeCommit.message).toBe("Merge branch 'refs/heads/topic'")
    expect(data.merge.mergedStatus).toBe('')
    expect(data.merge.afterContinue.mergeHead).toBe('')
    expect(data.merge.afterContinue.panelGone).toBe(true)

    // ---- B. 中止：真实 HEAD、文件与索引回到合并前。
    expect(data.abort.plannedCommand).toBe('git merge --no-edit --no-overwrite-ignore -- refs/heads/topic2')
    expect(data.abort.beforeAbortUnmerged).toEqual(['shared.txt'])
    expect(data.abort.afterAbort.head).toBe(data.abort.afterAbort.expectedHead)
    expect(data.abort.afterAbort.mergeHead).toBe('')
    expect(data.abort.afterAbort.unmerged).toEqual([])
    expect(data.abort.afterAbort.status).toBe('')

    // ---- C. Stash 应用冲突交给共用冲突视图：能看、能解决，但没有继续/中止。
    expect(data.stash.saveCommand).toContain('stash push -m')
    expect(data.stash.saveCommand).toContain(data.stash.message)
    expect(data.stash.applyCommand).toBe(`git stash apply ${data.stash.id}`)
    expect(data.stash.mergeHead).toBe('')
    expect(data.stash.conflict.codes).toEqual(['UU'])
    expect(data.stash.conflict.names).toEqual(['选择冲突文件 shared.txt'])
    // 没有 MERGE_HEAD：整块操作都不渲染。
    expect(data.stash.conflict.actions).toEqual([])
    // 冲突视图自己说明这些冲突来自别的操作。
    expect(data.stash.conflict.hints.join(' ')).toContain('其他操作')
    expect(data.stash.applyContextMentionsConflict).toBe(true)
    // apply 保留条目，冲突之后仍然可读、可再次应用。
    expect(data.stash.entriesAfterConflict).toEqual([data.stash.id])
    expect(data.stash.panelStillListsEntry).toBe(true)
    // 共用冲突视图解决同一个文件后，索引干净，面板消失。
    expect(data.stash.conflictPanelGone).toBe(true)

    // 账本：每一步用户写入都留了真实的 argv；产生冲突的命令如实记录失败退出。
    // 探针的账本住在 preload（渲染进程）里，重启窗口后从空开始，因此这里只剩重启之后的
    // 记录——生产环境账本在主进程，不受窗口重载影响。
    const recordsOf = (intent) => data.ledger.filter((record) => record.intent === intent)
    expect(recordsOf('Merge branch').map((record) => record.argv)).toEqual([
      ['git', 'merge', '--no-edit', '--no-overwrite-ignore', '--', 'refs/heads/topic2'],
    ])
    expect(recordsOf('Continue merge')[0].argv).toEqual(['git', 'commit', '--no-edit', '--cleanup=strip'])
    expect(recordsOf('Continue merge')[0].ok).toBe(true)
    expect(recordsOf('Abort merge')[0].argv).toEqual(['git', 'merge', '--abort'])
    expect(recordsOf('Abort merge')[0].ok).toBe(true)
    expect(recordsOf('Save stash')[0].ok).toBe(true)
    // 冲突不是「伪造成功」：合并与应用都如实记录了失败退出。
    expect(recordsOf('Merge branch')[0].ok).toBe(false)
    expect(recordsOf('Apply stash')[0].ok).toBe(false)
    expect(data.screenshotBytes).toBeGreaterThan(10_000)
  }, 360_000)
})
