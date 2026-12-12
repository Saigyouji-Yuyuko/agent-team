# 设计：事件循环、收件箱与事件日志（第 1 步）

状态：草案，待审。2026-12-12。

本文是"面板拆进程"路线的第 1 步。拆进程本身放在第 4 步；做到那一步时，core 的状态只剩事件日志，接管正在跑的 agent 才可行。行号以 2026-12-12 工作区为准。

已定的前提（用户 2026-12-12 拍板）：

- CLI 自带工具（Bash、Edit、apply_patch 等）留在 CLI 里执行，面板只观察它们的事件。
- "先受理、结果作为事件送回"的异步工具，先只用于长命令（`run`）。
- 状态以事件日志为准。

## 1. 范围

**做：**

1. 每个 agent 一个持久化收件箱，加一个统一的调度器。现在零散的排队、steer、限流重试、carry-on、wake-up、错误重试、启动间隔，全部收进这一套。
2. 事件日志：调度相关的状态变化先追加写日志，再生效；重启时用"快照 + 重放日志"恢复。
3. 统一的命令运行器和 `run` 工具：所有后端都能用，长命令的结束作为事件进收件箱。

**不做：**

- 拆进程（第 4 步）。
- 把面板工具的三条接入通路合成一个 MCP gateway（第 2 步）。本步 `run` 仍挂在各后端现有的面板工具通路上。
- CLI 自带工具。

## 2. 现状的问题

| #   | 问题                                                                                                                                                                                                                                              | 依据                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| P1  | 入口之间规则不一致：`sendMessage` / `forwardMessage` 只看 `isRunning` 和限流重试，不看 `held()`，也不看已有的排队。空闲 agent 已有排队消息，或正处在 ProjectManager 的启动间隔里时，用户消息会被直接派发，插到队首。`deliver` 则会尊重这两点      | workspace.ts:1343-1346、1733-1735 对比 1463-1469              |
| P2  | 调度状态分散在 `AgentEntry`（`lastPrompt`、`pausedUntil`、`retryPending`、`cut`、`carried`）和 `Message`（`queuedFor`、`queuedPrompt`、`steering`、`input.stopped`）上，而且只存了一部分：`lastPrompt` 只在 `retryPending` 时保存，启动间隔不保存 | workspace.ts:213-241、1928-1942                               |
| P3  | 定时器不归 Workspace 管：server 的 `retryTimers` / `startTimers`，ProjectManager 的 `slots` / `settling` / `carrying` / `awaiting` 都只在内存里，重启时靠启发式重新推算                                                                           | server.ts:1274-1304、1466-1488；manager.ts:120-130            |
| P4  | 防止重复派发全靠 `send()` 同步把 `isRunning` 置为 true。一个 turn 结束时，`afterTurn`（setTimeout 0）和 runState idle 都可能去 `dequeueNext`                                                                                                      | workspace.ts:853、867、980、1537                              |
| P5  | 持久化是"快照 + 差量"：`<id>.json` 每次整份重写，`history.db` 按 id 做 upsert/diff。有 500 ms 防抖，进程崩溃会丢这段时间的写入。`stream.jsonl` 是追加写，但从来不读回                                                                             | state.ts:36-42、97；history-db.ts:57-104；server.ts:1189-1207 |
| P6  | 长命令：只有 agy 有面板代跑的 `run`，任务挂在 agy session 上，关机时 `stopTasks` 会杀掉进程组并删日志；其他后端没有对应能力                                                                                                                       | agy.ts:1613-1783；server.ts:1658-1665                         |
| P7  | 收件箱里的东西没有统一表示：rate-limit 重试、carry-on、wake、task 结束各走各的入口，规则靠注释维持                                                                                                                                                | 第 4 节规则 R1–R16                                            |

## 3. 核心模型

### 3.1 收件箱条目（Item）

agent 待处理的东西都是一条 item，持久化在日志里，并有唯一 id。

| 类型       | 来源                                                                   | 现在对应的代码                  |
| ---------- | ---------------------------------------------------------------------- | ------------------------------- |
| `user`     | 用户在面板发的消息、转发                                               | `sendMessage`、`forwardMessage` |
| `session`  | 别的 session 发来（lead / worker / peer / panel / mr），可带 `noSteer` | `deliver`                       |
| `task_end` | 长命令结束、后台任务结束                                               | agy `notes` 和 `takeWake`       |
| `wake`     | 定时唤醒到点                                                           | `wakeDue` / `takeWake`          |
| `retry`    | 限流重试（rateLimit）、切换账号（failover）、用户点 Retry              | `retryLast`、`retryTurn`        |
| `carry_on` | 重启或崩溃打断了 turn                                                  | `takeCut` / `carryOn`           |

每条 item 的状态：`pending → steering → taken`，或者 `pending → cancelled`。`steering` 表示已经交给正在跑的 turn、但 agent 还没读到；没读到就回到 `pending`（对应现在的 `unread`）。

