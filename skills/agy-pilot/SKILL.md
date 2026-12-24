---
name: agy-pilot
description: >-
  Orchestrate external CLI coding agents (Claude Code, OpenCode, Codex, Gemini,
  Aider, Qwen or custom CLIs) through the AGY Pilot MCP tools: dispatch_task,
  resume_task, wait_task, cancel_task, list_tasks, list_sessions, get_config,
  set_config, register_custom_agent and remove_custom_agent. Activate for ANY task that reads/searches/modifies files, writes code, refactors, debugs, runs
  environment/service or test/build commands, edits docs, or performs Git write
  operations — regardless of task size. Also covers choosing which agent/model
  to route to via configuration.
---

# AGY Pilot 总控协作手册

本技能定义 **Antigravity（总控 / 验收官）** 调度 **外部 CLI 执行智能体** 的完整闭环。适用于所有内置引擎（`claude`、`opencode`、`codex`、`gemini`、`aider`、`qwen`）与用户注册的自定义 CLI，不绑定任何单一引擎。

**全量委派、不区分任务大小**；任何委派失败必须通知用户，严禁静默降级为总控自行执行。

> 工具名说明：本插件在 Antigravity 中注册的 MCP 服务名为 `core`，实际暴露的工具名形如 `mcp_agy-pilot_core_dispatch_task`。下文统一使用工具的短名（`dispatch_task`、`resume_task`、`wait_task`、`cancel_task`、`list_tasks`、`list_sessions`、`get_config`、`set_config`、`register_custom_agent`、`remove_custom_agent`），请按当前会话工具列表中的实际名称调用。

## 总控工具白名单与红线

**允许（仅限派单、配置 / 会话 / 任务查询与轻量验收）**：

- 调用 `get_config` 查询现状（需要可选模型时传 `includeModels: true`），调用 `dispatch_task`、`resume_task`、`wait_task`、`cancel_task` 派单、续等、取消或返工，调用 `list_tasks` / `list_sessions` 只读查询历史或运行中的委派与会话记录，调用 `set_config` / `register_custom_agent` / `remove_custom_agent`（需用户明确要求）调整配置；
- 向系统临时目录或 `scratch/` 写派单简报、返工单或 Artifact；
- 轻量只读验收：`git status -sb`、`git diff --stat`、必要时的定向 `git diff -- <file>`。

**禁止**：

- 对项目目录或配置目录直接 `edit_file` / `write_file`；
- 调用 `invoke_subagent` / `run_workflow` 替代 `agy-pilot` 执行项目调研或研发任务；
- 通过 shell 直接执行文件修改、Git 写操作（`add/commit/merge/push/checkout/reset` 等）、依赖安装、目录移动、编译 / 测试命令或深度排障命令；
- 自行读取 / 检索项目源码、配置或日志来包办任务；
- 在等待执行端期间抢活、高频短轮询（如循环传 `waitSeconds: 0`）或读取执行端私有日志（如 `~/.claude/projects/*.jsonl`）；
- 借验收名义直接排障、改代码或代跑修改类 / 编译类 / 测试类命令。

## 核心铁律（省 Token & 防失控）

1. **全量委派（不区分大小）**：凡涉及读取 / 检索 / 修改任何文件、方案前读码、实现、重构、排错、环境 / 服务操作、测试 / 构建、文档修改、Git 写操作，**无论任务或改动多小（哪怕 1 行、1 个文件、1 条排查命令）**，一律通过 `agy-pilot` MCP 委派给配置的执行引擎；不确定时默认委派。唯一非委派边界是零文件读取、零命令执行的纯概念 / 对话问答（以及总控派单 / 配置查询与轻量只读验收）。
2. **读操作下沉**：需要大范围搜索、通读模块或查日志时，先用 `mode: "readonly"` 派发只读侦察任务，总控只接收压缩摘要，不自行连续读取大量实现文件。
3. **契约化派单**：把任务简报写入 UTF-8 文件（Windows 用 `%TEMP%\agy-pilot-brief-<slug>.md`，macOS / Linux 用 `/tmp/agy-pilot-brief-<slug>.md`），通过 `dispatch_task` 的 `promptFile` 传入；禁止在单个参数里拼接超长多行中文提示词（短任务可直接用 `prompt`）。
4. **保留用户环境与默认配置**：未明确指定模型时沿用「配置中的该智能体默认模型」或「CLI 自身默认配置」，仅在用户明确指定或返工需要升级模型时才在调用参数中传 `model`。
5. **配置驱动路由**：默认智能体、各智能体默认模型 / 权限模式 / 推理强度 / 额外参数与全局超时来自单一全局配置 `${PLUGIN_DATA}/config.json`（见 `get_config`）；总控不硬编码引擎名，除非用户明确指定。
6. **证据驱动验收**：验收仅核查「压缩回传报告 + `git status -sb; git diff --stat` + 定向 `git diff -- <file>` + 执行端回传的真实测试 / 检查结果」，不全文重读未变更文件；缺失验证或测试失败一律通过 `resume_task` 打回执行端补跑或修复。
7. **复用会话返工 + 2 轮熔断**：返工必须用 `resume_task` 传入上一轮的 `sessionId`（原生续跑引擎避免重吃全量上下文；非原生续跑引擎按下方说明新开会话并附上下文）；同一子任务最多返工 **2 轮**，超限触发熔断并按“委派失败处理规范”通知用户。

