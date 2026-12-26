# AGY Pilot

> Antigravity 插件：让 Antigravity 当总控，把重上下文的代码调研、实现、重构与排错交给外部 CLI 智能体执行并验收。

<p align="center"><img src="assets/logo.svg" alt="AGY Pilot" width="128" height="128"></p>

## 安装

需要 Node.js 18+，并至少安装一个本地 CLI（或注册自定义 CLI）。

```bash
agy plugin install https://github.com/zhangrui0517/agy-pilot
```

## 配置默认智能体与模型

所有配置统一保存在单一全局配置文件 `${PLUGIN_DATA}/config.json`（默认 `~/.gemini/config/agy-pilot-data/config.json`），没有项目级配置。优先级：**单次调用参数 > 全局配置 > 零配置自动探测**（仅当未设置 `defaultAgent` 时生效）。

**方式 1：直接说一句（最快，无需菜单）**

- 「默认用 codex」
- 「默认用 opencode，模型用 `anthropic/claude-sonnet-4-5`」
- 「清空模型，用 CLI 自身默认」

**方式 2：一步向导**

输入 `/agy-pilot-config`，在一次性表单里选择默认智能体和默认模型即可。

> **从旧版升级到 `0.2.0`**：旧 `config.json` 中的废弃字段（如项目级字段、侦察字段、启用开关、配置级截断长度等）加载时会自动忽略，无需手工迁移。

## 日常使用

