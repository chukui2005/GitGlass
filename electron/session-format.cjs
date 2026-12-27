const fs = require('node:fs')
const path = require('node:path')
const { MAX_REPOSITORY_PATH } = require('./repository-opener.cjs')
const { keyOf } = require('./worktree-inventory.cjs')

const MAX_SESSION_BYTES = 2 * 1024 * 1024
const MAX_SAVED_TABS = 64
const MAX_DRAFT = 65536
const PURPOSE = 'gitglass.workspace.drafts'
class SizeError extends Error {}

function validRoot(root) {
  return typeof root === 'string' && root.length <= MAX_REPOSITORY_PATH &&
    !root.includes('\0') && path.isAbsolute(root) && path.resolve(root) === root
}
function validIdentity(value) {
  return typeof value === 'string' && value.length <= 192 &&
    /^\d+\/[1-9]\d*\/-?\d+:\d+\/[1-9]\d*\/-?\d+$/.test(value)
}
function validMessage(message) {
  return typeof message === 'string' && message.length <= MAX_DRAFT
}

function check(condition) {
  if (!condition) throw new Error('Invalid workspace session')
}

async function readSession(file, protection) {
  let stat
  try { stat = fs.lstatSync(file) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  check(stat.isFile() && stat.size <= MAX_SESSION_BYTES)
  const raw = fs.readFileSync(file, 'utf8')
  check(Buffer.byteLength(raw) <= MAX_SESSION_BYTES)
  const value = JSON.parse(raw)
  const legacy = value?.version === 1
  check(legacy || value?.version === 2)
  const mode = legacy ? 'protected' : value.mode
  check(mode === 'tabs' || mode === 'protected')
  check(Array.isArray(value.tabs) && value.tabs.length <= MAX_SAVED_TABS)
  const tabs = new Map()
  const identities = new Map()
  const seen = new Set()
  for (const tab of value.tabs) {
    check(validRoot(tab?.path) && typeof tab.historyMode === 'boolean')
    const key = keyOf(tab.path)
    check(!seen.has(key))
    seen.add(key)
    if (legacy) check(validMessage(tab.commitMessage))
    else {
      check(!Object.hasOwn(tab, 'commitMessage'))
      if (Object.hasOwn(tab, 'identity')) {
        check(validIdentity(tab.identity))
        identities.set(key, tab.identity)
      }
    }
    tabs.set(tab.path, { historyMode: tab.historyMode, commitMessage: legacy ? tab.commitMessage : '' })
  }
  check(value.activePath === null || tabs.has(value.activePath))
  if (!legacy && mode === 'protected') {
    const drafts = await protection.open(PURPOSE, value.drafts)
    check(Array.isArray(drafts) && drafts.length <= tabs.size)
    for (const entry of drafts) {
      const tab = tabs.get(entry?.path)
      check(tab && !tab.commitMessage && validMessage(entry.message) && entry.message)
      // The encrypted record owns the path as well as the draft. Reordering
      // metadata never transfers a draft to a different working tree.
      check((identities.get(keyOf(entry.path)) ?? null) === entry.identity)
      tab.commitMessage = entry.message
    }
  } else if (!legacy) check(!Object.hasOwn(value, 'drafts'))
  return { tabs, identities, activePath: value.activePath, mode, legacy }
}

async function serializeSession(session, mode, protection) {
  if (session.tabs.size > MAX_SAVED_TABS) throw new SizeError()
  const tabs = []
  const drafts = []
  for (const [root, view] of session.tabs) {
    const identity = session.identities.get(keyOf(root))
    check(validRoot(root) && (!identity || validIdentity(identity)))
    tabs.push({ path: root, historyMode: view.historyMode, ...(identity && { identity }) })
    if (mode === 'protected' && view.commitMessage) {
      if (!validMessage(view.commitMessage)) throw new SizeError()
      drafts.push({ path: root, identity: identity ?? null, message: view.commitMessage })
    }
  }
  const data = { version: 2, mode, activePath: session.activePath, tabs }
  check(mode === 'protected' || mode === 'tabs')
  if (mode === 'protected') {
    if (Buffer.byteLength(JSON.stringify(drafts)) > MAX_SESSION_BYTES) throw new SizeError()
    data.drafts = await protection.seal(PURPOSE, drafts)
  }
  const json = JSON.stringify(data)
  if (Buffer.byteLength(json) > MAX_SESSION_BYTES) throw new SizeError()
  return json
}

module.exports = {
  MAX_SESSION_BYTES, MAX_SAVED_TABS, MAX_DRAFT, SizeError, validRoot, validIdentity,
  validMessage, readSession, serializeSession,
}