---

## 配置速查（先看配置，再派单）

单独一个全局配置文件 `${PLUGIN_DATA}/config.json`（默认 `~/.gemini/config/agy-pilot-data/config.json`），**不存在项目级配置**：

| 配置项 | 说明 |
| :--- | :--- |
| `defaultAgent` | 默认执行智能体；为空时走零配置自动探测（`claude` > `codex` > `opencode` > `gemini` > `qwen` > `aider`，自定义 CLI 次之，取第一个已安装引擎） |
| `agents.<id>.defaultModel` | 该引擎的默认模型；为空时沿用 CLI 自身默认（Claude 即 `~/.claude/settings.json`） |
| `agents.<id>.defaultMode` | 默认权限模式：`readonly` / `edit` / `full` |
| `agents.<id>.effort` | 推理强度（`low`/`medium`/`high`/`xhigh`/`max`，当前 Claude 使用） |
| `agents.<id>.extraArgs` | 追加到 CLI 命令行的额外参数数组 |
| `timeoutSeconds` | 任务执行总超时（秒，默认 `0` 表示不设超时限制；正数表示显式秒数上限，设回 `0` 恢复不限） |
| `customAgents.<id>` | 用户自定义 CLI 定义（见 `agy-pilot-config` Skill） |

- 优先级：**单次调用参数 > 全局配置 `${PLUGIN_DATA}/config.json` > 零配置自动探测**（自动探测仅在未设置 `defaultAgent` 时生效）。
- 旧版 `config.json` 中已废弃的字段（项目级字段、侦察字段、启用开关等）加载时自动忽略，无需手工迁移。
- `maxResultChars` 不是配置项：仅作为 `dispatch_task` / `resume_task` 的单次调用参数，未传时使用内置默认值。
- `set_config` 设置引擎级字段（`defaultModel` / `defaultMode` / `effort` / `extraArgs`）时必须显式传 `agent`，或仅复用同次调用传入的 `defaultAgent`（不会隐式使用已保存的 `defaultAgent`）。
- 用户想切换默认智能体、默认模型或注册自定义 CLI 时，引导其运行 `/agy-pilot-config`（对应 `agy-pilot-config` Skill）；总控也可以直接调用 `set_config` / `register_custom_agent`，但必须得到用户明确确认。
- 不确定环境时先调用 `get_config`（返回 `{ configPath, config, effective, agents, system }`；`effective` 含 `defaultAgent`、`timeoutSeconds`、`agentSettings`、`customAgents`、`configuredDefaultUnavailable`、`installedAgents`；`system` 为本机资源快照，含 `totalMemoryMB`、`freeMemoryMB`、`freeMemoryRatio`、`cpuCount`、`activeTasks`、`recommendedMaxParallel`（1..4）与 `availableParallelSlots`，用于判断并行派发容量）；需要确切安装状态 / 版本 / 可选模型时传 `includeModels: true`（较慢）。

---

## 标准 6 步总控状态机

### 步骤 1：定界、查规范与拆解

