/* global document, window, innerWidth, innerHeight, HTMLTextAreaElement, KeyboardEvent */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

module.exports = async function reviewFlow({ stage, directory, win, wait, js, ready, click, view, shot }) {
  const english = stage.endsWith('en-US')
  const file = path.join(directory, 'app', 'src', 'theme[1].ts')
  const original = fs.readFileSync(file, 'utf8')
  const bridge = name => js(async name => {
    const api = window.gitglass
    return api.forRepository((await api.getWorkspace()).generation)[name]()
  }, name)
  const measure = async (selector, label) => {
    const layout = await js(selector => {
      const modal = document.querySelector(selector)
      const bounds = modal.getBoundingClientRect()
      return {
        inside: bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth + 1 && bounds.bottom <= innerHeight + 1,
        overflow: [modal, ...modal.querySelectorAll('header,footer,.workspace-dialog-actions,.merge-navigation')]
          .some(node => node.scrollWidth - node.clientWidth > 1),
        untranslated: /[\u3400-\u9fff]/.test(modal.textContent),
        focused: modal.contains(document.activeElement),
      }
    }, selector)
    await shot(label)
    assert.deepEqual(layout, { inside: true, overflow: false, untranslated: !english, focused: true })
  }
  const press = key => js(key => document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })), key)
  const target = '.conflict-edit'
  const closed = () => wait(() => js(() => !document.querySelector('.workspace-dialog')), 'editor closed')
  const open = async () => {
    await ready(target + ':not(:disabled)')
    await js(s => document.querySelector(s).focus(), target)
    await click(target)
    await wait(() => js(() => document.activeElement?.matches('.merge-navigation select')), 'initial editor focus')
  }
  assert.equal((await view()).activePath, path.dirname(path.dirname(file)))
  win.setContentSize(english ? 1024 : 1440, english ? 680 : 900)
  await click('.view-tab:last-child')
  const compare = '.history-branch-heading button'
  await ready(compare + ':not(:disabled)')
  await click(compare)
  await ready('.branch-comparison .diff-content')
  await measure('.branch-comparison', 'branches')
  const direction = () => js(() => Array.from(document.querySelectorAll('.branch-endpoint select'), node => node.value))
  assert.deepEqual(await direction(), ['refs/heads/main', 'refs/heads/topic'])
  const branchPatch = () => js(() => document.querySelector('.branch-patch .diff-content')?.textContent || '')
  await wait(async () => /violet[\s\S]+teal/.test(await branchPatch()), 'forward patch')
  await click('.branch-endpoints button')
  await wait(async () => /teal[\s\S]+violet/.test(await branchPatch()), 'reverse patch')
  assert.deepEqual(await direction(), ['refs/heads/topic', 'refs/heads/main'])
  await press('Escape')
  await closed()
  await wait(() => js(s => document.activeElement?.matches(s), compare), 'history focus')
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  await click('.view-tab:first-child')
  win.setContentSize(1024, 680)
  await wait(() => js(() => Math.abs(innerWidth - 1024) <= 1), 'compact window')
  await open()
  await press('Escape')
  await closed()
  await wait(() => js(s => document.activeElement?.matches(s), target), 'focus returned after closing')
  assert.equal(await js(() => document.querySelectorAll('.status-panel .file-row').length), 0)
  assert.equal(await js(() => document.querySelector('.commit-submit').disabled), true)
  await open()
  await click('.merge-version:first-child button')
  await click('.merge-navigation .text-action')
  await click('.merge-version:last-child button')
  const text = '  fontSize: 17,'
  await js(value => {
    const field = document.querySelector('.merge-result textarea')
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }, text)
  await measure('.conflict-editor', 'editing')
  const confirm = '.conflict-editor .primary-action'
  await click(confirm)
  await ready('.merge-preview')
  await measure('.conflict-editor', 'preview')
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.ok(await js(value => document.querySelector('.merge-preview').textContent.includes(value), text))
  await press('Escape')
  await wait(() => js(value => document.querySelector('.merge-result textarea')?.value === value, text), 'reopen draft')
  await click(confirm)
  await ready('.merge-preview')
  await click(confirm)
  await closed()
  await ready('.conflict-resolve:not(:disabled)')
  assert.equal((await bridge('getConflicts')).unmergedCount, 1)
  assert.ok(fs.readFileSync(file, 'utf8').includes(text))
  await click('.view-tab:last-child')
  await click('.ledger-glance')
  await ready('.ledger-guidance button')
  assert.equal(await js(() => document.querySelectorAll('.ledger-entry .command-copy button').length), 1)
  assert.equal(await js(value => document.querySelector('.command-ledger').textContent.includes(value), text), false)
  await shot('ledger-write')
  await click('.ledger-guidance button')
  await wait(() => js(() => document.activeElement?.matches('.conflict-select')), 'review current conflicts from ledger')
  assert.equal((await bridge('getConflicts')).unmergedCount, 1)
  await click('.conflict-resolve')
  await wait(() => js(() => !document.querySelector('.conflict-row')), 'explicit stage')
  assert.equal((await bridge('getConflicts')).unmergedCount, 0)
  const ledger = await bridge('getLedger')
  assert.equal(ledger.filter(record => record.intent === 'Write conflict result' && record.ok).length, 1)
  assert.equal(JSON.stringify(ledger).includes(text), false)
  await shot('staged')
  const recoveryButton = action => '.operation-recovery [data-action="' + action + '"]:not(:disabled)'
  await ready(recoveryButton('continue'))
  await click('.ledger-glance')
  await click('.ledger-guidance button')
  await wait(() => js(s => document.activeElement?.matches(s), recoveryButton('continue')), 'review current operation from ledger')
  await click(recoveryButton('skip'))
  await ready('.recovery-command')
  await measure('.recovery-dialog', 'skip')
  await press('Escape')
  await closed()
  await wait(() => js(selector => document.activeElement?.matches(selector), recoveryButton('skip')), 'skip cancelled')
  const action = english ? 'abort' : 'continue'
  const kind = english ? 'rebase' : 'cherry-pick'
  await click(recoveryButton(action))
  await ready('.recovery-command')
  await measure('.recovery-dialog', action)
  assert.equal(await js(() => document.querySelector('.recovery-command code').textContent), 'git ' + kind + ' --' + action)
  await click('.recovery-dialog .primary-button')
  await closed()
  await wait(() => js(() => !document.querySelector('.operation-recovery')), 'operation complete')
  assert.equal((await bridge('getConflicts')).operation, null)
  const after = await bridge('getLedger')
  const actions = after.filter(row => row.source === 'user' && row.argv?.[1] === kind)
  assert.deepEqual(actions.map(row => [row.exitCode, row.argv[2]]), [[0, '--' + action]])
  assert.equal(JSON.stringify(after).includes(text), false)
  await shot('complete')
  await click('.ledger-glance')
  await ready('.ledger-guidance button')
  assert.equal(await js(() => document.querySelector('.ledger-guidance button').textContent),
    english ? 'Refresh workspace status' : '刷新工作区状态')
  await shot('ledger-complete')
  await click('.ledger-guidance button')
  await ready('.ledger-guidance button:not(:disabled)')
  const recordCount = (await bridge('getLedger')).filter(row => row.source === 'user' && row.argv?.[1] === kind).length
  assert.equal(recordCount, 1)
}
