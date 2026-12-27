// @vitest-environment jsdom
//
// 交互式变基（首版）的真渲染断言：在历史审查里选中一个保留的基点后，右栏出现
// 「交互式变基」→ 计划面（基点 / 当前分支 / 原 HEAD / 将改写的提交 / 调整后的顺序 /
// fixup 目标 / 写入 Git 的 todo / 固定命令）→ 每次调整都重新交给主进程校验 →
// 「确认改写」才执行，执行后按 Git 的真实结局（成功 / 冲突）收尾。
// 断言只看角色 / 可访问名称 / 可见文案，不读源码文本，也不用固定延时。
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { vi } from 'vitest'
import { renderApp } from '../support/render-app.mjs'
import '../support/english-catalog.mjs'
import { setActiveLanguage } from '../../src/i18n.js'
import { commitDetailFixture, commitFixture, minutesAgo, repositoryState } from '../support/gitglass-fixtures.mjs'

const HEAD = commitFixture({
  hash: '3'.repeat(40),
  shortHash: '3333333',
  subject: 'feat: 第三条',
  refs: ['HEAD -> main'],
  authoredAt: minutesAgo(2),
})
const SECOND = commitFixture({
  hash: '2'.repeat(40),
  shortHash: '2222222',
  subject: 'feat: 第二条',
  parents: ['1'.repeat(40)],
  authoredAt: minutesAgo(12),
})
const FIRST = commitFixture({
  hash: '1'.repeat(40),
  shortHash: '1111111',
  subject: 'feat: 第一条',
  parents: ['e'.repeat(40)],
  authoredAt: minutesAgo(22),
})
const BASE = commitFixture({
  hash: 'e'.repeat(40),
  shortHash: 'eeeeeee',
  subject: 'chore: 建立基线',
  parents: ['0'.repeat(40)],
  authoredAt: minutesAgo(40),
})

const NATURAL = [FIRST, SECOND, HEAD]
const SUBJECTS = new Map(NATURAL.map((commit) => [commit.hash, commit.subject]))
const REBASE_COMMAND = `git rebase --interactive --no-autostash --no-autosquash -- ${BASE.hash}`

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

/**
 * 与主进程同形的预览：按请求里的顺序（缺省是原始顺序）生成 commits / result / todo。
 * 这让「调整顺序 → 重新预览 → 界面显示新顺序」这条真实往返能被断言。
 */
function rebasePlan(request = {}) {
  const order = Array.isArray(request.order) && request.order.length
    ? request.order.map((entry) => ({ commit: entry.commit, action: entry.action }))
    : NATURAL.map((commit) => ({ commit: commit.hash, action: 'pick' }))
  let target = null
  const commits = order.map((entry) => {
    const fixupTarget = entry.action === 'fixup' && target ? { ...target } : null
    if (entry.action === 'pick') {
      target = { commit: entry.commit, shortHash: entry.commit.slice(0, 7), subject: SUBJECTS.get(entry.commit) }
    }
    return {
      commit: entry.commit,
      shortHash: entry.commit.slice(0, 7),
      subject: SUBJECTS.get(entry.commit),
      action: entry.action,
      fixupTarget,
    }
  })
  const result = []
  for (const entry of order) {
    if (entry.action === 'pick') {
      result.push({ commit: entry.commit, shortHash: entry.commit.slice(0, 7), subject: SUBJECTS.get(entry.commit), folded: 0 })
      continue
    }
    if (result.length) result[result.length - 1].folded += 1
  }
  const naturalKey = NATURAL.map((commit) => `pick:${commit.hash}`).join('|')
  const orderKey = order.map((entry) => `${entry.action}:${entry.commit}`).join('|')
  return {
    ok: true,
    blocked: false,
    reason: '',
    plan: { operationId: 'op-rebase', displayCommand: REBASE_COMMAND },
    preview: {
      base: BASE.hash,
      baseShort: BASE.shortHash,
      baseSubject: BASE.subject,
      branch: 'main',
      head: HEAD.hash,
      headShort: HEAD.shortHash,
      commits,
      result,
      rewritten: order.length,
      resulting: result.length,
      todo: `${order.map((entry) => `${entry.action} ${entry.commit}`).join('\n')}\n`,
      noop: orderKey === naturalKey,
    },
    state: repositoryState({ files: [] }),
  }
}

