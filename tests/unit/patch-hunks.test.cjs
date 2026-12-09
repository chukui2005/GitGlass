const { PATCH_ARGV, REASON_STALE_SNAPSHOT, MAX_SELECTED_LINES, hunkDiffArgs, hunkApplyArgs, diffSnapshot, parsePatchHunks, buildHunkPatch, buildPartialHunkPatch, expectedIndexContent, locateHunk, describeHunks, lineSupportReason } = require('../../electron/patch-hunks.cjs')
const { normalizeHunkLocator, normalizeHunkLineLocator, normalizeHunkLines, diffIndexOldHash, diffIndexNewHash, isRepositoryRelativePath } = require('../../electron/repository-service.cjs')

// 两处相距足够远的改动 → 两个独立的 Diff 块（与真实 git diff 的输出形状一致）。
const twoHunkDiff = [
  'diff --git a/src/app.js b/src/app.js',
  'index 1111111..2222222 100644',
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,6 +1,6 @@',
  ' line 1',
  ' line 2',
  '-line 3',
  '+line 3 edited',
  ' line 4',
  ' line 5',
  ' line 6',
  '@@ -28,7 +28,7 @@ function main()',
  ' line 28',
  ' line 29',
  ' line 30',
  '-line 31',
  '+line 31 edited',
  ' line 32',
  ' line 33',
  ' line 34',
  '',
].join('\n')

describe('hunk patch arguments', () => {
  it('pins prefix, context, colour, external diff and textconv for both areas', () => {
    // 展示与操作必须读到同一份补丁：这些参数就是「同一块」的定义。
    // 路径按字面处理：`file[1].txt` 不能退化成匹配 `file1.txt` 的 glob。
    expect(hunkDiffArgs('unstaged', 'src/app.js')).toEqual([
      '--literal-pathspecs', 'diff', ...PATCH_ARGV, '--', 'src/app.js',
    ])
    expect(hunkDiffArgs('staged', 'src/app.js')).toEqual([
      '--literal-pathspecs', 'diff', '--cached', ...PATCH_ARGV, '--', 'src/app.js',
    ])
    expect(PATCH_ARGV).toEqual(['--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--inter-hunk-context=0'])
    // 路径始终在 -- 之后逐项传递，不拼接成命令字符串。
    expect(hunkDiffArgs('unstaged', '-dash name.txt').at(-2)).toBe('--')
    expect(hunkDiffArgs('unstaged', '-dash name.txt').at(-1)).toBe('-dash name.txt')
  })

  it('pins the apply flags that decide whether Git may rewrite the selected bytes', () => {
    // apply.whitespace=fix 会修剪行尾空白，apply.ignoreWhitespace 会放宽上下文匹配：
    // 两者都由这里的固定参数压掉，方向只决定是否反向应用。
    expect(hunkApplyArgs('stage')).toEqual(['apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', '-'])
    expect(hunkApplyArgs('unstage')).toEqual(['apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', '-R', '-'])
    // 补丁经 stdin 传入：argv 里没有路径，也没有块内容。
    expect(hunkApplyArgs('stage').join(' ')).not.toContain('.txt')
  })
})

describe('diff snapshot identity', () => {
  const base = { cwd: 'D:/repo', area: 'unstaged', filePath: 'a.txt', raw: twoHunkDiff }

  it('changes when the repository, area, path or diff bytes change', () => {
    const id = diffSnapshot(base)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(diffSnapshot(base)).toBe(id)
    expect(diffSnapshot({ ...base, cwd: 'D:/other' })).not.toBe(id)
    expect(diffSnapshot({ ...base, area: 'staged' })).not.toBe(id)
    expect(diffSnapshot({ ...base, filePath: 'b.txt' })).not.toBe(id)
    expect(diffSnapshot({ ...base, raw: `${twoHunkDiff}\n` })).not.toBe(id)
  })

  it('binds a staged snapshot to the HEAD commit that produced the diff', () => {
    // 同树新提交的 Diff 字节完全一样，只有 HEAD 对象 ID 不同；快照必须因此变化，
    // 否则旧选择会被应用到另一次提交基线上。
    const staged = { ...base, area: 'staged' }
    const first = diffSnapshot({ ...staged, head: 'a'.repeat(40) })
    expect(diffSnapshot({ ...staged, head: 'a'.repeat(40) })).toBe(first)
    expect(diffSnapshot({ ...staged, head: 'b'.repeat(40) })).not.toBe(first)
    // 未暂存区域不带 HEAD：默认值与显式空串一致。
    expect(diffSnapshot(base)).toBe(diffSnapshot({ ...base, head: '' }))
  })
})

