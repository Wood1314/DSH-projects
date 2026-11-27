import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ProjectStore, workerKey, THREAD_STATES } from '../lib/store.js'
import { Actions } from '../lib/actions.js'
import { TaskWatchdog, STALL_MS } from '../lib/watchdog.js'
import { STATE_LABEL } from '../lib/protocol.js'

// 手动控制 (paused / stopped): the owner can pause a working task, resume it with what happened meanwhile,
// or stop it outright; an executor cannot write those states, and the watchdog leaves a paused or stopped
// task alone. Detection and the guards are code, not model judgement.

const MINUTE = 60_000

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mira-task-control-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(join(root, 'data'), { warn() {} })
  store.load()
  let clock = Date.now()
  const append = store.append.bind(store)
  store.append = (projectId, event) => append(projectId, { at: clock, ...event })
  const scheduled = []
  const delivered = []
  const driver = {
    controller: {},
    status: () => 'idle',
    deliver: (event, reason) => delivered.push({ event, reason }),
    schedule: (projectId, key, reason) => scheduled.push({ projectId, key, reason }),
  }
  const actions = new Actions(store, driver)
  const { projectId } = actions.createProject({ name: '插件' })
  const project = store.get(projectId)
  const { threadId } = actions.openThread(project, { title: '改造任务状态管理', brief: '让卡片不再挂着进行中' })
  const key = workerKey(threadId)
  return {
    store, driver, actions, scheduled, delivered, project, projectId, threadId, key,
    thread: () => project.threads.get(threadId),
    advance: ms => { clock += ms },
    watchdog: new TaskWatchdog({ store, driver, actions, logger: { warn() {} }, now: () => clock }),
  }
}

test('the owner pauses a working task and its executor is not written to by anyone else', t => {
  const f = setup(t)
  assert.ok(THREAD_STATES.includes('paused') && THREAD_STATES.includes('stopped'))
  assert.equal(STATE_LABEL.paused, '已暂停')
  assert.equal(STATE_LABEL.stopped, '已停止')

  const { busy } = f.actions.pauseTask({ projectId: f.projectId, threadId: f.threadId })
  assert.equal(busy, false)
  assert.equal(f.thread().state, 'paused')
  const paused = f.project.events.findLast(e => e.type === 'thread.updated' && e.patch?.state === 'paused')
  assert.deepEqual(paused.by, { kind: 'human', id: 'owner' })

  // Only a working task can be paused: one waiting for review is the owner's to accept, not to pause.
  assert.throws(() => f.actions.pauseTask({ projectId: f.projectId, threadId: f.threadId }), /只有进行中的任务能暂停/)

  // The owner may also arrive through the generic route the page uses.
  f.actions.ownerUpdateThread({ projectId: f.projectId, threadId: f.threadId, state: 'working' })
  assert.equal(f.thread().state, 'working')
})

test('resuming wakes the executor once, carrying what happened while the task was paused', t => {
  const f = setup(t)
  f.actions.pauseTask({ projectId: f.projectId, threadId: f.threadId })
  // Something the owner said while the task was paused: the resumed executor is told about it.
  f.actions.ownerPost({ projectId: f.projectId, threadId: f.threadId, text: '记得把单测也补上' })

  const result = f.actions.resumeTask({ projectId: f.projectId, threadId: f.threadId })
  assert.deepEqual(result, { ok: true })
  assert.equal(f.thread().state, 'working')
  const released = f.project.events.findLast(e => e.type === 'thread.released' && e.threadId === f.threadId)
  assert.deepEqual(released.to, [f.key], 'the executor is woken through its inbox')
  assert.equal(released.facts.ownerMessages, 1, 'the facts count what happened while paused')
  assert.equal(f.actions.resumeTask({ projectId: f.projectId, threadId: f.threadId }).unchanged, true, 'resuming a task that is not paused is a no-op')
})

test('stopping a task retires what waits on the owner and never conflicts with archiving', t => {
  const f = setup(t)
  f.actions.requestDecision(f.project, f.key, { question: '先做哪个', options: [{ label: 'A' }, { label: 'B' }] })
  assert.equal(f.store.pendingDecisions(f.project, f.threadId).length, 1)

  const { ok } = f.actions.stopTask({ projectId: f.projectId, threadId: f.threadId })
  assert.equal(ok, true)
  assert.equal(f.thread().state, 'stopped')
  assert.equal(f.thread().resolved, false, 'stopping is not archiving: the record stays on the list')
  assert.equal(f.store.pendingDecisions(f.project, f.threadId).length, 0, 'nothing waits on the owner in a stopped task')
  assert.equal(f.actions.stopTask({ projectId: f.projectId, threadId: f.threadId }).unchanged, true)

  f.actions.ownerUpdateThread({ projectId: f.projectId, threadId: f.threadId, resolved: true })
  assert.equal(f.thread().resolved, true, 'a stopped task can still be archived')
  assert.throws(() => f.actions.stopTask({ projectId: f.projectId, threadId: f.threadId }), /已经结束/)
})

test('an executor cannot write paused or stopped', t => {
  const f = setup(t)
  for (const state of ['paused', 'stopped']) {
    assert.throws(() => f.actions.updateCard(f.project, f.key, { state }), /由用户设置/, `update_card rejects ${state}`)
  }
  // The owner can, through the same route the page's buttons use.
  f.actions.ownerUpdateThread({ projectId: f.projectId, threadId: f.threadId, state: 'paused' })
  assert.equal(f.thread().state, 'paused')
  f.actions.ownerUpdateThread({ projectId: f.projectId, threadId: f.threadId, state: 'stopped' })
  assert.equal(f.thread().state, 'stopped')
})

test('the watchdog leaves a paused or stopped task alone', async t => {
  const f = setup(t)
  f.actions.pauseTask({ projectId: f.projectId, threadId: f.threadId })
  f.advance(STALL_MS * 3)
  assert.deepEqual(await f.watchdog.tick(), { nudged: 0, failed: 0 }, 'a paused task is not nudged or failed')
  assert.equal(f.thread().state, 'paused')

  f.actions.resumeTask({ projectId: f.projectId, threadId: f.threadId })
  f.advance(STALL_MS + 1_000)
  assert.equal((await f.watchdog.tick()).nudged, 1, 'a resumed task is picked up like any working one')

  f.actions.stopTask({ projectId: f.projectId, threadId: f.threadId })
  f.advance(STALL_MS * 3)
  assert.deepEqual(await f.watchdog.tick(), { nudged: 0, failed: 0 }, 'a stopped task is never woken again')
})

test('the owner can wake a quiet task right away instead of waiting for the threshold', t => {
  const f = setup(t)
  const result = f.actions.nudgeTask({ projectId: f.projectId, threadId: f.threadId })
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(f.scheduled, [{ projectId: f.projectId, key: f.key, reason: 'nudge' }])

  f.driver.status = () => 'running'
  assert.equal(f.actions.nudgeTask({ projectId: f.projectId, threadId: f.threadId }).unchanged, true, 'a running task needs no nudge')
  f.driver.status = () => 'idle'
  f.actions.pauseTask({ projectId: f.projectId, threadId: f.threadId })
  assert.throws(() => f.actions.nudgeTask({ projectId: f.projectId, threadId: f.threadId }), /只有进行中的任务能补叫/)
})
