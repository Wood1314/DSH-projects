import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('optional sidebar extension is placed between projects and recent', () => {
  const project = source.indexOf('!snap.projects.length ? h("div", { className: "mp-workspace-empty" }')
  const extension = source.indexOf('h(SidebarExtensions)', project)
  const recent = source.indexOf('recent.length ? h("div", { className: "mp-workspaces-head" }', project)
  assert.ok(project >= 0 && extension > project && recent > extension)
})

test('extension registry is optional and disposable', () => {
  assert.match(source, /const key = "__miraProjectsSidebarExtensions"/)
  assert.match(source, /return \(\) => \{ if \(rows\.delete\(id\)\)/)
  assert.match(source, /return rows\.length \? h\(React\.Fragment/)
})