- 正常提出需求即可：任何涉及修改文件、实现、排错、测试 / 构建、依赖安装、环境 / 服务操作、文档修改或 Git 写操作的任务（无论多小，哪怕 1 行、1 个文件），以及大范围搜索 / 通读模块 / 调用链深挖，都会先激活 `agy-pilot` Skill 并自动派给默认 CLI 智能体执行，再由 Antigravity 验收、必要时返工。总控仅在规划拆解前与验收阶段允许**轻量定向只读查证**（查看目录结构 / `AGENTS.md` / `CLAUDE.md`，定向读取少量关键入口、接口定义或配置文件，建议单轮 ≤3~5 个关键文件或定向行段；严禁大范围通读业务实现或整库搜索，需要跨多文件深挖或大范围检索时仍须委派 `mode: "readonly"` 子智能体），并基于一手代码 / 结构事实完成任务边界定义、接口契约设计与自验命令编写；所有写操作仍受 `PreToolUse` 硬护栏保护，且禁止调用 `invoke_subagent` / `run_workflow` 替代委派。
- **内存感知的并行多智能体派发**：`get_config` 返回值附带本机资源快照 `system`（空闲 / 总内存、CPU 核数、当前活跃任务数、`recommendedMaxParallel` 与 `availableParallelSlots`）。只要设备空闲内存允许且任务可拆分并行，总控会主动并行派发多个智能体（同引擎多会话，或按专长混合使用本机已安装的多个引擎），写文件集合不重叠或按引擎使用独立 `worktree` 隔离，并通过 `dispatch_task(waitSeconds: 0)` + `wait_task` 异步回收结果；内存不足时自动退回单智能体串行，避免卡顿或 OOM。
- 长任务支持（规避 3 分钟 MCP 调用超时）：任务执行默认不设总超时限制（`timeoutSeconds: 0`），长任务可持续运行直到完成；`dispatch_task` / `resume_task` 单次等待窗口默认 120 秒（上限 150 秒），超时未结束会返回 `status: "running"` 与 `taskId`，由总控通过 `wait_task` 持续阻塞续等直到完成，必要时可用 `cancel_task` 终止。如需限制执行时长，仍可在配置或单次调用中显式设置正数 `timeoutSeconds`（设回 `0` 恢复不限）；同时支持 MCP `notifications/progress` 进度心跳与 `notifications/cancelled` 取消信号。
- **多阶段重型任务与防误判活性监控**：严禁把多个重型串行阶段（例如冷启动 Docker/WSL2 → 数据库迁移 → 全量集成验证 → 启动最终服务）打包进同一个黑盒任务，总控会拆分为可独立验收的子阶段逐段派发与验收，也严禁拿最后一步才生效的端口 / 终态信号探测中段进度。等待长任务时严禁仅凭 `stdoutBytes === 0` 或 `lastOutputAgeMs` 较长误判卡死，而是结合 `wait_task` 返回的 `outputMode`（`stream` / `buffered`，聚合输出模式退出前无输出属常态）、`currentAction`（如 `Read ...` / `Bash ...`）与 `liveness`（进程树活性：`alive`、`state: active/idle/stalled`、`childCount`、`activeChildren`、`cpuDeltaMs`）综合判断：只要 `liveness.state === 'active'`（有新流式事件、CPU 增量 > 0 或子进程树推进）即正常执行并继续 `wait_task`；仅当 `stalled: true` / `liveness.state === 'stalled'` 持续触发（无流式事件且连续采样无 CPU 增量与子进程活动）才判定疑似卡死并通知用户。差异化时长基线（参考值，不作硬超时）：常规轻任务（读码 / 小改动）通常 1~5 分钟；常规多文件实现 / 测试 5~15 分钟；重型环境任务（Docker / WSL2 冷启动、全量迁移 / 编译 / 压测）可达 15~30+ 分钟。
- **`readonly` 工作区边界**：`mode: "readonly"`（尤其 Claude `plan` 模式）简报严格限定在 `workDir` 内做只读分析，禁止要求子智能体读取 `workDir` 之外的敏感 / 用户目录或执行有交互风险的 shell 命令，以免触发非交互权限卡死；`loadPrompt` 已校验 `promptFile` 必须位于工作区、系统临时目录或 `artifactDirectoryPath/scratch/`。
- **`agy` CLI 原生委派可视化（100% 终端内，无浏览器页面）**：
  - **底部固定状态栏（`statusLine`）**：`hooks/statusline.mjs` 作为 `agy` CLI 原生状态栏脚本，实时显示运行中委派任务（引擎/模式、标题、耗时、当前动作 `[Read ...]` / `[Bash ...]`、子进程数如 `2子进程` / `2子进程(python)`、`⚠ 疑似卡死` 预警与最新输出片段）及 3 分钟内刚完成的任务，空闲时自动隐藏；在 `~/.gemini/antigravity-cli/settings.json` 配置 `statusLine`（`type: "command"`、`command: "node \"<插件根目录>/hooks/statusline.mjs\""`、`stack_with_default: true`）即可自动叠加在 `agy` 默认状态栏下方。也可通过 `/statusline` 命令或 `/agy-pilot-status` 技能引导开启。由于 `agy` CLI 渲染 `statusLine` 时不透传 OSC 8，默认已关闭冗余超链接转义；如确需在兼容终端手动开启可设 `AGY_PILOT_HYPERLINKS=1`。
  - **固定置顶进度（`update_steps`）**：派发 / 并行派发 / 续等委派任务时，总控会同步使用 Antigravity 原生置顶进度清单 `update_steps` 展示当前委派的子智能体与状态（如 `[claude · edit] 实现登录接口`），整个等待期间持续固定可见，完成、失败或取消后更新终态。
  - **精简内联卡片**：插件根目录的 `hooks.json` 注册 `SessionStart` / `PreInvocation` / `PostInvocation` 生命周期 Hook，由 `hooks/delegation-card.mjs` 自动内联渲染本次委派记录卡片（醒目状态、引擎/模型/模式/续跑、任务简述、`taskId`、`sessionId`、耗时/轮次/费用、输出片段、`file:///` 日志链接与终端提示；运行中任务附 `[实时日志]` 链接，终态任务并列展示 `[详情日志]`（`live/<taskId>.log`）与 `[JSON 日志]`），在 `agy` CLI 中按 `Ctrl+O` 展开 / 折叠对话步骤，零模型 Token 消耗。
  - **`/agy-pilot-status` 斜杠技能**：随时在 `agy` CLI 内调用 `list_tasks({ includeOutput: true, limit: 10 })` 以终端表格查看运行中与最近任务的详细状态（含 `outputMode`、`currentAction`、`liveness`、`recentActions`、`stalled`、最新输出摘要）与 `liveLogFile` 路径，并可获取底部状态栏配置指引。
- **代码级硬护栏（非提示词、无法绕过）**：
  - **防递归**：服务端在启动任何子智能体进程时强制注入 `AGY_PILOT_WORKER=1`，MCP 调度工具层自动拦截递归调用并返回 `recursive_delegation_blocked`。
  - **`PreToolUse` 护栏**：插件内置 `hooks/delegation-guard.mjs`，硬拦截总控对工作区源码的直接 `edit_file` / `write_file` 以及 `invoke_subagent` / `run_workflow`。
  - **2 轮返工熔断与续跑锁定**：`resume_task` 在代码层强制校验返工上限（超过 2 轮即 `turns >= 3` 返回 `rework_limit_exceeded`）、锁定原会话 `workDir`（不一致返回 `resume_workdir_mismatch`）并禁止静默提权（高于原 `mode` 返回 `resume_mode_escalation_blocked`）。
  - **worktree 合入**：总控仅审阅 worktree diff 与验收证据，合入主分支与清理 worktree 属于 Git 写操作，必须委派执行引擎完成。
