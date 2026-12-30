import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { configDefaults } from 'vitest/config'

const gitTests = configDefaults.include.map(glob => 'tests/integration/' + glob)
const windowTests = ['tests/ui/**/*.{test,spec}.cjs']
// Source assertions, standalone fixtures and the packaged shell do not read dist/.
const withoutRenderer = [
  'tests/ui/{electron-shell,electron-launch,style-contracts,window-state}.test.cjs',
  'tests/ui/appearance-{system,titlebar}-window.test.cjs',
  'tests/ui/{batch-stage,history-row,history-workspace}-layout.test.cjs',
]

export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Separate shared libraries without pulling the on-demand dialogs
          // or their application dependencies into the first render.
          includeDependenciesRecursively: false,
          groups: [
            { name: 'react', test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
            { name: 'icons', test: /[\\/]node_modules[\\/]@phosphor-icons[\\/]/ },
          ],
        },
      },
    },
  },
  clearScreen: false,
  test: {
    globals: true,
    // Preserve Vitest's default discovery. Only Git repositories and native
    // windows need exclusive access to a runner. groupOrder prevents overlap.
    maxWorkers: 2,
    projects: [
      { extends: true, test: {
        name: 'light',
        exclude: [...configDefaults.exclude, ...gitTests, ...windowTests],
        sequence: { groupOrder: 1 },
      } },
      { extends: true, test: {
        name: 'serial',
        include: [...gitTests, ...withoutRenderer],
        fileParallelism: false,
        sequence: { groupOrder: 2 },
      } },
      { extends: true, test: {
        name: 'windows',
        include: windowTests,
        exclude: [...configDefaults.exclude, ...withoutRenderer],
        fileParallelism: false,
        globalSetup: ['./tests/support/build-renderer.mjs'],
        sequence: { groupOrder: 3 },
      } },
    ],
    // Integration tests shell out to real Git and the UI probes spawn Electron;
    // under `--coverage` every module they load is instrumented, so the 5 s
    // default is too tight on a cold CI runner. A timed-out test also skips its
    // own cleanup, which on Windows leaves a watched directory it cannot delete.
    // Individual tests keep their own shorter budgets where that helps.
    testTimeout: 20_000,
    // jsdom / jest-dom matchers for the files that opt in with
    // `// @vitest-environment jsdom`. The Electron probe tests keep the default
    // node environment, so the setup skips the React bits when there is no DOM.
    setupFiles: ['tests/support/jsdom-setup.mjs'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.{js,jsx}', 'electron/**/*.{cjs,mjs}'],
      // Only the two Electron entry points stay excluded: they run in a spawned
      // process, so in-process v8 coverage cannot see them (the UI probes launch
      // the real app instead). The renderer entry (src/main.jsx) used to be
      // excluded too; 0.6.5 split it into hooks + workbench-ui.jsx, and the
      // rendered tests now cover it, so it is measured like everything else.
      // See docs/archive/improvement-plan.md and docs/conventions.md.
      exclude: ['electron/main.cjs', 'electron/preload.cjs'],
      thresholds: { statements: 50, branches: 50, functions: 50, lines: 50 },
    },
  },
})
