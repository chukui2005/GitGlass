import { fileURLToPath } from 'node:url'
import { it, expect } from 'vitest'
import CompleteSuite from '../support/complete-suite.mjs'
import base from '../../vite.config.mjs'
import shard, { BalancedShards } from '../support/vitest-shard.config.mjs'

it('enforces thresholds after collecting coverage from identical test groups', () => {
  expect(shard.test.projects).toEqual(base.test.projects)
  expect(shard.test.coverage.include).toEqual(base.test.coverage.include)
  expect(shard.test.coverage.exclude).toEqual(base.test.coverage.exclude)
  expect(shard.test.coverage.thresholds).toBeUndefined()
  expect(base.test.coverage.thresholds).toEqual({ statements: 50, branches: 50, functions: 50, lines: 50 })
})

it('accepts one report per discovered file and rejects missing, repeated or unexpected files', async () => {
  const reporter = new CompleteSuite()
  const a = { moduleId: 'a' }
  const b = { moduleId: 'b' }
  const state = { blobs: { coverages: [{ file: {} }] } }
  reporter.onInit({ state, globTestSpecifications: async () => [a, b] })
  await expect(reporter.onTestRunStart([b, a])).resolves.toBeUndefined()
  await expect(reporter.onTestRunStart([a])).rejects.toThrow('Missing test reports for b')
  await expect(reporter.onTestRunStart([a, a])).rejects.toThrow('Duplicate')
  await expect(reporter.onTestRunStart([a, b, { moduleId: 'extra' }])).rejects.toThrow('unexpected')
  reporter.onInit({ state, globTestSpecifications: async () => [a, a] })
  await expect(reporter.onTestRunStart([a, a])).rejects.toThrow('overlapping')
})

it.each([null, {}])('rejects a report without coverage data (%j)', async coverage => {
  const reporter = new CompleteSuite()
  reporter.onInit({ state: { blobs: { coverages: [{ file: {} }, coverage] } } })
  await expect(reporter.onTestRunStart([])).rejects.toThrow('Missing coverage')
})

it('partitions files once regardless of discovery order', async () => {
  const specs = [
    'interactive-rebase.integration.test.cjs', 'line-stage.integration.test.cjs', 'batch-stage.integration.test.cjs',
  ].map(name => ({ project: { name: 'git' }, moduleId: fileURLToPath(new URL('../integration/' + name, import.meta.url)) }))
  const shard = (index, files) => new BalancedShards({ config: { shard: { count: 2, index } } }).shard(files)
  const first = await shard(1, specs)
  const second = await shard(2, [...specs].reverse())
  expect(first).not.toHaveLength(0)
  expect(second).not.toHaveLength(0)
  expect(first.length + second.length).toBe(specs.length)
  expect(await shard(1, [...specs].reverse())).toEqual(first)
  expect(new Set([...first, ...second])).toEqual(new Set(specs))
  const other = { ...specs[1], project: { name: 'windows' } }
  expect(await shard(1, [specs[0], other])).toHaveLength(1)
})
