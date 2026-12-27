// @vitest-environment jsdom
//
// 遴选单个提交（cherry-pick）的真渲染断言：在历史审查里选中一个提交后，右栏出现
// 「遴选此提交」→ 计划面（源提交 / 当前分支 / 固定命令 / 风险）→「确认遴选」才执行，
// 执行后按 Git 的真实结局（成功 / 冲突 / 空提交）收尾。
// 断言只看角色 / 可访问名称 / 可见文案，不读源码文本，也不用固定延时。
//
// 主进程契约（electron/cherry-pick-service.cjs）由假桥按同一份形状复刻：prepare 返回
// plan + preview，execute 回传 operationId 并给出 picked / conflict / empty 结局。
// 停在遴选状态时 `getState()` 会像真服务一样报告 `operation: 'cherry-pick'`
// （CHERRY_PICK_HEAD 还在），界面据此把恢复说明常驻显示。
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement } from 'react'
import { renderApp } from '../support/render-app.mjs'
import '../support/english-catalog.mjs'
import { I18nProvider, hasChinese, setActiveLanguage } from '../../src/i18n.js'
import { CherryPickContext } from '../../src/cherry-pick-panel.jsx'
import {
  commitDetailFixture,
  commitFixture,
  minutesAgo,
  repositoryState,
} from '../support/gitglass-fixtures.mjs'

const HEAD_COMMIT = commitFixture({
  hash: '1'.repeat(40),
  shortHash: '1111111',
  subject: '补上账本的耗时列',
  refs: ['HEAD -> main'],
  authoredAt: minutesAgo(3),
})
const SOURCE_COMMIT = commitFixture({
  hash: 'c'.repeat(40),
  shortHash: 'ccccccc',
  subject: '把遴选入口接进历史审查',
  parents: [HEAD_COMMIT.hash],
  authoredAt: minutesAgo(25),
})
// 合并提交有两条父提交：界面允许点开计划面，但主进程会阻止执行。
const MERGE_COMMIT = commitFixture({
  hash: 'd'.repeat(40),
  shortHash: 'ddddddd',
  subject: '合并 topic 分支',
  parents: ['2'.repeat(40), '3'.repeat(40)],
  authoredAt: minutesAgo(60),
})

const CHERRY_COMMAND = `git cherry-pick --no-edit -- ${SOURCE_COMMIT.hash}`
const EMPTY_REASON =
  '这个提交没有可应用的变更；Git 已停在遴选状态，请运行 git cherry-pick --skip 结束这次遴选，或 git cherry-pick --abort 放弃。'
const CONFLICT_REASON =
  '遴选产生了冲突；请在冲突面板解决并暂存冲突文件，然后在终端运行 git cherry-pick --continue 继续，或运行 git cherry-pick --abort 放弃。'
const UNCONFIRMED_REASON =
  '遴选已执行，但无法读取新提交的父关系，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'

// 主进程在预览后的执行前复核里返回的结构化路径原因；英文通知与计划面
// 必须用同一份翻译，路径 / 祖先路径 / 错误码保持原样。
const STRUCTURED_REASON_CASES = [
  {
    label: 'target path',
    reasonCode: 'target-path-unreadable',
    issue: { cause: 'unreadable', path: 'locked dir/file.txt', code: 'EACCES' },
    wrapper: 'Unable to reliably read the state of target paths',
    detail: 'Unable to read locked dir/file.txt (error code EACCES)',
  },
  {
    label: 'ignored path',
    reasonCode: 'ignored-path-unreadable',
    issue: { cause: 'symlink-parent', path: 'dir with space/file.txt', ancestor: 'dir with space' },
    wrapper: 'Unable to reliably read the state of ignored files or symbolic links',
    detail: 'The parent path dir with space of dir with space/file.txt is a symbolic link',
  },
]

const cleanConflicts = (overrides = {}) => ({
  ok: true,
  files: [],
  unmergedCount: 0,
  mergeInProgress: false,
  mergeHead: '',
  operation: null,
  truncated: false,
  availability: { continue: false, abort: false, mergetool: false },
  reason: '',
  ...overrides,
})

const CONFLICT_FILE = {
  path: 'shared.txt',
  code: 'UU',
  label: '双方都修改',
  stages: { 1: '1'.repeat(40), 2: '2'.repeat(40), 3: '3'.repeat(40) },
}

