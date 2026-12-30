/* global document, window, HTMLTextAreaElement, HTMLInputElement, innerWidth, innerHeight, getComputedStyle, KeyboardEvent */
// The functions passed to js() run inside the real renderer.
// Exercise the real window, preload, repository guard and on-disk session store.
// The parent owns and removes this profile only after both processes have exited.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const directory = process.env.GITGLASS_WORKSPACE_SANDBOX
const stage = process.env.GITGLASS_WORKSPACE_STAGE
const screenshots = process.env.GITGLASS_WORKSPACE_SHOTS
const profile = path.join(directory, 'profile')
app.setPath('userData', profile)
app.disableHardwareAcceleration()
delete process.env.GITGLASS_REPOSITORY
delete process.env.VITE_DEV_SERVER_URL
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function wait(check, description, accept = Boolean) {
  const timeout = Date.now() + 16000
  let result
  while (Date.now() < timeout) {
    result = await check()
    if (accept(result)) return result
    await pause(40)
  }
  throw new Error('Timeout waiting for ' + description + ', last value: ' + String(result).slice(0, 120))
}

app.on('browser-window-created', (_event, win) => {
  win.webContents.setBackgroundThrottling(false)
  win.hide()
})
if (stage.startsWith('github-')) globalThis.fetch = require('./github-flow.cjs').githubFixture
require('../../electron/main.cjs')

