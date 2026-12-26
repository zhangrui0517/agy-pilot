# 分级验收标准、返工协议与熔断规则

总控（Antigravity）作为验收官，以**最小 Token 消耗换取最高质量把控**。验收只做报告核查与轻量只读检查（审查 `git status -sb`、`git diff --stat` 与关键文件的定向 `git diff -- <file>`，并可在规划与验收阶段做轻量定向只读查证：查看目录结构 / 项目规范（`AGENTS.md` / `CLAUDE.md`），定向读取少量关键入口、接口定义或配置文件，建议单轮不超过 3~5 个关键文件或定向行段，**不得大范围通读业务实现或整库搜索**），**不得借验收名义直接排障、改代码或代跑修改类 / 编译类 / 测试类命令**；任何修复与补跑验证都必须通过 `resume_task` 打回执行端。若架构决策、验收判断或返工定位需要跨多文件深挖或大范围检索等新的代码事实，须先派一轮 `mode: "readonly"` 侦察，禁止总控凭空猜测或自行大范围读源码。

> **等待与验收期间的可见性与活性监控（`agy` CLI 原生轻量体系）**：长任务等待时依赖底部 `statusLine`（`hooks/statusline.mjs` + `stack_with_default: true`）实时显示运行中委派智能体（引擎/模式、标题、耗时、当前动作 `[Read ...]` / `[Bash ...]`、子进程数如 `2子进程`、`⚠ 疑似卡死` 预警）与 `update_steps` 原生置顶清单；由于 `agy` CLI 渲染 `statusLine` 时不透传 OSC 8，默认已关闭冗余超链接转义（兼容终端如需手动开启可设 `AGY_PILOT_HYPERLINKS=1`）。运行 / 完成 / 失败记录由 `hooks/delegation-card.mjs` 内联卡片呈现，可按 `Ctrl+O` 展开 / 折叠对话步骤；需要查看完整工作详情、最近动作轨迹、实时输出片段与日志路径时调用 `/agy-pilot-status`（`list_tasks({ includeOutput: true, limit: 10 })`，展示 `outputMode`、`currentAction`、`liveness`、`recentActions`、`stalled`、最新输出摘要与 `liveLogFile`）。这些均为只读展示，不改变总控的验收权限边界。
>
> **防误判活性判据**：严禁仅凭 `stdoutBytes === 0` 或 `lastOutputAgeMs` 较长判定卡死；须结合 `outputMode`（`stream` / `buffered`；聚合输出模式下退出前 `stdoutBytes === 0` 属常态）、`currentAction`（如 `Read ...` / `Bash ...`）与 `liveness`（`alive`、`state: active/idle/stalled`、`childCount`、`activeChildren`、`cpuDeltaMs`）综合判断。只要 `liveness.state === 'active'`（有新流式事件、CPU 增量 > 0 或子进程树在推进）即属正常执行，继续 `wait_task`；仅当 `stalled: true` / `liveness.state === 'stalled'` 持续触发（无流式事件且连续采样无 CPU 增量与子进程活动）才判定疑似卡死并按失败通知规范处理。差异化时长基线（参考值，不作硬超时）：常规轻任务（读码 / 小改动）1~5 分钟、常规多文件实现 / 测试 5~15 分钟、重型环境任务（Docker / WSL2 冷启动、全量迁移 / 编译 / 压测）15~30+ 分钟。

---

## 一、分级验收清单

### 通用必检（所有级别均执行）

1. **检查结构化摘要**：若 `dispatch_task` / `resume_task` / `wait_task` 返回 `status: "running"`（`isError: false`），先继续调用 `wait_task({ taskId })` 等到终态再进入验收（续等期间按上方防误判活性判据结合 `outputMode` / `currentAction` / `liveness` / `stalled` 判活，严禁仅凭 `stdoutBytes === 0` 或 `lastOutputAgeMs` 较长误判卡死）。终态时确认 `ok` / `isError` / `exitCode` / `timedOut` 正常结束，记录 `agent`、`taskId`、`sessionId`、`logFile`、`nativeSession`。若 `isError: true`、`exitCode` 非 0、`timedOut: true`，或配置的默认引擎不可用（`error: "configured_default_unavailable"` 结构化错误，含 `configuredDefaultUnavailable`、`reason`、`installedAgents`、`message`，不会静默回退），或命中代码级护栏（`recursive_delegation_blocked`、`rework_limit_exceeded`、`resume_workdir_mismatch`、`resume_mode_escalation_blocked`），立即按“委派失败与 2 轮熔断强制通知”处理，不进入验收；需要定位原因时仅定向读取 MCP 工具返回的 `error` 与 `logFile` 中的 `stderr` 片段，不整文件灌入上下文，不读项目日志与执行端私有日志（如 `~/.claude/projects/*.jsonl`）。
2. **越界与卫生检查**：在项目目录执行 `git status -sb; git diff --stat`，核对：
   - 变更文件是否全部落在简报“允许修改”范围内；
   - 是否意外生成垃圾文件、临时日志或锁文件误改；
   - 非 Git 仓库则委派只读子任务（`mode: "readonly"`）做文件列表 / 变更核查，禁止总控自行大范围遍历源码。
