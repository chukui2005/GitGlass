import { buildApplication } from './probe-runner.cjs'

// One fresh dist/ for all the windows selected in this Vitest invocation.
export default function setup() {
  console.log('Building the renderer for Electron tests')
  buildApplication()
}
