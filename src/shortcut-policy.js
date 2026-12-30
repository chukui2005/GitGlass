export function isMacPlatform(platform = '') {
  return /mac|iphone|ipad|ipod/i.test(String(platform))
}

export function shortcutLabel(key, platform = '') {
  return `${isMacPlatform(platform) ? '⌘' : 'Ctrl'} ${key}`
}

export function isTextEditingTarget(target) {
  if (!target) return false
  const tag = String(target.tagName || '').toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable === true || target.getAttribute?.('contenteditable') === 'true'
}

export function isCommitMessageTarget(target) {
  return target?.id === 'commit-message'
}

/**
 * @typedef {object} BlockingContext
 * @property {boolean} [paletteOpen]
 * @property {boolean} [settingsOpen]
 * @property {unknown} [safetyPlan]
 * @property {unknown} [branchPlan]
 * @property {unknown} [remotePlan]
 * @property {unknown} [remoteTask]
 * @property {boolean} [recoveryOpen]
 * @property {boolean} [cloneOpen]
 */

/** @param {BlockingContext} [context] */
export function isBlockingContextOpen({ paletteOpen, settingsOpen, safetyPlan, branchPlan, remotePlan, remoteTask, recoveryOpen, cloneOpen } = {}) {
  return Boolean(paletteOpen || settingsOpen || safetyPlan || branchPlan || remotePlan || remoteTask || recoveryOpen || cloneOpen)
}

export function resolveShortcut(event, context = {}) {
  if (event?.isComposing) return null
  const key = String(event?.key || '').toLowerCase()
  const editing = isTextEditingTarget(event?.target)
  const commandModifier = Boolean(event?.ctrlKey || event?.metaKey)

  if (context.paletteOpen) return key === 'escape' ? 'close-palette' : null
  // Settings is a native modal. Its own handler closes it; a leaked Escape may
  // still use the generic context path, but no page shortcut may run behind it.
  if (context.settingsOpen) return key === 'escape' ? 'escape' : null
  if (context.loading) return null
  // A pending confirmation or recovery view owns Escape even when its input has focus.
  if (context.blockingContextOpen) return key === 'escape' ? 'escape' : null
  if (key === 'escape') {
    if (!editing || event?.target?.id === 'history-search') return 'escape'
    return null
  }
  if (event?.altKey || !commandModifier) return null
  if (key === 'tab') return event.shiftKey ? 'previous-tab' : 'next-tab'
  if (key === 't' && event.shiftKey && !event.repeat) return 'reopen-tab'
  if (key === 'w' && !editing && !event.shiftKey && !event.repeat) return 'close-tab'
  if (key === 'enter') {
    return editing && isCommitMessageTarget(event.target) && context.hasStaged && context.hasMessage ? 'commit' : null
  }
  if (editing) return null
  if (key === 'p' && !event.shiftKey && !event.repeat && context.hasRepository) return 'find-change'
  if (key === 'k') return 'open-palette'
  if (key === 'f') return context.historyMode ? 'focus-history-search' : null
  if (key === 'j') return 'toggle-ledger'
  return null
}
