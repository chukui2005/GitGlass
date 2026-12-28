const fs = require('node:fs')
const { safeRelative, localPath, readRegular } = require('./conflict-file.cjs')
const { fileArgs } = require('./file-args.mjs')
const { redactCredentials } = require('./git-command-service.cjs')

const limit = 4 * 1024 * 1024
const pixels = 8 * 1024 * 1024
const tooLarge = '图片过大。单张不超过 4 MiB，画布不超过 838 万像素。'
const unsupported = '无法显示这张图片。请选择有效的静态 PNG 或 JPEG 文件。'
const unavailable = '无法安全读取图片。请检查文件类型、链接及当前版本后重试。'
const env = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' }
const png = Buffer.from('89504e470d0a1a0a', 'hex')
const validPath = name => safeRelative(name) && name === redactCredentials(name) &&
  !name.split('/').some(part => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))

// Only pass static raster images to Chromium. Inspect dimensions before the
// renderer decodes the pixels, including files with a misleading extension.
function pngSize(bytes) {
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null
  let data = false
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset)
    const tag = bytes.toString('latin1', offset + 4, offset + 8)
    offset += size + 12
    if (tag === 'IHDR' || tag === 'acTL' || tag === 'fcTL' || tag === 'fdAT') return null
    if (tag === 'IDAT' && size) data = true
    if (tag === 'IEND') {
      if (!data || size || offset !== bytes.length) return null
      return { type: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
  }
  return null
}

function jpegSize(bytes) {
  if (bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null
  let frame = null
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return null
    while (bytes[offset] === 0xff) offset++
    if (offset + 3 >= bytes.length) return null
    const marker = bytes[offset++]
    const size = bytes.readUInt16BE(offset)
    if (size < 2 || offset + size > bytes.length - 2) return null
    if (marker === 0xda) return frame
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) {
      if (marker > 0xc2 || size < 8 || frame) return null
      frame = { type: 'jpeg', height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) }
    }
    offset += size
  }
  return null
}

function raster(bytes) {
  if (bytes.length < 24) throw new Error(unsupported)
  const frame = bytes.subarray(0, 8).equals(png) ? pngSize(bytes) : jpegSize(bytes)
  if (!frame?.width || !frame.height) throw new Error(unsupported)
  const { type, width, height } = frame
  if (width > 8192 || height > 8192 || width * height > pixels) throw new Error(tooLarge)
  return { width, height, size: bytes.length, src: 'data:image/' + type + ';base64,' + bytes.toString('base64') }
}

async function metadata(commands, cwd, argv) {
  const { record, stdout } = await commands.runCapturingOutput({
    cwd, argv, source: 'background', intent: 'Resolve image comparison', env,
    maxOutputBytes: 16384, retainOutput: false,
  })
  if (!record.ok || record.outputTruncated || stdout.includes('\ufffd')) throw new Error(unavailable)
  return stdout
}

async function blob(commands, cwd, oid) {
  if (!oid) return null
  const { record, stdout } = await commands.runCapturingBytes({
    cwd, argv: ['cat-file', 'blob', oid], source: 'background', intent: 'Read image blob', env, maxOutputBytes: limit,
  })
  if (record.outputTruncated) throw new Error(tooLarge)
  if (!record.ok) throw new Error(unavailable)
  return raster(stdout)
}

// Resolve both object IDs in a single Git read. Only regular-file modes are
// accepted. The optional old name is a pathspec, never an object expression.
async function resolvePair(commands, cwd, { area, path, oldPath, sha }) {
  const history = area === 'commit'
  const working = area === 'unstaged'
  const argv = history ? ['diff-tree', '--root', '-r', '--no-commit-id', '--diff-merges=first-parent']
    : working ? ['diff'] : ['diff', '--cached']
  argv.push('--no-ext-diff', '--no-textconv', '--no-relative', '--no-color', '--raw', '--no-abbrev', '--find-renames', '-z')
  if (history) argv.push(sha)
  const paths = !working && oldPath ? [oldPath, path] : [path]
  const raw = await metadata(commands, cwd, fileArgs(argv, paths))
  if (!raw && working) {
    const other = await metadata(commands, cwd, fileArgs(['ls-files', '--others', '--exclude-standard', '-z'], [path]))
    if (other === path + '\0') return { before: null, after: null, local: true }
  }
  const [header, ...names] = raw.split('\0')
  const pair = /^:(100644|100755|000000) (100644|100755|000000) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) ([ADMR])\d*$/.exec(header)
  if (!pair || names.join('\0') !== paths.join('\0') + '\0' || (pair[5] === 'R') !== (paths.length === 2)) throw new Error(unavailable)
  const before = pair[1] === '000000' ? null : pair[3]
  const after = pair[2] === '000000' || working ? null : pair[4]
  return { before, after, local: working && pair[2] !== '000000' }
}

async function compareImages(repository, request) {
  const cwd = repository.cwd
  const { commands } = repository
  const { path, oldPath, area, sha } = request || {}
  if (!cwd || !['staged', 'unstaged', 'commit'].includes(area) || !validPath(path) ||
      !/\.(png|jpe?g)$/i.test(path) || (oldPath != null && !validPath(oldPath)) ||
      (area === 'commit' && (typeof sha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)))) {
    return { ok: false, reason: unavailable }
  }
  try {
    const pair = await resolvePair(commands, cwd, request)
    const before = await blob(commands, cwd, pair.before)
    let after = await blob(commands, cwd, pair.after)
    if (repository.cwd !== cwd || (commands.worktree && !commands.worktree.isCurrent())) throw new Error(unavailable)
    if (pair.local) {
      const file = localPath(cwd, path)
      if (fs.lstatSync(file).size > limit) throw new Error(tooLarge)
      after = raster(readRegular(file, limit).bytes)
    }
    if (!before && !after) throw new Error(unavailable)
    if (before && after && Math.max(before.width, after.width) * Math.max(before.height, after.height) > pixels) throw new Error(tooLarge)
    return { ok: true, before, after }
  } catch (error) {
    return { ok: false, reason: [tooLarge, unsupported].includes(error.message) ? error.message : unavailable }
  }
}

module.exports = { compareImages }
