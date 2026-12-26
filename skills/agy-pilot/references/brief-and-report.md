# 派单简报模板与压缩回传契约

为减少歧义返工并压低总控上下文消耗，每次通过 `dispatch_task` 派发任务时按任务类型选用下方模板，写入系统临时目录或会话 `artifactDirectoryPath/scratch/` 下的 UTF-8 文件（如 Windows `%TEMP%\agy-pilot-brief-<slug>.md` 或 POSIX `/tmp/agy-pilot-brief-<slug>.md`，**禁止写入项目仓库根目录**），再以 `promptFile` 传入；短任务可直接使用 `prompt` 参数（不得因任务小而省略派单或简化必要要素）。

> 若当前引擎支持 `readonly` 模式，只读侦察可直接用 `mode: "readonly"`（Claude 映射为 `plan`，Codex 为 `-s read-only`，Gemini 为 `--approval-mode plan`，Aider 为 `--chat-mode ask --dry-run`，OpenCode / Qwen / 自定义 CLI 只会追加只读约束提示，属于提示词级软约束且其 `edit` 与 `full` 实际等价）。以下模板 A 中的“禁止修改”声明依然要写在简报里，形成双重保险。`loadPrompt` 已校验 `promptFile` 必须位于工作区、系统临时目录或 `artifactDirectoryPath/scratch/`。

---

## 模板 A：只读调研 / 侦察简报（`mode: "readonly"`）

```markdown
# 调研任务：<简短标题>

## 1. 调研目标
<一句话说明需要查清什么问题，不要发散>

## 2. 排查范围与入口线索
- 目标目录/文件：<路径或关键词>
- 必读规范/文档：<项目 AGENTS.md / CLAUDE.md 或设计文档路径，若无写“无”>

## 3. 必须回答的问题
1. <具体问题 1>
2. <具体问题 2>
3. 若后续实施改动，涉及哪些具体文件、接口依赖与潜在风险？

## 4. 约束与回传格式
- 只读调研，禁止创建、修改或删除任何文件，禁止执行有副作用的命令。
- **工作区边界**：仅允许在 `<workDir>` 内做只读分析；禁止读取 `<workDir>` 之外的敏感 / 用户目录，禁止执行有交互风险或可能挂起的 shell 命令（非交互环境会卡住）。
- 严禁贴大段源码；仅返回结构化摘要（≤800 字）：
  1. **结论摘要**（逐条回答上述问题）
  2. **关键位置索引**（`文件路径:行号` + 一句话作用）
  3. **改动建议与风险点**（按优先级列出）
- 这是总控派发的执行任务（服务端已强制注入 `AGY_PILOT_WORKER=1`，MCP 调度工具层会自动拦截递归调用并返回 `recursive_delegation_blocked`）：不要再调度其他智能体或调用本插件的 MCP 工具。
```

---

## 模板 B：实施 / 修复 / 测试简报（`mode: "edit"` 或 `"full"`）

```markdown
# 执行任务：<简短标题>

## 1. 任务目标
<明确最终交付效果与业务/技术意图>

## 2. 范围与禁区
- **允许修改**：<具体文件、模块或目录清单>
- **禁止触碰**：<禁止改动的核心文件、配置、无关模块>

## 3. 必读依据与项目规范
- 必读文件：<相关设计文档、接口定义或参考实现路径>
- 项目规范：<项目 AGENTS.md / CLAUDE.md / 前后端规范路径，必须严格遵守>

## 4. 硬性约束与验收标准
1. <功能/接口契约要求 1>
2. <边界条件 / 兼容性 / 错误处理要求 2>
3. 不得引入未声明的新依赖，不得留存临时调试代码。

## 5. 完成前必跑的自验命令
- `<真实测试 / 类型检查 / lint / 结构校验命令 1>`
- `<真实命令 2>`
（若某项环境受限无法运行，必须如实说明原因，禁止虚报通过。）

## 6. 压缩回传格式（严格遵守）
请勿输出整文件源码或冗长过程日志，末尾仅按以下结构汇报：
- **状态**：完成 / 部分完成 / 阻塞（阻塞时说明缺什么）
- **变更清单**：`文件路径` — 一句话说明改了什么
- **关键实现/接口变化**：3~5 条要点
- **自验结果**：逐条列出实跑命令 + 退出状态 + 关键输出摘要
- **风险与未覆盖项**：若有请列出，无则写“无”

## 7. 防递归
服务端已为本次执行端强制注入 `AGY_PILOT_WORKER=1`，MCP 调度工具层会自动拦截递归调用（返回 `recursive_delegation_blocked`）。只完成本简报范围，不要再调度其他智能体或调用本插件的 MCP 工具。
```

