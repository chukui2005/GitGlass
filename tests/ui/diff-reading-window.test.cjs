const path = require('node:path')

// Diff 阅读偏好的真窗口验收：真实 Electron 窗口 + 真实临时 Git 仓库 + 真实 dist/ 构建，
// 窗口固定 1024×680（应用的最小尺寸），中文与英文各测一遍。
//
// jsdom 只能断言「根节点变量与 DOM 契约没变」；折行是否真的发生、字号与 Tab 宽度是否
// 真的作用到计算样式、选区复制出来的还是不是源代码，只能靠真窗口回答。
const { buildApplication, runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

let summary

function readSummary() {
  if (summary) return summary
  buildApplication()
  summary = JSON.parse(runProbe('diff-reading-window.cjs', '[DIFF-READING] '))
  return summary
}

describe('diff reading preferences in a real window (1024×680)', () => {
  it('starts from the shipped display: 12px, no wrapping, 8-column tabs with a horizontal scroll', () => {
    const data = readSummary()
    expect(data.viewport).toEqual({ width: 1024, height: 680 })
    expect(data.defaults).toMatchObject({
      wrap: 'false',
      fontSize: '12px',
      tabSize: '8',
      whiteSpace: 'pre',
    })
    // 不折行时长行把内容撑宽：这正是「换行只改变排版」要对比的基线。
    expect(data.defaults.overflowX).toBeGreaterThan(0)
    expect(data.defaults.rows).toBeGreaterThan(3)
  })

  it('wraps long lines inside the 1024×680 window without changing rows, line numbers or code text', () => {
    const data = readSummary()
    expect(data.wrapped).toMatchObject({
      wrap: 'true',
      fontSize: '16px',
      tabSize: '2',
      whiteSpace: 'pre-wrap',
    })
    // 折行后代码列吃掉剩余宽度：Diff 和整个文档都没有横向滚动。
    expect(data.wrapped.overflowX).toBeLessThanOrEqual(1)
    expect(data.wrapped.documentOverflowX).toBeLessThanOrEqual(1)
    // 每个源代码行仍是一条 .diff-line，行号文本与代码文本逐字不变。
    expect(data.wrapped.rows).toBe(data.defaults.rows)
    expect(data.wrapped.numbersUnchanged).toBe(true)
    expect(data.wrapped.codeUnchanged).toBe(true)
    // 长行真的折成了多个视觉行：行高大于两倍行距。
    expect(data.wrapped.longRowHeight).toBeGreaterThan(2 * 22)
    expect(data.wrapped.longRowHeight).toBeGreaterThan(data.defaults.longRowHeight)
  })

  it('copies the original source line, tabs included, after the layout changes', () => {
    const data = readSummary()
    expect(data.copy.received).toBe(data.copy.expected)
    // 制表符原样保留（复制的是代码文本，不是排版后的空白）。
    expect(data.copy.tabs).toBe(1)
    expect(data.copy.received.endsWith('// 长行注释')).toBe(true)
  })

  it('keeps the English layout inside the same window and the settings group fully translated', () => {
    const data = readSummary()
    expect(data.english.lang).toBe('en-US')
    expect(data.english.overflowX).toBeLessThanOrEqual(1)
    expect(data.english.rows).toBe(data.defaults.rows)
    // 切换界面语言不会重置 Diff 阅读偏好。
    expect(data.english.fontSize).toBe('16px')
    expect(data.english.tabSize).toBe('2')
    expect(data.english.dialog).toMatchObject({
      legend: 'Diff reading',
      labels: ['Font size', 'Wrap long lines', 'Tab width'],
      choices: ['No wrapping', 'Wrap long lines'],
      reset: 'Reset diff reading',
      fontLabel: 'Font size',
      tabLabel: 'Tab width',
      fontValue: '16',
      tabValue: '2',
    })
    // 英文设置对话框在最小窗口里也不产生横向滚动。
    expect(data.english.dialog.overflowX).toBeLessThanOrEqual(0)
  })

  it('restores the three values from the preferences file after a restart', () => {
    const data = readSummary()
    expect(data.restarted).toMatchObject({ wrap: 'true', fontSize: '16px', tabSize: '2' })
    expect(data.restarted.overflowX).toBeLessThanOrEqual(1)
    // 写盘的内容只有这一组三个字段。
    expect(data.savedPreferences).toEqual({ fontSize: 16, wrap: true, tabSize: 2 })
  })

  it('writes the acceptance screenshots for the manual comparison', () => {
    const data = readSummary()
    for (const bytes of Object.values(data.screenshots)) {
      if (typeof bytes === 'number') expect(bytes).toBeGreaterThan(1000)
    }
    expect(data.screenshots.directory).toContain('diff-reading')
  })
})