describe('parsePatchHunks', () => {
  it('numbers hunks in output order and keeps the file header verbatim', () => {
    const parsed = parsePatchHunks(twoHunkDiff)
    expect(parsed.ok).toBe(true)
    expect(parsed.header).toEqual(['diff --git a/src/app.js b/src/app.js', 'index 1111111..2222222 100644', '--- a/src/app.js', '+++ b/src/app.js'])
    expect(parsed.hunks.map((hunk) => [hunk.index, hunk.header, hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines])).toEqual([
      [0, '@@ -1,6 +1,6 @@', 1, 6, 1, 6],
      [1, '@@ -28,7 +28,7 @@ function main()', 28, 7, 28, 7],
    ])
    // 块体包含块头本身，内容摘要因此覆盖位置与内容两端。
    expect(parsed.hunks[0].lines[0]).toBe('@@ -1,6 +1,6 @@')
    expect(parsed.hunks[0].contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.hunks[0].contentHash).not.toBe(parsed.hunks[1].contentHash)
  })

  it('treats an omitted line count as one line', () => {
    const parsed = parsePatchHunks([
      'diff --git a/a.txt b/a.txt',
      'index 1..2 100644',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -7 +7 @@',
      '-old',
      '+new',
      '',
    ].join('\n'))
    expect(parsed.ok).toBe(true)
    expect(parsed.hunks[0]).toMatchObject({ oldStart: 7, oldLines: 1, newStart: 7, newLines: 1 })
  })

  it('keeps CRLF bytes and the no-newline marker inside the hunk body', () => {
    const parsed = parsePatchHunks([
      'diff --git a/crlf.txt b/crlf.txt',
      'index 1..2 100644',
      '--- a/crlf.txt',
      '+++ b/crlf.txt',
      '@@ -1,2 +1,2 @@',
      ' one\r',
      '-two\r',
      '+two edited\r',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    expect(parsed.ok).toBe(true)
    expect(parsed.hunks[0].lines).toEqual(['@@ -1,2 +1,2 @@', ' one\r', '-two\r', '+two edited\r', '\\ No newline at end of file'])
    // \r 属于上一行内容，原样保留；末尾标记行属于块体，不能被当成新块头。
    expect(parsed.hunks).toHaveLength(1)
    expect(buildHunkPatch(parsed, 0)).toContain('+two edited\r\n\\ No newline at end of file\n')
  })

  it('keeps Git-quoted paths and the trailing tab of ---/+++ headers', () => {
    const quoted = [
      'diff --git "a/\\351\\205\\215\\347\\275\\256.txt" "b/\\351\\205\\215\\347\\275\\256.txt"',
      'index 1..2 100644',
      '--- "a/\\351\\205\\215\\347\\275\\256.txt"\t',
      '+++ "b/\\351\\205\\215\\347\\275\\256.txt"\t',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      '',
    ].join('\n')
    const parsed = parsePatchHunks(quoted)
    expect(parsed.ok).toBe(true)
    expect(parsed.header.at(-1)).toBe('+++ "b/\\351\\205\\215\\347\\275\\256.txt"\t')
  })

  it('rejects binary, added, deleted, renamed, unmerged and empty output with Chinese reasons', () => {
    const reasonOf = (lines) => parsePatchHunks(lines.join('\n'))
    expect(reasonOf([
      'diff --git a/bin.dat b/bin.dat',
      'index eaf36c1..95d586e 100644',
      'Binary files a/bin.dat and b/bin.dat differ',
    ])).toMatchObject({ ok: false, hunks: [], reason: expect.stringContaining('二进制') })
    expect(reasonOf([
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      'index 0000000..1111111',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1 @@',
      '+new',
    ]).reason).toContain('新增、删除或重命名')
    expect(reasonOf([
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      'index 1111111..0000000',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-gone',
    ]).reason).toContain('新增、删除或重命名')
    expect(reasonOf([
      'diff --git a/old.txt b/new.txt',
      'similarity index 100%',
      'rename from old.txt',
      'rename to new.txt',
    ]).reason).toContain('新增、删除或重命名')
    expect(reasonOf([
      'diff --cc f.txt',
      'index 809cf25,e5e1b18..0000000',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@@ -7,7 -7,7 +7,11 @@@ line',
      '  line 7',
    ]).reason).toContain('未合并')
    expect(reasonOf(['diff --git a/mode.txt b/mode.txt', 'old mode 100644', 'new mode 100755']).reason).toContain('没有可操作的文本块')
    expect(parsePatchHunks('').reason).toContain('没有可操作的文本块')
    expect(parsePatchHunks('noise\n').reason).toContain('无法确认')
    // 多文件结果无法确认「一块」的范围。
    expect(parsePatchHunks(`${twoHunkDiff}${twoHunkDiff}`).reason).toContain('多个文件')
  })

  it('rejects a diff that mixes a mode change with text hunks', () => {
    // 文件头里的 old/new mode 会被 git apply 一并应用：只带一块的补丁也会改掉权限，
    // 反向应用则把权限改回去。首版直接拒绝，交给整文件流程。
    const mixed = [
      'diff --git a/tool.sh b/tool.sh',
      'old mode 100644',
      'new mode 100755',
      'index 8769499..d33945f',
      '--- a/tool.sh',
      '+++ b/tool.sh',
      '@@ -1,2 +1,2 @@',
      ' echo one',
      '-echo two',
      '+echo TWO',
      '',
    ].join('\n')
    expect(parsePatchHunks(mixed)).toMatchObject({ ok: false, hunks: [], reason: expect.stringContaining('权限变化') })
    expect(describeHunks(mixed)).toMatchObject({ ok: false, hunks: [] })
    // 名字里带 "old mode " 的路径不是权限行，仍可正常解析。
    const lookalike = [
      'diff --git a/old mode notes.txt b/old mode notes.txt',
      'index 1111111..2222222 100644',
      '--- a/old mode notes.txt',
      '+++ b/old mode notes.txt',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      '',
    ].join('\n')
    expect(parsePatchHunks(lookalike).ok).toBe(true)
  })

  it('refuses output that lost bytes to UTF-8 decoding instead of corrupting the file', () => {
    const mangled = [
      'diff --git a/gbk.txt b/gbk.txt',
      'index 1..2 100644',
      '--- a/gbk.txt',
      '+++ b/gbk.txt',
      '@@ -1 +1 @@',
      `-${String.fromCharCode(0xfffd)}`,
      `+${String.fromCharCode(0xfffd)}`,
      '',
    ].join('\n')
    expect(parsePatchHunks(mangled)).toMatchObject({ ok: false, hunks: [], reason: expect.stringContaining('编码') })
  })
})

describe('buildHunkPatch', () => {
  it('keeps only the requested hunk plus the file header', () => {
    const parsed = parsePatchHunks(twoHunkDiff)
    const patch = buildHunkPatch(parsed, 1)
    expect(patch.startsWith('diff --git a/src/app.js b/src/app.js\nindex 1111111..2222222 100644\n--- a/src/app.js\n+++ b/src/app.js\n@@ -28,7 +28,7 @@ function main()\n')).toBe(true)
    expect(patch).toContain('+line 31 edited')
    expect(patch).not.toContain('+line 3 edited')
    // 最后一行必须以换行结束，否则 Git 会认为补丁被截断。
    expect(patch.endsWith('\n')).toBe(true)
    expect(patch.endsWith('\n\n')).toBe(false)
  })

  it('returns null for a hunk that is not in this diff', () => {
    const parsed = parsePatchHunks(twoHunkDiff)
    expect(buildHunkPatch(parsed, 2)).toBeNull()
    expect(buildHunkPatch(parsed, -1)).toBeNull()
    expect(buildHunkPatch(null, 0)).toBeNull()
  })
})

describe('locateHunk', () => {
  const parsed = parsePatchHunks(twoHunkDiff)
  const locator = () => ({ index: 1, range: '@@ -28,7 +28,7 @@', contentHash: parsed.hunks[1].contentHash })

  it('locates by index and content hash, and reports which part moved', () => {
    expect(locateHunk(parsed, locator()).ok).toBe(true)
    // 定位不看块头文本：块头里的函数上下文永远不会成为请求的一部分。
    expect(locateHunk(parsed, { ...locator(), range: undefined }).ok).toBe(true)
    expect(locateHunk(parsed, { ...locator(), index: 9 }).reason).toContain('已不存在')
    expect(locateHunk(parsed, { ...locator(), range: '@@ -40,7 +40,7 @@' }).reason).toContain('位置已变化')
    expect(locateHunk(parsed, { ...locator(), contentHash: 'f'.repeat(64) }).reason).toContain('内容已变化')
    expect(locateHunk(parsed, { ...locator(), index: '1' }).reason).toContain('已不存在')
  })
})

describe('describeHunks', () => {
  it('hands the renderer locators without leaking the patch body or the hunk header context', () => {
    const described = describeHunks(twoHunkDiff)
    expect(described.ok).toBe(true)
    expect(described.reason).toBe('')
    // 第二块的块头带函数上下文；下发的只有行号范围，没有上下文。
    expect(described.hunks.map((hunk) => hunk.range)).toEqual(['@@ -1,6 +1,6 @@', '@@ -28,7 +28,7 @@'])
    expect(Object.keys(described.hunks[0]).sort()).toEqual(['contentHash', 'index', 'newLines', 'newStart', 'oldLines', 'oldStart', 'range'])
  })

  it('never publishes a hunk header that carries file content', () => {
    // 自定义 xfuncname（或函数名本身）可能让块头带上文件里的任意一行，包括像凭据的内容。
    const withContext = twoHunkDiff.replace('@@ -28,7 +28,7 @@ function main()', '@@ -28,7 +28,7 @@ TOKEN https://api.example.test?access_token=SECRET-42')
    const described = describeHunks(withContext)
    expect(described.ok).toBe(true)
    expect(described.hunks[1].range).toBe('@@ -28,7 +28,7 @@')
    expect(JSON.stringify(described)).not.toContain('SECRET-42')
    expect(JSON.stringify(described)).not.toContain('TOKEN')
  })

  it('carries the reason when the file cannot be staged by hunk', () => {
    expect(describeHunks('diff --git a/bin.dat b/bin.dat\nindex 1..2 100644\nBinary files a/bin.dat and b/bin.dat differ')).toMatchObject({ ok: false, hunks: [] })
  })
})

describe('hunk locator validation', () => {
  const snapshot = 'a'.repeat(64)
  const hunk = { index: 1, range: '@@ -28,7 +28,7 @@', contentHash: 'b'.repeat(64) }

  it('accepts the locator shape getDiff produces, including display line numbers', () => {
    expect(normalizeHunkLocator({ path: 'src/app.js', snapshot, hunk: { ...hunk, oldStart: 28, oldLines: 7, newStart: 28, newLines: 7 } })).toEqual({ ok: true, path: 'src/app.js', snapshot, hunk })
    // range 是可选的复核信息。
    expect(normalizeHunkLocator({ path: 'src/app.js', snapshot, hunk: { index: 1, contentHash: hunk.contentHash } })).toEqual({ ok: true, path: 'src/app.js', snapshot, hunk: { index: 1, contentHash: hunk.contentHash, range: '' } })
  })

  it('rejects anything the renderer must not be able to supply', () => {
    for (const input of [null, [], 'stage', 42]) {
      expect(normalizeHunkLocator(input)).toMatchObject({ ok: false, path: '', hunk: null })
    }
    // 额外字段（例如 argv、patch、绝对路径）一律拒绝：契约是窄的。
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot, hunk, argv: ['add'] }).reason).toContain('不支持的内容')
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot, hunk: { ...hunk, patch: 'x' } }).reason).toContain('不支持的内容')
    // 块头不是契约的一部分：连它一起回传会被拒绝，避免把函数上下文带进主进程。
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot, hunk: { ...hunk, header: '@@ -28,7 +28,7 @@' } }).reason).toContain('不支持的内容')
    expect(normalizeHunkLocator({ path: 'C:/outside.txt', snapshot, hunk }).reason).toContain('相对路径')
    expect(normalizeHunkLocator({ path: '../escape.txt', snapshot, hunk }).reason).toContain('相对路径')
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot: 'not-a-snapshot', hunk }).reason).toContain('Diff 版本标识')
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot, hunk: null }).reason).toContain('缺少 Diff 块标识')
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot, hunk: { ...hunk, index: -1 } }).reason).toContain('块编号无效')
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot, hunk: { ...hunk, index: 1.5 } }).reason).toContain('块编号无效')
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot, hunk: { ...hunk, range: 'not a range' } }).reason).toContain('块位置无效')
    expect(normalizeHunkLocator({ path: 'a.txt', snapshot, hunk: { ...hunk, contentHash: 'zz' } }).reason).toContain('块标识无效')
  })

  it('shares the repository-relative path rule with history filters', () => {
    expect(isRepositoryRelativePath('src/app.js')).toBe(true)
    expect(isRepositoryRelativePath('a/real dir/file.txt')).toBe(true)
    for (const value of ['', '.', '..', '/abs.txt', '\\\\server\\share', 'C:/x', 'a/../b', 'a/./b', null, 'bad\u0000path']) {
      expect(isRepositoryRelativePath(value), String(value)).toBe(false)
    }
  })
})