// 遴选留下的冲突：索引里有未合并项，但没有 MERGE_HEAD（operation 是 cherry-pick）。
const cherryPickConflicts = (overrides = {}) =>
  cleanConflicts({
    files: [CONFLICT_FILE],
    unmergedCount: 1,
    mergeInProgress: false,
    operation: 'cherry-pick',
    availability: { continue: false, abort: false, mergetool: true },
    ...overrides,
  })

const CHERRY_PLAN = {
  ok: true,
  blocked: false,
  reason: '',
  plan: { operationId: 'op-cherry', displayCommand: CHERRY_COMMAND },
  preview: {
    commit: SOURCE_COMMIT.hash,
    commitShort: SOURCE_COMMIT.shortHash,
    subject: SOURCE_COMMIT.subject,
    author: 'GitGlass Dev',
    authoredAt: SOURCE_COMMIT.authoredAt,
    parents: SOURCE_COMMIT.parents,
    branch: 'main',
    head: 'a'.repeat(40),
    headShort: 'aaaaaaa',
    alreadyInHistory: false,
    filesChanged: 1,
  },
  state: repositoryState({ files: [] }),
}

const pickedResult = () => ({
  ok: true,
  blocked: false,
  outcome: 'picked',
  reason: '',
  execution: { ok: true, operationId: 'op-cherry' },
  state: repositoryState({ files: [] }),
  conflicts: cleanConflicts(),
  head: 'b'.repeat(40),
  headShort: 'bbbbbbb',
})

const unconfirmedResult = (reason) => ({
  ok: false,
  blocked: false,
  outcome: 'unconfirmed',
  reason,
  execution: { ok: true, operationId: 'op-cherry' },
  state: repositoryState({ files: [] }),
  conflicts: cleanConflicts(),
  head: 'b'.repeat(40),
  headShort: 'bbbbbbb',
})

// 挂载 → 等首屏 → 切到历史审查模式。语言由真实 useLanguage 读取，英文用例
// 从首屏开始就是英文，避免只在组件单测里手工切换而漏掉通知链路。
async function renderHistory(overrides = {}, locale = 'zh-CN') {
  const english = locale === 'en-US'
  const view = renderApp({
    getLanguage: async () => ({
      ok: true,
      language: { locale },
      effectiveLanguage: locale,
      systemLanguage: locale,
    }),
    getState: async () => repositoryState({ files: [] }),
    getLedger: async () => [],
    getBranches: async () => ({ branches: [{ name: 'main', current: true }] }),
    getCommits: vi.fn(async () => ({ commits: [HEAD_COMMIT, SOURCE_COMMIT, MERGE_COMMIT] })),
    queryHistory: vi.fn(async () => ({ commits: [HEAD_COMMIT, SOURCE_COMMIT, MERGE_COMMIT] })),
    getCommitDetail: vi.fn(async (hash) => commitDetailFixture({ hash })),
    getConflicts: async () => cleanConflicts(),
    prepareCherryPick: vi.fn(async () => CHERRY_PLAN),
    executeCherryPick: vi.fn(async () => pickedResult()),
    ...overrides,
  })
  const user = userEvent.setup()
  await waitFor(() => {
    expect(screen.getByRole('button', { name: english ? 'History' : '历史审查' })).toBeInTheDocument()
  })
  await user.click(screen.getByRole('button', { name: english ? 'History' : '历史审查' }))
  await waitFor(() => {
    expect(screen.getByRole('textbox', { name: english ? 'Search commit history' : '搜索提交历史' })).toBeInTheDocument()
  })
  return { ...view, user, stub: view.gitglass }
}

// 选中提交 → 等详情读完（入口可用）→ 点「遴选此提交」。
async function openCherryPick(user, commit = SOURCE_COMMIT, locale = 'zh-CN') {
  const english = locale === 'en-US'
  await user.click(await screen.findByRole('button', {
    name: english ? `View commit ${commit.subject}` : `查看提交 ${commit.subject}`,
  }))
  await user.click(await screen.findByText(english ? 'More actions' : '更多操作'))
  const entry = await screen.findByRole('button', { name: english ? 'Cherry-pick this commit' : '遴选此提交' })
  await waitFor(() => expect(entry).toBeEnabled())
  await user.click(entry)
}