3. **验证证据核查**：确认简报要求的验证命令已由执行端真实执行并给出结果；**未执行、缺失或结果存疑时，一律通过 `resume_task` 打回执行端补跑确认（复用原会话）**，总控不代跑修改类 / 编译类 / 测试类命令，绝不轻信口头“已通过”。
4. **会话可返工性**：记录 `nativeSession`。为 `false` 时说明该引擎 / 自定义 CLI 不支持原生续跑（如 `aider` 或未配置 `resumeArgsTemplate` 的自定义 CLI），后续返工需用 `dispatch_task` 新开会话并在简报中带上已完成改动与当前待修复项，不能伪装成续跑。
5. **分阶段验收**：多个重型串行阶段（例如冷启动 Docker/WSL2 → 数据库迁移 → 全量集成验证 → 启动最终服务）必须按简报拆分的可独立验收子阶段逐段验收，严禁把多个重型串行阶段打包进同一黑盒任务，也严禁拿最后一步才生效的端口 / 终态信号探测中段进度。

### 按风险分级抽查 Diff

| 风险等级 | 典型任务 | 总控验收动作 |
| :--- | :--- | :--- |
| **L1 低风险** | 文档修订、注释/文案调整、简单工具函数、单测补齐 | 通用必检 + 快速扫读变更摘要；仅对存疑文件看 `git diff -- <file>` |
| **L2 中风险** | 常规业务接口/组件开发、Bug 修复、中等重构 | 通用必检 + 逐个检查核心文件的 `git diff -- <file>` + 核对边界条件、错误处理与项目规范合规性 |
| **L3 高风险** | 架构/公共契约修改、跨模块重构、权限/安全/数据迁移 | 通用必检 + 全量审阅核心 diff + 可选另开一轮只读 `mode: "readonly"` 的新会话（无实现者偏见）对照契约做交叉审查 + 要求原执行端经 `resume_task` 补跑关键测试并核查真实输出（总控不代跑） |

---

## 二、判定标准（何时必须打回返工）

满足以下任一 **阻塞项（Blocker）** 即判定**不通过，必须返工**：

1. **功能/契约缺失**：未完整满足任务目标，或破坏了既有接口/类型契约。
2. **越界修改**：改动了简报禁区或无关代码且无充分理由。
3. **验证失败或造假**：测试/类型检查/lint/项目结构检查未通过，或未按要求实跑验证（包括 `timedOut` 导致任务中断且未产出可用结果）。
4. **明显缺陷或隐患**：空值/异常未处理、资源泄漏、并发/状态竞态、硬编码凭据、违背项目 `AGENTS.md` / `CLAUDE.md` 硬性规范。

仅存在轻微风格建议且不影响正确性与规范的，可在验收报告中注明，不必为吹毛求疵浪费返工轮次；如需落实修改，仍应通过 Delta 返工单交由执行端执行。

---

## 三、结构化 Delta 返工协议

1. **必须复用原会话**：调用 `resume_task` 时**务必传入上一轮返回的 `sessionId`**，禁止重开新会话让执行端重读整个项目。`resume_task` 会自动从会话记录中读取原引擎、工作目录、模式与模型，并在代码层锁定原会话 `workDir`（不一致返回 `resume_workdir_mismatch`）、禁止静默提权（高于原 `mode` 返回 `resume_mode_escalation_blocked`）。
2. **返工单模板**（写入系统临时目录或会话 `artifactDirectoryPath/scratch/` 下的 `agy-pilot-rework-<n>.md`，**禁止写入项目仓库根目录**，由 `promptFile` 传入）：

