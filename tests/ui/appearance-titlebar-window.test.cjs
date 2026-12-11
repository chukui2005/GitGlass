const path = require('node:path')

// 真窗口验收：外观重读成功后，Windows 原生窗口背景与标题栏 overlay 必须立刻跟着变。
// jsdom 只能断言根节点 dataset；原生 surface 与 overlay 由主进程应用，只能靠真窗口回答。
// 探针记录的是真正调用的 setBackgroundColor / setTitleBarOverlay，不是用主题再推算颜色。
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
    // 启动时已应用过一次原生外观（launch 路径）。
    expect(data.before.backgroundCalls).toBe(1)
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
  })

  it('really called setBackgroundColor and setTitleBarOverlay while re-reading', () => {
    const data = readSummary()
    // 重读之后新增的原生调用：背景色一次。
    expect(data.after.backgroundCallsAfterRead).toHaveLength(1)
    expect(String(data.after.backgroundCallsAfterRead[0]).toLowerCase()).toBe('#151a21')
    if (data.platform !== 'win32') return
    // Windows：标题栏 overlay 也真的被调用了一次，参数是深色主题的那组颜色。
    expect(data.after.overlayCallsAfterRead).toHaveLength(1)
    expect(data.after.overlayCallsAfterRead[0]).toMatchObject({
      color: '#1B2129',
      symbolColor: '#F1F4F8',
      height: 48,
    })
  })
})