// 计划面是一块有名字的 region（section + aria-labelledby）：用它做作用域，
// 避免和左侧提交列表里的同名文本串台。
async function findPlanPanel(name = '将提交遴选到 main') {
  return within(await screen.findByRole('region', { name }))
}

afterEach(() => setActiveLanguage('zh-CN'))

describe('cherry-pick from history review (rendered)', () => {
  it('previews the fixed command for the selected commit and runs nothing yet', async () => {
    const { stub, user } = await renderHistory()
    await openCherryPick(user)

    expect(stub.prepareCherryPick).toHaveBeenCalledWith({ commit: SOURCE_COMMIT.hash })
    expect(stub.executeCherryPick).not.toHaveBeenCalled()

    const panel = await findPlanPanel()
    expect(panel.getByText('遴选提交')).toBeInTheDocument()
    expect(panel.getByText('这一步不会执行任何命令。')).toBeInTheDocument()
    // 计划面只说明三件事：源提交、目标分支 / 当前提交、即将执行的固定命令。
    expect(panel.getByText('源提交')).toBeInTheDocument()
    expect(panel.getByTitle(SOURCE_COMMIT.hash)).toHaveTextContent(SOURCE_COMMIT.shortHash)
    expect(panel.getByText('当前分支')).toBeInTheDocument()
    expect(panel.getByText('当前提交')).toBeInTheDocument()
    expect(panel.getByTitle('a'.repeat(40))).toHaveTextContent('aaaaaaa')
    expect(panel.getByText('计划执行（尚未运行）')).toBeInTheDocument()
    expect(panel.getByText(CHERRY_COMMAND)).toBeInTheDocument()
    // 风险如实说明：新提交、冲突会停在遴选状态、需要去终端继续或放弃。
    expect(
      panel.getByText('将在当前分支创建一个新提交，源提交与源分支保持不变。'),
    ).toBeInTheDocument()
    expect(
      panel.getByText(
        '如果目标内容与当前分支冲突，Git 会停在遴选状态并保留真实冲突文件；首版需要在终端继续或放弃。',
      ),
    ).toBeInTheDocument()
    expect(panel.getByRole('button', { name: '确认遴选' })).toBeEnabled()
    await user.click(panel.getByRole('button', { name: '返回' }))
    expect(await screen.findByRole('button', { name: '遴选此提交' })).toHaveFocus()
  })

  it('shows the main-process reason instead of a plan when the prepare is blocked', async () => {
    const reason =
      '工作区存在未提交的变更。GitGlass 不会自动 stash、清理或覆盖它们；请先提交或移除这些改动后再遴选。'
    const { stub, user } = await renderHistory({
      prepareCherryPick: vi.fn(async () => ({
        ok: false,
        blocked: true,
        reason,
        plan: null,
        preview: null,
        state: repositoryState(),
      })),
    })
    await openCherryPick(user)

    const panel = await findPlanPanel('遴选到当前分支')
    expect(await panel.findByRole('alert')).toHaveTextContent(reason)
    // 被本地校验阻止时没有绕过入口，只有「重新预览」。
    expect(panel.queryByRole('button', { name: '确认遴选' })).toBeNull()
    expect(panel.getByRole('button', { name: '重新预览' })).toBeEnabled()
    expect(panel.getByTitle(SOURCE_COMMIT.hash)).toHaveTextContent(SOURCE_COMMIT.shortHash)
    expect(stub.executeCherryPick).not.toHaveBeenCalled()
  })

  it('runs the reviewed pick with the prepared operationId and closes on success', async () => {
    const { stub, user } = await renderHistory()
    await openCherryPick(user)

    await user.click((await findPlanPanel()).getByRole('button', { name: '确认遴选' }))

    await waitFor(() => {
      expect(stub.executeCherryPick).toHaveBeenCalledWith(
        { commit: SOURCE_COMMIT.hash },
        'op-cherry',
      )
    })
    expect(await screen.findByText('已遴选提交 bbbbbbb。')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '将提交遴选到 main' })).toBeNull()
    })
    // 成功不切视图：仍然留在历史审查里看剩下的提交。
    expect(screen.getByRole('textbox', { name: '搜索提交历史' })).toBeInTheDocument()
  })

  it('closes the panel and hands a conflict over to the conflict view with the recovery hint', async () => {
    const conflicts = cherryPickConflicts()
    // 冲突后 Git 仍停在遴选状态（CHERRY_PICK_HEAD），主进程的 state 会如实报告。
    const operation = { current: null }
    const executeCherryPick = vi.fn(async () => {
      operation.current = 'cherry-pick'
      return {
        ok: false,
        blocked: false,
        outcome: 'conflict',
        reason: CONFLICT_REASON,
        execution: { ok: false, operationId: 'op-cherry' },
        state: repositoryState({ files: [] }),
        conflicts,
        head: 'a'.repeat(40),
        headShort: 'aaaaaaa',
      }
    })
    const { stub, user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: operation.current }),
      getConflicts: async () => conflicts,
      executeCherryPick,
    })
    await openCherryPick(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认遴选' }))
    await waitFor(() => expect(stub.executeCherryPick).toHaveBeenCalledTimes(1))

    // 冲突结局：计划面退出并切回工作区，交给已有的冲突视图。
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '工作区' })).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '将提交遴选到 main' })).toBeNull()
    })
    const panel = within(await waitFor(() => screen.getByRole('region', { name: '合并冲突' })))
    expect(panel.getByRole('button', { name: '选择冲突文件 shared.txt' })).toBeInTheDocument()
    // 遴选专属的恢复说明：只有 cherry-pick 状态才会出现，且指向 Git 自己的命令。
    expect(
      panel.getByText(/^遴选提交产生了冲突。解决并暂存全部文件后，在终端运行 git cherry-pick --continue 继续，或运行 git cherry-pick --abort 放弃；应用重启后仍会识别这个状态。$/),
    ).toBeInTheDocument()
    // 状态横幅也始终给出完整恢复命令，不依赖冲突面板是否可见。
    const banner = document.querySelector('.app-notice')
    expect(banner?.textContent).toContain('git cherry-pick --continue')
    expect(banner?.textContent).toContain('git cherry-pick --abort')
    // 首版没有「继续 / 中止」按钮：不允许在没有真实安全路径时给出期待。
    expect(panel.queryByRole('button', { name: '继续合并（创建合并提交）' })).toBeNull()
    expect(panel.queryByRole('button', { name: '中止合并' })).toBeNull()
  })

  it('keeps the continue/abort guidance after every conflicted file is marked handled and the panel hides', async () => {
    let resolved = false
    const conflicts = cherryPickConflicts()
    const executeCherryPick = vi.fn(async () => {
      return {
        ok: false,
        blocked: false,
        outcome: 'conflict',
        reason: CONFLICT_REASON,
        execution: { ok: false, operationId: 'op-cherry' },
        state: repositoryState({ files: [] }),
        conflicts,
        head: 'a'.repeat(40),
        headShort: 'aaaaaaa',
      }
    })
    const { stub, user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'cherry-pick' }),
      getConflicts: async () => (resolved ? cleanConflicts({ operation: 'cherry-pick' }) : conflicts),
      executeCherryPick,
      operate: vi.fn(async () => {
        resolved = true
        return { execution: { ok: true, operationId: 'op-stage' }, state: repositoryState({ files: [] }) }
      }),
    })
    await openCherryPick(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认遴选' }))
    const panel = within(await waitFor(() => screen.getByRole('region', { name: '合并冲突' })))

    // 最后一个未合并文件被标记已处理后，冲突面板会隐藏；CHERRY_PICK_HEAD 仍在，
    // 常驻横幅必须继续给出 --continue / --abort，而不是只说「在冲突面板解决」。
    await user.click(panel.getByRole('button', { name: '标记 shared.txt 已处理' }))
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: '合并冲突' })).toBeNull()
    })
    const banner = document.querySelector('.app-notice')
    expect(banner?.textContent).toContain('git cherry-pick --continue')
    expect(banner?.textContent).toContain('git cherry-pick --abort')
    expect(stub.executeCherryPick).toHaveBeenCalledTimes(1)
  })

  it('restores the full recovery guidance after an app restart with CHERRY_PICK_HEAD still present', async () => {
    await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'cherry-pick' }),
      getConflicts: async () => cleanConflicts({ operation: 'cherry-pick' }),
    })

    // 重启后渲染层没有上一次的 outcome 缓存，指引必须来自真实 state / 通用状态横幅。
    const banner = await waitFor(() => {
      const node = document.querySelector('.app-notice')
      expect(node?.textContent).toContain('git cherry-pick --continue')
      return node
    })
    expect(banner.textContent).toContain('git cherry-pick --abort')
    expect(banner.textContent).toContain('git cherry-pick --skip')
  })

  it('reports an empty pick with the --skip recovery instead of a success', async () => {
    // 空提交不是退出 0：Git 停在遴选状态，state.operation 仍然是 cherry-pick。
    const operation = { current: null }
    const executeCherryPick = vi.fn(async () => {
      operation.current = 'cherry-pick'
      return {
        ok: false,
        blocked: false,
        outcome: 'empty',
        reason: EMPTY_REASON,
        execution: { ok: false, operationId: 'op-cherry' },
        state: repositoryState({ files: [] }),
        conflicts: cleanConflicts(),
        head: 'a'.repeat(40),
        headShort: 'aaaaaaa',
      }
    })
    const { stub, user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: operation.current }),
      executeCherryPick,
    })
    await openCherryPick(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认遴选' }))
    await waitFor(() => expect(stub.executeCherryPick).toHaveBeenCalledTimes(1))

    expect(await screen.findByText(/git cherry-pick --skip/)).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '将提交遴选到 main' })).toBeNull()
    })
    expect(screen.queryByText(/已遴选提交/)).toBeNull()
  })

  it('reports an executed-but-unconfirmed result as an error instead of success', async () => {
    const reason =
      '遴选已执行，但无法读取新提交的父关系，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
    const executeCherryPick = vi.fn(async () => ({
      ok: false,
      blocked: false,
      outcome: 'unconfirmed',
      reason,
      execution: { ok: true, operationId: 'op-cherry' },
      state: repositoryState({ files: [] }),
      conflicts: cleanConflicts(),
      head: 'b'.repeat(40),
      headShort: 'bbbbbbb',
    }))
    const { user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'cherry-pick' }),
      executeCherryPick,
    })
    await openCherryPick(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认遴选' }))

    expect(await screen.findByText(reason)).toBeInTheDocument()
    expect(screen.queryByText(/已遴选提交/)).toBeNull()
  })

  it.each(STRUCTURED_REASON_CASES)(
    'shows the $label recheck reason in the English notice and panel without a write',
    async ({ reasonCode, issue, wrapper, detail }) => {
      const executeCherryPick = vi.fn(async () => ({
        ok: false,
        blocked: true,
        outcome: 'failed',
        // 主进程的中文兜底原因不应出现在英文界面；结构化字段才是通知/面板的来源。
        reason: '中文兜底原因',
        reasonCode,
        reasonParams: { issues: [issue] },
        execution: null,
        state: repositoryState({ files: [] }),
        conflicts: cleanConflicts(),
        head: '',
        headShort: '',
      }))
      const { stub, user } = await renderHistory({ executeCherryPick }, 'en-US')
      await openCherryPick(user, SOURCE_COMMIT, 'en-US')
      await user.click((await findPlanPanel('Cherry-pick commit into main')).getByRole('button', { name: 'Confirm cherry-pick' }))
      await waitFor(() => expect(stub.executeCherryPick).toHaveBeenCalledTimes(1))

      const banner = document.querySelector('.app-notice')
      await waitFor(() => expect(banner?.textContent).toContain(wrapper))
      expect(banner).toHaveTextContent(detail)
      expect(banner).toHaveTextContent(issue.path)
      expect(banner.textContent).not.toContain('中文兜底原因')
      expect(hasChinese(banner.textContent)).toBe(false)

      const panel = within(await screen.findByRole('region', { name: 'Cherry-pick into the current branch' }))
      const alert = panel.getByRole('alert')
      expect(alert).toHaveTextContent(wrapper)
      expect(alert).toHaveTextContent(detail)
      expect(alert).toHaveTextContent(issue.path)
      expect(alert.textContent).not.toContain('中文兜底原因')
      expect(panel.queryByRole('button', { name: 'Confirm cherry-pick' })).toBeNull()
      expect(panel.getByRole('button', { name: 'Preview again' })).toBeEnabled()
      // 执行前复核是本地拒绝：计划已失效、仍停留在计划面，没有任何成功提示。
      expect(screen.queryByText(/Cherry-picked commit/)).toBeNull()
    },
  )

  it('keeps an unconfirmed notice when operation is always empty', async () => {
    let changed = null
    const getState = vi.fn(async () => repositoryState({ files: [], operation: null }))
    const { stub, user } = await renderHistory({
      getState,
      executeCherryPick: vi.fn(async () => unconfirmedResult(UNCONFIRMED_REASON)),
      onRepositoryChanged: (callback) => {
        changed = callback
        return () => {}
      },
    })
    await openCherryPick(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认遴选' }))
    await waitFor(() => expect(stub.executeCherryPick).toHaveBeenCalledTimes(1))

    const banner = await waitFor(() => {
      const node = document.querySelector('.app-notice')
      expect(node?.textContent).toContain(UNCONFIRMED_REASON)
      return node
    })
    expect(screen.getByRole('button', { name: '已钉住' })).toBeInTheDocument()
    const callsBefore = stub.getState.mock.calls.length

    // watcher 只看到仓库正常（operation 从始至终为空）：不能再发一条
    // 「仓库已回到正常状态」把未确认提醒顶掉。
    await act(async () => { changed({ reason: 'refs' }) })
    await waitFor(() => expect(stub.getState.mock.calls.length).toBeGreaterThan(callsBefore))
    expect(banner).toHaveTextContent(UNCONFIRMED_REASON)
    expect(screen.queryByText('仓库已回到正常状态。')).toBeNull()

    // 只有用户主动关闭才清除这条提醒。
    await user.click(screen.getByRole('button', { name: '关闭提示' }))
    await waitFor(() => expect(document.querySelector('.app-notice')).toBeNull())
  })

  it('does not replace an unconfirmed notice when a cherry-pick operation ends', async () => {
    let changed = null
    let operation = null
    const { stub, user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation }),
      executeCherryPick: vi.fn(async () => unconfirmedResult(UNCONFIRMED_REASON)),
      onRepositoryChanged: (callback) => {
        changed = callback
        return () => {}
      },
    })
    await openCherryPick(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认遴选' }))
    await waitFor(() => expect(stub.executeCherryPick).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(UNCONFIRMED_REASON)).toBeInTheDocument()

    // 执行后刷新先看到 Git 仍停在遴选状态（终端里继续 / --skip / --abort 都会
    // 最终让它变空，这里模拟同一条状态流转）。
    operation = 'cherry-pick'
    await act(async () => { changed({ reason: 'head' }) })
    await waitFor(() => expect(document.querySelector('.app-notice')).toHaveTextContent(UNCONFIRMED_REASON))
    expect(document.querySelector('.app-notice')).not.toHaveTextContent('仓库已回到正常状态。')

    // 用户在终端完成 / 跳过 / 中止后 operation 变空；未确认提醒必须保留。
    operation = null
    await act(async () => { changed({ reason: 'head' }) })
    await waitFor(() => expect(document.querySelector('.app-notice')).toHaveTextContent(UNCONFIRMED_REASON))
    expect(document.querySelector('.app-notice')).not.toHaveTextContent('仓库已回到正常状态。')
    expect(screen.getByRole('button', { name: '已钉住' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '已钉住' }))
    expect(screen.getByRole('button', { name: '钉住' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '关闭提示' }))
    await waitFor(() => expect(document.querySelector('.app-notice')).toBeNull())
  })

  it('still announces the end of a non-cherry-pick operation', async () => {
    let changed = null
    let operation = 'rebase'
    await renderHistory({
      getState: async () => repositoryState({ files: [], operation }),
      onRepositoryChanged: (callback) => {
        changed = callback
        return () => {}
      },
    })
    await waitFor(() => expect(document.querySelector('.app-notice')).toHaveTextContent('git rebase --abort'))

    operation = null
    await act(async () => { changed({ reason: 'head' }) })
    expect(await screen.findByText('仓库已回到正常状态。')).toBeInTheDocument()
  })

  it('closes the panel with 返回 without executing anything', async () => {
    const { stub, user } = await renderHistory()
    await openCherryPick(user)

    await user.click((await findPlanPanel()).getByRole('button', { name: '返回' }))
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '将提交遴选到 main' })).toBeNull()
    })
    expect(stub.executeCherryPick).not.toHaveBeenCalled()
    expect(stub.prepareCherryPick).toHaveBeenCalledTimes(1)
  })

  it('closes the panel with Escape without executing anything', async () => {
    const { stub, user } = await renderHistory()
    await openCherryPick(user)
    expect((await findPlanPanel()).getByRole('button', { name: '确认遴选' })).toBeInTheDocument()

    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '将提交遴选到 main' })).toBeNull()
    })
    expect(stub.executeCherryPick).not.toHaveBeenCalled()
    // Esc 只关掉计划面，不会顺带退出历史审查模式。
    expect(screen.getByRole('textbox', { name: '搜索提交历史' })).toBeInTheDocument()
  })

  it('lets a merge commit be reviewed and shows why it cannot be picked', async () => {
    const reason = '不能遴选合并提交；首版只支持普通、非合并提交。'
    const { stub, user } = await renderHistory({
      prepareCherryPick: vi.fn(async () => ({
        ok: false,
        blocked: true,
        reason,
        plan: null,
        preview: null,
        state: repositoryState({ files: [] }),
      })),
    })
    await openCherryPick(user, MERGE_COMMIT)

    expect(stub.prepareCherryPick).toHaveBeenCalledWith({ commit: MERGE_COMMIT.hash })
    const panel = await findPlanPanel('遴选到当前分支')
    expect(await panel.findByRole('alert')).toHaveTextContent(reason)
    expect(panel.queryByRole('button', { name: '确认遴选' })).toBeNull()
  })

  it('previews the same commit again when the user asks for a new preview', async () => {
    const { stub, user } = await renderHistory()
    await openCherryPick(user)

    await user.click((await findPlanPanel()).getByRole('button', { name: '重新预览' }))

    await waitFor(() => expect(stub.prepareCherryPick).toHaveBeenCalledTimes(2))
    expect(stub.prepareCherryPick).toHaveBeenNthCalledWith(1, { commit: SOURCE_COMMIT.hash })
    expect(stub.prepareCherryPick).toHaveBeenNthCalledWith(2, { commit: SOURCE_COMMIT.hash })
    expect(stub.executeCherryPick).not.toHaveBeenCalled()
    // 重新预览后仍然是同一份计划：确认按钮的 operationId 来自这一次预览。
    expect((await findPlanPanel()).getByRole('button', { name: '确认遴选' })).toBeEnabled()
  })

  it('renders application-generated path causes fully in English and keeps paths verbatim', () => {
    setActiveLanguage('en-US')
    const view = render(
      createElement(
        I18nProvider,
        { language: 'en-US' },
        createElement(CherryPickContext, {
          task: {
            commit: 'c'.repeat(40),
            shortHash: 'ccccccc',
            subject: 'path error fixture',
            plan: null,
            blocked: true,
            reason: '中文兜底原因',
            reasonCode: 'ignored-path-unreadable',
            reasonParams: {
              issues: [
                { cause: 'symlink-parent', path: 'dir with space/file.txt', ancestor: 'dir with space' },
                { cause: 'not-directory', path: 'blocker/child.txt', ancestor: 'blocker' },
                { cause: 'unreadable', path: 'locked/file.txt', code: 'EACCES' },
              ],
            },
            preview: null,
          },
          loading: false,
          onPrepare: vi.fn(),
          onConfirm: vi.fn(),
          onCancel: vi.fn(),
        }),
      ),
    )
    const alert = view.getByRole('alert')
    expect(alert).toHaveTextContent('is a symbolic link')
    expect(alert).toHaveTextContent('is not a directory')
    expect(alert).toHaveTextContent('error code EACCES')
    expect(alert).toHaveTextContent('dir with space/file.txt')
    expect(alert).toHaveTextContent('blocker/child.txt')
    expect(alert).toHaveTextContent('locked/file.txt')
    expect(alert.textContent).not.toMatch(/[上级路径是符号链接不是目录无法读取]/)
    setActiveLanguage('zh-CN')
  })
})
