---
name: agy-pilot-config
description: >-
  Configure AGY Pilot in one step. Handles natural-language requests such as
  "default to opencode with model anthropic/claude-sonnet-4-5", "switch to
  codex", "/agy-pilot-config", project-scoped overrides and custom CLI registration.
  Use when the user runs /agy-pilot-config, wants to switch the default CLI agent
  or default model, or wants to add or remove a custom CLI agent.
---

# AGY Pilot 配置

通过 MCP 工具 `detect_agents`、`get_config`、`set_config`、`register_custom_agent`、`remove_custom_agent` 完成配置。核心目标：**能一句话直达就绝不提问；需要提问时最多 1 轮**。

## 作用域与文件

| 作用域 | 触发条件 | 存储位置 |
| :--- | :--- | :--- |
| `global`（默认） | 用户未特别说明 | `${PLUGIN_DATA}/config.json` |
| `project` | 用户明确提到「当前项目 / 本项目 / 这个仓库」 | `<workDir>/.agents/agy-pilot.json` |

项目级配置覆盖全局配置；写入 `project` 时必须传 `workDir`（当前项目绝对路径）。

## 路径 A：自然语言直达（0 轮追问）

当用户消息已经明确表达配置意图时，直接落盘，**禁止反问确认、禁止展示菜单**：

1. 后台调用 `detect_agents`（不带 `includeModels`）快速校验本机已安装引擎与自定义 CLI。
2. 直接调用一次 `set_config`（或 `register_custom_agent` / `remove_custom_agent`）：
   - 同时设置默认引擎与模型只需 **1 次** `set_config`：`{ "defaultAgent": "<id>", "defaultModel": "<model 或空字符串>" }`；未传 `agent` 时，`defaultModel` / `defaultMode` 自动作用于新设置的 `defaultAgent`。
   - 只说切换引擎未提模型：`{ "defaultAgent": "<id>" }`，保留该引擎已有模型设置。
   - 「清空模型 / 用 CLI 默认」：`defaultModel: ""`。
3. 作用域默认 `global`；仅当用户明确说「当前项目 / 本项目 / 这个仓库」时传 `scope: "project"` 与 `workDir`。
4. 用 3~5 行紧凑回显生效结果（作用域、配置文件、默认引擎、默认模型）。
5. 若目标引擎未安装：简短提示未安装及已安装列表，不要静默写入未安装引擎。

示例映射：

- 「默认用 opencode，模型用 `anthropic/claude-sonnet-4-5`」→ `set_config { defaultAgent: "opencode", defaultModel: "anthropic/claude-sonnet-4-5" }`
- 「切到 codex」→ `set_config { defaultAgent: "codex" }`
- 「仅本项目用 claude」→ `set_config { scope: "project", workDir: "<当前项目绝对路径>", defaultAgent: "claude" }`
- 「清空模型用 CLI 默认」→ `set_config { defaultModel: "" }`
- 「把 xxx 设为自定义 CLI」→ 见路径 C

## 路径 B：`/agy-pilot-config` 或模糊请求（最多 1 轮）

1. 并行调用 `detect_agents`（不带 `includeModels`，秒级返回）与 `get_config`（如有 `workDir` 一并传入）。
2. 输出 3~5 行极简现状：已安装引擎（含已注册自定义 CLI）、当前默认引擎、当前默认模型。
3. **一次提问收集两个问题**（用提问工具合并成一张表单；无提问工具则用编号列表一次说明）：
   - **选择默认执行智能体**：列出本机已安装的引擎 + 已注册自定义 CLI，标注当前生效项为推荐；末尾附「自动探测（清空默认）」与「添加自定义 CLI（其他）」。
   - **默认模型**：选项 `沿用 CLI 自身默认（推荐）`、`保持当前不变`，或选 Other 直接输入模型名（如 `anthropic/claude-sonnet-4-5`）。
4. 用户一次提交后，直接**单次调用** `set_config` 写入 `defaultAgent` 与 `defaultModel`（默认 `scope: "global"`；用户提当前项目时写 `project`），然后回显最终生效配置并结束。不要再追问权限模式等高级项。

模型选项映射：`沿用 CLI 自身默认` 传 `defaultModel: ""`；`保持当前不变` 则不传 `defaultModel`。

## 路径 C：按需高级操作

仅在用户明确要求，或路径 B 选择「添加自定义 CLI」时触发，不塞进主流程：

- **添加 / 更新自定义 CLI**：尽量 1 步收集必填 `id`、`command`（以及可选 `argsTemplate` / 显示名）；其余给默认值（`inputMode: "stdin"`、`outputFormat: "text"`），调用 `register_custom_agent`；`name` 缺省可用 `id`，`setAsDefault` 仅在用户要求设为默认时传 `true`。
  ```json
  { "scope": "global", "id": "my-cli", "name": "My CLI", "command": "my-cli", "argsTemplate": ["--json", "--model", "{{model}}"], "modelFlag": "--model" }
  ```
- **删除自定义 CLI**：调用 `remove_custom_agent { id }`；若删除的是默认引擎，说明会自动回退到自动探测。
- **查看可选模型**：调用 `detect_agents { includeModels: true }` 并列出目标引擎的 `models`。
- **权限模式 / 推理强度 / 侦察模型**：单次 `set_config`，例如 `{ "agent": "claude", "defaultMode": "readonly", "effort": "high" }` 或 `{ "reconAgent": "claude", "reconModel": "claude-haiku" }`。
- **项目级覆盖**：`scope: "project"` + `workDir`（写入 `<workDir>/.agents/agy-pilot.json`）。

## 落盘复核与回显

- 调用成功后直接用返回的 `config.effective` 回显，无需额外调用 `get_config`。
- 若工具返回 `isError: true`：原样展示错误并给出 1 个修正建议，不要静默重试或猜测。
- 回显模板（≤5 行）：

```markdown
已保存（global / project）：<filePath>
默认引擎：<effective.defaultAgent 或 自动探测: <activeAgent>>
默认模型：<effective.defaultModels[defaultAgent] 或 沿用 CLI 默认>
```