用户界面上的 `Message` 继续存在，作为 item 的展示投影。`queuedFor`、`queuedPrompt`、`steering` 改为从 item 推出来，不再是事实来源。

### 3.2 agent 的状态（全部由日志推出）

```
AgentSched {
  turn: null | { id, items: ItemId[], prompt, startedAt, cliStarted: bool }
  hold: null | { until, reason: "rate_limit" | "failover" | "spacing", retry: bool }
  carried: { at, input } | null          // 防 carry-on 死循环（10 分钟）
  input / delivered                      // 保留现有 TurnInput 语义，供 ProjectManager 判断"欠回复"
}
```

`lastPrompt` 不再单独保存，直接取 `turn.prompt`，它跟着日志一起持久化。这样 P2 里"重启后不知道该重发什么"的问题就没了，`retryTurn` 也不再需要第 2 节 P2 那种兜底。

### 3.3 事件

日志里的事件分两类，都按 workspace 编号顺序追加：

- **item 事件**：`ItemAdded`、`ItemSteered`、`ItemUnread`、`ItemTaken`、`ItemCancelled`
- **agent 事件**：`TurnStarted {turn, items, prompt}`、`TurnEnded {turn, outcome: done | error | interrupted | cut}`、`HoldSet`、`HoldCleared`、`ContextCleared`、`Carried`、`TaskStarted` / `TaskEnded`（见第 6 节）

逐字流式内容（`text_delta` 等）不进事件日志，仍按现在的方式写进 `history.db` 的消息正文。见 D1。

## 4. 调度器

### 4.1 结构

- 每个 workspace 一个串行的 `pump()`：任何事件（新 item、turn 结束、定时器到点、用户操作）只追加日志、标记"需要调度"。`pump` 在同一个微任务队列里一次只跑一个，**替代所有 `setTimeout(0)`**，从根上解决 P4。
- 决策是一个纯函数：`decide(agent, items, now) → Dispatch(items, prompt) | Steer(item) | Hold | Idle`。表驱动测试只测它，不需要起 session。
- 派发只有 `Dispatch` 这一个出口，取代现在 `dispatchPrompt` 的十几个调用点。

### 4.2 优先级（把现有规则收成一张表）

现有规则（编号见附录 A）按下面的顺序统一：

1. 正在跑 turn：
   - 有可 steer 的 item（不是 `noSteer`，前面没有更早的 pending item，`canSteer`，且不在 hold 中）→ `Steer`。对应 R10。
   - 否则等。
2. 处在 hold（限流 / 间隔）中（`user` item 不受 `spacing` hold 约束，见第 4.3 节）：
   - 新来一条 `user` item，而且 hold 是带重试的限流 → 视作"用户催了"，立即触发重试。对应 R1。
   - 其他 → 等到点。对应 R9。
3. 空闲，按顺序取：
   1. 到期的 `retry`。对应 R1、R2。
   2. `user` item：先进先出，不受启动间隔约束（第 4.3 节）。用户消息取代 carry-on（R1 后半句）。
   3. `carry_on`：排在 `session` item 前面（R4）。
   4. `session` item：先进先出（`unread` 回来的保持原位置，R15）。
   5. `task_end` 和 `wake`，排在队列之后（R8），同时到达的**合并成一个 turn**（D3）。
4. carry-on 防死循环：同一条 input 在 10 分钟内被再次打断，就不再自动 carry-on（R12）。

### 4.3 用户消息优先（D2，2026-12-12 已定）

P1 的不一致统一成"用户消息优先"：`user` item 一律排到 pending 队列最前面，并且不受 `spacing` hold 约束，agent 一空闲就派发。`session` item 照常先进先出，并遵守 hold。

- 带重试的限流 hold 不受这条影响：仍按 R1，用户消息到来就立即触发重试，原 prompt 先跑，用户消息紧跟其后。
- 多条 `user` item 之间保持先进先出。
- 这样做之后，现在 `sendMessage` 的行为变成明文规则，`deliver` 保持不变。

### 4.4 定时器

所有定时器都变成带到期时间的日志事件：限流重试、切账号后的 1 s 重试、启动间隔、wake、ProjectManager 的 settle。

- 每个 workspace 一个计时轮。恢复时从状态里把它们重新挂上，不再靠启发式推算（解决 P3）。
- `takeStartSlot` 仍由 ProjectManager 分配，但分到的间隔落成 `HoldSet{reason: spacing}`，重启后也不会丢。

## 5. 事件日志与持久化

### 5.1 存储