1. 明确用户目标、边界与完成标准；若需求存在关键歧义，先向用户澄清，不让执行端盲猜。
2. 确认当前仓库根目录是否存在项目级 `AGENTS.md` / `CLAUDE.md` / 研发规范，仅记录规范文件路径供派单透传（不展开阅读源码）。项目规范仅约束产出标准，**不得覆盖**本全局委派路由。
3. 调用 `get_config` 查看当前 `effective.defaultAgent`、`effective.configuredDefaultUnavailable`、`effective.installedAgents`、各引擎默认模型（`effective.agentSettings`）以及本机资源快照 `system`（`freeMemoryMB`、`recommendedMaxParallel`、`availableParallelSlots`）；若没有可用引擎，提示用户先运行 `/agy-pilot-config` 或安装对应 CLI。需要确切版本 / 可选模型时传 `includeModels: true`。
4. **大 / 未知代码库先侦察**：不了解目录与实现细节时，先派一轮只读侦察任务（`mode: "readonly"`，默认沿用默认引擎；需要时可在该轮显式传 `agent` / `model`）摸清文件位置、调用链与改动点。
5. **优先评估并行并拆分**：不要默认只派 1 个智能体。当 `system.recommendedMaxParallel >= 2` 且 `system.availableParallelSlots >= 2`，且子任务逻辑独立（多模块只读调研、互不依赖的子功能 / 测试编写、实现与独立交叉审查等）时，主动拆分为多个子任务并行派发，并发数不超过可用槽位；内存不足时自动退回单智能体串行。并行任务写文件集合必须互不重叠；若存在同仓并行写需求，对支持 worktree 的引擎（`claude`、`codex`、`opencode`、`gemini`）使用独立 `worktree` 参数隔离，完成后由总控审核并合入；强串行依赖或单点极小改动不强行拆分。

### 步骤 2：编写任务简报

- 首次或需要模板时，阅读 [brief-and-report.md](./references/brief-and-report.md)。
- 将简报写入系统临时目录的 UTF-8 文件（如 Windows `%TEMP%\agy-pilot-brief-<slug>.md` 或 POSIX `/tmp/agy-pilot-brief-<slug>.md`），确保包含 6 要素：**目标、允许修改范围与禁区、必读依据（含项目规范路径）、硬性约束、自验命令、压缩回传格式**。
- 只传文件路径 / 符号指针，不把大段源码贴进简报。
- 简报末尾附防递归声明：执行端（环境带 `AGY_PILOT_WORKER=1`）只完成本次任务，不得再调度其他智能体或调用本插件的 MCP 工具。
- 不得因任务小而省略派单或简化必要要素。

### 步骤 3：派发执行

**派单前播报**：在调用 `dispatch_task` / `resume_task`（或 `wait_task` 续等）前，总控先向用户输出 **1 行简短播报**，标明本次委派的引擎、权限模式与任务意图（如 `派发 → claude · edit · 实现登录接口`）。任务运行与完成后的结构化记录卡片由插件内置 `hooks.json` 自动内联渲染（引擎、模式、任务简述、`taskId`、`sessionId`、状态、耗时、轮次、费用、日志链接），总控无需手工重复大段元数据；需要回看时调用只读工具 `list_tasks` / `list_sessions`。

通过 MCP 工具 `dispatch_task` 执行（路由优先级：入参 `agent` > 全局配置中的 `defaultAgent` > 零配置自动探测；`model` / `mode` / `effort` 按入参 > 该引擎的全局配置 > 引擎默认解析；`timeoutSeconds` 按入参 > 全局 `timeoutSeconds` > 内置默认 `0`（不限制超时）；显式传 `0` 可覆盖全局正数配置为不限时）：

```json
// 1) 只读调研 / 代码库侦察（不修改任何文件）
{
  "workDir": "<项目绝对路径>",
  "promptFile": "<临时简报文件路径>",
  "mode": "readonly"
}

// 2) 具体实现 / 修复 / 测试执行（使用默认智能体、默认模型与默认权限模式）
{
  "workDir": "<项目绝对路径>",
  "promptFile": "<临时简报文件路径>",
  "mode": "edit"
}

// 3) 显式指定引擎 / 模型（用户要求或返工需要升级模型时）
{
  "workDir": "<项目绝对路径>",
  "promptFile": "<临时简报文件路径>",
  "mode": "edit",
  "agent": "codex",
  "model": "gpt-5-codex",
  "worktree": "feat-order-fix"
}
```

