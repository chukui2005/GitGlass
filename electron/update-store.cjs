const fs = require('node:fs')
const { replaceJson } = require('./atomic-json.cjs')

// Allow for the cached manifest plus JSON escaping and OS encryption of a
// 65,536-code-unit draft. Apply the same bound in both directions.
const MAX_UPDATE_BYTES = 2 * 1024 * 1024
const READ_ERROR = '无法读取更新记录。请退出应用，备份并移走用户数据目录中的 updates.json 后重启。'
const WRITE_ERROR = '无法保存更新记录，请检查文件权限并重启应用。'

function readText(file) {
  let stat
  try { stat = fs.lstatSync(file) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (!stat.isFile() || stat.size > MAX_UPDATE_BYTES) throw new Error(READ_ERROR)
  const raw = fs.readFileSync(file, 'utf8')
  if (Buffer.byteLength(raw) > MAX_UPDATE_BYTES) throw new Error(READ_ERROR)
  return raw
}

class UpdateStore {
  constructor(file) {
    this.file = file
    this.raw = null
    this.unreadable = false
    this.value = { automatic: true, pending: null, resume: null }
    try {
      this.raw = readText(file)
      if (this.raw === null) return
      const saved = JSON.parse(this.raw)
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error(READ_ERROR)
      if (typeof saved.automatic === 'boolean') this.value.automatic = saved.automatic
      if (saved.pending && typeof saved.pending === 'object') this.value.pending = saved.pending
      this.value.resume = saved.resume ?? null
    } catch {
      // Missing preferences use defaults. Damaged ones might contain a draft
      // or a request to disable automatic checks. Do not overwrite either.
      this.unreadable = true
      this.value.automatic = false
    }
  }

  save(patch) {
    if (this.unreadable) throw new Error(READ_ERROR)
    const next = { ...this.value, ...patch }
    if (next.resume !== null && (next.resume?.version !== 2 || Object.hasOwn(next.resume, 'commitMessage'))) {
      throw new Error('上次更新的草稿尚未恢复，请先处理该记录。')
    }
    const json = JSON.stringify(next)
    if (Buffer.byteLength(json) > MAX_UPDATE_BYTES) throw new Error('更新记录超过本地保存上限。')
    // A second running window or a manual repair can change the on-disk
    // record. An obsolete in-memory preference write must leave it intact.
    if (readText(this.file) !== this.raw) throw new Error(WRITE_ERROR)
    replaceJson(this.file, json)
    this.raw = json
    this.value = next
  }
}

module.exports = { UpdateStore, MAX_UPDATE_BYTES, READ_ERROR }