---

## 填写要点

- **全量派单不省略**：无论任务多小（1 行改动、单个文件、单条排查命令），都必须走 `dispatch_task` 派单；不存在“任务太小由总控直接处理”或“总控自行收口”的情形。唯一可省的是为极小任务使用 `prompt` 直传短文本，但仍须包含目标、范围、约束与验证要求。
- **只传指针不贴源码**：引用 `文件路径:行号`、函数/类名、设计文档路径，不要把大段实现贴进简报。
- **显式透传规范**：把仓库 `AGENTS.md` / `CLAUDE.md` 等规范路径写进第 3 节；项目规范仅约束产出标准，不覆盖全局委派路由，执行端必须严格遵守。
- **规划先查证、责任在总控**：总控可在规划拆解前与验收阶段做轻量定向只读查证（查看目录结构 / `AGENTS.md` / `CLAUDE.md`，定向读取少量关键入口、接口定义或配置文件，单轮建议 ≤3~5 个关键文件或定向行段；严禁大范围通读业务实现或整库搜索），并须基于一手代码 / 结构事实完成任务边界定义、接口契约设计与自验命令编写，不得把规划责任甩给子智能体；需要跨多文件深挖或大范围检索时须先派 `mode: "readonly"` 侦察。
- **`readonly` 工作区边界**：`mode: "readonly"`（尤其 Claude `plan` 模式）简报必须严格限定在 `workDir` 内做只读分析；**禁止要求子智能体读取 `workDir` 之外的敏感 / 用户目录或执行有交互风险的 shell 命令**，以免触发非交互权限卡死。
- **重型任务分阶段拆解**：严禁把多个重型串行阶段（例如：冷启动 Docker/WSL2 → 数据库迁移 → 全量集成验证 → 启动最终服务）打包进同一个黑盒简报；应拆成可独立验收的子阶段分别派发与验收，**严禁拿最后一步才生效的端口 / 终态信号探测中段进度**。
- **差异化时长基线（参考值，不作硬超时）**：常规轻任务（读码 / 小改动）通常 1~5 分钟；常规多文件实现 / 测试 5~15 分钟；重型环境任务（Docker / WSL2 冷启动、全量迁移 / 编译 / 压测）可达 15~30+ 分钟。总控结合 `outputMode`、`currentAction` 与 `liveness`（`active` 即正常推进，`stalled` 持续触发才疑似卡死）判断活性，严禁仅凭 `stdoutBytes === 0` 或 `lastOutputAgeMs` 较长误判卡死。
- **禁止写“再派发/再拆分”**：需要拆分子任务时由总控拆分后分别调用 `dispatch_task`。
- **自验命令必须可执行**：写明真实命令（如 `node --test tests/*.test.mjs`、`npm run lint`），并要求附上退出码与关键输出摘要。
- **模型与权限由总控控制**：简报不写 CLI 参数；通过 `dispatch_task` 的 `mode` / `agent` / `model` / `effort` / `worktree` / `extraArgs` 控制。

## 返工简报（配合 `resume_task`）

返工时写入系统临时目录或会话 `artifactDirectoryPath/scratch/` 下的 `agy-pilot-rework-<n>.md`（**禁止写入项目仓库根目录**），只包含增量修复项，不重复首轮简报全文：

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

调用方式（仅适用于 `nativeSession: true` 的原生续跑引擎；`aider` 或未配置 `resumeArgsTemplate` 的自定义 CLI 等非原生续跑引擎会报错，需改用 `dispatch_task` 新开会话并附上下文）：

