// @vitest-environment jsdom
//
// 真渲染断言：从历史视图的提交详情打开逐行历史，验证行号、归属、作者、
// 跳转、加载/取消、失败/超限状态和快速切换时的旧响应丢弃。底层真实 Git
// 读取由 tests/integration/blame.integration.test.cjs 覆盖。
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import {
  commitDetailFixture,
  commitFixture,
  minutesAgo,
  repositoryState,
} from '../support/gitglass-fixtures.mjs'

const HEAD_COMMIT = commitFixture({
  hash: '1111111111111111111111111111111111111111',
  shortHash: '1111111',
  subject: '修复暂存勾选与 Diff 选中互相污染',
  refs: ['HEAD -> main'],
  authoredAt: minutesAgo(3),
})
const PREVIOUS_COMMIT = commitFixture({
  hash: '2222222222222222222222222222222222222222',
  shortHash: '2222222',
  subject: '补上账本的耗时列',
  parents: ['3333333333333333333333333333333333333333'],
  authoredAt: minutesAgo(90),
})
// A real-looking full commit id deliberately absent from the history page.
const OUTSIDE_COMMIT = commitFixture({
  hash: '7777777777777777777777777777777777777777',
  shortHash: '7777777',
  subject: 'Earlier commit outside the page',
  parents: ['8888888888888888888888888888888888888888'],
  authoredAt: minutesAgo(200),
})

function blameFixture(overrides = {}) {
  return {
    ok: true,
    hash: HEAD_COMMIT.hash,
    path: 'src/main.jsx',
    lineCount: 2,
    binary: false,
    truncated: false,
    limit: { bytes: 512 * 1024, lines: 2000 },
    lines: [
      {
        line: 1,
        content: 'const 第一行 = "保留";',
        hash: PREVIOUS_COMMIT.hash,
        shortHash: PREVIOUS_COMMIT.shortHash,
        author: '旧作者',
        authorEmail: 'old@example.com',
        authoredAt: minutesAgo(120),
        summary: PREVIOUS_COMMIT.subject,
      },
      {
        line: 2,
        content: 'const second = 2;',
        hash: HEAD_COMMIT.hash,
        shortHash: HEAD_COMMIT.shortHash,
        author: 'GitGlass Dev',
        authorEmail: 'dev@example.com',
        authoredAt: minutesAgo(3),
        summary: HEAD_COMMIT.subject,
      },
    ],
    ...overrides,
  }
}

function historyStub(overrides = {}) {
  return {
    getState: async () => repositoryState(),
    getBranches: async () => ({
      branches: [
        { name: 'main', current: true },
        { name: 'release/0.6' },
      ],
    }),
    getCommits: vi.fn(async () => ({ commits: [HEAD_COMMIT, PREVIOUS_COMMIT] })),
    queryHistory: vi.fn(async () => ({ commits: [HEAD_COMMIT] })),
    getCommitDetail: vi.fn(async (hash) =>
      commitDetailFixture({
        hash,
        subject: hash === PREVIOUS_COMMIT.hash ? PREVIOUS_COMMIT.subject : HEAD_COMMIT.subject,
        changedFiles: [
          { status: 'M', path: 'src/main.jsx' },
          { status: 'A', path: 'docs/design.md' },
        ],
      }),
    ),
    getCommitDiff: vi.fn(async () => ({ ok: true, diff: '' })),
    compareCommits: vi.fn(async () => ({ ok: true, diff: '' })),
    getCommitBlame: vi.fn(async () => blameFixture()),
    getLedger: async () => [],
    getRecentRepositories: async () => [],
    getRemoteOverview: async () => ({
      ok: true,
      remotes: ['origin'],
      remote: { name: 'origin', url: 'https://example.com/demo-repo.git' },
      upstream: null,
      ahead: 0,
      behind: 0,
    }),
    ...overrides,
  }
}

async function renderHistory(overrides = {}) {
  const stub = historyStub(overrides)
  const view = renderApp(stub)
  const user = userEvent.setup()
  await waitFor(() => {
    expect(screen.getByRole('button', { name: '工作区' })).toBeInTheDocument()
  })
  await user.click(screen.getByRole('button', { name: '历史审查' }))
  await waitFor(() => {
    expect(screen.getByRole('textbox', { name: '搜索提交历史' })).toBeInTheDocument()
  })
  await user.click(screen.getByRole('button', { name: `查看提交 ${HEAD_COMMIT.subject}` }))
  await screen.findByTitle('查看 src/main.jsx 在此提交中的 Diff')
  return { ...view, stub, user }
}