async function exercise() {
  const win = await wait(() => {
    const candidate = BrowserWindow.getAllWindows()[0]
    return candidate?.webContents.getURL().startsWith('file:') && !candidate.webContents.isLoading() && candidate
  }, 'window')
  const js = (script, ...args) => win.webContents.executeJavaScript('(' + script.toString() + ')(...' + JSON.stringify(args) + ')')
  const ready = (selector) => wait(() => js(s => Boolean(document.querySelector(s)), selector), selector)
  const click = async selector => {
    await ready(selector + ':not(:disabled)')
    await js(s => document.querySelector(s).click(), selector)
  }
  const fill = async (selector, text) => {
    await ready(selector + ':not(:disabled)')
    await js((key, value) => {
      const field = document.querySelector(key)
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }, selector, text)
  }
  const edit = value => js(text => {
    const node = document.querySelector('#commit-message')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(node, text)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  }, value)
  const view = () => js(() => window.gitglass.getWorkspace())
  const shot = async label => {
    if (!screenshots) return
    await js(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve(true)))))
    const image = await win.webContents.capturePage(undefined, { stayHidden: true })
    fs.writeFileSync(path.join(screenshots, stage + '-' + label + '.png'), image.toPNG())
  }
  const key = (name, ctrlKey = false) => js((key, ctrlKey) => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }))
  }, name, ctrlKey)
  const press = (keyCode, modifiers = []) => {
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers })
  }
  const verifyTopbar = async () => {
    const bounds = await js(() =>
      [...document.querySelectorAll('.topbar-left,.view-switch,.top-actions')].map(el => {
        const { left, right } = el.getBoundingClientRect()
        return { left, right }
      }))
    assert.equal(bounds.length, 3, JSON.stringify(bounds))
    assert.ok(bounds.every((box, index) => !index || bounds[index - 1].right <= box.left + 1), JSON.stringify(bounds))
  }
  const layout = async () => {
    await verifyTopbar()
    const metrics = await js(() => {
      const shell = document.querySelector('.app-shell')
      const active = document.querySelector('.repository-tabs [aria-selected=true]')
      const main = document.querySelector('#workspace-main')
      const root = document.documentElement
      return {
        overflow: root.scrollWidth - innerWidth,
        tabs: document.querySelectorAll('.repository-tabs [role=tab]').length,
        selected: active?.innerText,
        direction: getComputedStyle(shell).gridTemplateRows,
        inside: main.getBoundingClientRect().bottom <= innerHeight,
      }
    })
    assert.equal(metrics.overflow, 0, JSON.stringify(metrics))
    assert.equal(metrics.tabs, 2, JSON.stringify(metrics))
    assert.equal(metrics.inside, true, JSON.stringify(metrics))
    assert.match(metrics.selected, /billing\/api/)
  }
  const A = path.join(directory, 'customer', 'api')
  const B = path.join(directory, 'billing', 'api')
  const firstMessage = '修正登录状态\n保留校验'
  const otherMessage = 'fix: align monthly report'
  if (stage.startsWith('diagnostics-')) {
    await require('./diagnostics-flow.cjs')({ stage, fill, directory, win, wait, js, ready, click, shot })
  } else if (stage.startsWith('navigation-')) {
    await require('./navigation-flow.cjs')({ stage, fill, key, press, verifyTopbar, win, wait, js, ready, click, edit, shot })
  } else if (stage === 'catalog') {
    await ready('#commit-message')
    await edit(firstMessage)
    await click('.settings-trigger')
    const english = 'input[name=settings-language][value="en-US"]'
    await ready(english + ':not(:disabled)')
    assert.equal(await js(() => window.performance.getEntriesByType('resource')
      .some(entry => /\/english-messages-/.test(entry.name))), false)
    let attempts = 0
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      if (/\/english-messages-[^/]+\.js/.test(details.url)) {
        attempts++
        callback({ cancel: attempts === 1 })
      } else callback({})
    })
    const saved = () => JSON.parse(fs.readFileSync(path.join(profile, 'preferences.json'), 'utf8')).language.locale
    await click(english)
    await wait(() => js(() => document.querySelector('.settings-error')?.innerText.includes('load English')), 'English failure')
    assert.equal(saved(), 'zh-CN')
    assert.equal(await js(() => document.documentElement.lang), 'zh-CN')
    await click(english)
    await wait(() => js(() => document.documentElement.lang === 'en-US' &&
      document.querySelector('.settings-heading')?.textContent.includes('Settings')), 'English retry')
    await wait(() => saved() === 'en-US', 'English preference')
    assert.ok(attempts >= 2)
    await click('.settings-heading button')
    assert.equal(await js(() => document.querySelector('#commit-message').value), firstMessage)
  } else if (stage === 'chunks') {
    await wait(() => js(() => document.documentElement.lang === 'en-US'), 'English ready')
    await ready('#commit-message')
    await edit(firstMessage)
    assert.equal(await js(() => window.performance.getEntriesByType('resource')
      .some(entry => /\/(settings|clone-repository|worktree)-dialog-/.test(entry.name))), false)
    let attempts = 0
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      if (/\/settings-dialog-[^/]+\.js/.test(details.url)) {
        attempts++
        callback({ cancel: attempts === 1 })
      } else callback({})
    })
    await js(() => document.querySelector('.settings-trigger').focus())
    await click('.settings-trigger')
    await ready('.workspace-dialog [role=alert]')
    assert.equal(await js(() => document.activeElement.textContent), 'Retry')
    await shot('failure')
    await click('.workspace-dialog [data-initial-focus]')
    await wait(() => js(() => document.querySelector('.settings-dialog')?.contains(document.activeElement)), 'retry focus')
    assert.ok(attempts >= 2)
    await click('.settings-heading button')
    await wait(() => js(() => document.activeElement.matches('.settings-trigger')), 'restore opener')
    assert.equal(await js(() => document.querySelector('#commit-message').value), firstMessage)
  } else if (stage.startsWith('update-')) {
    await ready('#commit-message')
    const pending = 'update draft for customer'
    const stored = () => JSON.parse(fs.readFileSync(path.join(profile, 'updates.json'), 'utf8')).resume
    if (stage === 'update-prepare') {
      const { safeStorage } = require('electron')
      const { WorkspaceSession } = require('../../electron/workspace-session.cjs')
      const { DraftProtection } = require('../../electron/draft-protection.cjs')
      const { UpdateRecovery } = require('../../electron/update-recovery.cjs')
      const { UpdateStore } = require('../../electron/update-store.cjs')
      const { readWorktreeIdentity } = require('../../electron/repository-context.cjs')
      const { keyOf } = require('../../electron/worktree-inventory.cjs')
      assert.equal((await view()).activePath, A)
      await edit(pending)
      await wait(async () => (await view()).tabs[0].commitMessage === pending, 'current draft')
      // The development window cannot install an update. Use the real
      // Windows provider and updater handoff on this isolated profile.
      const protection = new DraftProtection(safeStorage)
      const owner = await WorkspaceSession.open(path.join(profile, 'workspace-session.json'), undefined, protection)
      owner.activate(A)
      owner.identities.set(keyOf(A), readWorktreeIdentity(A))
      const store = new UpdateStore(path.join(profile, 'updates.json'))
      const recovery = new UpdateRecovery(store, owner, protection)
      await recovery.prepare(A, { commitMessage: (await view()).tabs[0].commitMessage, historyMode: false })
      assert.ok(stored().identity && stored().draft)
      assert.equal(JSON.stringify(stored()).includes(pending), false)
    } else if (stage === 'update-damaged') {
      const original = stored()
      const workspace = await view()
      assert.equal(workspace.activePath, B)
      assert.ok(workspace.updateProblem?.canClear)
      assert.equal(workspace.tabs.some(tab => tab.commitMessage), false)
      await edit('keep this edit')
      await click('.update-trigger')
      await ready('.update-recovery button')
      await wait(() => js(() => document.querySelector('.update-recovery').textContent.includes('pre-update draft')), 'translated warning')
      await click('.update-recovery button')
      await ready('.update-recovery button + button')
      await shot('clear')
      await click('.update-recovery button:first-of-type')
      assert.deepEqual(stored(), original)
      await click('.update-recovery button')
      await click('.update-recovery button + button')
      await wait(() => !stored(), 'confirmed recovery cleanup')
      await wait(async () => !(await view()).updateProblem, 'recovery problem cleared')
      assert.equal(await js(() => document.querySelector('#commit-message').value), 'keep this edit')
    } else if (stage === 'update-offline' || stage === 'update-replaced') {
      const workspace = await view()
      assert.equal(workspace.activePath, B)
      assert.equal(workspace.tabs.find(tab => tab.path === A).commitMessage, pending)
      assert.equal(await js(() => document.querySelector('#commit-message').value), '')
      const ack = await js(async generation => window.gitglass.forRepository(generation).consumeUpdateResume(), workspace.generation)
      assert.equal(ack.ok, false)
      assert.equal(stored().repoPath, A)
      await click('.repository-tabs [aria-selected=false]')
      await ready('#recovery-draft')
      assert.equal(await js(() => document.querySelector('#recovery-draft').value), pending)
      assert.equal(await js(() => document.querySelector('#recovery-draft').readOnly), true)
      await click('.tab-recovery .secondary-button')
      await ready('.repository-tabs [aria-selected=false]:not(:disabled)')
      assert.equal((await view()).activePath, B)
      assert.ok(stored().draft)
      assert.equal(stored().commitMessage, undefined)
      assert.equal(JSON.stringify(stored()).includes(pending), false)
    } else {
      await wait(() => js(text => document.querySelector('#commit-message')?.value === text, pending), 'update draft')
      assert.equal((await view()).activePath, A)
      await wait(() => !stored(), 'update consumed')
    }
    assert.equal(fs.existsSync(path.join(profile, 'workspace-session.json')), false)
  } else if (stage === 'reconnect') {
    const parked = path.join(directory, 'parked')
    const replacement = path.join(directory, 'replacement', 'api')
    const move = (from, to) => wait(() => {
      assert.ok([A, parked, replacement].includes(from) && [A, parked, replacement].includes(to))
      assert.equal(fs.existsSync(to), false)
      try { fs.renameSync(from, to); return true }
      catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
        return false
      }
    }, 'fixture handles released')
    const hasDraft = task => js(value => document.querySelector('#commit-message')?.value === value, task)
    win.setContentSize(1024, 680)
    await wait(() => hasDraft('task 0'), 'original draft')
    await click('.repository-tabs [aria-selected=false]')
    await wait(() => hasDraft('task 1'), 'other draft')
    const initial = await view()
    assert.equal(initial.activePath, B)
    await move(A, parked)
    await click('.repository-tabs [aria-selected=false]')
    await ready('#recovery-draft')
    await click('.tab-recovery .recovery-draft-label button')
    const copy = await js(() => {
      const draft = document.activeElement
      const dialog = draft.closest('dialog')
      return [draft.readOnly, draft.value.slice(draft.selectionStart, draft.selectionEnd),
        dialog.scrollWidth <= dialog.clientWidth + 1, dialog.getBoundingClientRect().bottom <= innerHeight]
    })
    assert.deepEqual(copy, [true, 'task 0', true, true])
    await shot('offline')
    await move(replacement, A)
    await click('.tab-recovery .primary-button')
    await wait(() => js(() => document.querySelector('.tab-recovery [role=alert]')?.textContent.includes('original worktree')), 'replacement blocked')
    assert.equal((await view()).generation, initial.generation)
    assert.equal((await view()).activePath, B)
    assert.equal(await hasDraft('task 1'), true)
    await shot('replacement')
    await move(A, replacement)
    await move(parked, A)
    await click('.tab-recovery .primary-button')
    await wait(() => hasDraft('task 0'), 'recovered original draft')
    assert.equal((await view()).activePath, A)
    assert.equal((await view()).generation, initial.generation + 1)
    assert.equal(await js(() => document.querySelector('dialog[open]') === null), true)
  } else if (stage === 'many-tabs') {
    const { tabs } = await view()
    const verifyTab = async (index, width) => {
      win.setContentSize(width, 680)
      await wait(() => js((text, target) => {
        const strip = document.querySelector('.repository-tabs')
        const item = strip?.querySelector('[aria-selected=true]:not(:disabled)')?.parentElement
        if (Math.abs(innerWidth - target) > 1 || !item?.querySelector('.repository-tab-count')) return false
        const bounds = item.getBoundingClientRect()
        const visible = strip.getBoundingClientRect()
        return bounds.left >= visible.left - 1 && bounds.right <= visible.right + 1 &&
          document.querySelector('#commit-message')?.value === text
      }, tabs[index].commitMessage, width), 'fully visible tab ' + index + ' at ' + width)
      assert.equal((await view()).activePath, tabs[index].path)
    }
    await verifyTab(tabs.length - 1, 1440)
    const descriptions = await js(() => [...document.querySelectorAll('.repository-tabs [role=tab]')].map(tab => ({
      label: tab.getAttribute('aria-label'), path: tab.title.split('\n')[0],
      draft: Boolean(tab.querySelector('.repository-tab-draft')),
    })))
    assert.deepEqual(descriptions, tabs.map(({ path: root }, i) => ({
      label: 'area ' + i + ' 仓库 [dev]/api', path: root, draft: true,
    })))
    await verifyTab(tabs.length - 1, 1024)
    await shot('end')
    assert.equal(await js(() => document.querySelectorAll('.file-row').length), 100)
    await click('.file-paging .file-pages button:last-child')
    await click('.file-paging .file-pages button:last-child')
    await click('.file-row .file-select[title="row-199.txt"]')
    await wait(() => js(() => document.querySelector('.file-row.selected .file-select')?.title === 'row-199.txt'), 'last file')
    await js(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true })))
    await verifyTab(0, 1024)
    await js(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, shiftKey: true })))
    await verifyTab(tabs.length - 1, 1024)
    await wait(() => js(() => document.querySelector('.file-row.selected .file-select')?.title === 'row-199.txt'), 'restored file')
    assert.equal(await js(() => document.querySelectorAll('.file-row').length), 1)
    assert.equal(await js(() => ['.file-query', '.batch-tools-row', '.file-pages', '.status-panel'].every(selector => {
      const el = document.querySelector(selector)
      return el.scrollWidth <= el.clientWidth + 1
    })), true)
    await shot('last-page')
  } else if (stage.startsWith('github-')) {
    await require('./github-flow.cjs').githubFlow({ stage, win, js, ready, click, shot })
  } else if (stage.startsWith('history-tools-')) {
    await require('./history-tools-flow.cjs')({ stage, fill, win, wait, js, ready, click, shot })
  } else if (stage.startsWith('review-')) {
    await require('./review-flow.cjs')({ stage, directory, win, wait, js, ready, click, view, shot })
  } else if (stage.startsWith('checkpoint-')) {
    await require('./checkpoint-flow.cjs')({ stage, directory, win, wait, js, ready, click, edit, view, shot })
  } else if (stage.startsWith('worktree-')) {
    await require('./worktree-flow.cjs')({ stage, key, fill, directory, win, wait, js, ready, click, edit, view, shot })
  } else if (stage.startsWith('privacy-')) {
    const previous = 'app quit\n退出前编辑'
    const newest = 'immediate exit\n中文末次编辑'
    const file = path.join(profile, 'workspace-session.json')
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'))
    win.setContentSize(1024, 680)
    if (stage === 'privacy-now') {
      await ready('#commit-message')
      assert.equal((await view()).mode, 'protected')
      await edit(previous)
      // Deliberately no wait for IPC, a timer or a view read before app.quit().
    } else if (stage === 'privacy-renderer-close') {
      await ready('#commit-message')
      assert.equal(await js(() => document.querySelector('#commit-message').value), previous)
      await edit(newest)
      // Renderer-initiated close can destroy the window without emitting
      // BrowserWindow's cancellable close event on Windows.
      console.log('[WORKSPACE-WINDOW] ' + stage)
      await js(() => window.close())
      return
    } else if (stage === 'privacy-replaced') {
      await ready('#commit-message')
      const snapshot = await view()
      assert.equal(snapshot.activePath, B)
      assert.equal(snapshot.tabs[0].commitMessage, newest)
      assert.equal(await js(() => document.querySelector('#commit-message').value), 'B draft')
      await click('.repository-tabs [aria-selected=false]')
      await ready('#recovery-draft')
      assert.equal(await js(() => document.querySelector('#recovery-draft').value), newest)
      assert.equal((await view()).activePath, B)
      await click('.tab-recovery .secondary-button')
    } else if (stage === 'privacy-tabs') {
      await ready('#commit-message')
      assert.equal((await view()).activePath, B)
      await click('.repository-tabs [aria-selected=false]')
      await wait(() => js(text => document.querySelector('#commit-message')?.value === text, newest), 'immediate exit draft')
      await click('.settings-trigger')
      await click('.restore-drafts input')
      await wait(async () => (await view()).mode === 'tabs', 'tabs only')
      await js(() => document.querySelector('.restore-drafts input').scrollIntoView({ block: 'center' }))
      assert.equal((await view()).tabs[0].commitMessage, newest)
      assert.equal(saved().drafts, undefined)
      assert.equal(await js(() => document.querySelector('.restore-drafts input').checked), false)
      await shot('tabs-only')
      await click('.settings-heading button')
      await click('.view-tab:last-child')
      await wait(async () => (await view()).tabs[0].historyMode, 'save history mode')
    } else if (stage === 'privacy-restore') {
      await ready('.view-tab:last-child[aria-pressed=true]')
      const snapshot = await view()
      assert.equal(snapshot.mode, 'tabs')
      assert.equal(snapshot.activePath, A)
      assert.deepEqual(snapshot.tabs.map(tab => tab.commitMessage), ['', ''])
      assert.deepEqual(snapshot.tabs.map(tab => tab.path), [A, B])
      await click('.view-tab:first-child')
      await ready('#commit-message')
      assert.equal(await js(() => document.querySelector('#commit-message').value), '')
    } else if (stage === 'privacy-damaged') {
      const original = fs.readFileSync(file, 'utf8')
      await ready('#commit-message')
      assert.equal((await view()).unreadable, true)
      await edit(firstMessage)
      await click('.settings-trigger')
      await ready('.restore-session input:disabled')
      await js(() => document.querySelector('.restore-session input').scrollIntoView({ block: 'center' }))
      await shot('retained')
      await click('.restore-session-field .settings-group-actions button')
      assert.equal(fs.readFileSync(file, 'utf8'), original)
      await click('.restore-session-field .settings-group-actions button:last-child')
      await wait(async () => !(await view()).unreadable, 'confirmed clear')
      assert.equal(fs.existsSync(file), false)
      assert.equal(await js(() => document.querySelector('#commit-message').value), firstMessage)
    }
  } else if (stage === 'save') {
    await ready('#commit-message')
    assert.equal((await view()).activePath, A)
    await edit(firstMessage)
    await wait(async () => (await view()).tabs[0].commitMessage === firstMessage, 'first draft')
    assert.equal(fs.existsSync(path.join(profile, 'workspace-session.json')), false)
    await click('.settings-trigger')
    await click('.restore-session input')
    await wait(async () => (await view()).mode === 'tabs', 'enable tab restore only')
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'workspace-session.json'), 'utf8')).drafts, undefined)
    await click('.restore-drafts input')
    await wait(async () => (await view()).mode === 'protected', 'enable protected drafts')
    await js(() => document.querySelector('.restore-session input').scrollIntoView({ block: 'center' }))
    await shot('settings')
    await click('.settings-heading button')
    await click('.recent-repositories-trigger')
    await click('.recent-repository:not(.current)')
    await ready('.repository-tabs [aria-selected=true]')
    await ready('#commit-message')
    assert.equal((await view()).activePath, B)
    assert.equal(await js(() => document.querySelector('#commit-message').value), '')
    await edit(otherMessage)
    await wait(async () => (await view()).tabs[1].commitMessage === otherMessage, 'second draft')
    for (const [width, height] of [[1440, 900], [1024, 680]]) {
      win.setContentSize(width, height)
      await wait(() => js(target => Math.abs(innerWidth - target) <= 1, width), 'window bounds')
      await layout()
      await shot('workspace-' + width)
    }
    await click('.repository-switcher')
    await ready('.picker-select')
    await shot('picker')
    await click('.workspace-dialog-heading button')
    await click('.view-tab:last-child')
    await wait(async () => (await view()).tabs[1].historyMode, 'history mode')
  } else {
    const restored = await view()
    assert.equal(restored.activePath, B)
    assert.deepEqual(restored.tabs.map(tab => tab.commitMessage), [firstMessage, otherMessage])
    await ready('.view-tab:last-child[aria-pressed=true]')
    await shot('history')
    await click('.view-tab:first-child')
    await wait(() => js(text => document.querySelector('#commit-message')?.value === text, otherMessage), 'restored active message')
    await layout()
    await shot('restored')
    await js(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true })))
    await wait(() => js(text => document.querySelector('#commit-message')?.value === text, firstMessage), 'returned draft')
    assert.equal((await view()).activePath, A)
    await click('.settings-trigger')
    await click('.restore-session input')
    await wait(async () => !(await view()).enabled, 'disable session restore')
    assert.equal(fs.existsSync(path.join(profile, 'workspace-session.json')), false)
    assert.equal(await js(() => document.querySelector('#commit-message').value), firstMessage)
  }
  console.log('[WORKSPACE-WINDOW] ' + stage)
  if (stage === 'privacy-tabs') win.close()
  else app.quit()
}

app.whenReady().then(exercise).catch(async error => {
  const win = BrowserWindow.getAllWindows()[0]
  if (win && screenshots) {
    const image = await win.webContents.capturePage(undefined, { stayHidden: true })
    fs.writeFileSync(path.join(screenshots, stage + '-error.png'), image.toPNG())
  }
  console.error(error.stack)
  app.exit(1)
})
