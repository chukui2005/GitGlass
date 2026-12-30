/* global document, innerWidth, innerHeight */
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

module.exports = async function checkpointFlow({ stage, directory, win, wait, js, ready, click, edit, view, shot }) {
  const small = stage.endsWith('en-US')
  win.setContentSize(small ? 1024 : 1366, small ? 680 : 800)
  const main = path.join(directory, 'app')
  const draft = 'feat: search shortcuts'
  const layout = async label => {
    assert.ok(await js(() => {
      const dialog = document.querySelector('dialog[open]')
      const rect = dialog.getBoundingClientRect()
      return rect.top >= -1 && rect.left >= -1 && rect.bottom <= innerHeight + 1 && rect.right <= innerWidth + 1 &&
        [dialog, ...dialog.querySelectorAll('fieldset,.checkpoint-panes,.checkpoint-row,.workspace-dialog-actions')]
          .every(x => x.scrollWidth <= x.clientWidth + 1)
    }), label)
    await shot(label)
  }
  await ready('#commit-message')
  await edit(draft)
  await click('.checkpoint-launch')
  await ready('#checkpoint-title')
  await layout('start')
  await click('.checkpoint form button[type=submit]')
  await ready('.checkpoint .workspace-dialog-actions .text-action')
  await click('.checkpoint .workspace-dialog-actions .secondary-action')
  await ready('.checkpoint-launch[data-active]')
  await click('.recent-repositories-trigger')
  await click('.recent-repository:not(.current)')
  await ready('.repository-tabs [aria-selected=false]')
  await ready('.checkpoint-launch:not([data-active])')
  assert.equal((await view()).activePath, path.join(directory, 'other'))
  await click('.repository-tabs [aria-selected=false]')
  await ready('.checkpoint-launch[data-active]')
  assert.equal((await view()).activePath, main)

  fs.mkdirSync(path.join(main, 'src'))
  fs.mkdirSync(path.join(main, 'tests'))
  fs.writeFileSync(path.join(main, 'app.txt'), 'prior work\nextra\n')
  fs.writeFileSync(path.join(main, 'notes.md'), 'Review the focus order.\n')
  fs.writeFileSync(path.join(main, 'src/search.js'), 'export function focusSearch(input) {\n  input.focus()\n  input.select()\n}\n')
  fs.writeFileSync(path.join(main, 'tests/search.test.js'), 'it("selects the current search", () => {})\n')

  await click('.checkpoint-launch')
  await ready('.checkpoint-row')
  await js(() => [...document.querySelectorAll('.checkpoint-row button')]
    .find(node => node.innerText.includes('src/search.js')).click())
  await wait(() => js(() => document.querySelector('.checkpoint-detail pre')?.textContent.indexOf('focusSearch')),
    'file review (match offset)', offset => offset >= 0)
  await js(() => [...document.querySelectorAll('.checkpoint-group-name')]
    .find(node => node.innerText.includes('search')).querySelector('input').click())
  await ready('.checkpoint .primary-button:not(:disabled)')
  await layout('review')
  await click('.checkpoint .primary-button')
  await ready('.checkpoint-intro pre')
  assert.equal(await js(() => document.querySelector('.checkpoint-intro pre').textContent),
    'git add -- src/search.js tests/search.test.js')
  await layout('preview')
  await click('.checkpoint .primary-button')
  await ready('.commit-submit:not(:disabled)')
  await wait(() => js(() => document.activeElement.id), 'commit focus', id => id === 'commit-message')
  assert.equal(await js(() => document.querySelector('#commit-message').value), draft)
  await shot('staged')
  await click('.commit-submit')
  await wait(() => js(() => document.querySelector('#commit-message')?.value.length), 'commit finished (draft length)', n => n === 0)
  await click('.checkpoint-launch')
  await ready('.checkpoint-change')
  assert.deepEqual(await js(() => [...document.querySelectorAll('.checkpoint-row bdi')].map(el => el.textContent).sort()),
    ['app.txt', 'notes.md'])
  await layout('next')
  await click('.checkpoint .workspace-dialog-actions .text-action')
  await ready('.checkpoint-intro h3')
  await click('.checkpoint .workspace-dialog-actions button:last-child')
  await ready('.checkpoint-launch:not([data-active])')
}
