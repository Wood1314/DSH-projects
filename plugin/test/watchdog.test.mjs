import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ProjectStore, COORDINATOR, workerKey } from '../lib/store.js'
import { Actions } from '../lib/actions.js'
import { Driver } from '../lib/driver.js'
import { renderItem } from '../lib/protocol.js'
import { TaskWatchdog, watchdogDue, taskFailedSummary, STALL_MS, RETRY_MS } from '../lib/watchdog.js'

// 看住任务 (watchdog.js): a task that is 「进行中」 while nobody runs it, or whose last wake failed, is picked up
// again by the platform — once, twice, then it is called failed and the owner is told. Detection is code, not a
// model: these tests move the clock and read the log, they do not ask a model anything.

const MINUTE = 60_000

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mira-watchdog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(join(root, 'data'), { warn() {} })
  store.load()
  let clock = Date.now()
  // The log is the clock here: every event is stamped with the test's time (the store lets an event bring its own).
  const append = store.append.bind(store)
  store.append = (projectId, event) => append(projectId, { at: clock, ...event })
  const delivered = []
  const driver = {
    controller: {},
    status: () => 'idle',
    deliver: (event, reason) => delivered.push({ event, reason }),
  }
  const actions = new Actions(store, driver)
  const { projectId } = actions.createProject({ name: '插件' })
  const project = store.get(projectId)
  const { threadId } = actions.openThread(project, { title: '装插件并更新文档', brief: '装好再改文档' })
  const key = workerKey(threadId)
  const warnings = []
  const watchdog = new TaskWatchdog({ store, driver, actions, logger: { warn: message => warnings.push(String(message)) }, now: () => clock, options })
  return {
    store, driver, actions, delivered, warnings, watchdog, project, projectId, threadId, key,
    thread: () => project.threads.get(threadId),
    advance: ms => { clock += ms },
    at: () => clock,
    newWatchdog: more => new TaskWatchdog({ store, driver, actions, logger: { warn() {} }, now: () => clock, options: { ...options, ...more } }),
  }
}

test('a working task nobody is running is nudged, called again, and only then called failed', async t => {
  const f = setup(t)
  assert.equal(f.thread().state, 'working')
  assert.deepEqual(await f.watchdog.tick(), { nudged: 0, failed: 0 }, 'a fresh task is not touched')

  f.advance(STALL_MS + 1_000)
  assert.equal((await f.watchdog.tick()).nudged, 1)
  const [first] = f.project.events.filter(event => event.type === 'task.nudged')
  assert.equal(first.reason, 'stalled')
  assert.equal(first.attempt, 1)
  assert.deepEqual(first.to, [f.key], 'the nudge is addressed to the task\'s own inbox')
  assert.equal(first.by.kind, 'system')
  assert.deepEqual(f.delivered.at(-1), { event: first, reason: 'watchdog' }, 'the executor is woken through the driver')
  assert.equal(f.thread().state, 'working', 'one call does not fail the task')

  assert.equal((await f.watchdog.tick()).nudged, 0, 'the same waiting window is not used twice')
  f.advance(STALL_MS)
  assert.equal((await f.watchdog.tick()).nudged, 1)
  assert.equal(f.project.events.filter(event => event.type === 'task.nudged').length, 2)

  f.advance(STALL_MS)
  assert.equal((await f.watchdog.tick()).failed, 1)
  assert.equal(f.thread().state, 'failed')
  assert.match(f.thread().summary, /没有进展/)
  assert.match(f.thread().summary, /2 次/)
  const state = f.project.events.findLast(event => event.type === 'thread.updated' && event.patch?.state === 'failed')
  assert.deepEqual(state.to, [COORDINATOR], 'the project assistant is woken to tell the owner')
  assert.equal(state.by.kind, 'system')

  f.advance(60 * MINUTE)
  assert.deepEqual(await f.watchdog.tick(), { nudged: 0, failed: 0 }, 'a failed task is not called again')
})

