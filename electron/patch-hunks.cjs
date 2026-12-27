const { createHash } = require('node:crypto')

// 选块暂存与取消暂存都建立在「同一次 Git Diff 输出」上：展示用的一次读取，
// 操作时主进程再读一次。任何本机配置（颜色、外部 Diff、textconv、前缀、上下文行数、
// 块间合并）都会改变输出，因此这里把补丁参数固定下来，两边必须逐字节一致。
// --src-prefix / --dst-prefix 固定协议前缀；-U3 固定上下文行数；
// --inter-hunk-context=0 保证「一个 Diff 块」不会因为配置被合并成大块。
const PATCH_ARGV = ['--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--inter-hunk-context=0']

// 应用补丁时必须逐字节照原样写进索引：
// --whitespace=nowarn 压掉本机 apply.whitespace 配置（fix 会改写行尾空白），
// --no-ignore-whitespace 压掉 apply.ignoreWhitespace（宽松匹配上下文），
// 两者都只影响「怎么应用」，不改变补丁内容。
const APPLY_ARGV = ['--cached', '--whitespace=nowarn', '--no-ignore-whitespace']

// Git 的 hunk 头：@@ -旧起始,旧行数 +新起始,新行数 @@ 可选标题。行数省略时为 1。
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*))?$/
// 未合并索引的块头是 @@@（两个父提交），首版不处理。
const COMBINED_HEADER = /^@@@/
// 未合并文件的文件头是 `diff --cc` / `diff --combined`；`git diff --cached`
// 对未合并路径只输出 `* Unmerged path <path>`，没有可应用的块。
const COMBINED_FILE_HEADER = /^diff --(?:cc|combined) /m
const UNMERGED_PATH_LINE = /^\* Unmerged path /m
// Node 用 U+FFFD 替换无法按 UTF-8 解码的字节。补丁必须逐字节送回 Git，一旦出现
// 替换字符就说明再编码会改变文件内容，此时只能拒绝按块操作而不是冒险写入索引。
const REPLACEMENT_CHARACTER = '\uFFFD'

const REASON_STALE_SNAPSHOT = 'Diff 已过期：读取之后工作区或仓库发生了变化，请刷新后重试。'
const REASON_UNMERGED = '该文件处于未合并状态，暂不支持按块操作。请先解决冲突。'
const REASON_BINARY = '这是二进制或无法按文本显示的差异，暂不支持按块操作。请使用整文件操作。'
const REASON_NO_HUNKS = '没有可操作的文本块：文件可能只有权限变化、为空差异或输出不可用。'
const REASON_ENCODING = '此文件的差异包含无法识别的编码字节，按块操作可能改坏文件。请使用整文件操作。'
const REASON_MULTIPLE_FILES = 'Diff 中包含多个文件，无法确认块范围。请刷新后重试。'
const REASON_TRUNCATED = 'Diff 已截断，无法确认块的完整范围。请使用整文件操作。'
const REASON_UNKNOWN_OUTPUT = '无法确认这段 Diff 的块范围。请刷新后重试，或使用整文件操作。'
const REASON_ADDED_OR_DELETED = '新增、删除或重命名的文件暂不支持按块操作。请使用整文件操作。'
const REASON_MODE_CHANGE = '此文件同时包含权限变化与文本块，按块操作会连权限一起改动，首版不支持。请使用整文件操作。'
// 符号链接的「内容」是链接目标，按行改写它的文本没有安全语义；首版只允许普通文件
// 按行操作，整块与整文件入口保持不变。
const REASON_LINE_SYMLINK = '符号链接不支持按行操作。请使用整块或整文件操作。'
// gitlink（子模块）等其他条目类型同样不是普通文本文件。
const REASON_LINE_NON_REGULAR = '只有普通文件支持按行操作。请使用整块或整文件操作。'
const REASON_LINE_TYPE_UNKNOWN = '无法确认这个文件是否是普通文件，请刷新后重试。'
// 索引模式决定条目类型：100644/100755 是普通文件，120000 是符号链接，
// 160000 是 gitlink（子模块）。
const REGULAR_FILE_MODES = new Set(['100644', '100755'])