- `history.db` 新增一张表：`events(ws TEXT, seq INTEGER, ts INTEGER, agent TEXT, type TEXT, body TEXT, PRIMARY KEY(ws, seq))`。
- **先写日志再生效**：事件先在一个事务里落盘，再改内存状态、再执行副作用（派发、steer、kill）。副作用失败时追加一条补偿事件（比如 `TurnEnded{outcome: error}`）。
- `<id>.json` 降级为**检查点**：加一个 `seq` 字段，表示它已经包含到哪一条事件。恢复流程 = 读检查点 + 重放 `seq` 之后的事件。检查点写入时机保持现在的防抖，丢了也只是多重放几条。
- 消息正文仍按现在的方式写进 `history.db.messages`。
- 刷盘强度：沿用现在 WAL 模式的 `synchronous = normal`，不单独改（D4，2026-12-12 已定）。

### 5.2 迁移与回滚

- 新版本首次启动：从现有的 `<id>.json` 生成一条 `Checkpoint` 事件作为起点。
- 过渡期两边都写：日志和旧格式快照都保留，旧版本还能读，因此可以回滚。稳定后再去掉旧字段（`pausedUntil`、`lastPrompt`、`cut`、`carried` 等）。

### 5.3 崩溃时会丢什么（对比 P5）

| 内容                                   | 现在                             | 改后                   |
| -------------------------------------- | -------------------------------- | ---------------------- |
| 调度状态（排队、hold、重试、carry-on） | 最多 500 ms 防抖窗口             | 事件已落盘才生效，不丢 |
| 启动间隔、ProjectManager 计时器        | 全丢                             | 不丢                   |
| 正在流式输出的正文                     | 退回到上次保存，标记 interrupted | 不变                   |
| 长命令                                 | 被杀，结果丢失                   | 见第 6 节              |

## 6. 命令运行器与 `run` 工具

### 6.1 运行器

- 把 `agy-tasks.ts` 的 `ShellTask` 提到 server 级的 `CommandRunner`，不再挂在某个 session 上：
  - 用 `bash -c` 启动，自成一个进程组；
  - 日志写到数据目录，不放 `/tmp`；
  - 由一个包装脚本把退出码写进文件，这样换一个进程也能读到结果。
- 每个任务的元数据（id、agent、命令、cwd、pgid、日志路径、开始时间、状态、退出码）用 `TaskStarted` / `TaskEnded` 事件记录。

### 6.2 工具语义

- `run(command, wait_seconds ≤ 50)`：
  - 在等待时间内跑完：同步返回结果，和现在 agy 的行为一样。
  - 没跑完：立即返回"已受理 #t12，结束时会作为消息送达"。
  - 任务结束时追加一条 `task_end` item，调度器决定是 steer 进正在跑的 turn，还是开一个新 turn。
- 另有 `task_output` 和 `task_stop`，和 agy 现在一样。
- 本步通过各后端现有的面板工具通路提供（Codex `dynamicTools`、Claude SDK MCP、ACP `panel-mcp`）。agy 改用这个共享运行器，删掉自己那份。
- 提示词里引导 agent：长命令用 `run`，不要用 CLI 自带的后台 Bash。CLI 自带的后台命令不接管。

### 6.3 重启时（如实说明）

- 第 1 步仍是单进程。systemd 的 `KillMode=control-group` 会把任务进程组一起杀掉。另外，unit 的 `privileges.conf` 屏蔽了 `%t/bus`，所以不能用 `systemd-run --user --scope` 把任务挪出 cgroup。
- 因此本步的保证是：重启后不会再"静默丢失"。启动时，凡是有 `TaskStarted` 但没有 `TaskEnded` 的任务：
  - 如果退出码文件已经存在：补一条 `TaskEnded`，结果照常送达；
  - 否则：补一条 `TaskEnded{lost}`，告诉 agent 这个命令被重启打断了，需要时重新跑。
- 真正做到重启不断，要等第 4 步把运行器搬进 host。

## 7. 与 server、ProjectManager、MR 路由的边界

| 现在                                                                    | 改后                                                                                    |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| server `handleRateLimit` 调 `pauseAgent` 再调 `scheduleRetry`           | 追加 `HoldSet{rate_limit, retry}` 和一条到期的 `retry` item；`retryTimers` 删掉         |
| server 启动时用 `startTimers` 处理 carry-on 和排队消息                  | 重放日志得到 `carry_on` item 和 pending 队列；按启动间隔落成 `HoldSet{spacing}`         |
| ProjectManager `deliver` / `spaceStart` / `carryOnNow` / `tellIfSilent` | 改为追加 item 和 hold；`slots` 分配不变；`carrying` 去重改成"收件箱里是否已有 carry_on" |
| MR 路由 `deliver(…, {noSteer})`                                         | `session` item 带上 `noSteer`                                                           |
| `markAnswered`、`owes`、`awaitsUser`                                    | 语义不变，读的 `input` / `delivered` 改为从日志推出                                     |

## 8. 必须保持的不变式（每条都有测试）

