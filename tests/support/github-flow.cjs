/* global document, innerWidth, innerHeight */
const assert = require('node:assert/strict')
const hash = 'c86e4312d7ac347893a6ed68cf79836de68f1000'
const meta = { full_name: 'example/keyboard', default_branch: 'main' }
const pull = {
  number: 42, title: 'Keep focus on the selected file after a refresh', state: 'open', mergeable: true,
  mergeable_state: 'unstable', base: { repo: meta, ref: 'main', sha: 'd'.repeat(40) },
  head: { repo: meta, label: 'example:fix/keyboard-focus', sha: hash }, user: { login: 'reviewer' }, changed_files: 4, commits: 2,
}
const run = {
  id: 6, run_attempt: 1, run_number: 37, status: 'completed', name: 'Windows',
  display_title: pull.title, head_sha: hash, head_branch: 'fix/keyboard-focus', conclusion: 'failure',
}

function githubFixture(url, options) {
  assert.equal(options.method, 'GET')
  const prefix = 'https://api.github.com/repos/example/keyboard'
  assert.ok(url.startsWith(prefix))
  const fixtures = {
    '': meta, '/pulls?state=open&per_page=21': [pull], '/pulls/42': pull,
    ['/actions/runs?per_page=21&head_sha=' + hash]: { total_count: 1, workflow_runs: [run] },
    '/actions/runs/6': run,
    '/actions/runs/6/attempts/1/jobs?per_page=100': {
      total_count: 1, jobs: [{ id: 5, name: 'Quality (test and build)', conclusion: 'failure',
        steps: [{ name: 'Keyboard navigation', conclusion: 'failure' }] }],
    },
  }
  return Response.json(fixtures[url.slice(prefix.length)])
}

async function githubFlow({ stage, win, js, ready, click, shot }) {
  const small = stage.endsWith('en-US')
  win.setContentSize(small ? 1024 : 1366, small ? 680 : 800)
  const check = async label => {
    const fits = await js(() => {
      const el = document.querySelector('dialog[open]')
      const box = el.getBoundingClientRect()
      return box.left >= -1 && box.top >= -1 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1 &&
        [el, ...el.querySelectorAll('.gh-content,.gh-scroll,.gh-row,.gh-account')].every(x => x.scrollWidth <= x.clientWidth + 1)
    })
    assert.ok(fits, label)
    await shot(label)
  }
  await ready('.github-trigger:not(:disabled)')
  assert.ok(await js(() => {
    const el = document.querySelector('.github-trigger')
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
  }))
  await shot('workspace')
  await click('.github-trigger')
  await ready('.gh-form select')
  await check('connect')
  await click('.gh-form button[type=submit]')
  await ready('.gh-list button.gh-row')
  await check('pulls')
  await click('.gh-list button.gh-row')
  await ready('.gh-detail .gh-state[data-state=failure]')
  await check('pull')
  await click('.gh-detail .gh-row')
  await ready('.gh-detail button.gh-row')
  assert.match(await js(() => document.querySelector('.gh-detail').textContent), /Keyboard navigation/)
  await check('run')
  await click('.github-dialog .workspace-dialog-heading button:last-child')
}

module.exports = { githubFixture, githubFlow }