/**
 * 按行入口只对普通文件开放。返回空串表示允许，否则是可以直接展示的原因。
 * @param {string} mode
 * @returns {string}
 */
function lineSupportReason(mode) {
  if (mode === '120000') return REASON_LINE_SYMLINK
  if (!mode) return REASON_LINE_TYPE_UNKNOWN
  if (!REGULAR_FILE_MODES.has(mode)) return REASON_LINE_NON_REGULAR
  return ''
}
// 按行操作（暂存 / 取消暂存）的拒绝原因。选择由渲染层表达为「块内行号」，
// 主进程重新读取 Diff 后逐条核对，任何不可靠的情况都走这里，绝不猜测。
const REASON_LINE_SELECTION_EMPTY = '请先选择要暂存的新增行或删除行。'
const REASON_LINE_SELECTION_INVALID = '所选行已变化或不属于这个 Diff 块，请刷新工作区后重试。'
const REASON_LINE_SELECTION_KIND = '只能选择新增行或删除行；上下文行不能单独暂存。'
const REASON_LINE_SELECTION_NEWLINE = '所选行依赖同一块中未选中的换行改动，无法只暂存这一部分。请把这一行前后的改动一起选中，或整块暂存。'
// 一次请求的选择上限：行号清单来自主进程下发的块位置，超出范围说明请求是伪造或过期的。
const MAX_SELECTED_LINES = 2000
const REASON_LINE_SELECTION_LIMIT = `单次最多按行暂存 ${MAX_SELECTED_LINES} 行；请减少选择后重试。`
// 取消暂存方向的选择语义相反（把索引里已暂存的改动撤回），原因文本必须说清方向，
// 否则用户在已暂存区域看到的提示会指向相反的操作。
const REASON_LINE_UNSELECTION_EMPTY = '请先选择要取消暂存的新增行或删除行。'
const REASON_LINE_UNSELECTION_KIND = '只能选择新增行或删除行；上下文行不能单独取消暂存。'
const REASON_LINE_UNSELECTION_NEWLINE = '所选行依赖同一块中未选中的换行改动，无法只取消暂存这一部分。请把这一行前后的改动一起选中，或整块取消暂存。'
const REASON_LINE_UNSELECTION_LIMIT = `单次最多按行取消暂存 ${MAX_SELECTED_LINES} 行；请减少选择后重试。`

/**
 * 方向对应的按行拒绝原因。校验层与补丁构建层共用同一组文案，避免两处漂移。
 * @param {'stage' | 'unstage'} direction
 */
function lineSelectionReasons(direction) {
  const unstage = direction === 'unstage'
  return {
    empty: unstage ? REASON_LINE_UNSELECTION_EMPTY : REASON_LINE_SELECTION_EMPTY,
    invalid: REASON_LINE_SELECTION_INVALID,
    kind: unstage ? REASON_LINE_UNSELECTION_KIND : REASON_LINE_SELECTION_KIND,
    newline: unstage ? REASON_LINE_UNSELECTION_NEWLINE : REASON_LINE_SELECTION_NEWLINE,
    limit: unstage ? REASON_LINE_UNSELECTION_LIMIT : REASON_LINE_SELECTION_LIMIT,
  }
}

/**
 * 一个 Diff 块：块头、位置、原样块体与内容摘要。`index` 是它在本次输出里的序号。
 * @typedef {object} ParsedHunk
 * @property {number} index
 * @property {string} header
 * @property {number} oldStart
 * @property {number} oldLines
 * @property {number} newStart
 * @property {number} newLines
 * @property {string[]} lines
 * @property {string} contentHash
 */

/**
 * 解析结果。`ok` 为假时 `reason` 是可以直接展示的中文原因；成功时 `reason` 为空串。
 * 形状恒定，调用方不必处理「字段是否存在」。
 * @typedef {object} ParsedPatch
 * @property {boolean} ok
 * @property {string} reason
 * @property {string[]} header
 * @property {ParsedHunk[]} hunks
 */