function blameEntry(path = 'src/main.jsx', hash = HEAD_COMMIT.shortHash) {
  return screen.getByRole('button', { name: `查看 ${path} 在提交 ${hash} 中的逐行历史` })
}

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('blame UI (rendered)', () => {
  it('opens from the commit file row with the keyboard and shows line attribution', async () => {
    const { stub, user, container } = await renderHistory()

    const entry = blameEntry()
    expect(entry).toHaveAccessibleName(
      `查看 src/main.jsx 在提交 ${HEAD_COMMIT.shortHash} 中的逐行历史`,
    )
    entry.focus()
    await user.keyboard('{Enter}')

    await waitFor(() => {
      expect(stub.getCommitBlame).toHaveBeenCalledWith(HEAD_COMMIT.hash, 'src/main.jsx')
    })
    expect(await screen.findByRole('heading', { name: '逐行历史' })).toBeInTheDocument()
    // 副标题显示所选历史版本，不是当前 HEAD 或工作区路径。
    expect(container.querySelector('.main-toolbar')).toHaveTextContent(
      `src/main.jsx @ ${HEAD_COMMIT.shortHash}`,
    )

    const table = container.querySelector('.blame-table')
    expect(table).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: '行' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: '提交' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: '作者' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: '时间' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: '代码' })).toBeInTheDocument()

    const rows = within(table).getAllByRole('row')
    expect(rows).toHaveLength(3)
    expect(rows[1]).toHaveTextContent('1')
    expect(rows[1]).toHaveTextContent('const 第一行 = "保留";')
    expect(rows[1]).toHaveTextContent('旧作者')
    expect(rows[1]).toHaveTextContent(PREVIOUS_COMMIT.shortHash)
    expect(rows[2]).toHaveTextContent('2')
    expect(rows[2]).toHaveTextContent('const second = 2;')

    // 点击归属提交进入现有提交详情：提交不在当前页时也应能按完整 ID 读取。
    await user.click(
      within(table).getByRole('button', {
        name: `查看逐行归属提交 ${PREVIOUS_COMMIT.shortHash}`,
      }),
    )
    await waitFor(() => {
      expect(stub.getCommitDetail).toHaveBeenCalledWith(PREVIOUS_COMMIT.hash)
    })
    await waitFor(() => {
      expect(container.querySelector('.file-facts')).toHaveTextContent(PREVIOUS_COMMIT.hash)
    })
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('returns to the existing commit detail with Escape', async () => {
    const { user, container } = await renderHistory()

    await user.click(blameEntry())
    expect(await screen.findByRole('table')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('table')).toBeNull()
    })
    // 提交仍然选中，返回的是提交详情，不是提交列表。
    expect(container.querySelector('.file-facts')).toHaveTextContent(HEAD_COMMIT.hash)
    expect(screen.getByText('提交详情')).toBeInTheDocument()
  })

  it('shows a cancellable loading state and ignores a result that arrives after returning', async () => {
    const pending = deferred()
    const { stub, user } = await renderHistory({
      getCommitBlame: vi.fn(() => pending.promise),
    })

    await user.click(blameEntry())
    expect(await screen.findByText('正在读取逐行历史…')).toBeInTheDocument()
    expect(screen.getByText('读取期间可以返回；迟到的结果不会覆盖当前视图。')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '取消并返回提交详情' }))
    await waitFor(() => {
      expect(screen.queryByText('正在读取逐行历史…')).toBeNull()
    })
    expect(screen.getByText('完整提交说明')).toBeInTheDocument()

    pending.resolve(blameFixture({ lines: [{ ...blameFixture().lines[0], content: '迟到的内容' }] }))
    await waitFor(() => {
      expect(screen.queryByText('迟到的内容')).toBeNull()
    })
    expect(stub.getCommitBlame).toHaveBeenCalledTimes(1)
  })

  it('keeps the newest file result when two blame reads finish out of order', async () => {
    const first = deferred()
    const second = deferred()
    const { user, container } = await renderHistory({
      getCommitBlame: vi.fn((_hash, path) => (path === 'src/main.jsx' ? first.promise : second.promise)),
    })

    await user.click(blameEntry('src/main.jsx'))
    await waitFor(() => {
      expect(screen.getByText('正在读取逐行历史…')).toBeInTheDocument()
    })
    // 提交详情仍在右栏，读取中点另一个文件是导航，不是重复提交。
    await user.click(blameEntry('docs/design.md'))
    await waitFor(() => {
      expect(screen.getByText('正在读取逐行历史…')).toBeInTheDocument()
    })

    second.resolve(
      blameFixture({
        path: 'docs/design.md',
        lineCount: 1,
        lines: [{ ...blameFixture().lines[0], content: '第二份文件的内容' }],
      }),
    )
    expect(await screen.findByText('第二份文件的内容')).toBeInTheDocument()
    first.resolve(blameFixture({ lineCount: 1, lines: [{ ...blameFixture().lines[0], content: '第一份文件的旧内容' }] }))

    await waitFor(() => {
      expect(screen.queryByText('第一份文件的旧内容')).toBeNull()
    })
    expect(screen.getByText('第二份文件的内容')).toBeInTheDocument()
    expect(container.querySelector('.main-toolbar')).toHaveTextContent('docs/design.md @ 1111111')
  })

  it('loads an out-of-page blamed commit by full ID and uses blame wording in English', async () => {
    // Keep the cold catalog import outside the first DOM query's timeout.
    await import('../support/english-catalog.mjs')
    const stub = historyStub({
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'en-US' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'en-US',
      }),
      getCommits: vi.fn(async () => ({ commits: [HEAD_COMMIT] })),
      getCommit: vi.fn(async () => ({ ok: true, commit: OUTSIDE_COMMIT })),
      getCommitDetail: vi.fn(async (hash) =>
        commitDetailFixture({
          hash,
          subject: hash === OUTSIDE_COMMIT.hash ? OUTSIDE_COMMIT.subject : HEAD_COMMIT.subject,
          changedFiles:
            hash === OUTSIDE_COMMIT.hash ? [] : [{ status: 'M', path: 'src/main.jsx' }],
        }),
      ),
      getCommitBlame: vi.fn(async () =>
        blameFixture({
          lineCount: 1,
          lines: [
            {
              line: 1,
              content: 'outside page line',
              hash: OUTSIDE_COMMIT.hash,
              shortHash: OUTSIDE_COMMIT.shortHash,
              author: 'Outside Author',
              authorEmail: 'outside@example.com',
              authoredAt: OUTSIDE_COMMIT.authoredAt,
              summary: OUTSIDE_COMMIT.subject,
            },
          ],
        }),
      ),
    })
    const view = renderApp(stub)
    const user = userEvent.setup()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Workspace' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'History' }))
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Search commit history' })).toBeInTheDocument()
    })
    await user.click(await screen.findByRole('button', { name: `View commit ${HEAD_COMMIT.subject}` }))

    const entry = await screen.findByRole('button', {
      name: `View blame for src/main.jsx in commit ${HEAD_COMMIT.shortHash}`,
    })
    await user.click(entry)
    const jump = await screen.findByRole('button', {
      name: `View blamed commit ${OUTSIDE_COMMIT.shortHash}`,
    })
    await user.click(jump)

    await waitFor(() => {
      expect(stub.getCommit).toHaveBeenCalledWith(OUTSIDE_COMMIT.hash)
      expect(stub.getCommitDetail).toHaveBeenCalledWith(OUTSIDE_COMMIT.hash)
    })
    // The page contained only HEAD; the outside commit was read by full ID.
    expect((await stub.getCommits()).commits).toHaveLength(1)
    expect(
      await screen.findByText(
        `Blame commit ${OUTSIDE_COMMIT.shortHash} was not in the current list; it was read and selected by full ID.`,
      ),
    ).toBeInTheDocument()
    await waitFor(() => {
      expect(view.container.querySelector('.file-facts')).toHaveTextContent(OUTSIDE_COMMIT.hash)
    })
    expect(view.container.querySelector('.file-facts')).not.toHaveTextContent(HEAD_COMMIT.hash)
  })

  it.each([
    [
      'failure',
      { ok: false, reason: '该提交中不存在此文件路径。' },
      '无法读取逐行历史',
      '该提交中不存在此文件路径。',
    ],
    [
      'binary',
      { ok: false, binary: true, reason: '这是二进制文件，Git 无法提供可读的逐行历史。' },
      '这是二进制文件',
      'Git 无法提供可读的逐行历史',
    ],
    [
      'over-limit',
      {
        ok: false,
        tooLarge: true,
        reason: '文件超过逐行历史首版的读取上限，未读取完整内容。',
        lineCount: 2500,
        limit: { bytes: 512 * 1024, lines: 2000 },
      },
      '文件超过逐行历史读取上限',
      '首版上限：2000 行、512 KiB。',
    ],
  ])('renders the %s state with a way back', async (_name, payload, heading, detail) => {
    const { user } = await renderHistory({
      getCommitBlame: vi.fn(async () => payload),
    })

    await user.click(blameEntry())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(heading)
    expect(alert).toHaveTextContent(detail)
    expect(within(alert).getByRole('button', { name: '返回提交详情' })).toBeInTheDocument()
    await user.click(within(alert).getByRole('button', { name: '返回提交详情' }))
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
    expect(screen.getByText('完整提交说明')).toBeInTheDocument()
  })
})
