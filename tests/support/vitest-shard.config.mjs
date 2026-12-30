import { stat } from 'node:fs/promises'
import { BaseSequencer } from 'vitest/node'
import base from '../../vite.config.mjs'

// Hash sharding put several of our slowest Git scenarios on one runner.
// Balance files by size within each project. Sort ties by path so every
// runner derives exactly the same partition, even on a cold cache.
export class BalancedShards extends BaseSequencer {
  async shard(files) {
    const { index, count } = this.ctx.config.shard
    const loads = new Map()
    const selected = []
    const sized = await Promise.all(files.map(async file => ({ file, bytes: (await stat(file.moduleId)).size })))
    sized.sort((a, b) => b.bytes - a.bytes || a.file.moduleId.localeCompare(b.file.moduleId, 'en'))
    for (const { file, bytes } of sized) {
      // Start each group on a different runner to spread its largest files.
      if (!loads.has(file.project.name)) loads.set(file.project.name, { sizes: Array(count).fill(0), offset: loads.size })
      const { sizes, offset } = loads.get(file.project.name)
      const part = sizes.indexOf(Math.min(...sizes))
      sizes[part] += bytes
      if ((part + offset) % count + 1 === index) selected.push(file)
    }
    return selected
  }
}

// A single file shard cannot satisfy a whole-repository threshold. Its blob
// includes V8 coverage. The required aggregate job uses the unmodified config.
export default {
  ...base,
  test: {
    ...base.test,
    sequence: { sequencer: BalancedShards },
    coverage: { ...base.test.coverage, thresholds: undefined, reporter: [] },
  },
}