/**
 * @param {string} reason
 * @returns {ParsedPatch}
 */
function rejectedPatch(reason) { return { ok: false, reason, header: [], hunks: [] } }

function sha256(value) { return createHash('sha256').update(value, 'utf8').digest('hex') }

/**
 * 执行按块操作的固定 argv。方向决定正向应用（暂存）还是反向应用（取消暂存）。
 * 补丁本身经 stdin 传入，所以 argv 里只有固定开关和 `-`。
 * @param {'stage' | 'unstage'} direction
 * @returns {string[]}
 */
function hunkApplyArgs(direction) {
  return ['apply', ...APPLY_ARGV, ...(direction === 'unstage' ? ['-R'] : []), '-']
}

/**
 * 读取某个文件 Diff 的固定 argv。区域决定比较对象：
 * unstaged = 「索引 → 工作区」，staged = 「HEAD → 索引」。
 * @param {string} area
 * @param {string} filePath
 * @returns {string[]}
 */
function hunkDiffArgs(area, filePath) {
  // 字面路径：`file[1].txt` 是文件名而不是匹配 `file1.txt` 的 glob。展示读取与
  // 操作读取必须看到同一个文件，否则两个同名相似的文件会被合成一份多文件 Diff。
  const argv = ['--literal-pathspecs', 'diff']
  if (area === 'staged') argv.push('--cached')
  return [...argv, ...PATCH_ARGV, '--', filePath]
}

/**
 * 「哪一次读取」的标识：仓库路径、区域、文件路径、生成 Diff 的 HEAD 与原始 Diff
 * 字节共同决定。切换仓库、切换区域、文件变化、索引变化、HEAD 变化都会得到不同的值，
 * 旧请求因此被拒绝。
 *
 * 已暂存 Diff 是「HEAD → 索引」：HEAD 换成另一棵树完全相同的提交时，Diff 字节可以
 * 一字不差，但用户看到的改动已经属于另一次提交。把 HEAD 的对象 ID 一起绑定进快照，
 * 操作时重新读取的 HEAD 不同就必然对不上，不会把选择应用到新的提交基线上。
 *
 * @param {{ cwd: string, area: string, filePath: string, raw: string, head?: string }} input
 * @returns {string}
 */
function diffSnapshot({ cwd, area, filePath, raw, head = '' }) {
  return sha256([cwd, area, filePath, head, raw].join('\u0000'))
}

/**
 * 把一段原始 Diff 解析成「文件头 + 若干块」。首版只接受单个文件、单个或多个
 * 真实 hunk 的标准 Diff；其余输出一律给出中文原因，交给整文件流程。
 * @param {string} raw
 * @returns {ParsedPatch}
 */
