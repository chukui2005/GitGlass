const path = require('node:path')

// 真主进程验收：「跟随系统」的恢复顺序。
// 真实 PreferencesStore + AppearanceService + nativeTheme，只注入启动读取的 EBUSY。
// jsdom 只能断言界面行为，这条链路（store 的 stale 标记 → nativeTheme 推送 → 保存资格）
// 必须在主进程里跑一遍才可信。
const { runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

let summary

function readSummary() {
  if (summary) return summary
  summary = JSON.parse(runProbe('appearance-system-window.cjs', '[SYSTEM] '))
  return summary
}

describe('following the system theme across an unreadable startup (real main process)', () => {
  it('keeps the group locked and refuses a save after another group re-read the file', () => {
    const data = readSummary()
    // 启动：默认外观、外观组 stale。
    expect(data.locked).toMatchObject({
      unreadable: true,
      stale: true,
      appearance: { theme: 'light', accent: 'blue' },
    })
    // 另一个组重读后，真实值进了内存，但外观组仍是 stale。
    expect(data.afterOtherGroupReload).toMatchObject({
      unreadable: false,
      stale: true,
      appearance: { theme: 'system', accent: 'teal' },
    })
    // nativeTheme 推送被挡住：没有对外发布。
    expect(data.afterNativePush).toMatchObject({ publishedCount: 0, stale: true })
    // 此时保存仍被逐组保护拒绝。
    expect(data.afterRefusedSave.saveError.code).toBe('PREFERENCES_STALE')
    expect(data.afterRefusedSave.appearance).toEqual({ theme: 'system', accent: 'teal' })
  })

  it('opens the group after read(), then follows the system theme again', () => {
    const data = readSummary()
    expect(data.afterRead).toMatchObject({
      ok: true,
      appearance: { theme: 'system', accent: 'teal' },
      stale: false,
    })
    // read() 时主题没变（system + 系统浅色 = 启动时已绘制的浅色），所以不重复发布。
    expect(data.afterRead.publishedCount).toBe(0)
    // 就绪之后推送必须恢复：恰好一次，内容是 system 的真实值。
    expect(data.afterReadyPush.added).toBe(1)
    expect(data.afterReadyPush.lastPublished).toMatchObject({
      appearance: { theme: 'system', accent: 'teal' },
      effectiveTheme: 'light',
    })
  })

  it('saves only the accent and keeps every other group', () => {
    const data = readSummary()
    expect(data.saved).toEqual({ theme: 'system', accent: 'violet' })
    expect(data.onDisk).toEqual({
      appearance: { theme: 'system', accent: 'violet' },
      language: { locale: 'zh-CN' },
      editor: { kind: 'idea', path: '' },
      diffReading: { fontSize: 14, wrap: true, tabSize: 4 },
      future: { experimental: true },
    })
  })
})
