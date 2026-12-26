---
name: agy-pilot-config
description: >-
  Configure AGY Pilot in one step. Handles natural-language requests such as
  "default to opencode with model anthropic/claude-sonnet-4-5", "switch to
  codex", "/agy-pilot-config" and custom CLI registration. Use when the user
  runs /agy-pilot-config, wants to switch the default CLI agent or default model,
  or wants to add or remove a custom CLI agent.
---

# AGY Pilot 配置

通过 MCP 工具 `get_config`、`set_config`、`register_custom_agent`、`remove_custom_agent` 完成配置。核心目标：**能一句话直达就绝不提问；需要提问时最多 1 轮**。

## 配置文件

仅保留单一全局配置 `${PLUGIN_DATA}/config.json`（默认 `~/.gemini/config/agy-pilot-data/config.json`），**没有项目级作用域**；所有配置工具都不接受 `scope` 或 `workDir`。

`get_config` 返回 `{ configPath, config, effective, agents, system }`：

- `config`：落盘配置（`defaultAgent`、`timeoutSeconds`、`agents.<id>` 的 `defaultModel` / `defaultMode` / `effort` / `extraArgs`、`customAgents.<id>`）；
- `effective`：生效值（`defaultAgent`、`timeoutSeconds`、`agentSettings`、`customAgents`、`configuredDefaultUnavailable`、`installedAgents`）；
- `agents`：各引擎安装状态、路径、版本、能力，以及传 `includeModels: true` 时的可选模型；
- `system`：本机资源快照，含 `totalMemoryMB`（总内存 MB）、`freeMemoryMB`（空闲内存 MB）、`freeMemoryRatio`（空闲内存占比）、`cpuCount`（CPU 核数）、`activeTasks`（当前活跃委派任务数）、`recommendedMaxParallel`（建议最大并行数，1..4）与 `availableParallelSlots`（当前可用并行槽位），用于判断并行派发容量，无需额外执行 shell 命令。

> 查看当前委派智能体的实时状态（当前动作、子进程活性、疑似卡死预警、`outputMode` / `recentActions`、最新输出摘要与 `liveLogFile`）与 `agy` CLI 底部固定状态栏（`statusLine`）配置，请使用 `agy-pilot-status` Skill（`/agy-pilot-status`）。

## 路径 A：自然语言直达（0 轮追问）

当用户消息已经明确表达配置意图时，直接落盘，**禁止反问确认、禁止展示菜单**：

1. 后台调用一次 `get_config`（不传 `includeModels`）快速校验本机已安装引擎与自定义 CLI。
2. 直接调用一次 `set_config`（或 `register_custom_agent` / `remove_custom_agent`）：
   - 同时设置默认引擎与模型只需 **1 次** `set_config`：`{ "defaultAgent": "<id>", "defaultModel": "<model 或空字符串>" }`；此时 `defaultModel` 作用于同次传入的 `defaultAgent`。
   - 只说切换引擎未提模型：`{ "defaultAgent": "<id>" }`，保留该引擎已有模型设置。
   - 「清空模型 / 用 CLI 默认」：`{ "agent": "<id>", "defaultModel": "" }`。
   - 设置已有引擎的引擎级字段（`defaultModel` / `defaultMode` / `effort` / `extraArgs`）时必须显式传 `agent`（或同次传 `defaultAgent`），不会隐式复用已保存的 `defaultAgent`。
3. 用 3~5 行紧凑回显生效结果（配置文件、默认引擎、默认模型）。
4. 若目标引擎未安装：简短提示未安装及已安装列表，不要静默写入未安装引擎。

示例映射：

- 「默认用 opencode，模型用 `anthropic/claude-sonnet-4-5`」→ `set_config { defaultAgent: "opencode", defaultModel: "anthropic/claude-sonnet-4-5" }`
- 「切到 codex」→ `set_config { defaultAgent: "codex" }`
- 「给 claude 清空模型，用 CLI 默认」→ `set_config { agent: "claude", defaultModel: "" }`
- 「把 xxx 设为自定义 CLI」→ 见路径 C

## 路径 B：`/agy-pilot-config` 或模糊请求（最多 1 轮）

1. 调用 `get_config`（不传 `includeModels`，秒级返回）。
2. 输出 3~5 行极简现状：已安装引擎（含已注册自定义 CLI）、当前默认引擎、当前默认模型。
3. **一次提问收集两个问题**（用提问工具合并成一张表单；无提问工具则用编号列表一次说明）：
   - **选择默认执行智能体**：列出 `agents` 中已安装的引擎 + 已注册自定义 CLI，标注当前生效项为推荐；末尾附「自动探测（清空默认）」与「添加自定义 CLI（其他）」。
   - **默认模型**：选项 `沿用 CLI 自身默认（推荐）`、`保持当前不变`，或选 Other 直接输入模型名（如 `anthropic/claude-sonnet-4-5`）。
4. 用户一次提交后，直接**单次调用** `set_config` 写入 `defaultAgent` 与 `defaultModel`，然后回显最终生效配置并结束。不要再追问权限模式等高级项。

模型选项映射：`沿用 CLI 自身默认` 传 `defaultModel: ""`；`保持当前不变` 则不传 `defaultModel`。

## 路径 C：按需高级操作

仅在用户明确要求，或路径 B 选择「添加自定义 CLI」时触发，不塞进主流程：

- **添加 / 更新自定义 CLI**：尽量 1 步收集必填 `id`、`command`（以及可选 `name` / `argsTemplate`）；`name` 省略时默认取 `id`，`inputMode` 留空会按模板自动推断（含 `{{promptFile}}` 为 `file`、含 `{{prompt}}` 为 `arg`、否则 `stdin`），`outputFormat` 默认 `"text"`；调用 `register_custom_agent`，`setAsDefault` 仅在用户要求设为默认时传 `true`。
  ```json
  { "id": "my-cli", "name": "My CLI", "command": "my-cli", "argsTemplate": ["--json", "--model", "{{model}}"], "modelFlag": "--model" }
  ```
- **删除自定义 CLI**：调用 `remove_custom_agent { id }`；若删除的是默认引擎，说明默认会被清空并回到零配置自动探测。
- **查看可选模型**：调用 `get_config { includeModels: true }`（较慢），列出 `agents` 中目标引擎的 `models`。
- **权限模式 / 推理强度 / 额外参数 / 超时**：单次 `set_config`，例如 `{ "agent": "claude", "defaultMode": "readonly", "effort": "high" }`；任务执行默认不设总超时（`timeoutSeconds: 0`），如需限制可设正数（例如 `{ "timeoutSeconds": 600 }`），设回 `{ "timeoutSeconds": 0 }` 或不限（`null`）恢复不限时。只读侦察无需单独配置引擎：派单时用 `mode: "readonly"`，默认沿用默认引擎，或在单次调用中指定 `agent` / `model`。

## 落盘复核与回显

- 调用成功后直接用返回的 `config.effective` 回显，无需额外调用 `get_config`。
- 若工具返回 `isError: true`：原样展示错误并给出 1 个修正建议，不要静默重试或猜测。
- 回显模板（≤5 行）：

```markdown
已保存：<filePath>
默认引擎：<effective.defaultAgent 或 自动探测: <effective.installedAgents[0]>>
默认模型：<effective.agentSettings[defaultAgent].defaultModel 或 沿用 CLI 默认>
```
