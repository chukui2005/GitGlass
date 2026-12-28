/* global document, HTMLInputElement, KeyboardEvent, innerWidth, innerHeight */
const assert = require('node:assert/strict')

module.exports = async function historyTools({ stage, win, wait, js, ready, click, shot }) {
  const english = stage.endsWith('en-US')
  win.setContentSize(english ? 1024 : 1366, english ? 680 : 800)
  const measure = async label => {
    const bounds = await js(() => {
      const el = document.querySelector('dialog[open]') || document.querySelector('#workspace-main')
      const box = el.getBoundingClientRect()
      return [box.left >= -1, box.top >= -1, box.right <= innerWidth + 1, box.bottom <= innerHeight + 1,
        el.scrollWidth <= el.clientWidth + 1]
    })
    assert.ok(bounds.every(Boolean), label + ' ' + JSON.stringify(bounds))
    await shot(label)
  }
  const input = (selector, value) => js((selector, value) => {
    const el = document.querySelector(selector)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }, selector, value)
  const closed = () => wait(() => js(() => !document.querySelector('dialog[open]')), 'closed dialog')
  await ready('#commit-message')
  await click('.view-tab:last-child')
  await click('.code-search-trigger')
  await ready('.history-code-search form')
  await input('.history-code-search input', 'theme[1]')
  await click('.history-code-search button[type=submit]')
  await ready('.code-search-commit')
  await measure('search')
  assert.match(await js(() => document.querySelector('.code-search-line').textContent), /theme\[1\]/)
  await click('.code-search-commit')
  await closed()
  await ready('.history-file-actions button[aria-label$="logo.png"]:not(:disabled)')
  await measure('history')
  await click('.history-file-actions button[aria-label$="logo.png"]')
  const range = '.image-comparison input[type=range]'
  await ready(range)
  await input(range, '35')
  await wait(() => js(() => document.querySelector('.image-stage').style.getPropertyValue('--split') === '35%'), 'image split')
  await js(s => document.querySelector(s).dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true, shiftKey: true })), range)
  await wait(() => js(s => document.querySelector(s).value === '45', range), 'keyboard adjustment')
  await measure('images')
  await click('.image-modes button:last-child')
  await ready('.image-comparison canvas:not([hidden])')
  assert.match(await js(() => document.querySelector('.image-caption').textContent), /[1-9]/)
  await measure('highlight')
  await click('.image-comparison .workspace-dialog-heading button:last-child')
  await closed()
  await click('.history-file-actions button[aria-label$="theme[1].ts"]')
  await ready('.restore-block + .restore-block')
  await click('.restore-block:last-child input')
  await measure('restore')
  await click('.history-restore .primary-button')
  await ready('.history-restore .workspace-dialog-actions [role=status]')
  assert.equal(await js(() => document.querySelector('.history-restore .primary-button').textContent),
    english ? 'Confirm restore' : '确认恢复')
  await click('.history-restore .primary-button')
  await closed()
  await ready('#commit-message')
  await wait(() => js(() => document.querySelector('.diff-view')?.textContent.includes('violet')), 'working diff after restore')
}