test('a task whose last wake failed is retried with the reason, then called failed', async t => {
  const f = setup(t)
  f.store.append(f.projectId, { type: 'turn.failed', key: f.key, error: '模型鉴权失败' })
  assert.equal((await f.watchdog.tick()).nudged, 0, 'not the second it failed')

  f.advance(RETRY_MS + 1_000)
  assert.equal((await f.watchdog.tick()).nudged, 1)
  const first = f.project.events.find(event => event.type === 'task.nudged')
  assert.equal(first.reason, 'failed')
  assert.equal(first.attempt, 1)
  assert.match(first.error, /鉴权/)

  f.advance(RETRY_MS)
  assert.equal((await f.watchdog.tick()).nudged, 1)
  assert.equal(f.project.events.filter(event => event.type === 'task.nudged').length, 2)

  f.advance(RETRY_MS)
  assert.equal((await f.watchdog.tick()).failed, 1)
  assert.equal(f.thread().state, 'failed')
  assert.match(f.thread().summary, /连续 3 轮没跑起来/)
  assert.match(f.thread().summary, /模型鉴权失败/)
})

test('nothing is sent to a task that is running, queued, held by the owner, waiting on an answer or archived', async t => {
  const f = setup(t)
  f.advance(60 * MINUTE)
  f.driver.status = () => 'running'
  assert.equal((await f.watchdog.tick()).nudged, 0, 'a running executor is working on it')
  f.driver.status = () => 'queued'
  assert.equal((await f.watchdog.tick()).nudged, 0, 'a queued wake will run on its own')
  f.driver.status = () => 'idle'

  f.store.append(f.projectId, { type: 'thread.held', threadId: f.threadId, by: { kind: 'human', id: 'owner' } })
  assert.equal((await f.watchdog.tick()).nudged, 0, 'the owner has the task in hand')
  f.store.append(f.projectId, { type: 'thread.released', threadId: f.threadId })
  f.advance(60 * MINUTE)
  assert.equal((await f.watchdog.tick()).nudged, 1, 'and it is picked up again once handed back')

  const g = setup(t)
  g.advance(60 * MINUTE)
  g.actions.requestDecision(g.project, g.key, { question: '按哪个版本装？', options: [{ label: '正式版' }, { label: '预览版' }] })
  assert.equal(g.thread().state, 'blocked')
  assert.equal((await g.watchdog.tick()).nudged, 0, 'a question waits on the owner')

  const h = setup(t)
  h.actions.ownerUpdateThread({ projectId: h.projectId, threadId: h.threadId, state: 'review_ready' })
  h.advance(60 * MINUTE)
  assert.equal((await h.watchdog.tick()).nudged, 0, 'a delivered task waits on the owner, not on the executor')
})

test('real work resets the wait, and a task that keeps stalling is eventually called failed anyway', async t => {
  const f = setup(t, { maxTotal: 2 })
  f.advance(STALL_MS + 1_000)
  assert.equal((await f.watchdog.tick()).nudged, 1)
  f.advance(4 * MINUTE)
  f.store.append(f.projectId, { type: 'tool.called', key: f.key, tool: 'read', ok: true })
  f.advance(7 * MINUTE)
  assert.equal((await f.watchdog.tick()).nudged, 0, 'a tool call is progress: the wait starts again even though the last call is old')
  f.advance(4 * MINUTE)
  assert.equal((await f.watchdog.tick()).nudged, 1)
  f.store.append(f.projectId, { type: 'tool.called', key: f.key, tool: 'bash', ok: true })
  f.advance(STALL_MS + 1_000)
  assert.equal((await f.watchdog.tick()).failed, 1, 'a task that keeps needing to be called still ends up failed')
})

test('the budget survives a restart: nudges are counted from the log, not from memory', async t => {
  const f = setup(t)
  f.advance(STALL_MS + 1_000)
  assert.equal((await f.watchdog.tick()).nudged, 1)
  const after = f.newWatchdog()
  assert.equal((await after.tick()).nudged, 0, 'a new process does not call it again for the same window')
  f.advance(STALL_MS)
  assert.equal((await after.tick()).nudged, 1, 'and it continues with the second call')
  f.advance(STALL_MS)
  assert.equal((await after.tick()).failed, 1)
})

