/**
 * 任务不会一直挂着：一个任务停在「进行中」，可它的执行者既没在跑、最近也没有任何进展，或者上一轮唤醒直接
 * 失败了，这里就接手：
 *
 * - 上一轮唤醒失败的，过一会儿带着失败原因再叫它一次，最多两次；
 * - 一直没有进展的（没人跑，任务里也没有新事件），过 N 分钟叫它一次，最多两次；
 * - 都叫过了还是没动静，就把卡片置为「失败」并写清原因。失败的任务「待你决定」会自动列出，项目助理
 *   和记忆助理都会收到通知，用户不会看到一个永远「进行中」的卡片。
 *
 * 判断只看事实：事件日志里最后一条进展的时间、driver 报的运行状态、上一轮有没有失败；没有模型参与。
 * 「进展」指执行者真的做了什么（工具调用、消息、改卡片、拍板、交文件、读文件），不含唤醒自己的记录：
 * turn.ended、turn.failed、inbox.acked 和这里自己写的 task.nudged 都不算，否则每叫一次就把等待清零，
 * 永远停不下来。同一条任务连续被叫的次数也留了上限（MAX_NUDGES_TOTAL），免得它靠每天回一句话一直续着。
 */

import { COORDINATOR, workerKey } from './store.js'

/** Bump when the thresholds or the wording change; recorded on nudges so old logs can be read. */
export const WATCHDOG_RULES = 1
/** How often the host looks (index.js); each look is cheap and never wakes anything that is running. */
export const WATCHDOG_TICK_MS = 60_000
/** A task with no progress of its own for this long, and no one running it, is called once more. */
export const STALL_MS = 10 * 60_000
/** A failed wake is tried again after this long. */
export const RETRY_MS = 2 * 60_000
/** How many times the watchdog itself calls an executor before the task is called failed. */
export const MAX_NUDGES = 2
export const MAX_RETRIES = 2
/** A task may be called this many times in one stretch of work, even if it keeps making a little progress. */
export const MAX_NUDGES_TOTAL = 6
/**
 * A task that has not moved for this long is not woken by a timer: a job left for days is the owner's to restart
 * (a wake would also surprise him by resuming work he has forgotten). A failed wake is different — it is reported as
 * failed however old it is, because that is exactly the card that lies about being in progress.
 */
export const MAX_QUIET_MS = 6 * 60 * 60_000
/** At most this many tasks are touched per look, so installing the feature on an old log starts no stampede. */
export const MAX_PER_TICK = 3
const SUMMARY_MAX = 280
const ERROR_MAX = 140
/** What a turn leaves in the log without being work by the executor. */
const BOOKKEEPING = new Set(['turn.ended', 'turn.failed', 'inbox.acked', 'task.nudged'])

const clip = (value, max) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

const threadIdOf = key => key.startsWith('w:') ? key.slice(2) : null

/**
 * The newest event that was actually work on this task. A task's own thread events and its session's key both
 * belong to it; the turn bookkeeping does not count.
 */
export function lastProgress(project, key, threadId = threadIdOf(key)) {
  for (let i = project.events.length - 1; i >= 0; i--) {
    const event = project.events[i]
    if (event.key !== key && event.threadId !== threadId && event.by?.threadId !== threadId) continue
    if (BOOKKEEPING.has(event.type)) continue
    return event
  }
  return undefined
}

/** Failed wakes with nothing that finished after them: the retry budget is spent when this passes MAX_RETRIES. */
export function failedStreak(project, key) {
  let streak = 0
  for (let i = project.events.length - 1; i >= 0; i--) {
    const event = project.events[i]
    if (event.key !== key) continue
    if (event.type === 'turn.failed') { streak++; continue }
    if (event.type === 'turn.ended') break
  }
  return streak
}

/** The newest nudge the watchdog wrote for this task. */
export function lastNudge(project, key) {
  return project.events.findLast(event => event.type === 'task.nudged' && event.key === key)
}

/** Nudges written after the event with this sequence number. */
export function nudgesSince(project, key, seq) {
  let count = 0
  for (const event of project.events) if (event.type === 'task.nudged' && event.key === key && event.seq > seq) count++
  return count
}

/** Nudges written after this moment (for a retry budget that starts at the failed turn). */
export function nudgesAfter(project, key, at) {
  let count = 0
  for (const event of project.events) if (event.type === 'task.nudged' && event.key === key && event.at > at) count++
  return count
}

/** When the current stretch of work began: the task opened, or was last put back to 「进行中」. */
export function workingSince(project, thread) {
  for (let i = project.events.length - 1; i >= 0; i--) {
    const event = project.events[i]
    if (event.threadId !== thread.id) continue
    if (event.type === 'thread.opened') return { at: event.at, seq: event.seq }
    if (event.type === 'thread.updated' && event.patch?.state === 'working') return { at: event.at, seq: event.seq }
  }
  return { at: thread.openedAt ?? 0, seq: 0 }
}