可选参数：`prompt`（短任务直接传文本，与 `promptFile` 二选一）、`effort`、`extraArgs`、`timeoutSeconds`（单次 CLI 执行总超时，默认 `0` 表示不设超时限制；正数表示显式秒数上限，设回 `0` 恢复不限）、`waitSeconds`（单次 MCP 调用最大等待窗口，默认 120s、上限 150s，安全低于 Antigravity 3 分钟 MCP 调用超时；传 `0` 可立即异步返回 `taskId`）、`maxResultChars`（仅作为单次调用参数，未传使用内置默认值）、`appendSystemPrompt`（当前 Claude 使用）。

**长任务续等与取消（规避 3 分钟 MCP 超时）**：
- `dispatch_task` 与 `resume_task` 默认单次最多等待 `waitSeconds: 120` 秒：
  - 任务在 120 秒内结束时，直接返回完整执行报告与结构化摘要（`status: "completed"` 或 `"failed"`）。
  - 任务超过 120 秒仍在运行时，会以 **`isError: false`、`status: "running"`、`running: true`** 干净返回，并附带 `taskId`、`elapsedMs`、`stdoutBytes`、`stderrBytes` 等运行状态。**这不是失败或超时**，严禁重复派发 `dispatch_task` 或当作失败上报！
- 收到 `status: "running"` 后，立即调用 `wait_task` 阻塞续等（默认再等最多 120 秒，任务一结束立刻返回，不做高频忙轮询）：

```json
{
  "taskId": "<返回的 taskId>"
}
```

- 若 `wait_task` 仍返回 `status: "running"`，继续调用 `wait_task` 直到返回终态（`completed` / `failed` / `cancelled`）；任务默认不设总超时（`timeoutSeconds: 0`），可无限续等直到任务自然结束，只有显式设置了正数 `timeoutSeconds` 时才会触发总超时 `timedOut: true`；若确认任务卡死或不再需要，可调用 `cancel_task({ "taskId": "<taskId>" })` 终止其进程树。
- **并行多智能体派发**：不要默认只派 1 个智能体。当 `get_config` 返回的 `system` 显示 `recommendedMaxParallel >= 2` 且 `availableParallelSlots >= 2` 时，对逻辑独立且写文件集合互不重叠的子任务（或跨引擎混合派发），为每个子任务分别写独立简报并传 `waitSeconds: 0` 连续异步拉起（可同引擎多会话，也可按专长混用已安装的多个引擎），记录各自 `taskId`，再依次用 `wait_task` 阻塞回收并统一验收；派发前 1 行播报列出并行子任务概况。空闲内存不足或任务强串行时退回单智能体串行。

**默认引擎不可用时的结构化错误**（不会静默回退到其他引擎）：

```json
{
  "isError": true,
  "error": "configured_default_unavailable",
  "configuredDefaultUnavailable": "<配置的 agent id>",
  "reason": "<不可用原因>",
  "installedAgents": ["<已安装 agent id>", "..."],
  "message": "<给用户的通知文本>"
}
```

当未显式指定 `agent` 且已配置的 `defaultAgent` 不可用时，`dispatch_task` 直接返回 `isError: true` 与该结构化错误。总控必须立即按“委派失败处理规范”通知用户，并把 `installedAgents` 与 `reason` 提供给用户决策（切换已安装引擎或安装/修复配置的引擎）；只有未设置 `defaultAgent`（零配置）时才会自动探测首个已安装引擎。

**调用与等待约束**：
- 执行可能需要数分钟；超过 120s 返回 `status: "running"` 时按上方说明调用 `wait_task({ taskId })` 阻塞续等；若 Antigravity 将工具调用转入后台，**直接等待完成通知，禁止 sleep 或高频短轮询**。
- 若遇到权限阻塞，先按“委派失败处理规范”通知用户，仅在受控环境且**经用户明确确认后**才可改用 `mode: "full"`；不要修改真实权限声明。
- 从终态返回文本的 `--- STRUCTURED JSON ---` 之后读取结构化摘要：记录 **`ok`**、`status`、`taskId`、`isError`、`exitCode`、`timedOut`、`sessionId`、`logFile`、`nativeSession`、`turns`、`resultTruncated`、`agent`、`model`、`error`、`subtype`。
- 若 `nativeSession: false`（例如 `aider`、未配置 `resumeArgsTemplate` 的自定义 CLI 或未返回会话 ID），该引擎不支持原生续跑：`resume_task` 会报错；返工需重新 `dispatch_task` 新开会话并在简报中附带已完成改动与当前待修复项，不能伪装成续跑。

