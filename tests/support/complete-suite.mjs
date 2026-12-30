// Called only by --mergeReports. Discover the complete suite independently
// of the downloaded reports so a missing shard cannot be mistaken for green.
export default class CompleteSuite {
  onInit(vitest) {
    this.vitest = vitest
  }

  async onTestRunStart(reported) {
    const coverage = this.vitest.state.blobs?.coverages
    if (!coverage?.length || coverage.some(map => !map || !Object.keys(map).length)) {
      throw new Error('Missing coverage data in Vitest report')
    }
    const expected = await this.vitest.globTestSpecifications()
    const files = new Set(expected.map(spec => spec.moduleId))
    if (!files.size || files.size !== expected.length) throw new Error('Empty or overlapping test groups')
    for (const spec of reported) {
      if (!files.delete(spec.moduleId)) throw new Error('Duplicate or unexpected test report for ' + spec.moduleId)
    }
    if (files.size) throw new Error('Missing test reports for ' + [...files].join(', '))
    console.log('Verified reports for all ' + expected.length + ' test files')
  }
}
