import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFilter, parseSync, Visitor } from 'vite'
import { configDefaults } from 'vitest/config'

const isTest = createFilter(configDefaults.include.map(glob => 'tests/' + glob), configDefaults.exclude, { resolve: false })
const readSource = file => readFileSync(file, 'utf8')
// The Electron probe loads dist/index.html without importing the renderer.
const workbenchInputs = new Set(['src/main.jsx', 'src/workbench-ui.jsx', 'src/styles.css', 'src/workspace.css', 'src/file-paging.css'])

// Vitest's import graph misses require() calls in the main process. Parse
// literal paths without loading the app, test fixtures or repository code.
function dependencies(file, source) {
  const paths = new Set()
  const directory = posix.dirname(file)
  function add(value) {
    if (typeof value === 'string' && value.startsWith('.')) paths.add(posix.join(directory, value))
  }
  const declaration = node => add(node.source?.value)
  const parsed = parseSync(file, source)
  if (parsed.errors.length) throw new Error(file + ': ' + parsed.errors[0].message)
  new Visitor({
    ImportDeclaration: declaration,
    ExportNamedDeclaration: declaration,
    ExportAllDeclaration: declaration,
    ImportExpression: declaration,
    CallExpression(node) {
      const [first, ...rest] = node.arguments
      if (node.callee.name === 'require') add(first?.value)
      if (!file.startsWith('tests/')) return
      if (['runProbe', 'runElectronProbe'].includes(node.callee.name) && typeof first?.value === 'string') {
        paths.add(posix.join('tests/support', first.value))
      }
      // Probes and CLI fixtures locate files relative to a known directory.
      if (node.callee.object?.name !== 'path' || !['join', 'resolve'].includes(node.callee.property?.name)) return
      const base = first?.name === '__dirname' ? directory : ['root', 'rootDirectory'].includes(first?.name) ? '.' : null
      if (base && rest.every(part => typeof part.value === 'string')) {
        paths.add(posix.join(base, ...rest.map(part => part.value)))
      }
    },
  }).visit(parsed.program)
  return paths
}

function includeImporters(affected, files, read) {
  const parents = new Map()
  for (const file of files) {
    if (!/^(src|electron|tests|scripts)\/.*\.[cm]?[jt]sx?$/.test(file)) continue
    for (const child of dependencies(file, read(file))) {
      if (!parents.has(child)) parents.set(child, [])
      parents.get(child).push(file)
    }
  }
  // A Set iterator also visits newly added importers and stops at cycles.
  for (const path of affected) {
    for (const parent of parents.get(path) || []) affected.add(parent)
  }
}

export function selectTests(changed, files, read = readSource) {
  const affected = new Set(changed)
  if (changed.some(path => /^(src|electron|scripts|tests\/support|public)\//.test(path))) {
    includeImporters(affected, files, read)
  }
  const docs = changed.some(path => /^(docs\/|openspec\/|README|CONTRIBUTING)/.test(path))
  const release = changed.some(path => /^(\.github\/|scripts\/|build\/|\.node-version|package(?:-lock)?\.json$|vite\.config\.)/.test(path))
  if (changed.some(path => path.endsWith('.css'))) affected.add('tests/ui/style-contracts.test.cjs')
  if (changed.some(path => workbenchInputs.has(path))) affected.add('tests/ui/workbench-window.test.cjs')
  if (changed.includes('docs/size-and-performance.md')) affected.add('tests/release/size-performance-report.test.mjs')
  if (changed.some(path => ['docs/ci-cd.md', 'docs/releasing.md', 'CONTRIBUTING.md'].includes(path))) {
    affected.add('tests/release/ci-cd-workflows.test.cjs')
  }
  if (changed.includes('electron/preload.cjs')) affected.add('tests/ui/electron-launch.test.cjs')
  return files.filter(file => isTest(file) && (affected.has(file) || (docs && file.startsWith('tests/docs/')) ||
    (release && file.startsWith('tests/release/')))).sort()
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true })
}
const names = (...args) => git(...args).split('\0').filter(Boolean)
const diffNames = ref => names('diff', '--no-renames', '--name-only', '-z', ref, '--')

function changedFiles(branch) {
  const pending = [...diffNames('--cached'), ...names('ls-files', '-z', '--modified', '--others', '--exclude-standard')]
  // Keep the edit loop local. On a clean branch, include committed changes.
  if (!pending.length || branch) {
    const base = git('for-each-ref', '--format=%(refname)', 'refs/heads/main', 'refs/remotes/origin/main').trim().split(/\s/)[0]
    if (!base) throw new Error('需要本地 main 或 origin/main 才能对比分支。可用 npm test -- 测试路径 指定测试。')
    pending.push(...diffNames(base + '...HEAD'))
  }
  return [...new Set(pending)]
}

function main(args) {
  const changed = changedFiles(args.includes('--branch'))
  const extra = args.filter(arg => !['--list', '--branch'].includes(arg)).map(arg => posix.normalize(arg.replaceAll('\\', '/')))
  if (!changed.length && !extra.length) return console.log('工作树和分支都没有改动，本轮未运行用例。')
  const files = names('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'src', 'electron', 'scripts', 'tests')
    .filter(file => lstatSync(file, { throwIfNoEntry: false })?.isFile())
  for (const test of extra) {
    if (!isTest(test) || !files.includes(test)) throw new Error('找不到指定的测试文件 ' + test)
  }
  const selected = new Set([...selectTests(changed, files), ...extra])
  console.log('本地快测 · ' + changed.length + ' 个改动路径 · ' + selected.size + ' 个测试文件')
  console.log('跨进程和动态读取请按需补测，例如 npm test -- tests/ui/workspace-main.test.cjs。完整回归由 CI 执行。')
  if (!selected.size) {
    console.error('未找到关联测试，请用 npm run test:changed -- 测试文件路径 补充验证。')
    process.exitCode = 1
    return
  }
  if (args.includes('--list')) return console.log([...selected].join('\n'))
  const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...selected], { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