function parsePatchHunks(raw) {
  const text = String(raw ?? '')
  if (!text) return rejectedPatch(REASON_NO_HUNKS)
  if (text.includes(REPLACEMENT_CHARACTER)) return rejectedPatch(REASON_ENCODING)
  if (COMBINED_FILE_HEADER.test(text) || UNMERGED_PATH_LINE.test(text)) return rejectedPatch(REASON_UNMERGED)
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  /** @type {Array<{ header: string[], hunks: Array<{ header: string, lines: string[] }> }>} */
  const sections = []
  /** @type {{ header: string[], hunks: Array<{ header: string, lines: string[] }> } | null} */
  let section = null
  for (const line of lines) {
    if (line.startsWith('diff --')) {
      // 只接受标准 `diff --git` 文件头；其余（`diff --stat`、`diff --raw` 等）
      // 无法承载可应用的补丁。
      if (COMBINED_HEADER.test(line) || !line.startsWith('diff --git ')) return rejectedPatch(REASON_UNKNOWN_OUTPUT)
      section = { header: [line], hunks: [] }
      sections.push(section)
      continue
    }
    if (!section) return rejectedPatch(REASON_UNKNOWN_OUTPUT)
    const hunk = HUNK_HEADER.exec(line)
    if (hunk) {
      section.hunks.push({ header: line, lines: [line] })
      continue
    }
    const lastHunk = section.hunks.at(-1)
    if (lastHunk) {
      // 块体行只可能是上下文、删除、新增或「无换行」标记。其他内容说明输出
      // 不是标准补丁，块内行号也无法可靠映射，直接交给整文件流程。
      if (!line.startsWith(' ') && !line.startsWith('+') && !line.startsWith('-') && !line.startsWith('\\')) return rejectedPatch(REASON_UNKNOWN_OUTPUT)
      lastHunk.lines.push(line)
    } else section.header.push(line)
  }
  if (sections.length > 1) return rejectedPatch(REASON_MULTIPLE_FILES)
  if (!sections.length) return rejectedPatch(REASON_UNKNOWN_OUTPUT)
  const [only] = sections
  const headerText = only.header.join('\n')
  if (headerText.includes('new file mode') || headerText.includes('deleted file mode') || headerText.includes('rename from ')) {
    return rejectedPatch(REASON_ADDED_OR_DELETED)
  }
  if (headerText.includes('Binary files ') || headerText.includes('GIT binary patch')) return rejectedPatch(REASON_BINARY)
  if (!only.hunks.length) return rejectedPatch(REASON_NO_HUNKS)
  // 文件头里的 old/new mode 会被 git apply 一并应用：只带一块的补丁也会顺手改掉
  // 索引里的权限（反向应用则把权限改回去）。首版对这种混合 Diff 直接拒绝，让整文件
  // 流程去处理；只比较整行，避免把名字里含 "old mode " 的路径误判。
  if (only.header.some((line) => line.startsWith('old mode ') || line.startsWith('new mode '))) return rejectedPatch(REASON_MODE_CHANGE)
  const hunks = only.hunks.map((hunk, index) => {
    const match = HUNK_HEADER.exec(hunk.header) ?? []
    const lines = hunk.lines
    return {
      index,
      header: hunk.header,
      oldStart: Number(match[1] ?? 0),
      oldLines: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3] ?? 0),
      newLines: match[4] === undefined ? 1 : Number(match[4]),
      lines,
      contentHash: sha256(lines.join('\n')),
    }
  })
  return { ok: true, reason: '', header: only.header, hunks }
}

/**
 * 只保留目标块的最小补丁：文件头 + 该块。文件头的 ---/+++ 与 index 行必须保留，
 * `\ No newline at end of file` 这类标记行属于块体，原样带走。
 * @param {ParsedPatch} parsed
 * @param {number} index
 * @returns {string | null}
 */
function buildHunkPatch(parsed, index) {
  const hunk = parsed?.hunks?.[index]
  if (!hunk) return null
  const body = [...parsed.header, ...hunk.lines].join('\n')
  return body.endsWith('\n') ? body : `${body}\n`
}

/**
 * 块的「范围」文本：只由行号组成，永远不含块头里的函数上下文。
 * 行数为 1 时 Git 省略 `,1`，这里保持一致，审计记录才能和 Git 输出对得上。
 * @param {number} start
 * @param {number} lines
 * @returns {string}
 */
function rangeSpan(start, lines) {
  return lines === 1 ? `${start}` : `${start},${lines}`
}

/**
 * @param {{ oldStart: number, oldLines: number, newStart: number, newLines: number }} hunk
 * @returns {string}
 */
function hunkRange(hunk) {
  return `@@ -${rangeSpan(hunk.oldStart, hunk.oldLines)} +${rangeSpan(hunk.newStart, hunk.newLines)} @@`
}