test('the executor is told why it was woken and what to do next', t => {
  const f = setup(t)
  f.store.append(f.projectId, {
    type: 'task.nudged', key: f.key, threadId: f.threadId, reason: 'stalled', minutes: 23, attempt: 1,
    by: { kind: 'system', id: 'watchdog' }, to: [f.key],
  })
  const item = renderItem(f.project, f.project.events.at(-1))
  assert.match(item, /kind="task_watchdog"/)
  assert.match(item, /trust="system"/)
  assert.match(item, /23 分钟没有任何进展/)
  assert.match(item, /第 1 次/)
  assert.match(item, /read_thread/)
  assert.match(item, /update_card/)
  assert.match(item, /request_decision/)
  const failed = setup(t)
  failed.store.append(failed.projectId, {
    type: 'task.nudged', key: failed.key, threadId: failed.threadId, reason: 'failed', error: '模型鉴权失败', attempt: 2,
    by: { kind: 'system', id: 'watchdog' }, to: [failed.key],
  })
  const again = renderItem(failed.project, failed.project.events.at(-1))
  assert.match(again, /上一轮没跑起来（模型鉴权失败）/)
  assert.match(again, /第 2 次/)
})

test('an old failure is reported as failed at once, but an old quiet task is not woken', async t => {
  const failed = setup(t)
  failed.store.append(failed.projectId, { type: 'turn.failed', key: failed.key, error: '模型鉴权失败' })
  failed.advance(7 * 60 * MINUTE)
  assert.equal((await failed.watchdog.tick()).failed, 1, 'the card stops saying it is in progress')
  assert.equal(failed.thread().state, 'failed')
  assert.match(failed.thread().summary, /自动检测到执行失败/)
  assert.match(failed.thread().summary, /模型鉴权失败/)
  assert.equal(failed.project.events.filter(event => event.type === 'task.nudged').length, 0, 'the old task is not resumed')

  const quiet = setup(t)
  quiet.advance(7 * 60 * MINUTE)
  assert.deepEqual(await quiet.watchdog.tick(), { nudged: 0, failed: 0 }, 'a job left for days is the owner\'s to restart')
})

test('one look touches at most a few tasks, so an old log does not start a stampede', async t => {
  const f = setup(t, { maxPerTick: 1 })
  const { projectId } = f.actions.createProject({ name: '另一个项目' })
  f.actions.openThread(f.store.get(projectId), { title: '也要装插件', brief: '装好再改文档' })
  f.advance(STALL_MS + 1_000)
  assert.equal((await f.watchdog.tick()).nudged, 1)
  f.advance(1_000)
  assert.equal((await f.watchdog.tick()).nudged, 1, 'the next one is picked up on the next look')
  assert.equal(f.project.events.filter(event => event.type === 'task.nudged').length, 1)
  assert.equal(f.store.get(projectId).events.filter(event => event.type === 'task.nudged').length, 1)
})

test('a failure the owner has already answered is a quiet task, not a dead one', async t => {
  const f = setup(t)
  f.store.append(f.projectId, { type: 'turn.failed', key: f.key, error: '模型鉴权失败' })
  f.advance(2 * MINUTE)
  f.store.append(f.projectId, {
    type: 'message.posted', messageId: 'm1', threadId: f.threadId, author: { kind: 'human', id: 'owner' },
    trust: 'principal', text: '顺手把 README 也改一下',
  })
  f.advance(11 * MINUTE)
  assert.deepEqual(await f.watchdog.tick(), { nudged: 1, failed: 0 }, 'the executor is called to answer, not failed for the old error')
  assert.equal(f.project.events.find(event => event.type === 'task.nudged').reason, 'stalled')
})

test('a published file counts as progress even though the event names no task', async t => {
  const f = setup(t)
  f.advance(STALL_MS + 1_000)
  f.store.append(f.projectId, {
    type: 'file.published', fileId: 'f_1', path: 'README.md', revision: 1, sha256: 'x', size: 3, mime: 'text/markdown',
    by: { kind: 'assistant', id: f.thread().assignee, threadId: f.threadId }, requestId: 'r1', fingerprint: 'fp',
  })
  f.advance(STALL_MS - 1_000)
  assert.equal((await f.watchdog.tick()).nudged, 0, 'it just delivered something')
  f.advance(2_000)
  assert.equal((await f.watchdog.tick()).nudged, 1)
})

test('the card summary says what was seen, without inventing a cause', () => {
  assert.equal(taskFailedSummary({ reason: 'stalled', minutes: 30, nudges: 2 }), '自动续跑没成功：30 分钟没有进展，叫了 2 次也没更新，已停下等你处理')
  assert.equal(taskFailedSummary({ reason: 'failed', streak: 3, error: '模型鉴权失败' }), '自动续跑没成功：连续 3 轮没跑起来（模型鉴权失败），已停下等你处理')
  assert.equal(taskFailedSummary({ reason: 'failed', streak: 1, error: '模型鉴权失败', retried: false }), '自动检测到执行失败：连续 1 轮没跑起来（模型鉴权失败），已停下等你处理')
  assert.ok(taskFailedSummary({ reason: 'failed', streak: 3, error: 'x'.repeat(400) }).length <= 281)
})

