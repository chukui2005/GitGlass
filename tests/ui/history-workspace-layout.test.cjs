const path = require('node:path')

const { runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

describe('V0.5.6 history workspace width', () => {
  it('keeps controls apart and the Windows caption reserve free at 1024 and 1280', () => {
    const layouts = JSON.parse(runProbe('history-workspace-layout.cjs', '[LAYOUT] '))
    expect(layouts.map((entry) => entry.viewport)).toEqual([1024, 1280])
    for (const entry of layouts) {
      const label = `${entry.viewport}px`
      expect(entry.documentWidth, label).toBeLessThanOrEqual(entry.viewport + 1)
      expect(entry.shellWidth, label).toBeLessThanOrEqual(entry.shellClientWidth + 1)
      expect(entry.topbarWidth, label).toBeLessThanOrEqual(entry.topbarClientWidth + 1)
      // The three top-bar groups must not overlap each other.
      expect(entry.groups[0].right, label).toBeLessThanOrEqual(entry.groups[1].left)
      expect(entry.groups[1].right, label).toBeLessThanOrEqual(entry.groups[2].left)
      // 154px simulates the Windows caption buttons; keep at least 140px free.
      expect(entry.topbarPaddingRight, `${label} ${JSON.stringify(entry)}`).toBeGreaterThanOrEqual(140)
      expect(entry.groups[2].right, `${label} ${JSON.stringify(entry)}`).toBeLessThanOrEqual(entry.viewport - 140)
      expect(entry.rightEdge, label).toBeLessThanOrEqual(entry.viewport + 1)
      expect(entry.leftWidth, label).toBeGreaterThanOrEqual(190)
      expect(entry.mainWidth, label).toBeGreaterThanOrEqual(360)
      expect(entry.rightWidth, label).toBeGreaterThanOrEqual(240)
    }
    // Do not force desktop labels to stay visible below their real breakpoints
    // (1500px for action labels, 1240px for view labels). The previous fixture
    // did that, so width differences in CI fonts made it demand a 743px action
    // group in a 858px box and reported a product overlap that cannot happen at
    // the supported 1024px layout.
    expect(layouts[0]).toMatchObject({ topActionLabelsVisible: false, viewTabLabelsVisible: false })
    expect(layouts[1]).toMatchObject({ topActionLabelsVisible: false, viewTabLabelsVisible: true })
  }, 90_000)
})