### 步骤 4：分级验收

- 验收细则与判据见 [review-and-rework.md](./references/review-and-rework.md)。
- 总控验收仅执行以下动作，不越界：
  1. **看报告**：检查 `ok` / `isError` / `exitCode` / `timedOut`，阅读 `result`（压缩回传报告：状态、变更清单、自验结果、风险）；必要时读取 `logFile` 仅取错误段，不整文件灌入上下文。
  2. **看边界**：在仓库执行 `git status -sb; git diff --stat`，确认无越界修改、无垃圾临时文件、无意外破坏；非 git 仓库则用文件列表 / 目录对比核查。
  3. **看核心逻辑**：按风险等级（L1/L2/L3）定向查看关键文件的 `git diff -- <file>`，核查接口契约、边界条件与项目规范合规性。
- **缺失验证或测试失败**：一律通过 `resume_task` 打回执行端补跑或修复，总控不代跑修改类 / 编译类 / 测试类命令。
- **L3 高风险可选交叉审查**：可另开一轮 `mode: "readonly"` 的新会话（无实现者偏见）对照契约做只读审查，但同样不得由总控代办。

### 步骤 5：判定返工或熔断

- **全部达标** -> 进入步骤 6。
- **存在阻塞项 / 规范违背 / 测试失败 / 逻辑缺陷** -> 按 [review-and-rework.md](./references/review-and-rework.md) 编写**结构化 Delta 返工单**（写入临时文件），写明：`[编号][严重度] 文件:行号 -> 违背的验收项 -> 明确修改方案 -> 需补跑的复验命令`，然后调用 `resume_task`：

```json
{
  "sessionId": "<上一轮返回的 sessionId>",
  "promptFile": "<临时返工单路径>"
}
```

  可选：`prompt`（短返工指令）、`model`（升级模型）、`mode`、`effort`、`extraArgs`、`timeoutSeconds`、`maxResultChars`；`workDir` 默认沿用会话记录，`agent` 必须与原会话一致。
- 非原生续跑引擎（`nativeSession: false`，如 `aider`）无法使用 `resume_task`，需改写为 `dispatch_task` 新会话并在简报里附上当前工作区状态摘要与待修复项。
- **严禁只给模糊反馈（如“再优化一下”）或无故重开新会话**；原生续跑引擎必须复用原 `sessionId` 做增量修改。
- **2 轮熔断**：第 2 轮返工后仍未通过，立即停止返工，触发下方“委派失败处理规范”向用户通知（附诊断字段与日志路径），由用户决策。**严禁总控自行收口或静默接管。**

### 步骤 6：收尾与交付

1. 确认工作区干净（无多余临时文件进入项目目录）；如有 worktree，确认已审核并合入或清理。
2. 向用户输出简洁的验收交付摘要：
   - 完成内容与变更文件清单；
   - 实际执行的验证命令及结果（明确区分真实验证与未覆盖项）；
   - 使用的引擎 / 模型与返工轮次（若有）及任何需用户关注的遗留问题 / 风险。

---

## 委派失败处理规范（严禁静默降级，必须通知用户）

**触发条件（任一即触发）**：

- `dispatch_task` / `resume_task` / `wait_task` 返回 `isError: true`、非 0 `exitCode` 或 `timedOut: true`（注意：返回 `status: "running"`、`running: true`、`isError: false` 属于正常长任务续等，不触发失败通知）；
- 配置的默认引擎不可用（`dispatch_task` 返回 `error: "configured_default_unavailable"` 结构化错误，或 `get_config` 返回 `effective.configuredDefaultUnavailable` 非空）、鉴权 / 网络 / 配额错误；
- 权限阻塞导致无法继续；
- 长时间无响应或确认卡死；
- 同一子任务 2 轮返工熔断；
- 其他导致任务无法由执行引擎正常完成的异常。

**处理规则**：

