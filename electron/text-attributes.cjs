const attributes = ['binary', 'diff', 'text', 'filter', 'working-tree-encoding', 'ident', 'eol']

// A missing map means the response is incomplete. An explicit null value
// means that the file needs a special conversion we cannot reproduce.
function textAttributes(raw, names) {
  const fields = raw.split('\0')
  if (fields.pop() !== '' || fields.length !== names.length * attributes.length * 3) return null
  const byPath = new Map(names.map(name => [name, new Map()]))
  for (let i = 0; i < fields.length; i += 3) {
    const values = byPath.get(fields[i])
    const key = fields[i + 1]
    if (!values || !attributes.includes(key) || values.has(key)) return null
    values.set(key, fields[i + 2])
  }
  const result = new Map()
  for (const [name, values] of byPath) {
    if (values.size !== attributes.length) return null
    const off = key => ['unset', 'unspecified'].includes(values.get(key))
    const plain = ['binary', 'filter', 'working-tree-encoding', 'ident'].every(off) &&
      !['diff', 'text'].some(key => values.get(key) === 'unset')
    result.set(name, plain ? values.get('eol') : null)
  }
  return result
}

module.exports = { attributes, textAttributes }