```json
{
  "sessionId": "<上一轮返回的 sessionId>",
  "promptFile": "<临时返工单路径>"
}
```

---

## 总控侧读取回传的约定

1. `dispatch_task` / `resume_task` / `wait_task` 若在单次等待窗口（默认 120s）内未完成，会返回 `=== AGY_PILOT_RUNNING ===`（`status: "running"`、`running: true`、`isError: false`、`taskId`）；总控应直接调用 `wait_task({ taskId })` 阻塞续等，直至收到终态报告（`--- RESULT ---` 与 `--- STRUCTURED JSON ---`）。续等期间结合 `wait_task` 返回的 `outputMode`（`stream` / `buffered`；聚合输出模式下退出前 `stdoutBytes === 0` 属常态）、`currentAction`（如 `Read ...` / `Bash ...`）、`liveness`（`alive`、`state: active/idle/stalled`、`childCount`、`activeChildren`、`cpuDeltaMs`）、`stalled` 与 `recentActions` 判活：只要 `liveness.state === 'active'` 即正常继续等待；仅当 `stalled: true` / `liveness.state === 'stalled'` 持续触发（无流式事件且连续采样无 CPU 增量与子进程活动）才判定疑似卡死，并按失败通知规范处理，严禁仅凭 `stdoutBytes === 0` 或 `lastOutputAgeMs` 较长误判。
2. 终态返回超过单次调用参数 `maxResultChars`（未传时为内置默认值）会截断并指向完整日志。
3. 总控只解析结构化摘要（`ok`、`status`、`taskId`、`isError`、`exitCode`、`timedOut`、`sessionId`、`nativeSession`、`turns`、`logFile`、`resultTruncated`、`agent`、`model`、`error`、`subtype`）与报告正文；需要排查失败原因时仅定向读取 MCP 工具返回的 `logFile` 中的 `error` / `stderr` 错误段，不整文件灌入上下文，不读项目日志与执行端私有日志（如 `~/.claude/projects/*.jsonl`）。
4. 若报告缺少“自验结果”或状态为“阻塞/部分完成”，按验收规则通过 `resume_task` 打回执行端核实补跑或返工，总控不代跑修改类 / 编译类 / 测试类命令。
5. 若工具返回 `isError: true`、非 0 `exitCode`、`timedOut: true`，或配置的默认引擎不可用（`dispatch_task` 返回 `isError: true`、`error: "configured_default_unavailable"` 结构化错误，含 `configuredDefaultUnavailable`、`reason`、`installedAgents`、`message`，不会静默回退），或代码级护栏拦截（`recursive_delegation_blocked`、`rework_limit_exceeded`、`resume_workdir_mismatch`、`resume_mode_escalation_blocked`），立即按“委派失败与 2 轮熔断强制通知”停止任务链并向用户通知（附 `installedAgents` 供用户决策），不得静默降级或自行接管。
6. **委派可见性（`agy` CLI 原生轻量体系）**：`hooks/statusline.mjs` 配置为 `agy` CLI 的 `statusLine`（`stack_with_default: true`）在底部固定显示运行中委派智能体（引擎/模式、标题、耗时、当前动作 `[Read ...]` / `[Bash ...]`、子进程数如 `2子进程`、`⚠ 疑似卡死` 预警）及 3 分钟内刚完成任务；由于 `agy` CLI 渲染 `statusLine` 时不透传 OSC 8，默认已关闭冗余超链接转义（兼容终端如需手动开启可设 `AGY_PILOT_HYPERLINKS=1`）。`update_steps` 原生置顶清单在等待期间固定展示当前委派项；`hooks/delegation-card.mjs` 渲染的精简内联卡片在 CLI 中按 `Ctrl+O` 展开 / 折叠对话步骤；需要查看完整工作详情、最近动作轨迹与实时输出片段时使用 `/agy-pilot-status`（`list_tasks({ includeOutput: true })`，表格含 `outputMode`、`currentAction`、`liveness`、`recentActions`、`stalled`、最新输出摘要与 `liveLogFile`）或 `/statusline`。不涉及浏览器页面或本地 HTTP 链接。
