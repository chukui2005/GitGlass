const path = require('node:path')

// 交互式变基的真窗口验收：真 Electron + 真实临时仓库。
//
// 探针（tests/support/rebase-window.cjs）走生产 InteractiveRebaseService，因此这里
// 断言的是「界面 → 服务 → 真实 Git」整条链路：计划、fixup、真实改写结果、冲突、
// 重启后仍能识别，以及中止后原 HEAD 与文件恢复。
const { buildApplication, runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

let summary
function readSummary() {
  if (summary) return summary
  buildApplication()
  summary = JSON.parse(runProbe('rebase-window.cjs', '[REBASE-WINDOW] '))
  return summary
}

describe('interactive rebase acceptance (real Electron)', () => {
  // 探针要构建一次 dist、跑两个真实场景（含一次窗口重启），比默认 20 秒长。
  it('rewrites, conflicts, survives a restart and aborts back to the original HEAD', () => {
    const data = readSummary()
    const { fixture, initialPlan, fixupPlan, notice, planGone, after, originalHeadRecoverable, executed } = data.scenarioA

    // ---- A. 计划：界面显示的就是主进程按真实范围算出的东西。
    expect(initialPlan.heading).toBe('在 main 上改写 3 个提交')
    expect(initialPlan.facts['基点']).toContain(fixture.base.slice(0, 7))
    expect(initialPlan.facts['当前分支']).toBe('main')
    expect(initialPlan.facts['原 HEAD']).toContain(fixture.head.slice(0, 7))
    expect(initialPlan.entries.map((entry) => entry.subject)).toEqual(['feat: one', 'feat: two', 'feat: three'])
    expect(initialPlan.command).toBe(`git rebase --interactive --no-autostash --no-autosquash -- ${fixture.base} main`)
    // 原样顺序不会改写任何提交：确认被禁用并说明原因。
    expect(initialPlan.confirmDisabled).toBe(true)
    expect(initialPlan.hint).toContain('计划没有任何变化')

    // ---- B. fixup：第二条合入第一条，界面写明目标提交。
    expect(fixupPlan.entries[1].note).toBe(`fixup：合入 ${fixture.first.slice(0, 7)}（保留它的说明）`)
    expect(fixupPlan.confirmDisabled).toBe(false)
    expect(fixupPlan.todo).toContain(`fixup ${fixture.second}`)

    // ---- C. 真实结果：顺序、说明与文件内容都以 Git 为准。
    expect(notice).toContain('已按计划改写')
    expect(planGone).toBe(true)
    expect(after.subjects).toEqual(['feat: one', 'feat: three'])
    expect(after.hashes).toHaveLength(2)
    expect(after.hashes).not.toContain(fixture.first)
    expect(after.a).toBe('one\n')
    expect(after.b).toBe('two\n')
    expect(after.c).toBe('three\n')
    expect(after.status).toBe('')
    expect(after.rebaseStateLeft).toBe(false)
    // 原 HEAD 仍可通过 reflog 找回；账本里只有一条真实的 rebase 命令。
    expect(originalHeadRecoverable).toBe(true)
    expect(executed).toEqual([
      { argv: ['git', 'rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', fixture.base, 'main'], ok: true, exitCode: 0 },
    ])

    // ---- D. 冲突：真实索引与真实 rebase 状态。
    const conflict = data.scenarioB
    expect(conflict.conflictState.unmerged).toEqual(['shared.txt'])
    expect(conflict.conflictState.rebaseMergeExists).toBe(true)
    expect(conflict.conflictState.rebaseHeadExists).toBe(true)
    expect(conflict.conflictState.headName).toBe('refs/heads/main')
    expect(conflict.conflictState.onto).toBe(conflict.fixture.base)
    expect(conflict.conflictState.hasMarkers).toBe(true)
    // 变基没有 MERGE_HEAD：绝不出现「继续合并」。
    expect(conflict.continueMergeButton).toBe(false)
    expect(conflict.banner).toContain('变基已暂停')
    expect(conflict.recovery).toEqual({
      commit: conflict.fixture.second,
      hint: '请先解决并暂存所有冲突文件。',
      actions: [['继续变基', true], ['跳过当前变基提交', false], ['中止变基', false]],
    })

    // ---- E. 重启后仍能识别：状态来自磁盘，不来自内存。
    expect(conflict.restartBanner).toContain('变基已暂停')
    expect(conflict.restartConflicts).toEqual(['选择冲突文件 shared.txt'])
    expect(conflict.restartRecovery).toEqual(conflict.recovery)
    expect(conflict.previews).toEqual({
      skipCommand: 'git rebase --skip',
      abortCommand: 'git rebase --abort',
      unresolved: 'shared.txt',
      continueCommand: 'git rebase --continue',
      stoppedCommit: conflict.fixture.second,
    })

    // ---- F. 中止：原 HEAD 与文件内容恢复，变基状态消失。
    expect(conflict.afterAbort.head).toBe(conflict.fixture.head)
    expect(conflict.afterAbort.content).toBe('second\nline2\nline3\n')
    expect(conflict.afterAbort.status).toBe('')
    expect(conflict.afterAbort.rebaseMergeExists).toBe(false)
  }, 240_000)

  it('blocks an ignored local file and pins the rewrite to the previewed branch', () => {
    const data = readSummary()

    // ---- G. 被忽略的本地文件：预览就拒绝，文件与 HEAD 都不动，也没有启动 Git。
    const ignored = data.scenarioC
    expect(ignored.alert).toContain('变基会覆盖或删除被忽略的本地文件或符号链接')
    expect(ignored.alert).toContain('old.txt')
    expect(ignored.confirmGone).toBe(true)
    expect(ignored.after.old).toBe('LOCAL')
    expect(ignored.after.head).toBe(ignored.fixture.head)
    expect(ignored.after.status).toBe('')
    expect(ignored.after.rebaseState).toBe(false)
    expect(ignored.rebaseCommands).toBe(0)

    // ---- H. 分支固定：计划命令点名预览分支，改写只落在 main 上。
    const pinned = data.scenarioD
    expect(pinned.command).toBe(`git rebase --interactive --no-autostash --no-autosquash -- ${pinned.fixture.base} main`)
    expect(pinned.after.branch).toBe('main')
    expect(pinned.after.mainSubjects).toEqual(['feat: two', 'feat: one'])
    // side 仍指向预览前的提交，没有跟着被改写。
    expect(pinned.after.side).toBe(pinned.after.sideBefore)
    expect(pinned.after.sideSubjects).toEqual(['feat: one', 'feat: two'])
    expect(pinned.after.main).not.toBe(pinned.after.side)
  }, 240_000)

  it('refuses a rewrite when another commit lands after the write gate', () => {
    const data = readSummary()
    const late = data.scenarioE
    // 序列编辑器拒绝：应用报告「放弃这次变基」，绝不报告成功。
    expect(late.notice).toContain('放弃这次变基')
    expect(late.notice).toContain('仓库未改动')
    expect(late.succeeded).toBe(0)
    // 面板保留，用户可以直接重新预览。
    expect(late.planStillOpen).toBe(true)
    // 新提交仍是分支 tip，late.txt 与索引都在，没有变基状态。
    expect(late.after.branch).toBe('main')
    expect(late.after.subject).toBe('feat: late commit')
    expect(late.after.late).toBe('LATE\n')
    expect(late.after.lateTracked).toBe('late.txt')
    expect(late.after.status).toBe('')
    expect(late.after.rebaseMerge).toBe(false)
    expect(late.after.rebaseApply).toBe(false)
    // late.txt 的提交确实在分支上：HEAD 不是预览时的提交。
    expect(late.after.head).not.toBe(late.fixture.head)
  }, 240_000)

  it('refuses when a pre-rebase hook creates an ignored file', () => {
    const data = readSummary()
    const hook = data.scenarioF
    // 序列编辑器在 Git 接手后拒绝：应用报告「放弃这次变基」，绝不报告成功。
    expect(hook.notice).toContain('放弃这次变基')
    expect(hook.notice).toContain('仓库未改动')
    expect(hook.succeeded).toBe(0)
    expect(hook.planStillOpen).toBe(true)
    // 钩子确实写出了文件，而它原样保留：字节、索引与分支引用都没有被改动。
    expect(hook.after.old).toBe('LOCAL-FROM-HOOK')
    expect(hook.after.oldTracked).toBe('')
    expect(hook.after.head).toBe(hook.fixture.head)
    expect(hook.after.branch).toBe('main')
    expect(hook.after.status).toBe('')
    expect(hook.after.rebaseMerge).toBe(false)
    expect(hook.after.rebaseApply).toBe(false)
  }, 240_000)
})
