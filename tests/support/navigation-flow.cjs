/* global document, innerWidth, innerHeight */
const assert = require('node:assert/strict')

module.exports = async function navigationFlow({ stage, fill, key, press, verifyTopbar, win, wait, js, ready, click, edit, shot }) {
  const english = stage.endsWith('en-US')
  win.setContentSize(english ? 1024 : 1366, english ? 680 : 800)
  const verify = async label => {
    await verifyTopbar()
    const metrics = await js(() => {
      const clipped = [...document.querySelectorAll([
        '.command-palette,.palette-list,.workspace-dialog[open],.workspace,.repository-tabs',
        '.top-state,.top-actions,.diff-title,.change-heading,.context-panel,.ledger-bar',
      ].join(','))]
        .filter(el => {
          const rect = el.getBoundingClientRect()
          return rect.left < -1 || rect.top < -1 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1 ||
            el.scrollWidth > el.clientWidth + 1
        }).map(el => [el.className, el.scrollWidth, el.clientWidth])
      const hidden = [...document.querySelectorAll('.change-heading button, .topbar button, .batch-tools-row button')]
        .filter(el => el.checkVisibility() && !el.innerText.trim() && !el.getAttribute('aria-label'))
        .map(el => el.className)
      return { clipped, hidden }
    })
    assert.deepEqual(metrics, { clipped: [], hidden: [] }, label + ' ' + JSON.stringify(metrics))
    await shot(label)
  }
  await ready('.change-finder')
  await click('.recent-repositories-trigger')
  await click('.recent-repository:not(.current)')
  await ready('.repository-tabs [aria-selected=false]')
  await ready('.repository-tab-item[data-active=true] .repository-tab-branch')
  await js(() => document.querySelector('.app-notice.success .app-notice-dismiss')?.click())
  await ready('.workspace-empty .text-action')
  await verify('long-name')
  await click('.workspace-empty .text-action')
  await ready('.history-workspace')
  await click('.view-tab:first-child')
  await ready('.workspace-empty .text-action')
  await click('.repository-tabs [aria-selected=false]')
  await ready('.status-panel .stage-check')
  await click('.status-panel .stage-check')
  const draft = 'fix: keep staged and unstaged selections separate'
  await edit(draft)
  await click('.change-finder')
  await ready('.command-palette .palette-file-area')
  await key('Tab')
  assert.equal(await js(() => document.activeElement.matches('.palette-count button:last-child')), true)
  await key('Tab')
  assert.equal(await js(() => document.activeElement.matches('.palette-heading button')), true)
  await key('Tab')
  assert.equal(await js(() => document.activeElement.matches('.palette-search input')), true)
  assert.equal(await js(() => {
    const symbol = document.querySelector('.palette-command .status')
    return symbol.clientHeight >= symbol.scrollHeight && symbol.clientWidth >= symbol.scrollWidth
  }), true, 'each file status must fit')
  await verify('finder')
  await fill('.palette-search input', 'src 125')
  await ready('.palette-path[title="src/module-125.js"]')
  await key('Enter')
  await wait(() => js(() => document.activeElement.title === 'src/module-125.js'), 'focus last file')
  await wait(() => js(() => document.querySelector('#workspace-main').innerText.includes('export const value')), 'load last diff')
  assert.equal(await js(() => document.querySelector('.current-file .danger-text')), null)
  const pinned = await js(() => {
    const edge = selector => document.querySelector(selector).getBoundingClientRect()
    const workspace = edge('.workspace')
    const header = edge('.change-heading')
    const headingEdges = [header, edge('.diff-title'), edge('.current-file .section-label')]
    return Math.abs(header.top - workspace.top) <= 1 &&
      headingEdges.every(rect => Math.abs(rect.bottom - header.bottom) <= 1) &&
      edge('.file-paging').top >= header.bottom - 1 &&
      edge('.file-select[aria-current]').top >= edge('.file-paging').bottom - 1
  })
  assert.ok(pinned, 'keep the selected file clear of the fixed toolbar')
  await verify('workspace')
  await click('.view-tab:last-child')
  await ready('.history-workspace')
  await verify('history')
  press('P', ['control'])
  await ready('.palette-search input')
  await fill('.palette-search input', 'app.txt')
  await wait(() => js(() => document.querySelectorAll('.palette-file-area').length === 2), 'both areas')
  await verify('copies')
  press('Escape')
  await wait(() => js(() => !document.querySelector('.palette-backdrop')), 'close picker')
  await click('.view-tab:first-child')
  await ready('#commit-message')
  assert.equal(await js(() => document.querySelector('#commit-message').value), draft)
  // The original selection is on page one, outside the revealed page.
  await click('.file-pages button:first-child')
  await ready('.stage-check:checked')
  assert.equal(await js(() => document.querySelector('.stage-check:checked').closest('.file-row').querySelector('.file-select').title), 'app.txt')
  win.setContentSize(1024, 680)
  await wait(() => js(() => innerWidth === 1024), 'minimum size')
  await verify('compact')
  await click('.change-finder')
  await fill('.palette-search input', 'navigation selection-model')
  await key('Enter')
  await ready('.diff-line.minus')
  await wait(() => js(() => document.activeElement.title?.endsWith('selection-model.js')), 'focus nested path')
  const visibleName = await js(() => {
    const path = document.querySelector('.path-breadcrumb')
    const file = path.querySelector('.path-name')
    return path.title.includes('components/file-selection/selection-model.js') &&
      file.getBoundingClientRect().right <= path.getBoundingClientRect().right + 1 && file.clientWidth > 44
  })
  assert.ok(visibleName, 'keep the filename and the full path available')
  await verify('nested')
  await key('j', true)
  await ready('.ledger-title[aria-expanded=true]')
  await click('.ledger-empty button')
  await ready('.ledger-filter button:last-child[aria-pressed=true]')
  await ready('.ledger-list .ledger-summary, .ledger-refresh-summary')
  await verify('ledger')
  await key('j', true)
  await ready('.ledger-title[aria-expanded=false]')
  win.setContentSize(1440, 900)
  await wait(() => js(() => innerWidth === 1440), 'wide layout')
  await verify('wide')
}
