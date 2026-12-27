const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

// A failed write leaves the previous file and any concurrent writer alone.
function replaceJson(file, json) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, json, 'utf8')
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    fs.renameSync(temporary, file)
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }) } catch { /* retain original error */ }
    throw error
  }
}

module.exports = { replaceJson }