1. steer 永远不越过排队消息（R10）。
2. 用户停掉的就保持停止：用户 Stop 后，重启不会再 carry-on（workspace.ts:1823-1828）。
3. 不会出现 carry-on 死循环（R12）。
4. CLI 自己开的 turn 没有"我们的 prompt"可以重发（workspace.ts:636-638）。
5. `answered()` 判断"重发原 prompt 还是让它接着做"（R13）。
6. 不会留下永远停在 streaming 的回复。
7. 迟到的 subagent 事件和 tool_result 仍然回到它们原来所属的消息上。
8. 一个 agent 同一时刻最多一个 turn：由 `pump` 串行保证，不再依赖 `isRunning` 同步翻转。

## 9. 测试与验收

- `decide()` 表驱动测试，覆盖附录 A 的全部规则和第 4.3 节的行为变更。
- 现有的 `workspace-*`、`projects`、`server` 单测全部要通过；只有因第 4.3 节行为变更而改的用例例外，逐条列出。
- snap fixture 不需要重录，因为事件管线（session → workspace 聚合）不变。
- 新增"崩溃一致性"测试：在每种事件之后模拟崩溃，"检查点 + 重放"得到的状态要和不崩溃时一致。
- `run` 工具：每个后端录一个 fixture（按 capture-sdk 规则，一次一个、间隔开）。

## 10. 实施顺序（每步一个可单独合入的改动）

1. **1a**：加事件表，现有的状态变化先写日志，检查点带 `seq`，两种格式都写。不改任何行为。
2. **1b**：抽出 `decide` 和 `pump`，把派发入口都收进来，定时器改成事件。第 4.3 节的行为变更在这一步生效。
3. **1c**：server 和 ProjectManager 的计时器、carry-on 编排迁移进日志。
4. **1d**：`CommandRunner` 和 `run` 工具，所有后端可用，agy 迁移过来。

## 11. 已定事项（2026-12-12）

- **D1 粒度**：只记调度和生命周期事件，逐字流式内容仍写在消息正文里。正文丢失的问题由 `stream.jsonl`（已经同步写入）和第 4 步 host 的消息日志兜底。
- **D2**：用户消息优先，见第 4.3 节。
- **D3**：`task_end` 和 `wake` 同时到达时合并成一个 turn，`user` 和 `session` 消息仍然一条一个 turn。
- **D4**：沿用 `synchronous = normal`。

## 12. 实验环境 agent-team2

改动面大，不直接在生产实例上验证。另起一个独立实例 agent-team2，用来反复 kill 和体验：

- **代码**：单独的 git worktree 和分支，构建产物在它自己的 `dist/`，不碰生产的工作区和 `dist/`。
- **数据**：独立的 `AGENT_TEAM_BASE_DIR`，和生产数据完全隔离；端口与生产（9800）不同。
- **进程**：单独的 systemd user unit `agent-team2-server`，生产的 unit 完全不动。
- **混沌测试**：提供一个脚本，按间隔 `kill -9` 或正常重启 agent-team2，用来验证"检查点 + 重放"和 carry-on 的行为。
- **约束**：每次重启都会让被打断的 agent 用你的真实账号重新跑一轮。混沌脚本默认间隔要拉长，并限制次数，避免短时间内开出大量 session。

## 附录 A：现有调度规则（R1–R16）

| #   | 规则                                                                                                     | 位置                                   |
| --- | -------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| R1  | 限流重试排在用户消息前面，用户发消息就是"现在试"的信号；没有 lastPrompt 的 carry-on 型重试让位于用户消息 | workspace.ts:1340-1346                 |
| R2  | turn 运行中到期的重试，在 turn 结束时优先于排队消息                                                      | workspace.ts:1523-1527                 |
| R3  | carry-on 型重试让位于已排队的消息                                                                        | workspace.ts:1684-1685                 |
| R4  | 重启 carry-on 排在跨 session 消息前面                                                                    | workspace.ts:1460-1463                 |
| R5  | 启动间隔结束、server 重启时，carry-on 排在排队消息前面；重试又排在 cut 处理前面                          | workspace.ts:1658；server.ts:1282-1300 |
| R6  | carry-on 被 hold 或正在跑的 turn 挡住                                                                    | workspace.ts:1604                      |
| R7  | 排队按 `messages` 数组顺序，先进先出                                                                     | workspace.ts:1539-1541                 |
| R8  | wake 排在排队消息之后                                                                                    | workspace.ts:1543                      |
| R9  | hold 冻结队列；带重试的 hold 只能由 retryLast 解除                                                       | workspace.ts:1642-1663                 |
| R10 | 可以 steer 的条件                                                                                        | workspace.ts:1372-1382                 |
| R11 | `deliver` 与 `sendMessage` 判断是否排队的条件不一致（即 P1）                                             | workspace.ts:1345、1468、1735          |
| R12 | 10 分钟内再次被打断，不再自动 carry-on                                                                   | workspace.ts:1574-1583                 |
| R13 | 已经被模型回答过的重试，改为让它接着做                                                                   | workspace.ts:843-849、858-859          |
| R14 | steer 被读到之后，不再重发之前的 prompt                                                                  | workspace.ts:1416-1418                 |
| R15 | 没被读到的 steer 消息回到原位置，优先跑                                                                  | workspace.ts:1426-1427                 |
| R16 | agent 被移除时，只有来自别的 session 的排队消息转给继任者                                                | workspace.ts:1007-1016                 |