/**
 * 按行选择构建补丁。方向决定补丁的相对语义，两者都只改动被选中的行：
 *
 * 暂存（以「索引 → 工作区」的原始 Diff 为基准，正向应用进索引）：
 * - 选中的 `+` 行原样保留；
 * - 未选中的 `+` 行整行丢弃（索引里不该出现它）；
 * - 选中的 `-` 行原样保留（索引里删除它）；
 * - 未选中的 `-` 行改成上下文行（索引里保留它）。
 * 未选中的删除行改成上下文后，旧侧内容与原始 Diff 完全一致，`git apply --cached`
 * 因此只会改动选中行。新块头由这里重新计算，不复用原块头里的函数上下文。
 *
 * 取消暂存（以「HEAD → 索引」的原始 Diff 为基准，用 `-R` 反向应用进索引）：
 * 反向应用时补丁的新侧（`+` 与上下文）必须与当前索引逐行一致，旧侧就是目标内容。
 * - 选中的 `+` 行原样保留：反向应用会把它从索引里删掉（撤回新增）；
 * - 未选中的 `+` 行改成上下文行：它留在索引两侧，不会被撤回；
 * - 选中的 `-` 行原样保留：反向应用会把它写回索引（撤回删除）；
 * - 未选中的 `-` 行整行丢弃：它仍然保持已删除，两侧都不出现。
 * 因此块内只选替换的一侧时，索引会如实留下「删除仍在、新增已撤回」或相反的结果，
 * 而不是把相邻的另一行一起改掉。
 *
 * 文件末尾无换行的标记行跟随它前面的那一行：该行被丢弃时标记一起丢弃；未选中的
 * 删除行改成上下文时，如果它原本是「无换行」的最后一行，新侧就不能再出现任何行，
 * 否则补丁自相矛盾（会改掉未选中的换行）。这种情况明确拒绝，而不是重写未选中的字节。
 *
 * @param {ParsedPatch} parsed
 * @param {number} index
 * @param {number[]} selectedLines 块体内的行下标（不含块头；标记行可占下标但不可选）
 * @param {'stage' | 'unstage'} [direction]
 * @returns {{ ok: boolean, reason: string, patch: string, oldStart: number, oldLines: number, newStart: number, newLines: number, oldSideLines: string[], newSideLines: string[], oldSideNoNewline: boolean, newSideNoNewline: boolean }}
 */