const rebasedResult = () => ({
  ok: true,
  blocked: false,
  outcome: 'rebased',
  reason: '',
  execution: { ok: true, operationId: 'op-rebase' },
  state: repositoryState({ files: [] }),
  conflicts: cleanConflicts(),
  head: '4'.repeat(40),
  headShort: '4444444',
  verification: { ok: true, expected: [FIRST.hash, SECOND.hash], actual: [FIRST.hash, SECOND.hash] },
})

const conflictResult = () => ({
  ok: false,
  blocked: false,
  outcome: 'conflict',
  reason:
    '变基产生了冲突；Git 已停在变基状态并保留真实冲突文件。请在冲突面板解决并暂存冲突文件后，在终端运行 git rebase --continue 继续，或运行 git rebase --abort 放弃。',
  execution: { ok: false, operationId: 'op-rebase' },
  state: repositoryState({ files: [], operation: 'rebase' }),
  conflicts: cleanConflicts({ unmergedCount: 1, operation: 'rebase', files: [{ path: 'shared.txt', code: 'UU', label: '双方都修改', stages: {} }] }),
  head: '2'.repeat(40),
  headShort: '2222222',
})

async function renderHistory(overrides = {}, locale = 'zh-CN') {
  const english = locale === 'en-US'
  const view = renderApp({
    getLanguage: async () => ({ ok: true, language: { locale }, effectiveLanguage: locale, systemLanguage: locale }),
    getState: async () => repositoryState({ files: [] }),
    getLedger: async () => [],
    getBranches: async () => ({ branches: [{ name: 'main', current: true }] }),
    getCommits: async () => ({ commits: [HEAD, SECOND, FIRST, BASE] }),
    queryHistory: async () => ({ commits: [HEAD, SECOND, FIRST, BASE] }),
    getCommitDetail: async (hash) => commitDetailFixture({ hash }),
    getConflicts: async () => cleanConflicts(),
    prepareRebase: vi.fn(async (request) => rebasePlan(request)),
    executeRebase: vi.fn(async () => rebasedResult()),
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

async function openRebase(user, commit = BASE, locale = 'zh-CN') {
  const english = locale === 'en-US'
  await user.click(await screen.findByRole('button', {
    name: english ? `View commit ${commit.subject}` : `查看提交 ${commit.subject}`,
  }))
  await user.click(await screen.findByText(english ? 'More actions' : '更多操作'))
  const entry = await screen.findByRole('button', { name: english ? 'Interactive rebase' : '交互式变基' })
  await waitFor(() => expect(entry).toBeEnabled())
  await user.click(entry)
}

async function findPlanPanel(name = '在 main 上改写 3 个提交') {
  return within(await screen.findByRole('region', { name }))
}

afterEach(() => {
  setActiveLanguage('zh-CN')
})

describe('interactive rebase from history review (rendered)', () => {
  it('previews the range after the selected base and runs nothing yet', async () => {
    const { stub, user } = await renderHistory()
    await openRebase(user)

    expect(stub.prepareRebase).toHaveBeenCalledWith({ base: BASE.hash })
    expect(stub.executeRebase).not.toHaveBeenCalled()

    const panel = await findPlanPanel()
    expect(panel.getByText('交互式变基')).toBeInTheDocument()
    expect(panel.getByText('这一步不会执行任何命令。')).toBeInTheDocument()
    // 基点、当前分支、原 HEAD 与将改写的提交都是主进程返回的事实。
    expect(panel.getByText('基点')).toBeInTheDocument()
    expect(panel.getByTitle(BASE.hash)).toHaveTextContent(BASE.shortHash)
    expect(panel.getByText('当前分支')).toBeInTheDocument()
    expect(panel.getByText('原 HEAD')).toBeInTheDocument()
    // 原 HEAD 同时出现在事实行与顺序列表里：按标题取到第一个（事实行）。
    expect(panel.getAllByTitle(HEAD.hash)[0]).toHaveTextContent(HEAD.shortHash)
    expect(panel.getByText('将改写的提交')).toBeInTheDocument()
    // 「将改写的提交」与「改写后保留」在原始顺序下都是 3 条。
    expect(panel.getAllByText('3 个提交')).toHaveLength(2)
    expect(panel.getByText('调整后的顺序')).toBeInTheDocument()
    // 写入 Git 的 todo 是主进程按计划生成的真实内容。
    const todoBlock = panel.getByText('将写入 Git 的 todo').closest('.planned-command')
    expect(todoBlock).toHaveTextContent(`pick ${FIRST.hash}`)
    expect(todoBlock).toHaveTextContent(`pick ${SECOND.hash}`)
    expect(todoBlock).toHaveTextContent(`pick ${HEAD.hash}`)
    expect(panel.getByText('计划执行（尚未运行）')).toBeInTheDocument()
    expect(panel.getByText(REBASE_COMMAND)).toBeInTheDocument()
    // 原样顺序不会改写任何提交：确认被禁用，并说明原因。
    expect(panel.getByText('计划没有任何变化：请先调整顺序或把一条提交设为 fixup。')).toBeInTheDocument()
    expect(panel.getByRole('button', { name: '确认改写' })).toBeDisabled()
    expect(panel.getByRole('button', { name: '返回' })).toBeInTheDocument()
    // 顺序列表按真实提交顺序渲染，第一条没有「上移」与 fixup 入口。
    const items = panel.getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent(FIRST.subject)
    expect(items[1]).toHaveTextContent(SECOND.subject)
    expect(items[2]).toHaveTextContent(HEAD.subject)
    expect(within(items[0]).getByRole('button', { name: `上移提交 ${FIRST.shortHash}` })).toBeDisabled()
    expect(within(items[0]).getByRole('button', { name: `把提交 ${FIRST.shortHash} 改为 fixup` })).toBeDisabled()
  })

  it('re-previews every reorder and shows the validated order', async () => {
    const { stub, user } = await renderHistory()
    await openRebase(user)
    let panel = await findPlanPanel()

    await user.click(panel.getByRole('button', { name: `上移提交 ${HEAD.shortHash}` }))

    await waitFor(() => {
      expect(stub.prepareRebase).toHaveBeenLastCalledWith({
        base: BASE.hash,
        order: [
          { commit: FIRST.hash, action: 'pick' },
          { commit: HEAD.hash, action: 'pick' },
          { commit: SECOND.hash, action: 'pick' },
        ],
      })
    })
    panel = await findPlanPanel()
    await waitFor(() => {
      const items = panel.getAllByRole('listitem')
      expect(items[1]).toHaveTextContent(HEAD.subject)
      expect(items[2]).toHaveTextContent(SECOND.subject)
    })
    // 顺序变化之后计划不再「没有变化」，确认可用。
    expect(panel.queryByText('计划没有任何变化：请先调整顺序或把一条提交设为 fixup。')).toBeNull()
    expect(panel.getByRole('button', { name: '确认改写' })).toBeEnabled()
  })

  it('moves an entry down as well, and disables the ends', async () => {
    const { stub, user } = await renderHistory()
    await openRebase(user)
    const panel = await findPlanPanel()

    // 最后一条不能再下移，第一条不能再上移。
    expect(panel.getByRole('button', { name: `下移提交 ${HEAD.shortHash}` })).toBeDisabled()
    expect(panel.getByRole('button', { name: `上移提交 ${FIRST.shortHash}` })).toBeDisabled()

    await user.click(panel.getByRole('button', { name: `下移提交 ${FIRST.shortHash}` }))

    await waitFor(() => {
      expect(stub.prepareRebase).toHaveBeenLastCalledWith({
        base: BASE.hash,
        order: [
          { commit: SECOND.hash, action: 'pick' },
          { commit: FIRST.hash, action: 'pick' },
          { commit: HEAD.hash, action: 'pick' },
        ],
      })
    })
    await waitFor(() => {
      const items = panel.getAllByRole('listitem')
      expect(items[0]).toHaveTextContent(SECOND.subject)
      expect(items[1]).toHaveTextContent(FIRST.subject)
    })
    expect(panel.getByRole('button', { name: '确认改写' })).toBeEnabled()
  })

  it('turns an entry into a fixup of the previous commit and keeps its message', async () => {
    const { stub, user } = await renderHistory()
    await openRebase(user)
    const panel = await findPlanPanel()

    await user.click(panel.getByRole('button', { name: `把提交 ${SECOND.shortHash} 改为 fixup` }))

    await waitFor(() => {
      expect(stub.prepareRebase).toHaveBeenLastCalledWith({
        base: BASE.hash,
        order: [
          { commit: FIRST.hash, action: 'pick' },
          { commit: SECOND.hash, action: 'fixup' },
          { commit: HEAD.hash, action: 'pick' },
        ],
      })
    })
    await waitFor(() => {
      expect(panel.getByText(`fixup：合入 ${FIRST.shortHash}（保留它的说明）`)).toBeInTheDocument()
    })
    // fixup 之后只保留两条提交，说明来自被合入的那一条。
    expect(panel.getByText('改写后保留')).toBeInTheDocument()
    expect(panel.getByText('2 个提交')).toBeInTheDocument()
    expect(panel.getByRole('button', { name: `把提交 ${SECOND.shortHash} 改回保留` })).toHaveAttribute('aria-pressed', 'true')
    const fixupTodo = panel.getByText('将写入 Git 的 todo').closest('.planned-command')
    expect(fixupTodo).toHaveTextContent(`fixup ${SECOND.hash}`)
  })

  it('keeps the last valid plan when an adjustment is rejected', async () => {
    const { stub, user } = await renderHistory()
    await openRebase(user)
    const panel = await findPlanPanel()
    // 先做一次合法调整，得到一份有效草稿。
    await user.click(panel.getByRole('button', { name: `把提交 ${SECOND.shortHash} 改为 fixup` }))
    await waitFor(() => {
      expect(panel.getByText(`fixup：合入 ${FIRST.shortHash}（保留它的说明）`)).toBeInTheDocument()
    })

    // 下一次调整被主进程拒绝：面板必须保留上一份有效顺序，只显示拒绝原因。
    const reason = '计划中的第一条提交不能设为 fixup；fixup 需要合入前一条提交。'
    stub.prepareRebase.mockImplementationOnce(async () => ({ ok: false, blocked: true, reason, plan: null, preview: null }))
    await user.click(panel.getByRole('button', { name: `上移提交 ${HEAD.shortHash}` }))

    const alert = await panel.findByRole('alert')
    expect(alert).toHaveTextContent(reason)
    expect(alert).toHaveTextContent('已保留上一次有效的顺序，可以继续调整。')
    // 上一份草稿仍在：顺序、fixup 目标与确认按钮都还可用。
    expect(panel.getByText(`fixup：合入 ${FIRST.shortHash}（保留它的说明）`)).toBeInTheDocument()
    expect(panel.getAllByRole('listitem')).toHaveLength(3)
    expect(panel.getByRole('button', { name: '确认改写' })).toBeEnabled()
    // 草稿仍是上一份：确认时送出的顺序没有被这次拒绝改掉。
    await user.click(panel.getByRole('button', { name: '确认改写' }))
    await waitFor(() => {
      expect(stub.executeRebase).toHaveBeenCalledWith(
        {
          base: BASE.hash,
          order: [
            { commit: FIRST.hash, action: 'pick' },
            { commit: SECOND.hash, action: 'fixup' },
            { commit: HEAD.hash, action: 'pick' },
          ],
        },
        'op-rebase',
      )
    })  })

  it('does not offer a move that would put a fixup first', async () => {
    const { stub, user } = await renderHistory()
    await openRebase(user)
    const panel = await findPlanPanel()
    await user.click(panel.getByRole('button', { name: `把提交 ${SECOND.shortHash} 改为 fixup` }))
    await waitFor(() => {
      expect(panel.getByText(`fixup：合入 ${FIRST.shortHash}（保留它的说明）`)).toBeInTheDocument()
    })
    const calls = stub.prepareRebase.mock.calls.length
    // 下移第一条会把 fixup 顶到第一位：本地直接忽略，不发必然被拒的计划。
    await user.click(panel.getByRole('button', { name: `下移提交 ${FIRST.shortHash}` }))
    expect(stub.prepareRebase.mock.calls.length).toBe(calls)
    expect(panel.queryByRole('alert')).toBeNull()
  })

  it('renders the structured path protection reason in English and keeps paths verbatim', async () => {
    setActiveLanguage('en-US')
    const { user } = await renderHistory({
      prepareRebase: vi.fn(async () => ({
        ok: false,
        blocked: true,
        reason: '变基会覆盖或删除被忽略的本地文件或符号链接：old.txt、dest/new.txt。GitGlass 不会覆盖它们；请先备份或移除后再试。',
        reasonCode: 'ignored-path-collision',
        reasonParams: { paths: ['old.txt', 'dest/new.txt'] },
        plan: null,
        preview: null,
        state: repositoryState(),
      })),
    }, 'en-US')
    await openRebase(user, BASE, 'en-US')
    const panel = await findPlanPanel('Interactive rebase')
    const alert = await panel.findByRole('alert')
    expect(alert).toHaveTextContent(
      'The rebase would overwrite or delete ignored local files or symbolic links: old.txt、dest/new.txt.',
    )
    // 路径逐字保留，外层说明已经翻译。
    expect(alert).toHaveTextContent('old.txt')
    expect(alert).toHaveTextContent('dest/new.txt')
    expect(alert.textContent).not.toContain('变基会覆盖')
    expect(panel.getByRole('button', { name: 'Preview again' })).toBeEnabled()
  })

  it('shows the git am recovery commands for an am conflict', async () => {
    await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'am' }),
      getConflicts: async () => cleanConflicts({ operation: 'am', unmergedCount: 1, files: [{ path: 'shared.txt', code: 'UU', label: '双方都修改', stages: {} }] }),
    })
    const banner = await screen.findByText(/git am 应用补丁/)
    expect(banner).toHaveTextContent('git am --continue')
    expect(banner).toHaveTextContent('git am --abort')
    expect(banner).not.toHaveTextContent('git rebase --continue')
  })

  it('reports a sequence-editor refusal as a rejection and keeps the plan open', async () => {
    const reason = 'Git 开始改写前发现分支或提交清单已经变化，已放弃这次变基；仓库未改动。请重新预览。'
    const { user } = await renderHistory({
      executeRebase: vi.fn(async () => ({
        ok: false,
        blocked: false,
        outcome: 'refused',
        reason,
        execution: { ok: false, operationId: 'op-rebase' },
        state: repositoryState({ files: [] }),
        conflicts: cleanConflicts(),
        head: HEAD.hash,
        headShort: HEAD.shortHash,
      })),
    })
    await openRebase(user)
    const panel = await findPlanPanel()
    await user.click(panel.getByRole('button', { name: `把提交 ${SECOND.shortHash} 改为 fixup` }))
    await waitFor(() => {
      expect(panel.getByRole('button', { name: '确认改写' })).toBeEnabled()
    })
    await user.click(panel.getByRole('button', { name: '确认改写' }))

    // 拒绝不是成功：通知与面板都说明仓库未改动并要求重新预览。
    const notices = await screen.findAllByText(reason)
    expect(notices.length).toBeGreaterThan(0)
    // 面板保留（计划已失效，等待重新预览），用户可以接着操作。
    const after = within(screen.getByRole('region', { name: '交互式变基' }))
    expect(after.getByRole('alert')).toHaveTextContent(reason)
    expect(after.getByRole('button', { name: '重新预览' })).toBeEnabled()
    expect(after.queryByRole('button', { name: '确认改写' })).toBeNull()
    expect(screen.queryByText(/已按计划改写/)).toBeNull()
  })

  it('re-reads the range from the base when previewing again after a refusal', async () => {
    // 序列编辑器因新增提交拒绝后，基点之后已经多出提交：重新预览必须重新读取范围，
    // 而不是把旧 order 再发一次。
    const LATE = commitFixture({
      hash: '4'.repeat(40),
      shortHash: '4444444',
      subject: 'feat: late commit',
      parents: [HEAD.hash],
      authoredAt: minutesAgo(1),
    })
    const reason = 'Git 开始改写前发现分支或提交清单已经变化，已放弃这次变基；仓库未改动。请重新预览。'
    const prepareRebase = vi.fn(async (request) => rebasePlan(request))
    const { stub, user } = await renderHistory({ prepareRebase })
    await openRebase(user)
    let panel = await findPlanPanel()
    // 先做一次调整，让草稿里有一份非自然顺序的 order。
    await user.click(panel.getByRole('button', { name: `把提交 ${SECOND.shortHash} 改为 fixup` }))
    await waitFor(() => {
      expect(panel.getByRole('button', { name: '确认改写' })).toBeEnabled()
    })
    // 执行时被序列编辑器拒绝：面板保留、计划失效。
    stub.executeRebase.mockImplementationOnce(async () => ({
      ok: false,
      blocked: false,
      outcome: 'refused',
      reason,
      execution: { ok: false, operationId: 'op-rebase' },
      state: repositoryState({ files: [] }),
      conflicts: cleanConflicts(),
      head: HEAD.hash,
      headShort: HEAD.shortHash,
    }))
    await user.click(panel.getByRole('button', { name: '确认改写' }))
    await screen.findAllByText(reason)
    panel = within(screen.getByRole('region', { name: '交互式变基' }))

    // 此时真实范围已经多出 late commit：下一次预览按新范围返回 4 条提交与新 operationId。
    NATURAL.push(LATE)
    SUBJECTS.set(LATE.hash, LATE.subject)
    try {
      prepareRebase.mockImplementation(async (request) => {
        const plan = rebasePlan(request)
        plan.plan = { operationId: 'op-rebase-2', displayCommand: REBASE_COMMAND }
        // 新范围上再做一次 fixup：让刷新后的计划不是「没有变化」，确认按钮可用。
        const order = request?.order || plan.preview.commits.map((entry) => ({ commit: entry.commit, action: entry.action }))
        const withFixup = order.map((entry, index) => (index === 1 ? { ...entry, action: 'fixup' } : entry))
        return { ...rebasePlan({ base: request?.base, order: withFixup }), plan: plan.plan }
      })
      await user.click(panel.getByRole('button', { name: '重新预览' }))
      // 关键断言：重新预览只送基点，不带旧 order。
      await waitFor(() => {
        expect(prepareRebase).toHaveBeenLastCalledWith({ base: BASE.hash })
      })
      const refreshed = await findPlanPanel('在 main 上改写 4 个提交')
      expect(refreshed.getByRole('list')).toHaveProperty('tagName', 'OL')
      expect(refreshed.getAllByRole('listitem')).toHaveLength(4)
      expect(refreshed.getByText(LATE.subject)).toBeInTheDocument()
      // 新计划使用新的 operationId：确认时送出的是它，而不是第一次预览的那个。
      await waitFor(() => {
        expect(refreshed.getByRole('button', { name: '确认改写' })).toBeEnabled()
      })
      await user.click(refreshed.getByRole('button', { name: '确认改写' }))
      await waitFor(() => {
        expect(stub.executeRebase).toHaveBeenLastCalledWith(expect.objectContaining({ base: BASE.hash }), 'op-rebase-2')
      })
    } finally {
      NATURAL.pop()
      SUBJECTS.delete(LATE.hash)
    }
  })

  it('executes the reviewed plan with the previewed operationId and reports the result', async () => {
    const { stub, user } = await renderHistory()
    await openRebase(user)
    const panel = await findPlanPanel()
    await user.click(panel.getByRole('button', { name: `把提交 ${SECOND.shortHash} 改为 fixup` }))
    await waitFor(() => {
      expect(panel.getByRole('button', { name: '确认改写' })).toBeEnabled()
    })

    await user.click(panel.getByRole('button', { name: '确认改写' }))

    await waitFor(() => {
      expect(stub.executeRebase).toHaveBeenCalledWith(
        {
          base: BASE.hash,
          order: [
            { commit: FIRST.hash, action: 'pick' },
            { commit: SECOND.hash, action: 'fixup' },
            { commit: HEAD.hash, action: 'pick' },
          ],
        },
        'op-rebase',
      )
    })
    expect(await screen.findByText('已按计划改写 2 个提交。')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '在 main 上改写 3 个提交' })).toBeNull()
    })
  })

  it('keeps the conflict outcome visible and points at the real terminal commands', async () => {
    const { user } = await renderHistory({
      executeRebase: async () => conflictResult(),
      getState: async () => repositoryState({ files: [], operation: 'rebase' }),
    })
    await openRebase(user)
    const panel = await findPlanPanel()
    await user.click(panel.getByRole('button', { name: `上移提交 ${HEAD.shortHash}` }))
    await waitFor(() => {
      expect(panel.getByRole('button', { name: '确认改写' })).toBeEnabled()
    })
    await user.click(panel.getByRole('button', { name: '确认改写' }))

    // 冲突后切回工作区：常驻横幅说明 Git 停在哪里，并给出准确命令。
    const banner = await screen.findByText(/变基产生了冲突/)
    expect(banner).toHaveTextContent('git rebase --continue')
    expect(banner).toHaveTextContent('git rebase --abort')
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '在 main 上改写 3 个提交' })).toBeNull()
    })
  })

  it('shows the main-process reason instead of a plan when the preview is blocked', async () => {
    const reason = '待改写的范围包含合并提交；首版只支持连续线性历史，请选择一个位于合并提交之后的基点。'
    const { stub, user } = await renderHistory({
      prepareRebase: async () => ({ ok: false, blocked: true, reason, plan: null, preview: null, state: repositoryState() }),
    })
    await openRebase(user)

    const panel = await findPlanPanel('交互式变基')
    expect(await panel.findByRole('alert')).toHaveTextContent(reason)
    expect(panel.queryByRole('button', { name: '确认改写' })).toBeNull()
    expect(panel.getByRole('button', { name: '重新预览' })).toBeEnabled()
    expect(panel.getByRole('button', { name: '重新预览' })).toHaveFocus()
    expect(stub.executeRebase).not.toHaveBeenCalled()
  })

  it('closes the panel with 返回 or Escape without executing anything', async () => {
    const { stub, user } = await renderHistory()
    await openRebase(user)
    let panel = await findPlanPanel()
    await user.click(panel.getByRole('button', { name: '返回' }))
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '在 main 上改写 3 个提交' })).toBeNull()
    })
    expect(stub.executeRebase).not.toHaveBeenCalled()

    await openRebase(user)
    panel = await findPlanPanel()
    panel.getByRole('button', { name: '返回' }).focus()
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '在 main 上改写 3 个提交' })).toBeNull()
    })
    expect(stub.executeRebase).not.toHaveBeenCalled()
  })

  it('renders the whole planner in English', async () => {
    setActiveLanguage('en-US')
    const { stub, user } = await renderHistory({}, 'en-US')
    await openRebase(user, BASE, 'en-US')

    expect(stub.prepareRebase).toHaveBeenCalledWith({ base: BASE.hash })
    const panel = await findPlanPanel('Rewrite 3 commits on main')
    expect(panel.getByText('Interactive rebase')).toBeInTheDocument()
    expect(panel.getByText('Base')).toBeInTheDocument()
    expect(panel.getByText('Original HEAD')).toBeInTheDocument()
    expect(panel.getByText('Commits to rewrite')).toBeInTheDocument()
    expect(panel.getByText('Adjusted order')).toBeInTheDocument()
    expect(panel.getByText('Todo written to Git')).toBeInTheDocument()
    expect(panel.getByText('This step runs no commands.')).toBeInTheDocument()
    expect(panel.getByText('The plan changes nothing: reorder the commits or mark one as a fixup first.')).toBeInTheDocument()
    expect(panel.getByRole('button', { name: 'Rewrite commits' })).toBeDisabled()
    expect(panel.getByRole('button', { name: `Fold commit ${SECOND.shortHash} into the previous commit` })).toBeEnabled()
    expect(panel.getByRole('button', { name: `Move commit ${HEAD.shortHash} up` })).toBeEnabled()

    await user.click(panel.getByRole('button', { name: `Fold commit ${SECOND.shortHash} into the previous commit` }))
    await waitFor(() => {
      expect(panel.getByText(`fixup: fold into ${FIRST.shortHash} (its message is kept)`)).toBeInTheDocument()
    })
    expect(panel.getByRole('button', { name: `Keep commit ${SECOND.shortHash} separate again` })).toHaveAttribute('aria-pressed', 'true')
    expect(panel.getByText('2 commits')).toBeInTheDocument()
    await waitFor(() => {
      expect(panel.getByRole('button', { name: 'Rewrite commits' })).toBeEnabled()
    })
  })

  it('renders a blocked reason in English', async () => {
    setActiveLanguage('en-US')
    const reason = 'The worktree has uncommitted changes. GitGlass will not stash, clean or overwrite them; commit or remove them before rebasing.'
    const { user } = await renderHistory({
      prepareRebase: async () => ({
        ok: false,
        blocked: true,
        reason: '工作区存在未提交的变更。GitGlass 不会自动 stash、清理或覆盖它们；请先提交或移除这些改动后再变基。',
        plan: null,
        preview: null,
        state: repositoryState(),
      }),
    }, 'en-US')
    await openRebase(user, BASE, 'en-US')
    const panel = await findPlanPanel('Interactive rebase')
    expect(await panel.findByRole('alert')).toHaveTextContent(reason)
    expect(panel.getByRole('button', { name: 'Preview again' })).toBeEnabled()
  })
})