## 13. 实现记录（2026-12-12，agent-team2 分支 `event-loop`）

1a–1d 已在实验实例实现，未提交。与上文设计的出入：

- **收件箱沿用现有数据表示**：没有新建 Item 表。排队消息（`status: "queued"`）就是收件箱条目；重试、carry-on、wake 是隐式条目，由 `schedView()` 从 `AgentEntry` 读出。`decide()`（`service/src/workspace/scheduler.ts`）是纯函数，`Workspace.dequeueNext()` 循环执行它的决定。
- **事件是"状态差异"，不是语义事件**：`takeJournal()` 比较每个 agent 的调度状态和跟踪的消息，生成 `agent` / `message` / `message_removed` 三种事件。这样不用在十几个修改点逐一插桩，也能保证不漏。语义事件（TurnStarted 等）留到拆进程时按需要再加。
- **hold 有三种**：`retry`（限流，只能由重试结束）、`spacing`（ProjectManager 的启动间隔，用户消息可以越过）、`start`（重启后的启动间隔）。所有 hold 都以 `hold: {until, kind}` 存盘；旧字段 `pausedUntil` / `lastPrompt` 仍然只为 retry 写，旧版本照样能读。
- **hold 计时器归 Workspace**：server 的 `retryTimers` / `startTimers` 和 ProjectManager 的 `later(endPause)` 已删除。计时器到点即视为 hold 结束，计时器早触发 1 ms 也不影响。
- **`stopping`**：`abortAll("restart")` 之后，这个 workspace 的队列冻结、计时器清空，避免关机途中还去 carry-on。
- **agy 保留自己的 `run`**：它的 `run` 与 agy 的调用匹配、卡片渲染耦合，snap fixture 也依赖这些行为，这次没有迁移。其余后端使用 server 级的 `CommandRunner`（`service/src/server/runner.ts`）。
- **面板工具的入口统一为 `Workspace.setPanelTools`**：在项目工具之外，为每个 agent 加上自己的 `run`、`task_output`、`task_stop`；非项目工作区现在也有这三个工具。
- **命令结束的消息**：来源角色是新增的 `task`，界面显示为「Command · <任务 id>」，`fromSession` 不把它算作别的 session 发来的消息。
- **行为变化**（已体现在测试中）：
  - 已经到期的限流重试会自己触发，不再等 server 的计时器；
  - 用户消息排在 MR / lead 消息前面，能插入正在跑的 turn 时也优先插入；
  - 每个非 agy 的 agent 都多了三个工具，指令里多了一段 `run` 的说明。
- **日志不是严格的"先写后生效"**：`takeJournal()` 是在变更发生之后比对生成事件的。触发点是新消息、agent 开始干活、消息被移除、每次持久化请求和每次保存。有少数变化要等到下一个触发点才会落盘，例如计时器解除 hold、重启时 `takeCut` 和持久化之间的那一段。逐条核对过，这些变化在崩溃后都会被重启流程重新推出来（过期的 hold 直接解除，重启会重新分配启动间隔），结果一致。
- **独立审查（2026-12-12）后的修正**：
  - 重启时上报的命令结束只排队，由启动间隔放行，避免瞬间起一批 session（P1）；
  - 没有 `seq` 的快照（旧版本写的）不再重放残留事件；
  - 事件编号不会低于快照的 `seq`；
  - 历史重新加载时重新检查队列；
  - 命令结束先通知、再删除记录；
  - exit 文件改由外层 shell 写，路径含空格或引号也不受影响，用户命令里的 `trap` / `exit` 也覆盖不了；
  - 重启后仍在运行的任务可以被停止，用 boot id 防止 pid 被复用；
  - 日志保留 7 天。

## 14. 进程拆分：host 与 core（2026-12-12，已被第 15 节取代）

> 这一版把所有会话放在同一个 host 进程里。用户指出：升级 host、或者任何一个会话把 host 搞崩，所有对话都会一起断。第 15 节改为每个会话一个进程，下面保留作为记录。

### 拆成什么