describe('diff index old hash', () => {
  it('extracts the abbreviated old object ID from the standard index header', () => {
    expect(diffIndexOldHash(['diff --git a/f b/f', 'index abc1234..def5678 100644', '--- a/f', '+++ b/f'])).toBe('abc1234')
    expect(diffIndexOldHash(['index 1111111..2222222 100644', 'x'])).toBe('1111111')
    expect(diffIndexOldHash(['diff --git a/f b/f'])).toBe('')
    expect(diffIndexOldHash(null)).toBe('')
  })
})

describe('line entry file types', () => {
  it('allows only regular files and names the reason for everything else', () => {
    expect(lineSupportReason('100644')).toBe('')
    expect(lineSupportReason('100755')).toBe('')
    expect(lineSupportReason('120000')).toContain('符号链接')
    // 子模块（gitlink）也不是文本文件。
    expect(lineSupportReason('160000')).toContain('只有普通文件')
    expect(lineSupportReason('')).toContain('无法确认')
  })
})

describe('stale snapshot reason', () => {
  it('asks the user to refresh instead of silently retrying', () => {
    expect(REASON_STALE_SNAPSHOT).toContain('刷新')
  })
})

// 一个替换块：`c -> C`，并在同一块里额外新增 D。块体下标：
// 0 ' a'，1 ' b'，2 '-c'，3 '+C'，4 '+D'，5 ' d'，6 ' e'。
const replaceDiff = [
  'diff --git a/f.txt b/f.txt',
  'index 1111111..2222222 100644',
  '--- a/f.txt',
  '+++ b/f.txt',
  '@@ -10,5 +10,6 @@ function keep()',
  ' a',
  ' b',
  '-c',
  '+C',
  '+D',
  ' d',
  ' e',
  '',
].join('\n')

