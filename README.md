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

- 正常提出需求即可：任何涉及读取 / 检索 / 修改文件、实现、排错、测试 / 构建、文档修改或 Git 写操作的任务（无论多小，哪怕 1 行、1 个文件），都会先激活 `agy-pilot` Skill 并自动派给默认 CLI 智能体执行，再由 Antigravity 验收、必要时返工。
- **内存感知的并行多智能体派发**：`get_config` 返回值附带本机资源快照 `system`（空闲 / 总内存、CPU 核数、当前活跃任务数、`recommendedMaxParallel` 与 `availableParallelSlots`）。只要设备空闲内存允许且任务可拆分并行，总控会主动并行派发多个智能体（同引擎多会话，或按专长混合使用本机已安装的多个引擎），写文件集合不重叠或按引擎使用独立 `worktree` 隔离，并通过 `dispatch_task(waitSeconds: 0)` + `wait_task` 异步回收结果；内存不足时自动退回单智能体串行，避免卡顿或 OOM。
- 长任务支持（规避 3 分钟 MCP 调用超时）：任务执行默认不设总超时限制（`timeoutSeconds: 0`），长任务可持续运行直到完成；`dispatch_task` / `resume_task` 单次等待窗口默认 120 秒（上限 150 秒），超时未结束会返回 `status: "running"` 与 `taskId`，由总控通过 `wait_task` 持续阻塞续等直到完成，必要时可用 `cancel_task` 终止。如需限制执行时长，仍可在配置或单次调用中显式设置正数 `timeoutSeconds`（设回 `0` 恢复不限）；同时支持 MCP `notifications/progress` 进度心跳与 `notifications/cancelled` 取消信号。
- **委派记录可视化（`hooks.json` 内联卡片）**：插件根目录的 `hooks.json` 注册 `SessionStart` / `PreInvocation` / `PostInvocation` 生命周期 Hook，由 `hooks/delegation-card.mjs` 在 `PostInvocation` 阶段以 `metadata.user_markdown` 自动内联渲染本次委派记录卡片（状态、引擎/模型/模式/续跑、任务简述、`taskId`、`sessionId`、耗时/轮次/费用、错误摘要与可点击的 `file:///` 日志链接），零模型 Token 消耗；总控仅需在派单前输出 1 行简短播报。
- **历史记录查询**：只读 MCP 工具 `list_tasks`（合并运行中与历史任务，支持 `limit` / `status` / `agent` / `workDir` 过滤）与 `list_sessions`（查询会话历史，支持 `limit` / `agent` / `workDir` 过滤），返回精简 Markdown 列表与 `--- STRUCTURED JSON ---`（`{ count, tasks }` / `{ count, sessions }`），不输出大段结果正文。
- 临时指定引擎或模型：「这次用 opencode 帮我排查登录问题」「用 claude 跑一下这个重构」。
- 只有零文件读取、零命令执行的纯概念 / 对话问答由 Antigravity 直接回答；总控只负责派单、配置 / 会话查询与轻量只读验收，不自行改代码。
- 委派失败（引擎未安装、权限阻塞、超时、2 轮返工熔断等）会立即通知你并给出可选方案，不会静默降级为 Antigravity 自行执行；若配置的默认引擎不可用，会直接返回结构化错误并列出本机已安装的引擎供你决策，不会静默切换到其它引擎。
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
4. 重启或新开 Antigravity 会话后，执行 `agy plugin list` 核对版本号（例如 `0.3.0`），确认新版本已生效。
5. 若某些设备曾手工配置过 `~/.gemini/config/AGENTS.md` 的旧版委派规则：由于全局目录优先级高于插件自带规则，请清理或停用旧规则，以免与插件规则冲突。

## License

[MIT](./LICENSE) © 2026 zhangrui0517