| 进程     | 入口                                              | 内容                                                                                                                     | systemd unit（实验实例） |
| -------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| **host** | `dist/host.js`（`service/src/host/main.ts`）      | 所有后端的 CLI 会话（Claude SDK、`codex app-server`、agy / dsh / CodeBuddy 的 ACP、Cursor SDK），以及 `run` 的命令运行器 | `agent-team2-host`       |
| **core** | `dist/server.js`，设置了 `AGENT_TEAM_HOST_SOCKET` | HTTP / WebSocket、界面、Workspace 聚合与调度、事件日志、项目看板、MR 路由、面板工具的处理逻辑                            | `agent-team2-server`     |

不设 `AGENT_TEAM_HOST_SOCKET` 时，仍是原来的单进程模式（`LocalHost`），测试都在这个模式下跑。

### 怎么连

- Unix socket `<base>/.agent-team/host.sock`，权限 0600，每行一个 JSON（`host/protocol.ts`）。
- **core 发给 host**：建立、恢复、接管会话；调用会话方法；设置面板工具（JSON Schema 加 `run` 的作用范围）；`ack`；`ready`。
- **host 发给 core**：每个会话的事件（按 agent 编号，附带当时的状态快照），以及面板工具调用（core 执行后回 `toolResult`）。
- core 里每个 session 由 `RemoteSession` 代理表示。读状态取最近一次快照；命令变成请求发给 host；send、abort 和各项设置在本地立即生效，与原来的同步语义一致。发送尚未得到 host 确认之前，代理会忽略旧事件里"没在跑"的快照。

### core 重启时发生了什么

1. 关闭时冻结所有 workspace，不 abort。保存状态，每个 agent 的 `session.hostSeq` 记下已经应用到哪条事件，然后向 host `ack`，host 丢掉这之前的事件。
2. 新 core 先连 host，从 `hello` 里知道哪些会话还活着；对这些会话，`fromState` 保留那条正在输出的回复（不标 interrupted，也不算被打断）。
3. 用 `attach{after: hostSeq}` 让 host 补发保存之后的事件，再接上实时事件，回复从断开的地方接着写。
4. core 不在的这段时间里发起的面板工具调用，由 host 扣住；新 core `ready` 之后再交给它执行。
5. 被 kill -9 时也一样：重放从上一次保存的 `hostSeq` 开始，不重复、不遗漏。

### host 重启时

会话会断。core 检测到 socket 断开后以错误码退出，systemd 再把它拉起来；连上新 host 时没有活着的会话，就退回原来的流程：标记被打断、按启动间隔接着做。被打断的后台命令由 host 在启动时上报，送到 agent。

### 代价

- 各后端 adapter 的代码在 host 里，改 adapter 仍要重启 host，会打断会话。core 侧的改动（调度、界面、看板、MR）重启不再打断。
- core 执行了一个工具调用、还没回结果就挂了，这个调用会在新 core 上再执行一次。

### 真实会话验证（2026-12-12，agent-team2）

| 场景                                        | 后端                         | 结果                                                     |
| ------------------------------------------- | ---------------------------- | -------------------------------------------------------- |
| `run` 执行中，core 正常重启                 | Claude（claude-sonnet-5-5）  | 通过：turn 接着跑完，没有 interrupted，没有接着做        |
| 同上                                        | Codex（gpt-5.6-luna）        | 通过                                                     |
| 同上                                        | agy（agy/claude-sonnet-5-5） | 通过                                                     |
| `run` 执行中，core 被 kill -9               | Claude                       | 通过                                                     |
| 后台命令运行中，core 先正常重启、再 kill -9 | Codex                        | 通过：命令在 host 里没断，结束后结果送达，agent 接着回复 |
| turn 进行中，host 重启                      | Claude（haiku）              | 符合预期的降级：core 自动重连，agent 接着做并完成        |

四个回复里都没有重复的事件。

### 拆分部分独立审查（2026-12-12）后的修正

- **事件编号绑定 host 实例**：每个 host 进程有自己的实例 id，`hostSeq` 和实例 id 一起保存。实例 id 对不上时从 0 开始补发，避免 host 重启后旧编号把新会话的事件全部丢掉（P1）。
- **工具调用不重跑**：已经交给某个 core、还没得到回答的工具调用，core 重启后不会再执行一次，而是明确告诉 agent"面板在执行期间重启了，请先确认它是否生效"（P1）。
- **模型列表与可执行文件同步**：agy、dsh、CodeBuddy 会话报告的模型列表由 host 转发给 core；core 把 config.toml 里的可执行文件路径推给 host（P1）。
- **P2 修正**：
  - 命令结束按任务 id 去重；
  - core 用 hello 带回的快照初始化会话；
  - 没被任何工作区接管的 host 会话会被清掉；
  - 补发出现空洞时在回复里注明；
  - 唤醒消失时不再发空 prompt；
  - 发送失败时还原"正在运行"状态；
  - 记录事件出错不会影响会话本身；
  - 连接 host 设 15 秒超时；
  - `hostSeq` 与消息在同一个 `history.db` 事务里写入（`marks` 表）。