/**
 * What, if anything, is due for one task right now: `{ action: 'nudge' | 'fail', reason, ... }` or null.
 * Pure: the caller says what time it is, whether the task's session is idle, and whether a device is busy.
 */
export function watchdogDue(project, thread, {
  now, status, busy = false,
  stallMs = STALL_MS, retryMs = RETRY_MS, maxNudges = MAX_NUDGES, maxRetries = MAX_RETRIES, maxTotal = MAX_NUDGES_TOTAL,
  maxQuietMs = MAX_QUIET_MS,
}) {
  if (thread === undefined || thread.resolved === true || thread.state !== 'working') return null
  // The owner has the task in hand: nothing to send anywhere until it is handed back.
  if (thread.heldAt) return null
  // Running, queued, or a device working on it: it is doing something, or about to.
  if (busy || status !== 'idle') return null
  // A member taken out of the project cannot be woken; that is not something a retry fixes.
  if (project.members.find(member => member.id === thread.assignee)?.active === false) return null
  // A question waits on the owner; the thread should be 「等你」 and the owner decides when it moves.
  if ([...project.decisions.values()].some(decision => decision.threadId === thread.id && decision.chosen === null && !decision.withdrawn)) return null
  const key = workerKey(thread.id)
  const nudged = lastNudge(project, key)
  const started = workingSince(project, thread)
  const total = nudgesSince(project, key, started.seq)
  const last = lastProgress(project, key, thread.id)
  const turn = project.turns.get(key)
  // A failed wake only counts while nothing happened after it. A message the owner sent afterwards means the task
  // moved on (the executor just has not answered yet); that is a quiet task, not a wake that never ran.
  if (turn?.failed === true && (last === undefined || last.at <= turn.at)) {
    if (now - turn.at < retryMs) return null
    const streak = Math.max(failedStreak(project, key), 1)
    const error = clip(turn.error ?? '未知错误', ERROR_MAX)
    // Retries bought so far: the turns that failed after the first one, or the calls that were never answered
    // at all (the session could not even start, so no turn.failed came back). maxRetries = calls after the first.
    const attempts = Math.max(streak - 1, nudgesAfter(project, key, turn.at))
    const turns = Math.max(streak, attempts + 1)
    // A failure nobody has looked at for hours is not resumed (the owner may have forgotten the task); the card
    // simply stops claiming to be in progress and gets the failure, which is what the owner asked to be told about.
    if (now - turn.at > maxQuietMs) return { action: 'fail', reason: 'failed', streak: turns, retried: false, error }
    // The last call always gets its own window before the next one, even when the budget is spent.
    const waiting = nudged !== undefined && now - nudged.at < retryMs
    if (attempts >= maxRetries || total >= maxTotal) return waiting ? null : { action: 'fail', reason: 'failed', streak: turns, retried: attempts > 0 || streak > 1, error }
    if (waiting) return null
    return { action: 'nudge', reason: 'failed', streak: turns, attempt: attempts + 1, error }
  }
  const since = last?.at ?? thread.openedAt ?? 0
  // Not a wake a timer should start: work left for days belongs to its owner.
  if (now - since > maxQuietMs) return null
  if (now - since < stallMs) return null
  const minutes = Math.max(1, Math.round((now - since) / 60_000))
  // Nudges do not reset the wait: each call buys exactly one more window.
  if (nudged !== undefined && now - nudged.at < stallMs) return null
  const nudges = nudgesSince(project, key, last?.seq ?? 0)
  if (total >= maxTotal) return { action: 'fail', reason: 'stalled', minutes, nudges: Math.max(nudges, total) }
  if (nudges < maxNudges) return { action: 'nudge', reason: 'stalled', minutes, attempt: nudges + 1 }
  return { action: 'fail', reason: 'stalled', minutes, nudges }
}

/** The card summary a task gets when the watchdog gives up on it. Says what was seen, not what to do about it. */
export function taskFailedSummary(decision) {
  if (decision.reason === 'failed') {
    const cause = `连续 ${decision.streak ?? 1} 轮没跑起来${decision.error ? `（${decision.error}）` : ''}`
    return clip(`${decision.retried === false ? '自动检测到执行失败' : '自动续跑没成功'}：${cause}，已停下等你处理`, SUMMARY_MAX)
  }
  return clip(`自动续跑没成功：${decision.minutes ?? ''} 分钟没有进展，叫了 ${decision.nudges ?? 1} 次也没更新，已停下等你处理`, SUMMARY_MAX)
}

/**
 * One look over every project's working tasks. Never throws out of tick: a task that cannot be read or written is
 * logged and tried again next minute.
 */
