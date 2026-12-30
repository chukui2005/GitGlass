// The renderer previews these arguments. The main process always rebuilds them from validated paths.
export const stageLimits = { maxPaths: 200, maxTotalChars: 8192 }

// "--" ends option parsing, but Git can still interpret a filename like
// note[1].js as a pattern and touch note1.js on an entirely different page.
export function fileArgs(command, paths) {
  const literal = paths.some(file => file.startsWith(':') || /[*?[\\]/.test(file))
  return [...(literal ? ['--literal-pathspecs'] : []), ...command, '--', ...paths]
}

// Git can remove a tracked file when adding a replacement below that path.
// Check complete ancestors so "foo.txt" never masks the pair "foo", "foo/a".
export function* fileDirectoryPairs(entries) {
  for (const entry of entries.keys()) {
    for (let slash = entry.lastIndexOf('/'); slash > 0; slash = entry.lastIndexOf('/', slash - 1)) {
      const parent = entry.slice(0, slash)
      if (entries.has(parent)) yield [parent, entry]
    }
  }
}