- **修正后在真实会话上复测**：Claude（core 被 kill -9）、Codex（core 正常重启）、agy（core 正常重启），全部通过。

## 15. 每个会话一个进程（2026-12-12，取代第 14 节）

### 结构

- **core**（`dist/server.js`，设置了 `AGENT_TEAM_WORKERS=1`）：界面、调度、事件日志、看板、MR 路由、面板工具的处理逻辑。
- **worker**（`dist/worker.js`）：**每个 agent 一个进程**，里面只有这一个会话的 CLI，以及它用 `run` 跑的命令（命令目录按 agent 分开）。每个 worker 有自己唯一的 socket，放在 `<base>/.agent-team/workers/` 下。
- 不再有集中的 host。core 直接连每个 worker 的 socket（`WorkerHost` / `Link`，在 `session/remote.ts`）。
- core 的 systemd unit 设为 `KillMode=process`：重启 core 只替换 core 自己，所有 worker 原样保留。

### 各种情况

| 事件                              | 影响范围           | 怎么恢复                                                                                                                                                                            |
| --------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| core 重启或被 kill -9             | 无                 | 新 core 扫描 socket 目录，用 hello 认领每个 worker，补发保存之后的事件，turn 接着跑                                                                                                 |
| 某个 worker 崩溃                  | **只有这个 agent** | 记一条"会话进程意外结束"；下一次请求时起新 worker、恢复会话、接着做；同一条消息 10 分钟内再次崩溃就不再自动接着做                                                                   |
| 升级（重新构建 `dist/worker.js`） | 无                 | worker 的版本是 `dist/worker.js` 内容的哈希。版本旧、且会话空闲（没在跑、没有后台任务、没有唤醒、没有在跑的命令）的 worker 退出；下次需要时按新版本起，恢复会话。正在跑的等跑完再换 |
| 空闲 30 分钟                      | 无                 | worker 退出以节省内存，下次需要时再起                                                                                                                                               |

- **按需起进程**：恢复会话、设置面板工具、修改配置、`ack` 都不起进程，只记在 core 里；第一个真正需要进程的请求（发送、查询用量等）才起，起来后先恢复会话、再补上面板工具。
- **新进程的事件编号从 0 开始**：core 侧同时清零（`rebase`），存盘时记下实例 id，防止把新进程的事件当成已处理过的丢掉。
- **接管连接需要显式 hello**：只有发了 `hello` 的连接才会被 worker 当作 core；`status` 只读，不接管，供诊断使用。

### 真实会话验证（worker 模式，agent-team2）

| 场景                                               | 结果                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Claude 执行 `run` 期间重启 core                    | 通过                                                                                       |
| Claude 和 Codex 同时在跑，kill -9 Claude 的 worker | 通过：只有 Claude 被打断，在新进程里接着做并完成；Codex 的 worker 没变，正常完成           |
| Claude 的 turn 进行中，`dist/worker.js` 换成新版本 | 通过：这个 turn 在旧进程里跑完；旧进程空闲后退出；下一个问题在新版本进程里回答，上下文还在 |
| 重新构建后重启 core                                | 30 个 worker 中，28 个空闲的旧版本 worker 被逐个换下                                       |

这一轮在真实会话测试中发现并修复了两个问题：

- 新进程的事件编号没有清零，导致新进程的输出被丢弃；
- 诊断连接会抢走 core 的连接。

### 运维

- **混沌测试**：`scripts/chaos.sh [轮数] [间隔] [kill9|restart|mixed] [core|worker]`。`worker` 模式每轮随机 kill -9 一个会话进程。
- **彻底停掉实例**：`systemctl --user stop agent-team2-server` 只停 core，worker 会留着。要连 worker 一起停，在 stop 之后对 `pgrep -f "^[^ ]*/node <agent-team2 目录>/dist/worker\.js$"` 列出的 PID 逐个 kill。

### 第三轮独立审查（2026-12-12）后的修正

- **P0**：一个 worker 起不来（构建缺失、config 写坏、20 秒内没开始监听），被拒绝的 Promise 没人处理，会让整个 core 退出。现在只让这个 agent 的请求失败。
- **P1**：
  - 只有 agent 当前的那个进程能代表它：别的进程断开不算崩溃，它发来的事件也不再采用；core 启动扫描时如果发现同一个 agent 有两个进程，保留正在跑 turn 的那个，另一个结束。
  - 正在发送的计数不再被减成负数，否则这个 agent 永远不会被判定为空闲。
  - 不会再留下孤儿进程：空进程收到 `retire` 或 `destroy` 时退出；进程启动过程中收到的 `destroy` 等启动完再执行；恢复会话失败时让进程退出、请求报错；起来 60 秒内没有会话交给它的进程自己退出。
  - core 启动扫描时，只有确认没有进程在监听（`ENOENT` / `ECONNREFUSED`）才删 socket；回应超时或协议不匹配的进程保留并告警。
  - 崩溃时如果还有命令在跑，立即起新进程，让命令结束的通知能送到。
