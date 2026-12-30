const { isUtf8 } = require('node:buffer')
const maxFileBytes = 512 * 1024

function textProblem(bytes, maxLines = 30_000) {
  if (bytes.length > maxFileBytes) return 'limit'
  if (!isUtf8(bytes) || bytes.includes(0)) return 'binary'
  let lines = Number(bytes.length > 0 && bytes.at(-1) !== 10)
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) {
    if (++lines > maxLines) return 'limit'
  }
  return null
}

// Keep line terminators as part of their line. A missing final newline must
// travel with the selected edit. Limit the anchor search to a small window:
// when edits are too far apart to realign, show the remaining change as one
// block rather than allocating a quadratic table or writing a temporary diff.
function changedBlocks(current, historical) {
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || []
  const a = lines(current)
  const b = lines(historical)
  let endA = a.length
  let endB = b.length
  while (endA && endB && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const blocks = []
  let i = 0
  let j = 0
  let offset = 0
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) { offset += a[i++].length; j++; continue }
    let nextA = endA
    let nextB = endB
    if (blocks.length < 199) {
      search: for (let distance = 1; distance <= 64; distance++) {
        for (let skip = 0; skip <= distance; skip++) {
          const x = i + skip
          const y = j + distance - skip
          if (x < endA && y < endB && a[x] === b[y]) {
            nextA = x
            nextB = y
            break search
          }
        }
      }
    }
    const before = a.slice(i, nextA).join('')
    const after = b.slice(j, nextB).join('')
    const header = '@@ -' + (i + Number(nextA > i)) + ',' + (nextA - i) +
      ' +' + (j + Number(nextB > j)) + ',' + (nextB - j) + ' @@'
    blocks.push({ index: blocks.length, header, before, after, offset })
    offset += before.length
    i = nextA
    j = nextB
  }
  return blocks
}

module.exports = { changedBlocks, maxFileBytes, textProblem }
