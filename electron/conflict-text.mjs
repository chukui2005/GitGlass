// Work from Git's file, not a second merge. Text outside the marker runs may
// already include a clean merge or edits made in a different tool.
export const conflictLimits = Object.freeze({ bytes: 512 * 1024, resultBytes: 1024 * 1024, blocks: 200, lines: 30000 })

const invalid = () => ({ ok: false, reason: '冲突标记不完整或有歧义。请在外部编辑器中核对文件。' })
const tooLarge = () => ({ ok: false, reason: '文件或冲突块过多，超出内置编辑器的范围。请使用外部工具。' })
const markerPattern = /^(<{7,}|\|{7,}|={7,}|>{7,})(?:[ \t]+(.*))?$/
const utf8 = new TextEncoder()
const stripEnd = line => line.replace(/\r?\n$/, '')
const normalize = text => text.replace(/\r\n/g, '\n')
const validText = text => typeof text === 'string' && !text.includes('\0') && !/[\ud800-\udfff]/u.test(text) && !/\r(?!\n)/.test(text)

export function hasConflictMarkers(text) {
  return normalize(text).split('\n').some(line => markerPattern.test(line))
}

// Git adds a separator newline before the next marker, even when the blob
// originally had no final newline. Only undo it at a verified end of file.
function restoreEnd(text, blob) {
  if (!text || !blob || blob.endsWith('\n') || !text.endsWith('\n')) return text
  const last = stripEnd(text)
  const source = normalize(blob)
  const part = normalize(last)
  return source === part || source.endsWith('\n' + part) ? last : text
}

export function parseConflictText(text, { ours = '', theirs = '', width = 7 } = {}) {
  if (!validText(text)) return { ok: false, reason: '只支持 UTF-8 文本。请用外部工具处理二进制或其他编码的文件。' }
  if (!Number.isInteger(width) || width < 7 || width > 64) return invalid()
  if (text.length > conflictLimits.bytes || utf8.encode(text).length > conflictLimits.bytes) return tooLarge()
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) || []
  if (lines.length > conflictLimits.lines) return tooLarge()
  const blocks = []
  const spans = []
  let spanStart = 0
  let start = -1
  let ancestor = -1
  let separator = -1
  for (const [i, line] of lines.entries()) {
    const match = markerPattern.exec(stripEnd(line))
    if (!match) continue
    const [, run, label] = match
    if (run.length !== width) return invalid()
    switch (run[0]) {
      case '<':
        if (start !== -1) return invalid()
        start = i
        break
      case '|':
        if (start === -1 || ancestor !== -1 || separator !== -1) return invalid()
        ancestor = i
        break
      case '=':
        if (label || start === -1 || separator !== -1) return invalid()
        separator = i
        break
      case '>': {
        if (separator === -1) return invalid()
        if (blocks.length >= conflictLimits.blocks) return tooLarge()
        spans.push(lines.slice(spanStart, start).join(''))
        const left = lines.slice(start + 1, ancestor < 0 ? separator : ancestor).join('')
        const right = lines.slice(separator + 1, i).join('')
        const last = i === lines.length - 1
        blocks.push({
          line: start + 1,
          eol: lines[start].endsWith('\r\n') ? '\r\n' : '\n',
          ours: last ? restoreEnd(left, ours) : left,
          theirs: last ? restoreEnd(right, theirs) : right,
          ancestor: ancestor < 0 ? null : lines.slice(ancestor + 1, separator).join(''),
          before: lines.slice(Math.max(spanStart, start - 3), start).join(''),
        })
        spanStart = i + 1
        start = ancestor = separator = -1
        break
      }
    }
  }
  if (start !== -1 || !blocks.length) return invalid()
  spans.push(lines.slice(spanStart).join(''))
  return { ok: true, blocks, spans }
}

export function selectedText(block, choice) {
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return null
  const { kind, text } = choice
  if (kind === 'manual') {
    if (Object.keys(choice).length !== 2 || !validText(text) || text.length > conflictLimits.resultBytes) return null
    return normalize(text).replaceAll('\n', block.eol)
  }
  if (Object.keys(choice).length !== 1) return null
  if (kind === 'ours') return block.ours
  if (kind === 'theirs') return block.theirs
  if (kind !== 'both') return null
  const join = block.ours && block.theirs && !block.ours.endsWith('\n') ? block.eol : ''
  return block.ours + join + block.theirs
}

// An explicitly empty result is a valid deletion. An undecided block is not.
export function assembleConflict(parsed, choices) {
  const unfinished = { ok: false, reason: '请先处理每个冲突块，再预览合并结果。' }
  if (!parsed?.ok || !Array.isArray(choices) || choices.length !== parsed.blocks.length) return unfinished
  const parts = [parsed.spans[0]]
  let size = parts[0].length
  for (const [i, block] of parsed.blocks.entries()) {
    let result = selectedText(block, choices[i])
    if (result === null) return unfinished
    const tail = parsed.spans[i + 1]
    if (result && !result.endsWith('\n') && (tail || i + 1 < choices.length)) result += block.eol
    size += result.length + tail.length
    if (size > conflictLimits.resultBytes) return tooLarge()
    parts.push(result, tail)
  }
  const text = parts.join('')
  if (utf8.encode(text).length > conflictLimits.resultBytes) return tooLarge()
  if (hasConflictMarkers(text)) return { ok: false, reason: '结果仍有冲突标记，请移除标记后再预览。' }
  return { ok: true, text }
}