```markdown
# 返工修改单（第 <1/2> 轮）

验收未通过，请基于当前工作区现状，**仅针对以下问题做精准增量修复**，不要重做已通过的部分。

## 必须修复项（Blocker）

### [R1] <简短问题标题>
- **定位**：`<文件路径>:<行号或函数名>`
- **现状问题**：<具体哪里不对，违背了哪条验收标准或报错信息>
- **修改要求**：<明确期望的实现方式或正确行为>

### [R2] ...
- **定位**：...
- **现状问题**：...
- **修改要求**：...

## 返工后必跑复验命令
- `<命令 1>`
- `<命令 2>`

## 回传要求
仍按原压缩格式汇报：仅列出本轮新增改动、逐条对应 `[R1]/[R2]` 的修复说明，以及复验命令结果。
```

3. **调用示例**：

```json
{
  "sessionId": "<上一轮 sessionId>",
  "promptFile": "<临时返工单路径>"
}
```

4. **非原生续跑引擎与失败场景处理**：
   - 若 `dispatch_task` 返回 `nativeSession: false`（例如 `aider` 或未配置 `resumeArgsTemplate` 的自定义 CLI），该引擎不支持原生会话续跑，`resume_task` 会直接报错。返工时改用 `dispatch_task` 新开会话，在简报中列出已完成的改动与当前待修复项，避免重复返工。
   - 若 `resume_task` 返回“not found”，检查 `sessionId` 是否来自本数据目录，或会话是否已被 200 条上限淘汰；必要时新开会话并在简报中附带当前工作区现状摘要（不要假装续跑）。
   - 若 `resume_task` 返回“does not support native session resume”，改用 `dispatch_task` 新开会话并附上下文。
   - 若返回“belongs to agent …”，说明误传了其他引擎的会话；去掉 `agent` 参数或使用原引擎。
   - 若返回 `rework_limit_exceeded`，说明该子任务已超过 2 轮返工并由代码层强制熔断，立即按第四节通知用户，严禁换新会话绕过。
   - 若返回 `resume_workdir_mismatch` 或 `resume_mode_escalation_blocked`，说明续跑参数与原会话锁定值不一致，按原会话的 `workDir` 与原 `mode` 修正，或在用户明确授权后通过 `dispatch_task` 新开会话并说明原因。
   - 若 `nativeSession` 为 `true` 但 `resume_task` 续跑后执行端丢失上下文，返工单中补充“当前工作区已包含上一轮改动”的关键文件指针。

---

## 四、2 轮熔断规则（防止死循环）

同一子任务**最多允许 2 轮返工**，且 `resume_task` 在代码层强制校验返工上限（第 3 轮起 `turns >= 3` 直接返回 `rework_limit_exceeded`，不会静默放行）。若第 2 轮验收仍存在阻塞项，立即停止返工，**严禁总控自行收口或静默接管**，必须触发“委派失败与 2 轮熔断强制通知”：携带诊断字段（`agent`、`exitCode`、`isError`、`timedOut`、`error`、`sessionId`、`nativeSession`、`logFile`，必要时附 `subtype`、`configuredDefaultUnavailable`）立即向用户通知，并给出以下可选方案供用户决策：

1. **粒度过大 / 上下文失焦** → 建议回滚或保留可用部分，将剩余问题拆成更小的单点子任务，重新 `dispatch_task` 派发（必要时换更合适的智能体）。
2. **执行模型推理能力不足** → 建议在 `dispatch_task` / `resume_task` 中显式传 `model: "<更强模型>"` 或 `effort: "high"` 重跑该难点任务（模型名可用 `get_config { includeModels: true }` 返回的 `agents[].models` 或配置中的默认模型获取）。
3. **需求或约束本身有冲突** → 暂停派单，向用户呈现现状、根因与可选方案，请用户拍板。
4. **用户决定调整方案** → 仅在用户明确指示或**本次显式授权**后，才可按授权改变委派方式；历史授权不自动延续，也不得默认由总控直接修改代码。

熔断后的交付说明必须写明：熔断原因、已尝试的返工轮次、当前遗留问题与建议的下一步。

---

## 五、验收交付摘要模板

```markdown
- **状态**：完成 / 部分完成 / 阻塞
- **执行智能体**：<agent>（<model 或 默认模型>），返工轮次：<0/1/2>
- **变更清单**：`文件路径` — 一句话说明
- **实跑验证**：`命令` → 退出码与关键输出摘要（区分总控亲跑的只读验收命令 / 执行端回传的修改与编译测试命令）
- **风险与未覆盖项**：若有列出，无则写“无”
```
