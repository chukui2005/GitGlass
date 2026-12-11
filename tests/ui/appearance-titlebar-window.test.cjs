const path = require('node:path')

// 真窗口验收：外观重读成功后，Windows 原生窗口背景与标题栏 overlay 必须立刻跟着变。
// jsdom 只能断言根节点 dataset；原生 surface 与 overlay 由主进程应用，只能靠真窗口回答。
const { runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

let summary

function readSummary() {
  if (summary) return summary
  summary = JSON.parse(runProbe('appearance-titlebar-window.cjs', '[TITLEBAR] '))
  return summary
}

describe('appearance re-read repaints the native title bar (real window)', () => {
  it('starts from the default light surface while the file is unreadable', () => {
    const data = readSummary()
    expect(data.before).toMatchObject({
      unreadable: true,
      effectiveTheme: 'light',
      background: '#F7F8FA',
    })
  })

  it('applies the real dark theme to the native window as soon as the re-read succeeds', () => {
    const data = readSummary()
    expect(data.after).toMatchObject({
      ok: true,
      effectiveTheme: 'dark',
      appearance: { theme: 'dark', accent: 'teal' },
      appliedTheme: 'dark',
    })
    // 原生窗口背景换成深色，且正好是深色主题的取值（Electron 回读时大小写会规范化）。
    expect(data.after.background.toLowerCase()).toBe(data.expectedDarkBackground.toLowerCase())
    expect(data.after.background.toLowerCase()).toBe('#151a21')
    // 重读触发了恰好一次 onChange（标题栏 overlay 与背景走同一条应用路径）。
    expect(data.after.applied).toEqual(['dark'])
    if (data.platform === 'win32') {
      expect(data.after.overlay).toEqual(data.expectedDarkOverlay)
      expect(data.after.overlay).toMatchObject({ color: '#1B2129', symbolColor: '#F1F4F8', height: 48 })
    }
  })
})