function buildPartialHunkPatch(parsed, index, selectedLines, direction = 'stage') {
  const unstage = direction === 'unstage'
  const reasons = lineSelectionReasons(direction)
  const rejected = (reason) => ({ ok: false, reason, patch: '', oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, oldSideLines: [], newSideLines: [], oldSideNoNewline: false, newSideNoNewline: false })
  const hunk = parsed?.hunks?.[index]
  if (!hunk) return rejected('所选 Diff 块已不存在，请刷新后重试。')
  if (!Array.isArray(selectedLines) || !selectedLines.length) return rejected(reasons.empty)
  if (selectedLines.length > MAX_SELECTED_LINES) return rejected(reasons.limit)
  const body = hunk.lines.slice(1)
  const selected = new Set()
  for (const lineIndex of selectedLines) {
    if (!Number.isSafeInteger(lineIndex) || lineIndex < 0 || lineIndex >= body.length) return rejected(reasons.invalid)
    if (selected.has(lineIndex)) return rejected(reasons.invalid)
    const line = body[lineIndex]
    if (!line.startsWith('+') && !line.startsWith('-')) return rejected(reasons.kind)
    selected.add(lineIndex)
  }
  /** @type {Array<{ kind: '+' | '-' | ' ', text: string, marker: string, converted: boolean }>} */
  const entries = []
  for (let lineIndex = 0; lineIndex < body.length; lineIndex += 1) {
    const line = body[lineIndex]
    if (line.startsWith('\\')) {
      // 标记行只跟随上一行；出现连续标记或块体首行标记说明输出不可确认。
      if (lineIndex === 0 || body[lineIndex - 1].startsWith('\\')) return rejected(REASON_UNKNOWN_OUTPUT)
      continue
    }
    if (!line.startsWith('+') && !line.startsWith('-') && !line.startsWith(' ')) return rejected(REASON_UNKNOWN_OUTPUT)
    const marker = body[lineIndex + 1]?.startsWith('\\') ? body[lineIndex + 1] : ''
    if (line.startsWith('+')) {
      if (selected.has(lineIndex)) entries.push({ kind: '+', text: line, marker, converted: false })
      // 取消暂存：未选中的新增行属于「仍然暂存在索引里」的改动，改成上下文后
      // 反向应用不会删掉它。
      else if (unstage) entries.push({ kind: ' ', text: ` ${line.slice(1)}`, marker, converted: true })
      continue
    }
    if (line.startsWith('-')) {
      if (selected.has(lineIndex)) entries.push({ kind: '-', text: line, marker, converted: false })
      // 暂存：未选中的删除行留在索引里，改成上下文。取消暂存：未选中的删除行
      // 仍然是已暂存的删除，两侧都不出现。
      else if (!unstage) entries.push({ kind: ' ', text: ` ${line.slice(1)}`, marker, converted: true })
      continue
    }
    entries.push({ kind: ' ', text: line, marker, converted: false })
  }
  // 标记行只能结束它所属的那一侧：上下文/新增之后不能再有行，删除之后只能接新增。
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex]
    if (!entry.marker) continue
    const rest = entries.slice(entryIndex + 1)
    if (entry.kind === '+' && rest.length) return rejected(REASON_UNKNOWN_OUTPUT)
    if (entry.kind === ' ') {
      if (rest.length) return rejected(entry.converted ? reasons.newline : REASON_UNKNOWN_OUTPUT)
    }
    if (entry.kind === '-' && rest.some((next) => next.kind !== '+')) {
      // 取消暂存时，后面只可能剩下「改成上下文的未选中新增行」：恢复的行没有换行、
      // 索引里后面却还有内容，属于同一类换行依赖。
      const onlyConverted = rest.every((next) => next.kind === ' ' && next.converted)
      return rejected(unstage && onlyConverted ? reasons.newline : REASON_UNKNOWN_OUTPUT)
    }
  }
  const oldLines = entries.filter((entry) => entry.kind !== '+').length
  const newLines = entries.filter((entry) => entry.kind !== '-').length
  if (!oldLines && !newLines) return rejected(reasons.invalid)
  let oldStart
  let newStart
  if (unstage) {
    // 反向应用按补丁的新侧（索引行号）定位，块头的新侧起始行号就是原始 Diff 的
    // 索引位置；旧侧是目标内容，替换区域之前两侧行数相同，因此起始行号一致。
    newStart = hunk.newStart
    if (newLines === 0 && newStart !== 0) return rejected(REASON_UNKNOWN_OUTPUT)
    if (newLines > 0 && newStart < 1) return rejected(REASON_UNKNOWN_OUTPUT)
    oldStart = oldLines === 0 ? Math.max(0, newStart - 1) : newStart || 1
  } else {
    oldStart = hunk.oldStart
    // -U3 下只有空文件会得到 0 行旧侧；其他「无上下文插入」无法与索引内容对照，拒绝。
    if (oldLines === 0 && oldStart !== 0) return rejected(REASON_UNKNOWN_OUTPUT)
    if (oldLines > 0 && oldStart < 1) return rejected(REASON_UNKNOWN_OUTPUT)
    // 只包含这一块时，这一块之前的索引内容与目标内容相同，新侧起始行号就是旧侧起始行号；
    // 空文件（旧侧起始为 0）和新侧为空（删掉整份内容）是两条需要单独归一化的边界。
    newStart = newLines === 0 ? Math.max(0, oldStart - 1) : oldStart === 0 ? 1 : oldStart
  }
  const header = `@@ -${rangeSpan(oldStart, oldLines)} +${rangeSpan(newStart, newLines)} @@`
  const patch = [...parsed.header, header, ...entries.flatMap((entry) => (entry.marker ? [entry.text, entry.marker] : [entry.text]))].join('\n') + '\n'
  const oldSideEntries = entries.filter((entry) => entry.kind !== '+')
  const newSideEntries = entries.filter((entry) => entry.kind !== '-')
  return {
    ok: true,
    reason: '',
    patch,
    oldStart,
    oldLines,
    newStart,
    newLines,
    // 去掉统一的 + − 空格前缀后，旧/新两侧的内容与「文件末尾无换行」标记。
    // 主进程用它们从当前索引 blob 独立算出预期结果，再与临时索引真正应用后的
    // blob 对比：git apply 即使偏移匹配到另一段相同上下文，也无法通过这道校验。
    oldSideLines: oldSideEntries.map((entry) => entry.text.slice(1)),
    newSideLines: newSideEntries.map((entry) => entry.text.slice(1)),
    oldSideNoNewline: Boolean(oldSideEntries.at(-1)?.marker),
    newSideNoNewline: Boolean(newSideEntries.at(-1)?.marker),
  }
}