1. **严禁**跳过委派、静默回退为总控自行执行，或未经用户同意静默切换其他引擎，或改用 `invoke_subagent` / `run_workflow` 替代 `agy-pilot`。
2. **立即停止**当前任务链，保留现场（临时简报 / 返工单与工具返回的诊断信息），不继续后续委派步骤。
3. **必须向用户通知**以下内容并等待决策：
   - 失败原因（简明）；
   - 关键诊断字段：结构化摘要中的 `agent`、`exitCode`、`isError`、`timedOut`、`error`、`sessionId`、`nativeSession`、`logFile`（必要时附 `subtype`、`workDir`、`mode`）；默认引擎不可用时附结构化错误的 `configuredDefaultUnavailable`、`reason`、`installedAgents`、`message`；
   - 下一步可选方案：重试、调整 `mode` / `model` / `effort`、切换到本机已安装的其它引擎（用结构化错误中的 `installedAgents` 或 `get_config` 确认）、排查执行引擎环境（鉴权 / 网络 / 配额 / 安装）、把任务拆小，或等待用户**本次显式授权**由总控临时接管；
   - 明确表示等待用户决策后再行动。
4. 只有用户**本次明确授权**或明确指示调整方案后，才可继续；历史授权不自动延续，也不得自行推断已获授权。

---

## 内置引擎能力速查

| 引擎 id | 显示名 | 只读模式 | 编辑模式 | 完全模式 | 原生会话续跑 | Git worktree | 默认模型 |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| `claude` | Claude Code | `plan` | `auto` | `bypassPermissions` | 是 | 是 | CLI 自身设置（`~/.claude/settings.json`）或配置值 |
| `codex` | OpenAI Codex | `-s read-only` | `-s workspace-write --approve-for-me` | `-s danger-full-access` + bypass | 是 | 是 | CLI 自身设置或配置值 |
| `opencode` | OpenCode | 追加只读约束提示，不加 `--auto` | `--auto` | `--auto` | 是 | 是 | CLI 自身设置或配置值 |
| `gemini` | Google Gemini CLI | `--approval-mode plan` | `--approval-mode auto_edit` | `--approval-mode yolo` | 是 | 是 | CLI 自身设置或配置值 |
| `qwen` | Qwen Code | 追加只读约束提示 | 默认 | 默认 | 是 | 否 | CLI 自身设置或配置值 |
| `aider` | Aider | `--chat-mode ask --dry-run` | 默认 | 默认 | 否 | 否 | CLI 自身设置或配置值 |
| 自定义 | 用户注册 | 追加只读约束提示 | 按模板 | 按模板 | 取决于 `resumeArgsTemplate` | 否 | `defaultModel` / 配置值 / `modelFlag` |

> 非原生续跑引擎（如 `aider` 或未配置 `resumeArgsTemplate` 的自定义 CLI）：`dispatch_task` 返回 `nativeSession: false`，会话记录中的 `sessionId`（可能是 `local-…`）仅用于审计，`resume_task` 会明确报错。返工时改用 `dispatch_task` 新开会话并附带当前工作区状态摘要与待修复项。

---

## 常见场景路由建议

- **只读调研 / 代码审查**：`mode: "readonly"`，默认沿用默认引擎；需要时在单次调用中显式指定 `agent` / `model`。多模块调研在内存允许（`system.recommendedMaxParallel >= 2` 且 `availableParallelSlots >= 2`）时应并行派发多个只读智能体。
- **功能实现 / Bug 修复 / 重构**：`mode: "edit"`，按默认智能体与默认模型执行；大任务先侦察再实施。互不依赖的子功能 / 测试编写可并行派发多个智能体（可同引擎多会话，也可在本机装有多个引擎时混合派发）。
- **单文件小改动 / 文案修订 / 1 行修复**：同样委派 `mode: "edit"`，不因任务小而由总控直接修改；单点极小改动不强行拆分。
- **环境 / 服务操作、测试 / 构建、排错、Git 写操作、文档修改**：一律委派执行引擎，总控不代跑。
- **跨模块契约 / 权限 / 数据迁移（L3 高风险）**：实施完成后可选追加一轮 `mode: "readonly"` 的独立交叉审查会话（可与实现并行的独立审查并行派发）。
- **同仓并行写任务**：在内存与槽位允许时拆给多个子任务（可跨引擎），并对支持 worktree 的引擎分别指定 `worktree` 隔离；空闲内存不足时自动退回单智能体串行。
- **显存 / 额度受限或需要特定模型**：用户在 `/agy-pilot-config` 中为具体引擎配置 `defaultModel`，或在单次 `dispatch_task` 中传 `model`。
