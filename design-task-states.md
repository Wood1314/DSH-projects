# 任务状态管理改造设计稿（阶段 2）

先给结论：问题不在状态枚举不够，而在「状态只有一个，却要同时表达两件事」——任务进展到哪（进行中/待验收/完成）和执行者现在是否活着。方案是把这两件事拆开，再补上用户手动控制的口子。

## 一、调研结论（代码依据）

改的是 DSH-projects 插件（运行中的副本是 `~/.dsh/profiles/desktop/node_modules/dsh-mira-projects`，junction 到源码目录）。

| 事实 | 位置 |
|---|---|
| 状态枚举只有 5 个：working / blocked / review_ready / done / failed | `plugin/lib/store.js:23` THREAD_STATES |
| 状态变更走事件日志：`thread.updated` + patch，回放即得现状 | `store.js` 投影、`actions.js:468` ownerUpdateThread |
| 一个执行者任务 = 一个 DSH 会话，键 `w:<线程id>`，driver 负责唤醒 | `plugin/lib/driver.js`（每 assistant+thread 一个 session） |
| 一轮唤醒结束/失败会写 `turn.ended` / `turn.failed`，但**从不改线程状态**——这就是「任务实际停了、卡片还写进行中」的根因 | `driver.js:465,473` |
| UI 已经能区分 running / queued / idle（driver.status()），只是没接到任务卡片上 | `driver.js:71`、`client.js:3118` |
| 归档 = ownerUpdateThread({resolved:true})，纯标记、记录保留，是「手动改状态」现成参照 | `personal.js:384` archiveTask |
| 已有「接管」机制 heldAt：接管期间不派活，交回时带事实唤醒——paused 语义可以直接借这个骨架 | `actions.js:288` holdTask / `releaseTask` |
| 看门狗（另一任务 b4cccfd，未合入运行副本）：纯函数判定停滞/失败并补叫，叫不动置 failed | `plugin/lib/watchdog.js`（worktree t_305f051798） |

## 二、设计

### 1. 显示状态与存活状态分离（不动枚举）

线程不新增「运行中」状态，而是把**执行者存活**做成派生信息：

- 投影时为每个线程算 `runtime`：`{ phase: running | queued | idle, since }`，来自 driver.status() 和最后一条 turn.ended/failed。
- 事件日志已有全部素材（turn.ended/failed、工具调用、消息），按 watchdog.js 的 lastProgress() 口径派生 `lastProgressAt`，不新增字段、不改日志格式，回放天然一致。
- 卡片和列表显示「进行中」时旁边给出真实存活：跑着（蓝点）、排队中、空闲 12 分钟。用户一眼看出「进行中但没人跑」。

### 2. 新增 paused 与 stopped

- `THREAD_STATES` 增加 `paused`（暂停：不派活，随时恢复）和 `stopped`（停止：不再恢复，可归档）。
- `paused` 复用 heldAt 的派活闸门：driver 在 `run()` 的 held 检查处同样跳过 paused 线程；恢复 = owner 置回 working 并唤醒一次（带 handoff 事实，同 releaseTask）。与 held 的区别：held 是「用户亲自在做」，paused 是「用户叫停」，都不派活。
- `stopped` 语义等同 failed 但无错误含义：照 failed 的路径退拍板、退卡，不触发 GitLab 收尾之外的动作，可归档。
- 守卫：执行者的 update_card 工具不允许写 paused / stopped（枚举里单独列 owner-only），owner 走 ownerUpdateThread / UI / hub 工具。

### 3. 会话结束钩子（收益最大，先做）

driver 在三种情况补状态，全走已有 `thread.updated` 事件，by=system：

- `turn.failed` 连续失败且重试预算耗尽 → 线程置 `failed`，摘要写「唤醒失败：原因」（watchdog 已有判定，这里只是把结果落到卡片上）。
- 外部运行时（Codex 等）会话结束且线程仍是 working → 置 `stopped`，摘要写「执行会话已结束」。
- DSH 会话本轮正常结束**不**自动改状态：一轮结束不等于任务结束，执行者还会被下次事件唤醒；这类「安静的任务」交给看门狗。

### 4. 心跳与看门狗衔接

- 不加独立的心跳写线程程：事件日志就是心跳源，lastProgressAt 即心跳时间。
- 看门狗（b4cccfd）的判定输入换成 `runtime` 投影（idle + lastProgressAt 超阈值），nudge 上限、置 failed 逻辑不变；新增：nudge 命中 paused / stopped 的线程直接跳过。
- 运行副本目前没有看门狗（它在另一分支未合入）。本任务实现时把 watchdog.js 一并带进本分支（基于 b4cccfd cherry-pick），保证衔接处可测。

### 5. 手动控制入口

- UI：任务卡片操作区加「暂停 / 恢复 / 停止」三个动作（走 http.js 已有的 updateThread 通道，扩展 ownerUpdateThread 校验）。
- 个人助理：`hub_task_pause` / `hub_task_resume` / `hub_task_stop` 三个工具，规则同 hub_task_archive（须用户明确要求才调）。
- 恢复（paused→working）会唤醒执行者一次并附上暂停期间发生的事实。

## 三、实现顺序（阶段 3）

1. 会话结束钩子 + runtime/lastProgressAt 投影（解决「挂十几小时仍显示进行中」）。
2. paused / stopped 枚举、守卫、UI 动作和 hub 工具。
3. 看门狗接入（cherry-pick b4cccfd 后对齐输入）。

每步都带单测（plugin/test/ 下现有测试风格），全部改动限定在 plugin/ 内。

## 四、验证（阶段 4）

- 单测覆盖：paused 不派活、恢复带事实、turn.failed 落卡、stopped 退拍板。
- 端到端：在本项目开一个「数到 10 就 no_reply 停下」的任务，观察它结束后卡片从「进行中」变「空闲」，看门狗按预算补叫并最终置 failed；再手动暂停/恢复另一个任务。
- 注意：端到端要在运行副本上验，运行副本是 junction 指向源码目录；实现提交在本任务分支后，需要把改动同步到源码目录（或由你合入分支）才能在界面看到。这一步我会先问你。

## 五、不做的事

- 不改事件日志格式、不做数据迁移（全部派生）。
- 不让「一轮结束」自动改状态（会把正常多轮任务误杀）。
- 不动报告回链修复等已交付内容。