/**
 * 把文件内容拆成「行 + 是否以换行结束」。CRLF 的 `\r` 保留在行内容里。
 * @param {string} content
 * @returns {{ lines: string[], endsWithNewline: boolean }}
 */
function splitFileContent(content) {
  const text = String(content ?? '')
  const endsWithNewline = text.endsWith('\n')
  if (!text) return { lines: [], endsWithNewline: false }
  const body = endsWithNewline ? text.slice(0, -1) : text
  if (!body) return { lines: [''], endsWithNewline }
  return { lines: body.split('\n'), endsWithNewline }
}

/**
 * 用当前索引的真实文件内容，独立计算「按行操作后」应有的完整索引内容。
 * 这里只按块头声明的行号做确定性替换，不依赖 git apply 的上下文/偏移匹配：
 * - 先核对源行号范围内的内容与补丁源侧逐行一致；
 * - 再把源范围替换成补丁目标侧；
 * - 文件末尾无换行标记决定最终内容是否带结尾换行。
 * 暂存时源侧是旧侧（索引当前内容）、目标侧是新侧；取消暂存走反向应用，
 * 源侧是新侧（索引当前内容）、目标侧是旧侧。
 * 任何一处对不上都返回中文原因，调用方必须放弃这次操作。
 *
 * @param {string} oldContent 当前索引中的完整文件内容
 * @param {ReturnType<typeof buildPartialHunkPatch>} partial
 * @param {'stage' | 'unstage'} [direction]
 * @returns {{ ok: boolean, reason: string, content: string }}
 */
function expectedIndexContent(oldContent, partial, direction = 'stage') {
  const unstage = direction === 'unstage'
  const mismatch = { ok: false, reason: '索引内容与 Diff 不一致，请刷新后重试。', content: '' }
  if (!partial?.ok) return { ok: false, reason: partial?.reason || '所选行已不存在，请刷新后重试。', content: '' }
  const { lines, endsWithNewline } = splitFileContent(oldContent)
  const sourceLines = unstage ? partial.newSideLines : partial.oldSideLines
  const targetLines = unstage ? partial.oldSideLines : partial.newSideLines
  const sourceNoNewline = unstage ? partial.newSideNoNewline : partial.oldSideNoNewline
  const targetNoNewline = unstage ? partial.oldSideNoNewline : partial.newSideNoNewline
  const sourceStart = unstage ? partial.newStart : partial.oldStart
  const sourceCount = unstage ? partial.newLines : partial.oldLines
  const start = sourceCount === 0 ? 0 : sourceStart - 1
  const end = start + sourceCount
  if (start < 0 || end > lines.length) return mismatch
  if (sourceCount === 0) {
    // 只有空文件会走到这里（builder 已拒绝非 0 起始的零行源侧）。
    if (lines.length) return mismatch
  } else {
    const region = lines.slice(start, end)
    if (region.length !== sourceLines.length) return mismatch
    for (let offset = 0; offset < region.length; offset += 1) {
      if (region[offset] !== sourceLines[offset]) return mismatch
    }
    // 源侧最后一行若带「无换行」标记，它必须同时是文件末尾且文件确实没有结尾换行。
    if (sourceNoNewline) {
      if (end !== lines.length || endsWithNewline) return mismatch
    } else if (end === lines.length && !endsWithNewline) {
      return mismatch
    }
  }
  // 目标侧声明「无换行」时，替换区域必须是文件末尾；否则补丁会声明一个中间行没有换行。
  if (targetNoNewline && end < lines.length) return mismatch
  const prefix = lines.slice(0, start)
  const suffix = lines.slice(end)
  const nextLines = [...prefix, ...targetLines, ...suffix]
  let nextEndsWithNewline
  if (!nextLines.length) nextEndsWithNewline = false
  else if (suffix.length) nextEndsWithNewline = endsWithNewline
  else nextEndsWithNewline = !targetNoNewline
  return { ok: true, reason: '', content: nextLines.join('\n') + (nextEndsWithNewline ? '\n' : '') }
}

