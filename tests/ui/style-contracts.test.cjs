const fs = require('node:fs')
const path = require('node:path')

// 样式契约（不是组件行为）。
//
// 这些断言只能靠读 `src/styles.css`：它们守的是“布局必须这样排”才能成立的规则
// （哪一格滚动、哪一列自适应、窄到什么程度隐藏哪一段）。组件本身的行为断言在
// 同目录的 *.test.mjs 里真渲染验证，两边不重复。
const styles = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'styles.css'), 'utf8')
const { declarations } = require(path.join(__dirname, '..', 'support', 'css-inspect.cjs'))

describe('workbench style contracts', () => {
  it('marks the selected view with bold text, a stronger border and a blue icon', () => {
    expect(declarations(styles, '.view-tab[aria-pressed="true"]')).toMatchObject({
      background: 'var(--surface)',
      color: 'var(--text)',
      'font-weight': '600',
      'box-shadow': 'inset 0 0 0 1px var(--line-strong)',
    })
    expect(declarations(styles, '.view-tab[aria-pressed="true"] svg')).toMatchObject({
      color: 'var(--blue)',
    })
  })

  it('keeps the diff body as the only scrolling cell and the ledger body the only scrolling list', () => {
    // 中央只剩一条与两侧对齐的标题 + 一个滚动单元格（原先还有第二行 diff-meta）。
    expect(declarations(styles, '.diff-view')).toMatchObject({
      display: 'grid',
      'grid-template-rows': 'minmax(0,1fr)',
      'min-height': '0',
    })
    expect(declarations(styles, '.diff-title')).toMatchObject({
      'min-height': 'var(--pane-heading-height)',
      'padding': '0 14px',
    })
    expect(declarations(styles, '.diff-content')).toMatchObject({ 'min-height': '0', overflow: 'auto' })
    expect(declarations(styles, '.command-ledger')).toMatchObject({
      display: 'grid',
      'grid-template-rows': 'auto minmax(0,1fr)',
      'min-height': '0',
      overflow: 'hidden',
    })
    // 行距之类的外观取值不锁死：这里只守“列表是滚动容器、内容从顶部排”。
    expect(declarations(styles, '.ledger-list')).toMatchObject({
      display: 'grid',
      'align-content': 'start',
      'min-height': '0',
      overflow: 'auto',
    })
  })

  it('keeps the collapsed ledger at 36px and lets the summary shed details as it narrows', () => {
    expect(declarations(styles, '.app-shell')['grid-template-rows']).toBe('48px minmax(0,1fr) 36px')
    expect(declarations(styles, '.ledger-bar')['min-height']).toBe('35px')
    expect(declarations(styles, '.ledger-glance')).toMatchObject({
      'container-type': 'inline-size',
      display: 'flex',
    })
    expect(declarations(styles, '.ledger-glance-text')).toMatchObject({
      flex: '0 1 auto',
      'min-width': '0',
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap',
    })
    // 放不下时先隐藏时间，再隐藏状态徽标。
    expect(styles).toContain('@container (max-width:260px){.ledger-glance time{display:none}}')
    expect(styles).toContain('@container (max-width:180px){.ledger-glance-status{display:none}}')
  })

  it('turns the top bar into the drag region and reserves the overlay safe area', () => {
    const topbar = declarations(styles, '.topbar')
    expect(topbar).toMatchObject({
      display: 'grid',
      'align-items': 'center',
      background: 'var(--surface)',
      'border-bottom': '1px solid var(--line)',
      '-webkit-app-region': 'drag',
    })
    // 系统窗口控件在 Window Controls Overlay 安全区里，不写死宽度。
    expect(topbar['padding-right']).toContain('env(titlebar-area-x,0px)')
    expect(topbar['padding-right']).toContain('env(titlebar-area-width,100vw)')
    // 交互控件退出拖拽区；macOS 保留左侧原生交通灯空间。
    expect(styles).toContain('.topbar button,.topbar input,.top-state{-webkit-app-region:no-drag}')
    expect(declarations(styles, '.platform-darwin .topbar')).toMatchObject({ 'padding-left': '78px' })
    // 空间不足时把文字标签折成图标，title / aria-label 仍在。
    expect(styles).toContain('@media(max-width:1240px){.view-tab-label{display:none}')
    expect(styles).toContain('@media(max-width:1500px){.top-action-label{display:none}}')
  })

  it('gives each ledger record two lines with two distinct type sizes', () => {
    expect(declarations(styles, '.ledger-summary')).toMatchObject({
      display: 'grid',
      'grid-template-columns': '15px minmax(0,1fr) 14px',
    })
    // 命令单行省略而不是换行；列表不出现横向滚动条。
    expect(declarations(styles, '.ledger-command')).toMatchObject({
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap',
    })
    expect(declarations(styles, '.ledger-entry-meta')['white-space']).toBe('nowrap')
    expect(declarations(styles, '.ledger-list')['overflow-x']).toBe('hidden')
    // 第一行 13px 正文，第二行 11px 辅助信息：两档字号必须真的不同。
    expect(declarations(styles, '.ledger-intent')['font-size']).toBe('var(--font-body)')
    expect(declarations(styles, '.ledger-entry-meta')['font-size']).toBe('var(--font-aux)')
  })

  it('keeps the history view inside a notice-plus-scroll main-content grid', () => {
    expect(declarations(styles, '.main-content')).toMatchObject({
      display: 'grid',
      'grid-template-rows': 'auto minmax(0,1fr)',
      'min-height': '0',
    })
    expect(declarations(styles, '.history-view')).toMatchObject({ 'min-height': '0', overflow: 'auto' })
  })

  it('keeps the compare button inside the commit row instead of wrapping below it', () => {
    // P1 回归点：只有 grid-template-columns 而没有 display:grid 时，
    // “比较”按钮会掉到下一行左侧。
    for (const match of styles.matchAll(/\.history-row\{([^}]*)\}/g)) {
      expect(match[1]).toContain('display:grid')
      expect(match[1]).toContain('grid-template-columns:minmax(0,1fr) auto')
    }
    expect(declarations(styles, '.compare-pin')).toMatchObject({
      'align-self': 'center',
      'justify-self': 'end',
      'white-space': 'nowrap',
    })
    // 选中态覆盖整条提交行：整行浅底 + 左侧 2px 强调条。
    const selected = declarations(styles, '.history-row.selected')
    expect(selected).toMatchObject({ 'box-shadow': 'inset 2px 0 var(--blue)' })
    expect(selected.background).toBe('var(--blue-soft)')
  })

  it('defines the dark/accent token layer and a compact settings dialog', () => {
    const dark = declarations(styles, ':root[data-theme="dark"]')
    expect(dark).toMatchObject({
      'color-scheme': 'dark',
      '--app': '#151a21',
      '--surface': '#1b2129',
      '--text': '#e6edf5',
      '--line': '#303a46',
      '--red-soft': '#3b1d22',
    })
    expect(declarations(styles, ':root[data-accent="teal"]')).toMatchObject({
      '--blue': '#0f766e',
      '--blue-soft': '#e6f7f4',
      '--ring': '#0f766e',
    })
    expect(declarations(styles, ':root[data-accent="violet"]')).toMatchObject({
      '--blue': '#6d3bbf',
      '--blue-soft': '#f2ebff',
    })
    expect(declarations(styles, ':root[data-theme="dark"][data-accent="teal"]')['--blue']).toBe('#5eead4')
    expect(styles).toContain('.settings-dialog{width:min(600px,calc(100vw - 40px))')
    expect(declarations(styles, '.settings-dialog')).toMatchObject({
      width: 'calc(100vw - 24px)',
      background: 'var(--surface)',
      color: 'var(--text)',
    })
    expect(declarations(styles, '.settings-trigger')).toMatchObject({ flex: 'none', 'min-width': '28px' })
    expect(styles).toContain('.settings-choice:has(input:checked)')
    expect(styles).toContain('.settings-choice:has(input:focus-visible)')
    // 四个设置组上下排列；窄窗时标签与选项折成两行，不产生横向滚动。
    expect(declarations(styles, '.settings-group+.settings-group')).toMatchObject({
      'margin-top': '14px',
      'border-top': '1px solid var(--line)',
    })
    // 设置对话框没有常驻页脚：保存是即时的，不再用一行小字重复说明。
    expect(styles).not.toContain('.settings-footer')
    expect(styles).toContain('@media(max-width:620px){.settings-dialog{width:calc(100vw - 24px)')
    expect(styles).toContain('.settings-row{grid-template-columns:minmax(0,1fr)')
    expect(styles).toContain('.settings-choice{flex:1 1 auto;white-space:normal')

    // Teal/violet own ordinary primary actions, but danger and caution keep
    // their semantic red/orange through every generic primary rule.
    const accentPrimary = ':root:is([data-accent="teal"],[data-accent="violet"]) :is(.primary-button,.primary-action):not(:disabled):not(.danger-action):not(.caution-action)'
    expect(declarations(styles, accentPrimary)).toMatchObject({ background: 'var(--blue)', color: '#fff' })
    const darkAccentPrimary = ':root[data-theme="dark"]:is([data-accent="teal"],[data-accent="violet"]) :is(.primary-button,.primary-action):not(:disabled):not(.danger-action):not(.caution-action)'
    expect(declarations(styles, darkAccentPrimary)).toMatchObject({ background: 'var(--blue)', color: '#0b1117' })
    expect(styles).toContain('[data-theme="dark"] :is(.primary-button,.primary-action):not(:disabled):not(.danger-action):not(.caution-action)')
    expect(declarations(styles, '.danger-action')).toMatchObject({ background: 'var(--red-soft)', color: 'var(--red)' })
    expect(declarations(styles, '.caution-action')).toMatchObject({ background: 'var(--orange-soft)', color: 'var(--orange-ink)' })
  })

  it('keeps diff reading preferences to layout: root values, one row per source line', () => {
    // 字号与 Tab 宽度走根节点变量（设置对话框只写这两个值 + data-diff-wrap），
    // 默认值必须等于本功能之前的样子：12px、8 列 Tab、不换行。
    expect(styles).toContain(':root{--diff-font-size:12px;--diff-tab-size:8}')
    expect(declarations(styles, '.diff-content')).toMatchObject({ 'font-size': 'var(--diff-font-size)' })
    expect(declarations(styles, '.diff-content')['line-height']).toContain('max(var(--line-diff)')
    expect(declarations(styles, '.diff-line code')).toMatchObject({ 'tab-size': 'var(--diff-tab-size)' })
    // 换行只让代码列折行：行本身仍是 grid 的一行，行号/标记列宽不变，
    // 宽度从 max-content 改成 minmax(0,1fr)，横向滚动条随之消失。
    const wrapRow = ':root[data-diff-wrap="true"] .diff-line'
    expect(declarations(styles, '.diff-block')['contain-intrinsic-block-size']).toContain('1lh')
    expect(declarations(styles, ':root[data-diff-wrap="true"] .diff-block')['content-visibility']).toBe('visible')
    expect(declarations(styles, wrapRow)).toMatchObject({
      'min-width': '0',
      'grid-template-columns': '40px 40px 20px minmax(0,1fr)',
    })
    expect(declarations(styles, ':root[data-diff-wrap="true"] .diff-content')).toMatchObject({
      'overflow-x': 'hidden',
    })
    expect(declarations(styles, ':root[data-diff-wrap="true"] .diff-line code')).toMatchObject({
      'white-space': 'pre-wrap',
      'overflow-wrap': 'anywhere',
    })
    // 折行时范围文字独占一行，按行选择工具栏再宽也不会挤压范围文字。
    const wrapHunk = ':root[data-diff-wrap="true"] .diff-line.hunk:has(.diff-hunk-actions)'
    expect(declarations(styles, ':root[data-diff-wrap="true"] .diff-line.hunk').width).toBe('100%')
    expect(declarations(styles, `${wrapHunk}>code`)).toMatchObject({
      'flex-basis': '100%',
    })
    expect(declarations(styles, ':root[data-diff-wrap="true"] .diff-line.metadata')['grid-template-columns'])
      .toBe('96px minmax(0,1fr)')
    // 所有设置组共用一列标签，窄窗覆盖为单列。
    expect(styles).toContain('.settings-row{display:grid;grid-template-columns:var(--label-width) minmax(0,1fr)')
    expect(declarations(styles, '.settings-group-actions')['justify-content']).toBe('space-between')
    expect(declarations(styles, '.settings-select')).toMatchObject({
      height: '30px',
      background: 'var(--surface)',
      color: 'var(--text)',
    })
  })

  it('styles the two-row batch toolbar and its checkboxes with the restrained visual language', () => {
    // 提示属于次级正文：字号不低于 11px，颜色走统一的 --muted。
    expect(declarations(styles, '.batch-hint')).toMatchObject({
      margin: '0',
      color: 'var(--muted)',
      'line-height': 'var(--line-secondary)',
    })
    expect(declarations(styles, '.batch-hint')['font-size']).toBe('var(--font-aux)')
    // 两行以内：操作行（全选 / 暂存所选）+ 计数或原因行。
    expect(declarations(styles, '.batch-toolbar')).toMatchObject({ display: 'grid', gap: '6px' })
    expect(declarations(styles, '.batch-tools-row')).toMatchObject({ display: 'flex', gap: '6px' })
    expect(declarations(styles, '.batch-tool')).toMatchObject({
      flex: '1',
      'min-width': '0',
      overflow: 'hidden',
    })
    expect(declarations(styles, '.batch-stage-row')).toMatchObject({ display: 'flex', 'align-items': 'center' })
    // 「全选 / 暂存所选」并排等宽：两者都撑满操作行，不换行。
    expect(declarations(styles, '.batch-tools-row .batch-tool')).toMatchObject({ flex: '1', 'min-width': '0' })
    expect(declarations(styles, '.batch-tools-row .batch-stage')).toMatchObject({ flex: '1', 'min-width': '0' })
    // 「暂存所选」是次按钮（描边），三态齐全：hover 浅底、禁用灰、焦点环。
    expect(declarations(styles, '.batch-stage')).toMatchObject({
      display: 'inline-flex',
      border: '1px solid var(--line)',
      background: 'var(--surface)',
      color: 'var(--text)',
    })
    expect(declarations(styles, '.batch-stage:not(:disabled):hover')).toMatchObject({
      background: 'var(--hover)',
    })
    expect(declarations(styles, '.batch-stage:disabled')).toMatchObject({
      background: 'var(--hover)',
      color: 'var(--faint)',
    })
    expect(declarations(styles, '.batch-stage:focus-visible')['outline']).toBe('2px solid var(--ring)')
    // 「清除」是低权重文字动作，只出现在选中之后。
    expect(declarations(styles, '.batch-clear')).toMatchObject({ 'font-size': 'var(--font-aux)' })
    // 复选框保留可见焦点与蓝色 accent（与 dbx 表格里的勾选一致）。
    expect(declarations(styles, '.stage-check')).toMatchObject({
      width: '13px',
      height: '13px',
      'accent-color': 'var(--blue)',
    })
    expect(declarations(styles, '.stage-check:focus-visible')['outline']).toBe('2px solid var(--ring)')
    // 不引入深色终端风或渐变。
    expect(styles).not.toContain('linear-gradient')
  })

  it('keeps the diff gutter and hunk header fixed while long code scrolls horizontally', () => {
    expect(declarations(styles, '.diff-content')).toMatchObject({
      overflow: 'auto',
      'container-type': 'inline-size',
    })
    expect(declarations(styles, '.diff-rows')).toMatchObject({
      width: 'max-content',
      'min-width': '100%',
    })
    expect(
      declarations(styles, '.diff-line:not(.hunk)>.diff-line-number,.diff-line:not(.hunk)>.diff-marker'),
    ).toMatchObject({
      position: 'sticky',
      background: 'var(--diff-gutter-bg)',
    })
    expect(declarations(styles, '.diff-line>.diff-line-number:first-child')['left']).toBe('0')
    expect(declarations(styles, '.diff-line>.diff-line-number:nth-child(2)')['left']).toBe('40px')
    expect(declarations(styles, '.diff-line>.diff-marker')['left']).toBe('80px')
    expect(declarations(styles, '.diff-line.hunk')).toMatchObject({
      position: 'sticky',
      left: '0',
      width: '100cqw',
    })
  })

  it('bounds the branch name instead of squeezing the brand, repo and change count', () => {
    expect(declarations(styles, '.topbar-left')).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'minmax(0,max-content) minmax(min-content,1fr)',
    })
    expect(declarations(styles, '.topbar-left .brand')).toMatchObject({ 'min-width': '0' })
    expect(declarations(styles, '.topbar-left .brand strong')).toMatchObject({
      display: 'block',
      flex: '0 1 auto',
      'min-width': '0',
      direction: 'rtl',
      'text-align': 'left',
    })
    expect(declarations(styles, '.brand strong')).toMatchObject({
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap',
    })
    expect(declarations(styles, '.topbar-left .top-state')).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'minmax(72px,max-content)',
      'grid-auto-columns': 'max-content',
      'grid-auto-flow': 'column',
    })
    expect(declarations(styles, '.top-state .top-branch code')['max-width']).toBe('clamp(72px,22vw,260px)')
    expect(styles).not.toContain('.brand strong{display:none}')
    expect(styles).not.toContain('.top-state>span:nth-child(2){display:none}')
    expect(styles).not.toMatch(/\.topbar-left \.brand strong\{[^}]*max-width:(110|140)px/)
    expect(styles).not.toContain('@media(max-width:1120px){.topbar-left .brand strong')
  })

  it('highlights only the enabled active palette command and keeps unavailable rows muted', () => {
    expect(declarations(styles, '.palette-command:not(:disabled):hover')).toMatchObject({
      background: 'var(--hover)',
      color: 'var(--text)',
    })
    expect(declarations(styles, '.palette-command.active:not(:disabled)')).toMatchObject({
      background: 'var(--blue-soft)',
      color: 'var(--text)',
      'box-shadow': 'inset 2px 0 var(--blue)',
    })
    expect(declarations(styles, '.palette-command:disabled')).toMatchObject({
      opacity: '1',
      color: 'var(--faint)',
    })
    expect(styles).not.toContain('.palette-command.active{')
  })
})