const bodyOf = (patch) => patch.split('\n').slice(4)

describe('buildPartialHunkPatch', () => {
  it('stages only the selected additions and keeps unselected deletions as context', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [4])
    expect(partial).toMatchObject({ ok: true, reason: '', oldStart: 10, oldLines: 5, newStart: 10, newLines: 6 })
    expect(bodyOf(partial.patch)).toEqual(['@@ -10,5 +10,6 @@', ' a', ' b', ' c', '+D', ' d', ' e', ''])
    // 未选中的 '+C' 整行丢弃，未选中的 '-c' 改成上下文（索引里保留 c）。
    expect(partial.patch).not.toContain('+C')
    // 新块头不携带原块头里的函数上下文。
    expect(partial.patch).not.toContain('function keep')
    expect(partial.patch.endsWith('\n')).toBe(true)
  })

  it('stages a selected addition beside its unselected deletion without dropping the old line', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [3])
    expect(bodyOf(partial.patch)).toEqual(['@@ -10,5 +10,6 @@', ' a', ' b', ' c', '+C', ' d', ' e', ''])
  })

  it('stages only the selected deletion by keeping the unselected additions out', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [2])
    expect(bodyOf(partial.patch)).toEqual(['@@ -10,5 +10,4 @@', ' a', ' b', '-c', ' d', ' e', ''])
  })

  it('produces the original body when every changed line is selected', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [2, 3, 4])
    expect(bodyOf(partial.patch)).toEqual(['@@ -10,5 +10,6 @@', ' a', ' b', '-c', '+C', '+D', ' d', ' e', ''])
  })

  it('handles partial additions to an empty tracked file and deletion of the whole file', () => {
    const added = parsePatchHunks([
      'diff --git a/empty.txt b/empty.txt',
      'index e69de29..1111111 100644',
      '--- a/empty.txt',
      '+++ b/empty.txt',
      '@@ -0,0 +1,2 @@',
      '+a',
      '+b',
      '',
    ].join('\n'))
    expect(bodyOf(buildPartialHunkPatch(added, 0, [1]).patch)).toEqual(['@@ -0,0 +1 @@', '+b', ''])

    const deleted = parsePatchHunks([
      'diff --git a/gone.txt b/gone.txt',
      'index 1111111..e69de29 100644',
      '--- a/gone.txt',
      '+++ b/gone.txt',
      '@@ -1,2 +0,0 @@',
      '-a',
      '-b',
      '',
    ].join('\n'))
    expect(bodyOf(buildPartialHunkPatch(deleted, 0, [0, 1]).patch)).toEqual(['@@ -1,2 +0,0 @@', '-a', '-b', ''])
  })

  it('keeps CRLF bytes and drops the no-newline marker with a dropped addition', () => {
    const crlf = parsePatchHunks([
      'diff --git a/crlf.txt b/crlf.txt',
      'index 1..2 100644',
      '--- a/crlf.txt',
      '+++ b/crlf.txt',
      '@@ -1,2 +1,4 @@',
      ' a\r',
      ' b\r',
      '+c\r',
      '+d\r',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    const partial = buildPartialHunkPatch(crlf, 0, [2])
    expect(partial.patch).toContain('+c\r\n')
    // 未选中的 '+d' 连同它的「无换行」标记一起丢弃：c 在索引里是普通的一行。
    expect(partial.patch).not.toContain('+d')
    expect(partial.patch).not.toContain('\\ No newline')
    expect(partial).toMatchObject({ oldLines: 2, newLines: 3 })
  })

  it('keeps a selected deletion of the no-newline final line representable', () => {
    const parsed = parsePatchHunks([
      'diff --git a/f.txt b/f.txt',
      'index 1..2 100644',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,3 +1,3 @@',
      ' a',
      ' b',
      '-c',
      '\\ No newline at end of file',
      '+C',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    const partial = buildPartialHunkPatch(parsed, 0, [2])
    expect(bodyOf(partial.patch)).toEqual(['@@ -1,3 +1,2 @@', ' a', ' b', '-c', '\\ No newline at end of file', ''])
  })

  it('refuses a selection that would silently rewrite an unselected end-of-file newline', () => {
    const parsed = parsePatchHunks([
      'diff --git a/f.txt b/f.txt',
      'index 1..2 100644',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,3 +1,3 @@',
      ' a',
      ' b',
      '-c',
      '\\ No newline at end of file',
      '+C',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    // 只选 '+C'：'-c' 会变成「无换行」的上下文，而它后面还有新增行，补丁自相矛盾。
    // 这里必须拒绝，而不是改动未选中的换行字节。
    expect(buildPartialHunkPatch(parsed, 0, [4])).toMatchObject({ ok: false, patch: '' })
    expect(buildPartialHunkPatch(parsed, 0, [4]).reason).toContain('换行')
    // 把删除和新增一起选中则成立。
    expect(buildPartialHunkPatch(parsed, 0, [2, 4]).ok).toBe(true)
  })

  it('rejects invalid selections before building anything', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const reason = (selected) => buildPartialHunkPatch(parsed, 0, selected).reason
    expect(reason([])).toContain('请先选择')
    expect(reason(undefined)).toContain('请先选择')
    expect(reason([0])).toContain('只能选择新增行或删除行')
    expect(reason([99])).toContain('已变化')
    expect(reason([-1])).toContain('已变化')
    expect(reason([1.5])).toContain('已变化')
    expect(reason([3, 3])).toContain('已变化')
    // 标记行不是可选行：它的下标可以被回传，但必须拒绝。
    const withMarker = parsePatchHunks(['diff --git a/f.txt b/f.txt', 'index 1..2 100644', '--- a/f.txt', '+++ b/f.txt', '@@ -1 +1 @@', '-x', '\\ No newline at end of file', '+y', ''].join('\n'))
    expect(buildPartialHunkPatch(withMarker, 0, [1]).reason).toContain('只能选择新增行或删除行')
    // 不存在的块同样拒绝。
    expect(buildPartialHunkPatch(parsed, 4, [3]).reason).toContain('已不存在')
  })

  it('enforces the per-request selection limit', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const selected = Array.from({ length: MAX_SELECTED_LINES + 1 }, (_, index) => index)
    expect(buildPartialHunkPatch(parsed, 0, selected).reason).toContain(`最多按行暂存 ${MAX_SELECTED_LINES} 行`)
  })
})

describe('expectedIndexContent', () => {
  // replaceDiff 的块：@@ -10,5 +10,6 @@，旧侧 a b c d e。
  const oldContent = [...Array.from({ length: 9 }, (_, index) => `x${index + 1}`), 'a', 'b', 'c', 'd', 'e'].join('\n') + '\n'

  it('replaces the declared old range with the partial new side at exact line numbers', () => {
    const parsed = parsePatchHunks(replaceDiff)
    // 只选 +D：旧侧 a b c d e -> 新侧 a b c D d e。
    const partial = buildPartialHunkPatch(parsed, 0, [4])
    const expected = expectedIndexContent(oldContent, partial)
    expect(expected.ok, expected.reason).toBe(true)
    expect(expected.content).toBe([...Array.from({ length: 9 }, (_, index) => `x${index + 1}`), 'a', 'b', 'c', 'D', 'd', 'e'].join('\n') + '\n')
  })

  it('refuses to compute a target when the index content does not match the diff hunk', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [4])
    const changedIndex = oldContent.replace('\nc\n', '\nCHANGED\n')
    expect(expectedIndexContent(changedIndex, partial)).toMatchObject({ ok: false, content: '' })
    expect(expectedIndexContent(changedIndex, partial).reason).toContain('索引内容与 Diff 不一致')
    // 旧侧内容正确但行数/位置不对：同样拒绝，而不是按上下文猜。
    expect(expectedIndexContent(oldContent.replace(/\n$/, ''), partial).ok).toBe(false)
  })

  it('preserves CRLF and the missing final newline in the expected target', () => {
    const crlf = parsePatchHunks([
      'diff --git a/crlf.txt b/crlf.txt',
      'index 1..2 100644',
      '--- a/crlf.txt',
      '+++ b/crlf.txt',
      '@@ -1,3 +1,4 @@',
      ' one\r',
      '-two\r',
      '+two changed\r',
      ' three\r',
      '+four\r',
      '',
    ].join('\n'))
    const crlfOld = 'one\r\ntwo\r\nthree\r\n'
    const crlfPartial = buildPartialHunkPatch(crlf, 0, [4])
    expect(expectedIndexContent(crlfOld, crlfPartial).content).toBe('one\r\ntwo\r\nthree\r\nfour\r\n')

    const noEol = parsePatchHunks([
      'diff --git a/no-eol.txt b/no-eol.txt',
      'index 1..2 100644',
      '--- a/no-eol.txt',
      '+++ b/no-eol.txt',
      '@@ -1,2 +1,2 @@',
      ' gamma',
      '-delta',
      '\\ No newline at end of file',
      '+DELTA',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    const noEolPartial = buildPartialHunkPatch(noEol, 0, [1, 3])
    expect(expectedIndexContent('gamma\ndelta', noEolPartial).content).toBe('gamma\nDELTA')
    // 只删最后一行：新内容恢复结尾换行。
    const deleteOnly = buildPartialHunkPatch(noEol, 0, [1])
    expect(expectedIndexContent('gamma\ndelta', deleteOnly).content).toBe('gamma\n')
  })

  it('refuses a new-side no-newline marker that is not at the end of the file', () => {
    const parsed = parsePatchHunks([
      'diff --git a/f.txt b/f.txt',
      'index 1..2 100644',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,2 +1,3 @@',
      ' a',
      ' b',
      '+c',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    const partial = buildPartialHunkPatch(parsed, 0, [2])
    expect(partial.ok).toBe(true)
    const expected = expectedIndexContent('a\nb\nd\n', partial)
    expect(expected.ok).toBe(false)
    expect(expected.reason).toContain('索引内容与 Diff 不一致')
  })

  it('handles an empty old file and deleting every line', () => {
    const added = parsePatchHunks([
      'diff --git a/empty.txt b/empty.txt',
      'index e69de29..1111111 100644',
      '--- a/empty.txt',
      '+++ b/empty.txt',
      '@@ -0,0 +1,2 @@',
      '+a',
      '+b',
      '',
    ].join('\n'))
    const addedPartial = buildPartialHunkPatch(added, 0, [1])
    expect(expectedIndexContent('', addedPartial).content).toBe('b\n')

    const deleted = parsePatchHunks([
      'diff --git a/gone.txt b/gone.txt',
      'index 1111111..e69de29 100644',
      '--- a/gone.txt',
      '+++ b/gone.txt',
      '@@ -1,2 +0,0 @@',
      '-a',
      '-b',
      '',
    ].join('\n'))
    const deletedPartial = buildPartialHunkPatch(deleted, 0, [0, 1])
    expect(expectedIndexContent('a\nb\n', deletedPartial).content).toBe('')
  })
})

describe('hunk line locator validation', () => {
  const snapshot = 'a'.repeat(64)
  const hunk = { index: 1, range: '@@ -28,7 +28,7 @@', contentHash: 'b'.repeat(64) }

  it('accepts a narrow locator and sorts line indices for the main process', () => {
    expect(normalizeHunkLineLocator({ path: 'src/app.js', snapshot, hunk, lines: [4, 2] })).toEqual({
      ok: true,
      reason: '',
      path: 'src/app.js',
      snapshot,
      hunk,
      lines: [2, 4],
    })
  })

  it('rejects line lists that are empty, duplicated, out of range or oversized', () => {
    const valid = { path: 'src/app.js', snapshot, hunk, lines: [1] }
    expect(normalizeHunkLineLocator({ ...valid, lines: [] }).reason).toContain('请先选择')
    expect(normalizeHunkLineLocator({ ...valid, lines: undefined }).reason).toContain('请先选择')
    expect(normalizeHunkLineLocator({ ...valid, lines: [1, 1] }).reason).toContain('已变化')
    expect(normalizeHunkLineLocator({ ...valid, lines: [-1] }).reason).toContain('已变化')
    expect(normalizeHunkLineLocator({ ...valid, lines: [1.5] }).reason).toContain('已变化')
    expect(normalizeHunkLineLocator({ ...valid, lines: ['1'] }).reason).toContain('已变化')
    expect(normalizeHunkLineLocator({ ...valid, lines: Array.from({ length: MAX_SELECTED_LINES + 1 }, (_, index) => index) }).reason).toContain('最多按行暂存')
  })

  it('rejects renderer-supplied patches, commands and extra fields', () => {
    const valid = { path: 'src/app.js', snapshot, hunk, lines: [1] }
    expect(normalizeHunkLineLocator({ ...valid, patch: 'x' }).reason).toContain('不支持的内容')
    expect(normalizeHunkLineLocator({ ...valid, argv: ['apply'] }).reason).toContain('不支持的内容')
    expect(normalizeHunkLineLocator({ ...valid, hunk: { ...hunk, header: '@@ -28,7 +28,7 @@' } }).reason).toContain('不支持的内容')
    expect(normalizeHunkLineLocator({ ...valid, path: '../escape.txt' }).reason).toContain('相对路径')
    expect(normalizeHunkLineLocator({ ...valid, snapshot: 'nope' }).reason).toContain('Diff 版本标识')
    expect(normalizeHunkLineLocator(null)).toMatchObject({ ok: false, path: '', hunk: null, lines: [] })
  })

  it('names the unstaging direction in its validation messages', () => {
    const valid = { path: 'src/app.js', snapshot, hunk, lines: [1] }
    expect(normalizeHunkLineLocator({ ...valid, lines: [] }, 'unstage').reason).toContain('要取消暂存')
    expect(normalizeHunkLineLocator({ ...valid, patch: 'x' }, 'unstage').reason).toContain('按行取消暂存请求')
    expect(normalizeHunkLineLocator(null, 'unstage').reason).toContain('缺少按行取消暂存的选择')
    expect(normalizeHunkLines(Array.from({ length: MAX_SELECTED_LINES + 1 }, (_, index) => index), 'unstage').reason).toContain('最多按行取消暂存')
    expect(normalizeHunkLines([2, 1], 'unstage')).toEqual({ ok: true, reason: '', lines: [1, 2] })
    // 暂存方向仍然使用原来的文案。
    expect(normalizeHunkLineLocator({ ...valid, lines: [] }, 'stage').reason).toContain('要暂存的新增行')
  })
})

describe('diff index new hash', () => {
  it('extracts the abbreviated index-side object ID for the staged area', () => {
    expect(diffIndexNewHash(['diff --git a/f b/f', 'index abc1234..def5678 100644', '--- a/f', '+++ b/f'])).toBe('def5678')
    expect(diffIndexNewHash(['index 1111111..2222222 100644', 'x'])).toBe('2222222')
    expect(diffIndexNewHash(['diff --git a/f b/f'])).toBe('')
    expect(diffIndexNewHash(null)).toBe('')
  })
})

describe('buildPartialHunkPatch (unstage direction)', () => {
  it('withdraws only the selected addition and keeps unselected additions in the index', () => {
    const parsed = parsePatchHunks(replaceDiff)
    // 只选 +D：未选中的 -c 丢弃（删除仍然暂存），未选中的 +C 变成上下文（留在索引）。
    const partial = buildPartialHunkPatch(parsed, 0, [4], 'unstage')
    expect(partial).toMatchObject({ ok: true, reason: '', oldStart: 10, oldLines: 5, newStart: 10, newLines: 6 })
    expect(bodyOf(partial.patch)).toEqual(['@@ -10,5 +10,6 @@', ' a', ' b', ' C', '+D', ' d', ' e', ''])
    expect(partial.patch).not.toContain('+C')
    expect(partial.patch).not.toContain('function keep')
  })

  it('restores only the selected deletion and keeps unselected additions staged', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [2], 'unstage')
    expect(bodyOf(partial.patch)).toEqual(['@@ -10,7 +10,6 @@', ' a', ' b', '-c', ' C', ' D', ' d', ' e', ''])
  })

  it('withdraws a selected addition beside its unselected deletion', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [3], 'unstage')
    expect(bodyOf(partial.patch)).toEqual(['@@ -10,5 +10,6 @@', ' a', ' b', '+C', ' D', ' d', ' e', ''])
  })

  it('produces the original body when every changed line is selected', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [2, 3, 4], 'unstage')
    expect(bodyOf(partial.patch)).toEqual(['@@ -10,5 +10,6 @@', ' a', ' b', '-c', '+C', '+D', ' d', ' e', ''])
  })

  it('keeps the no-newline marker with the side it belongs to', () => {
    const parsed = parsePatchHunks([
      'diff --git a/f.txt b/f.txt',
      'index 1..2 100644',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,2 +1,2 @@',
      ' alpha',
      '-beta',
      '\\ No newline at end of file',
      '+BETA',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    // 只撤回新增的 BETA：beta 的删除仍然暂存，索引恢复成带结尾换行的 alpha。
    const partial = buildPartialHunkPatch(parsed, 0, [3], 'unstage')
    expect(partial).toMatchObject({ ok: true, oldLines: 1, newLines: 2 })
    expect(partial.patch).toContain('+BETA\n\\ No newline at end of file')
    expect(partial.patch).not.toContain('-beta')
    // 只撤回删除的 beta：未选中的 +BETA 会变成「无换行」上下文，后面不能再有行。
    const refused = buildPartialHunkPatch(parsed, 0, [1], 'unstage')
    expect(refused.ok).toBe(false)
    expect(refused.reason).toContain('换行')
  })

  it('uses the direction-specific rejection messages', () => {
    const parsed = parsePatchHunks(replaceDiff)
    expect(buildPartialHunkPatch(parsed, 0, [], 'unstage').reason).toContain('要取消暂存的新增行')
    expect(buildPartialHunkPatch(parsed, 0, [0], 'unstage').reason).toContain('不能单独取消暂存')
    expect(buildPartialHunkPatch(parsed, 0, [], 'stage').reason).toContain('要暂存的新增行')
  })
})