- **P2**：
  - 新进程拿到会话和面板工具之前，其他请求先等着；
  - 新起的进程也挂上空闲计时器；
  - 崩溃后的"接着做"也走启动间隔，避免一次死一批时同时起一批会话；
  - 没有 core 连接、空闲超过 24 小时的 worker 自己退出。
- **没有修的 P2**：
  - worker 日志不轮转，删除 agent 后不清理它的日志和命令目录；
  - 从单进程模式切到 worker 模式时，切换前的后台命令通知会丢；
  - 按需起进程，导致 agy、dsh、CodeBuddy 的模型列表要等到这些 agent 第一次被用时才更新。
- **修正后在真实会话上复测**：
  - 崩溃隔离（Claude 被杀，Codex 不受影响）；
  - 滚动升级（Claude）；
  - core 被 kill -9（Codex）；
  - core 正常重启（agy，Claude 模型）。

  全部通过。

### 第四、五轮独立审查（2026-12-12），最终结论：可以合

- **P0**：删除 agent 或工作区时，`destroy` 没有送到它的 worker，CLI 会继续跑。现在直接发给当前进程（正在启动的，等启动完再发），已用真实会话验证进程、CLI 和命令都会停掉。
- **P1**：派发后 500 ms 内被 kill -9 会悄悄丢掉这个 turn。现在回复还在输出时，调度状态记为 `cut`，恢复后会接着做。
- **P2，全部已修**：
  - worker 报告后端是否支持把消息插进正在跑的 turn；
  - 环境变量没变时不重启 CLI；
  - 进程启动期间不发确认（ack），只有消息存盘时才发；
  - 任务 id 加入时间成分，不会重复；
  - 归档工作区里的命令结束先排着，取消归档后再走；
  - 转发消息也遵守用户优先，用户消息也要等启动间隔；
  - 单进程模式下先给"接着做"分配启动间隔，再上报命令结束；
  - 没有 `seq` 的快照之后写入的事件照样重放；
  - 没人认领但还在跑的 worker 不杀；
  - 进程没了导致的发送失败不再多报一条错误；
  - 命令从一开始就被记录；
  - 每个事件只读、只序列化一次状态；
  - 没有 core 时，工具调用超过 30 分钟就放弃，之后的调用立即报错；
  - "接着做"带上排着的命令结束，合成一轮（包括 ProjectManager 送来的"接着做"）。
- **新建 agent 也按需起进程**：lead 在收到消息之前不占进程。
- **测试稳定性**：几个依赖固定时间差的测试改成轮询；拆分测试默认用很长的工具等待时间，只有专门测"放弃"的那个测试设短。
- **真实会话**：在最终版本上复测了 Claude（core 重启）、Codex（core 被 kill -9）、agy（core 重启）、崩溃隔离、删除正在跑的 agent，全部通过。

### 接入

面板域名下的 `/agent-team2/` 由 nginx 的 `/etc/nginx/agent-team2.locations.conf` 转到 9801，`nginx.conf` 在生产那行 include 之后加了它。改动前的 nginx.conf 备份为 `nginx.conf.bak-before-agent-team2-<时间>`。

## 16. 生产升级（2026-12-12）

用 `scripts/drain-upgrade.sh` 把生产（9800）从 `eeb0da2`（单进程）升级到 `16733bb`（worker 模式）。

- **升级前验证**：在生产数据的一致性副本上，新旧代码读出的内容完全一致（8 个工作区、464 条消息、各 agent 的会话 id、模型和调度状态）；新版本以 worker 模式把副本完整跑起来，消息逐条一致；旧代码能读新版本写过的数据，可以回滚。在模拟生产（9803）上演练了正常切换和故意失败后的回滚，并修掉了脚本自身的两个问题：回滚时恢复代码失败会导致旧服务没有重新启动；预构建会挪动生产的 HEAD。
- **过程**：13:38 开始预构建（check、单元测试、构建全部通过，约 1.5 分钟），13:40 生产已空闲，连续安静 60 秒后切换。停服到新版本起来约 1 秒，13:41:24 核对完毕：8 个工作区、478 条消息都在。
- **结果**：unit 加上了 `AGENT_TEAM_WORKERS=1` 和 `KillMode=process`；生产工作区里另一个会话未提交的改动原样保留（与新分支重叠的 `styles.css` 两边的改动都在）。备份在 `~/.local/share/agent-team-upgrades/20261212-133846`（数据、unit、旧 `dist`）。
- **之后**：`deploy-deferred.sh` 的重启只替换 core，不再打断任何会话；`drain-upgrade.sh` 只在从单进程模式迁移时需要。