test('a card the memory assistant left about the task is retired when the task is called failed', async t => {
  const f = setup(t)
  f.store.append(f.projectId, {
    type: 'card.proposed', cardId: 'c1', kind: 'reminder', title: '这个任务好像卡住了', body: '看看它',
    threadId: f.threadId, actions: [], evidence: [], by: { kind: 'assistant', id: 'mira' },
  })
  assert.equal([...f.project.cards.values()][0].state, 'open')
  f.advance(STALL_MS + 1_000)
  await f.watchdog.tick()
  f.advance(STALL_MS)
  await f.watchdog.tick()
  f.advance(STALL_MS)
  assert.equal((await f.watchdog.tick()).failed, 1)
  assert.equal([...f.project.cards.values()][0].state, 'stale', 'the card says the way the task ended')
  assert.match([...f.project.cards.values()][0].closedNote, /线程已失败/)
})

test('the decision is a function of the log and the clock only', t => {
  const f = setup(t)
  const thread = f.thread()
  const now = f.at()
  assert.equal(watchdogDue(f.project, thread, { now, status: 'idle' }), null)
  assert.equal(watchdogDue(f.project, thread, { now: now + STALL_MS + 1, status: 'running' }), null)
  assert.equal(watchdogDue(f.project, thread, { now: now + STALL_MS + 1, status: 'idle' })?.action, 'nudge')
  assert.equal(watchdogDue(f.project, { ...thread, state: 'done' }, { now: now + STALL_MS + 1, status: 'idle' }), null)
  assert.equal(watchdogDue(f.project, { ...thread, resolved: true }, { now: now + STALL_MS + 1, status: 'idle' }), null)
  assert.equal(watchdogDue(f.project, thread, { now: now + STALL_MS + 1, status: 'idle', busy: true }), null, 'a device is working on it')
})

// ------------------------------------------------------------------ through the real driver

function context() {
  const agents = new Map()
  const ctx = {
    logger: { warn() {} },
    agents: { withoutInitiator: run => run(), get: id => agents.get(id) },
    sessions: { flush: async () => {} },
    get: () => undefined,
  }
  return { ctx, agents }
}

test('the wake a nudged executor really gets carries the watchdog item', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mira-watchdog-wake-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(join(root, 'data'), { warn() {} })
  store.load()
  const { ctx, agents } = context()
  const driver = new Driver(ctx, store, content => ({ content }))
  const sent = []
  driver.controller = {
    async create(request) {
      const agent = {
        id: request.sessionId, session: { id: request.sessionId }, status: 'idle',
        followup: message => sent.push(message.content[0].text),
        async whenIdle() {},
        ctx: { on: () => () => {}, systemPrompt: { section() {} } },
      }
      agents.set(agent.id, agent)
      return { sessionId: agent.id }
    },
    async resolveAgent(id) { return agents.has(id) ? { agent: agents.get(id) } : { error: new Error('lost') } },
  }
  const actions = new Actions(store, driver)
  const { projectId } = actions.createProject({ name: '插件' })
  const project = store.get(projectId)
  const { threadId } = actions.openThread(project, { title: '装插件并更新文档', brief: '装好再改文档' })
  const key = workerKey(threadId)
  // One ordinary wake (the driver's own 250 ms schedule runs it), then the executor's process dies: the log gets a
  // failed turn and no inbox event.
  actions.ownerPost({ projectId, threadId, text: '装的时候顺手把 README 也改一下' })
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(driver.status(projectId, key), 'idle')
  assert.equal(sent.length, 2, 'the turn ran and was nudged for a plain-text answer')
  store.append(projectId, { type: 'turn.failed', key, error: '模型鉴权失败' })

  let clock = Date.now() + RETRY_MS + 1_000
  const watchdog = new TaskWatchdog({ store, driver, now: () => clock })
  assert.equal((await watchdog.tick()).nudged, 1)
  // The nudge was delivered by the real Driver.schedule (250 ms debounce), so let it run.
  await new Promise(resolve => setTimeout(resolve, 600))
  const wake = sent.at(-2)
  assert.match(wake, /自动续跑/)
  assert.match(wake, /reason="watchdog"/)
})