export class TaskWatchdog {
  /**
   * @param {object} deps
   * @param {import('./store.js').ProjectStore} deps.store
   * @param {import('./driver.js').Driver} deps.driver
   * @param {{ warn?: (...args: unknown[]) => void }} [deps.logger]
   * @param {() => number} [deps.now]
   * @param {{ stallMs?: number, retryMs?: number, maxNudges?: number, maxRetries?: number, maxTotal?: number }} [deps.options]
   */
  constructor({ store, driver, actions, logger, now = Date.now, options = {} } = {}) {
    this.store = store
    this.driver = driver
    this.actions = actions
    this.logger = logger
    this.now = now
    this.stallMs = options.stallMs ?? STALL_MS
    this.retryMs = options.retryMs ?? RETRY_MS
    this.maxNudges = options.maxNudges ?? MAX_NUDGES
    this.maxRetries = options.maxRetries ?? MAX_RETRIES
    this.maxTotal = options.maxTotal ?? MAX_NUDGES_TOTAL
    this.maxQuietMs = options.maxQuietMs ?? MAX_QUIET_MS
    this.maxPerTick = options.maxPerTick ?? MAX_PER_TICK
    this.busy = false
  }

  /** @returns {Promise<{ nudged: number, failed: number, why?: string }>} */
  async tick() {
    // Two looks never overlap: a slow device read must not write the same nudge twice.
    if (this.busy) return { nudged: 0, failed: 0, why: '上一轮还没看完' }
    // Before the Web profile has handed over the session service a DSH wake can only fail, and each failure would
    // burn a retry on every task. An outside runner (Claude Code / Codex) needs no session service.
    if (this.driver?.controller === undefined && this.driver?.external === undefined) {
      return { nudged: 0, failed: 0, why: 'DSH 会话服务还没就绪' }
    }
    this.busy = true
    const result = { nudged: 0, failed: 0 }
    try {
      const devices = await this.deviceStates()
      const now = this.now()
      const due = []
      for (const project of this.store.projects.values()) {
        if (project.hub === true) continue
        for (const thread of project.threads.values()) {
          try {
            const decision = watchdogDue(project, thread, {
              now,
              status: this.driver.status(project.id, workerKey(thread.id)),
              busy: devices.has(`${project.id}|${workerKey(thread.id)}`),
              stallMs: this.stallMs, retryMs: this.retryMs, maxNudges: this.maxNudges, maxRetries: this.maxRetries,
              maxTotal: this.maxTotal, maxQuietMs: this.maxQuietMs,
            })
            if (decision !== null) due.push({ project, thread, decision })
          } catch (error) {
            this.logger?.warn?.(`mira-projects: 自动续跑看任务「${thread.id}」失败，下一轮再试`, error)
          }
        }
      }
      // Newest first: a task the owner just saw is more worth picking up than one from this morning.
      due.sort((a, b) => (b.thread.updatedAt ?? 0) - (a.thread.updatedAt ?? 0))
      for (const { project, thread, decision } of due.slice(0, Math.max(0, this.maxPerTick))) {
        try {
          if (decision.action === 'nudge') { this.nudge(project, thread, decision);result.nudged++ }
          else { this.fail(project, thread, decision);result.failed++ }
        } catch (error) {
          this.logger?.warn?.(`mira-projects: 自动续跑没能叫醒任务「${thread.id}」，下一轮再试`, error)
        }
      }
    } finally {
      this.busy = false
    }
    return result
  }

  /** Tasks with a device operation in flight are left alone: calling the executor would run it twice. */
  async deviceStates() {
    const devices = this.driver?.devices
    if (devices?.executionStates === undefined) return new Map()
    try { return await devices.executionStates([...this.store.projects.values()]) ?? new Map() } catch { return new Map() }
  }

  /** Wake the task's executor with the reason, as a system item in its inbox. */
  nudge(project, thread, decision) {
    const key = workerKey(thread.id)
    const event = this.store.append(project.id, {
      type: 'task.nudged', key, threadId: thread.id, reason: decision.reason, rules: WATCHDOG_RULES,
      ...(decision.attempt !== undefined ? { attempt: decision.attempt } : {}),
      ...(decision.minutes !== undefined ? { minutes: decision.minutes } : {}),
      ...(decision.error ? { error: decision.error } : {}),
      by: { kind: 'system', id: 'watchdog' }, to: [key],
    })
    this.driver.deliver(event, 'watchdog')
    return event
  }

  /**
   * Give up on the task the way a worker would: the card says 「失败」 and why. The state change is what tells the
   * owner: 待你决定 lists a failed task by itself, and the project assistant is woken to say it in the conversation.
   */
  fail(project, thread, decision) {
    const event = this.store.append(project.id, {
      type: 'thread.updated', threadId: thread.id, patch: { state: 'failed', summary: taskFailedSummary(decision) },
      by: { kind: 'system', id: 'watchdog' }, to: [COORDINATOR],
    })
    // The same clean-up a worker's own failed card does: nothing in this task waits on the owner any more, and the
    // cards about its earlier phase ("卡住了") are out of date.
    if (this.actions !== undefined) {
      try {
        this.actions.retireDecisions(project, thread.id, '线程已失败', { kind: 'system', id: 'watchdog' })
        this.actions.retireCards(project, { threadId: thread.id, before: event.at }, '线程已失败')
      } catch (error) { this.logger?.warn?.(`mira-projects: 任务「${thread.id}」置为失败后清理旧卡片失败`, error) }
    }
    this.driver.deliver(event, 'failed')
    return event
  }
}