describe('expectedIndexContent (unstage direction)', () => {
  // 索引当前内容 = 已暂存的 a b C D d e（+D 与 +C 已暂存，c 已删除）。
  const indexContent = [...Array.from({ length: 9 }, (_, index) => `x${index + 1}`), 'a', 'b', 'C', 'D', 'd', 'e'].join('\n') + '\n'
  const prefix = Array.from({ length: 9 }, (_, index) => `x${index + 1}`)

  it('computes the target from the index side, not from HEAD', () => {
    const parsed = parsePatchHunks(replaceDiff)
    // 撤回 +D：D 从索引消失，c 的删除仍然暂存。
    expect(expectedIndexContent(indexContent, buildPartialHunkPatch(parsed, 0, [4], 'unstage'), 'unstage')).toMatchObject({
      ok: true,
      content: [...prefix, 'a', 'b', 'C', 'd', 'e'].join('\n') + '\n',
    })
    // 撤回 -c：c 回到索引，C 与 D 保持已暂存。
    expect(expectedIndexContent(indexContent, buildPartialHunkPatch(parsed, 0, [2], 'unstage'), 'unstage').content)
      .toBe([...prefix, 'a', 'b', 'c', 'C', 'D', 'd', 'e'].join('\n') + '\n')
    // 撤回 +C：C 消失，D 保持已暂存。
    expect(expectedIndexContent(indexContent, buildPartialHunkPatch(parsed, 0, [3], 'unstage'), 'unstage').content)
      .toBe([...prefix, 'a', 'b', 'D', 'd', 'e'].join('\n') + '\n')
  })

  it('refuses a target when the index blob does not match the diff new side', () => {
    const parsed = parsePatchHunks(replaceDiff)
    const partial = buildPartialHunkPatch(parsed, 0, [4], 'unstage')
    const drifted = indexContent.replace('\nD\n', '\nCHANGED\n')
    expect(expectedIndexContent(drifted, partial, 'unstage')).toMatchObject({ ok: false, content: '' })
    expect(expectedIndexContent(drifted, partial, 'unstage').reason).toContain('索引内容与 Diff 不一致')
    // 暂存方向用同样的内容会先校验旧侧，同样拒绝。
    expect(expectedIndexContent(indexContent, partial, 'stage').ok).toBe(false)
  })

  it('preserves the missing final newline when restoring the last line', () => {
    const parsed = parsePatchHunks([
      'diff --git a/no-eol.txt b/no-eol.txt',
      'index 1..2 100644',
      '--- a/no-eol.txt',
      '+++ b/no-eol.txt',
      '@@ -1,2 +1,2 @@',
      ' gamma',
      '-delta',
      '\\ No newline at end of file',
      '+DELTA',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    // 撤回新增：索引变成带结尾换行的 gamma。
    expect(expectedIndexContent('gamma\nDELTA', buildPartialHunkPatch(parsed, 0, [3], 'unstage'), 'unstage').content).toBe('gamma\n')
    // 再撤回删除：delta 不带结尾换行地回到索引。
    const restore = parsePatchHunks([
      'diff --git a/no-eol.txt b/no-eol.txt',
      'index 1..2 100644',
      '--- a/no-eol.txt',
      '+++ b/no-eol.txt',
      '@@ -1,2 +1 @@',
      ' gamma',
      '-delta',
      '\\ No newline at end of file',
      '',
    ].join('\n'))
    const partial = buildPartialHunkPatch(restore, 0, [1], 'unstage')
    expect(partial.ok, partial.reason).toBe(true)
    expect(expectedIndexContent('gamma\n', partial, 'unstage').content).toBe('gamma\ndelta')
  })
})