/**
 * 校验请求里的块标识仍然指向本次读取的同一块。定位只用「块序号 + 内容摘要」，
 * 不看块头文本：块头里可能带文件的函数上下文（甚至看起来像凭据的内容），
 * 它绝对不能成为 IPC 或账本的一部分。
 * @param {ParsedPatch} parsed
 * @param {{ index: number, contentHash: string, range?: string }} locator
 * @returns {{ ok: boolean, reason: string, hunk: ParsedHunk | null }}
 */
function locateHunk(parsed, locator) {
  const hunk = Number.isSafeInteger(locator?.index) ? parsed?.hunks?.[locator.index] : null
  if (!hunk) return { ok: false, reason: '所选 Diff 块已不存在，请刷新后重试。', hunk: null }
  // 界面回传的行号范围只用于复核位置；真正判重的是内容摘要。
  if (typeof locator.range === 'string' && locator.range && locator.range !== hunkRange(hunk)) {
    return { ok: false, reason: '所选 Diff 块的位置已变化，请刷新后重试。', hunk: null }
  }
  if (hunk.contentHash !== locator.contentHash) return { ok: false, reason: '所选 Diff 块的内容已变化，请刷新后重试。', hunk: null }
  return { ok: true, reason: '', hunk }
}

/**
 * 展示 Diff 时随记录一起下发的块清单。不可按块操作时给出中文原因，界面据此隐藏入口。
 * 每条只包含序号、行号范围与内容摘要：块头里的函数上下文留在主进程，绝不随 IPC 出去。
 * @param {string} raw
 * @returns {{ ok: boolean, reason: string, hunks: Array<{ index: number, range: string, oldStart: number, oldLines: number, newStart: number, newLines: number, contentHash: string }> }}
 */
function describeHunks(raw) {
  const parsed = parsePatchHunks(raw)
  if (!parsed.ok) return { ok: false, reason: parsed.reason, hunks: [] }
  return {
    ok: true,
    reason: '',
    hunks: parsed.hunks.map((hunk) => ({
      index: hunk.index,
      range: hunkRange(hunk),
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
      contentHash: hunk.contentHash,
    })),
  }
}

module.exports = {
  PATCH_ARGV,
  APPLY_ARGV,
  MAX_SELECTED_LINES,
  REASON_STALE_SNAPSHOT,
  REASON_UNMERGED,
  REASON_ADDED_OR_DELETED,
  REASON_TRUNCATED,
  REASON_MODE_CHANGE,
  REASON_LINE_SELECTION_EMPTY,
  REASON_LINE_SELECTION_INVALID,
  REASON_LINE_SELECTION_KIND,
  REASON_LINE_SELECTION_NEWLINE,
  REASON_LINE_SELECTION_LIMIT,
  REASON_LINE_SYMLINK,
  REASON_LINE_NON_REGULAR,
  REASON_LINE_TYPE_UNKNOWN,
  lineSupportReason,
  REASON_LINE_UNSELECTION_EMPTY,
  REASON_LINE_UNSELECTION_KIND,
  REASON_LINE_UNSELECTION_NEWLINE,
  REASON_LINE_UNSELECTION_LIMIT,
  lineSelectionReasons,
  hunkDiffArgs,
  hunkApplyArgs,
  hunkRange,
  diffSnapshot,
  parsePatchHunks,
  buildHunkPatch,
  buildPartialHunkPatch,
  expectedIndexContent,
  locateHunk,
  describeHunks,
}