- **历史记录查询**：只读 MCP 工具 `list_tasks`（合并运行中与历史任务，支持 `limit` / `status` / `agent` / `workDir` 过滤）与 `list_sessions`（查询会话历史，支持 `limit` / `agent` / `workDir` 过滤），返回精简 Markdown 列表与 `--- STRUCTURED JSON ---`（`{ count, tasks }` / `{ count, sessions }`），不输出大段结果正文。
- 临时指定引擎或模型：「这次用 opencode 帮我排查登录问题」「用 claude 跑一下这个重构」。
- 只有零文件读取、零命令执行的纯概念 / 对话问答由 Antigravity 直接回答；其余写操作、测试 / 构建、排错、环境 / 服务操作与大范围调研一律委派，总控只负责派单、配置 / 会话查询、规划与验收阶段的轻量定向只读查证及轻量只读验收，不自行改代码。
- 委派失败（引擎未安装、权限阻塞、超时、经活性判据确认疑似卡死、2 轮返工熔断等）会立即通知你并给出可选方案，不会静默降级为 Antigravity 自行执行；若配置的默认引擎不可用，会直接返回结构化错误并列出本机已安装的引擎供你决策，不会静默切换到其它引擎。
- 调整权限模式、查看可选模型、增删自定义 CLI 等高级操作，直接说明需求即可。

## 自定义 CLI

用自然语言描述你的命令行工具即可，例如：

> 把 `my-cli` 注册为自定义智能体，命令是 `my-cli`，参数加 `--json`。

对应最小配置：

```json
{
  "id": "my-cli",
  "name": "My CLI",
  "command": "my-cli",
  "argsTemplate": ["--json", "--model", "{{model}}"],
  "modelFlag": "--model"
}
```

默认从标准输入读取任务提示，按纯文本解析输出；需要续跑或 JSON 输出时再补充 `resumeArgsTemplate`、`outputFormat` 等字段。

## 内置支持的 CLI

| 引擎 id | CLI 命令 | 会话续跑 | worktree |
| :--- | :--- | :---: | :---: |
| `claude` | `claude` | 是 | 是 |
| `codex` | `codex` | 是 | 是 |
| `opencode` | `opencode` | 是 | 是 |
| `gemini` | `gemini` | 是 | 是 |
| `qwen` | `qwen` | 是 | 否 |
| `aider` | `aider` | 否 | 否 |

> **只读隔离强度**：`opencode`、`qwen` 与自定义 CLI 的 `readonly` 仅为提示词级软约束，且这三类引擎的 `edit` 与 `full` 实际等价。需要硬隔离的只读调研请优先使用 `claude` / `codex` / `gemini` / `aider`。

## 更新插件（多设备同步）

当前 `agy plugin` CLI **没有内置 `update` 子命令**，更新插件需要「先推送最新代码到仓库，再在其它设备重装」：

1. 在开发机提交并推送最新代码到仓库。
2. 在其它设备先卸载旧版，再重新安装：
   ```bash
   agy plugin uninstall agy-pilot
   agy plugin install https://github.com/zhangrui0517/agy-pilot
   ```
   若该设备是通过本地目录挂载或手工写入 `plugins.json` 安装的，则在对应本地仓库执行 `git pull` 后重装 / 重启 Antigravity。
3. **配置与会话数据的存储位置**：用户配置与会话数据保存在独立数据目录 `${PLUGIN_DATA}`（默认 `~/.gemini/config/agy-pilot-data/`，包含 `config.json`、`sessions.json` 与 `logs/`），与插件安装目录分离。但不同版本 `agy` CLI 的 `uninstall` 行为可能存在差异，为稳妥起见，建议在执行 `uninstall` 前先备份该目录下的 `config.json`。
4. 重启或新开 Antigravity 会话后，执行 `agy plugin list` 核对版本号（例如 `0.5.0`），确认新版本已生效。
5. 若某些设备曾手工配置过 `~/.gemini/config/AGENTS.md` 的旧版委派规则：由于全局目录优先级高于插件自带规则，请清理或停用旧规则，以免与插件规则冲突。

## License

[MIT](./LICENSE) © 2026 zhangrui0517
