---
name: orchestrator-config
description: >-
  Interactive configuration wizard (/orchestrator-config) for CLI Orchestrator.
  Detects installed CLI coding agents (Claude Code, OpenCode, Codex, Gemini,
  Qwen, Aider and custom CLIs), shows the current effective configuration, lets
  the user pick the default agent, that agent's default model, default
  permission mode or register a custom CLI agent, then persists the choice with
  set_config or register_custom_agent. Use when the user runs
  /orchestrator-config, asks to switch the default agent or default model, or
  wants to add or remove a custom CLI agent.
---

# CLI Orchestrator 配置向导

本技能驱动 `/orchestrator-config` 交互式配置流程：通过 MCP 工具 `detect_agents`、`get_config`、`set_config`、`register_custom_agent`、`remove_custom_agent` 完成「探测 → 选择 → 落盘 → 复核」。

## 核心原则

1. **先读后写**：任何修改前必须调用 `get_config` 与 `detect_agents`，基于真实探测结果给出选项，不猜测可用引擎或模型名。
2. **选择题优先**：每一步尽量使用提问工具（选择题形式）让用户点选，而不是让用户手写长参数；允许的选项必须来自探测结果或当前配置。
3. **明确作用域**：修改前确认写入 `global`（全局默认）还是 `project`（当前 `workDir` 的项目覆盖，写入 `<workDir>/.agents/cli-orchestrator.json`）；用户未说明时默认全局，若当前在某个项目仓库中可询问一次。
4. **只持久化用户确认的内容**：调用 `set_config` / `register_custom_agent` 的参数必须与用户选择一致；写入后再次调用 `get_config` 复核并汇报实际生效值。
5. **不覆盖已有配置**：更新自定义 CLI 时只传用户要改的字段；删除前二次确认。

---

## 第一步：探测现状

并行调用：

```json
// detect_agents：不带 includeModels 先快速看安装状态；用户要选模型时再带 includeModels: true
{ "workDir": "<当前项目路径，可省略>" }

// get_config：查看全局 + 项目配置、合并后的 effective 与各引擎默认模型
{ "workDir": "<当前项目路径，可省略>" }
```

向用户展示一张紧凑现状表：

- 每个引擎：`id`、名称、是否已安装（`installed`）、版本（`version`）、能力（会话续跑 / worktree / 只读）、是否禁用（`enabled`）、当前 `defaultModel` / `defaultMode`；
- 当前 `effective.defaultAgent` 与 `effective.activeAgent`（含 `activeAgentSource`：configured / auto-detected / none）；
- 自定义 CLI 列表（`effective.customAgents`）。

若一个可用引擎都没有，提示用户先安装任一 CLI（如 `claude`、`codex`、`opencode`、`gemini`、`qwen`、`aider`），或选择「注册自定义 CLI」。

---

## 第二步：交互式选择

按以下顺序使用选择题逐步收集（用户可随时取消，取消则不做任何写入）：

### 2.1 配置目标（顶层菜单）

选项：
1. **设置默认执行智能体**（`defaultAgent`）
2. **设置某个智能体的默认模型**（`agents.<id>.defaultModel`）
3. **设置某个智能体的默认权限模式 / 推理强度 / 额外参数**（`defaultMode` / `effort` / `extraArgs` / `enabled`）
4. **注册 / 更新自定义 CLI 智能体**（`register_custom_agent`）
5. **删除自定义 CLI 智能体**（`remove_custom_agent`）
6. **设置只读侦察推荐引擎 / 模型**（`reconAgent` / `reconModel`）
7. **查看当前配置**（仅 `get_config`）

### 2.2 设置默认执行智能体

- 选项来源：`detect_agents` 返回的已安装引擎（标注 `defaultModel` 与 `activeAgent` 当前值）+ 已注册的自定义 CLI + 「清空，交给自动探测」+「取消」。
- 若用户选择了尚未安装的引擎，明确提示未安装并询问是否仍要写入（默认不写，建议改为已安装项）。
- 落盘：`set_config { scope, workDir?, defaultAgent: "<id>" }`；选择「清空」时传 `defaultAgent: ""`。

### 2.3 设置某智能体的默认模型

- 先让用户选择题选择目标智能体（已安装或已禁用的引擎 + 自定义 CLI，默认高亮当前 `defaultAgent`）。
- 再获取模型候选：
  - 调用 `detect_agents { includeModels: true }`（耗时较长，调用前告知用户），展示该引擎的 `models` 列表；
  - 若列表为空或用户想用列表外模型：提供「手动输入模型名」与「留空（沿用 CLI 自身默认配置）」两个选项。
- 落盘：`set_config { scope, workDir?, agent: "<id>", defaultModel: "<model 或空字符串>" }`。
- 说明：不同引擎相互独立保存默认模型；例如可同时为 `claude` 设 `defaultModel`、为 `codex` 设另一模型。

### 2.4 设置默认权限模式 / 推理强度 / 额外参数 / 启用状态

- 选择题选择目标智能体后，再选择要修改的字段：
  - 默认权限模式：`readonly`（只读调研）/ `edit`（常规实施，默认）/ `full`（完全放开，需提示风险）/ 清空（回到引擎默认 `edit`）；
  - 推理强度（`effort`）：`low` / `medium` / `high` / `xhigh` / `max` / 清空（仅对支持的引擎生效，当前 Claude）；
  - 额外参数（`extraArgs`）：让用户输入空格分隔或数组形式，原样传给 CLI；
  - 启用状态（`enabled`）：启用 / 停用自动探测路由。
- 落盘：`set_config { scope, workDir?, agent, defaultMode?, effort?, extraArgs?, enabled? }`（只传用户修改的字段）。

### 2.5 注册 / 更新自定义 CLI 智能体

逐项选择题 / 输入收集（必填项缺失时追问）：

| 字段 | 说明 | 示例 |
| :--- | :--- | :--- |
| `id` | 唯一标识（字母开头，含字母/数字/`_`/`-`，≤32 字符，不可与内置 id 冲突） | `my-agent` |
| `name` | 显示名 | `My Agent` |
| `command` | 可执行命令或路径（PATH 中可解析，或绝对路径） | `my-agent` 或 `node` |
| `argsTemplate` | 新任务参数模板（字符串或字符串数组）；支持占位符 `{{prompt}}`、`{{promptFile}}`、`{{model}}`、`{{sessionId}}`、`{{workDir}}`、`{{mode}}` | `["run", "--json", "--model", "{{model}}"]` |
| `inputMode` | 提示词传递方式：`stdin` / `arg` / `file`；省略时按模板自动推断（含 `{{promptFile}}` → file，含 `{{prompt}}` → arg，否则 stdin） | `stdin` |
| `modelFlag` | 模板未含 `{{model}}` 时追加的模型参数名 | `--model` |
| `outputFormat` | 输出解析方式：`text` / `json` / `jsonl` | `json` |
| `resultField` | JSON / JSONL 中最终文本的点路径（可选） | `result` 或 `data.result` |
| `sessionIdField` | JSON / JSONL 中会话 ID 的点路径（可选；未提供时自动探测常见字段） | `session_id` 或 `meta.sessionId` |
| `resumeArgsTemplate` | 续跑参数模板（必须包含 `{{sessionId}}`，且需有 `id` 等）；不提供则不支持原生续跑 | `["run", "--resume", "{{sessionId}}", "{{prompt}}"]` |
| `env` | 额外环境变量对象（可选） | `{"MY_TOKEN": "..."}` |
| `defaultModel` | 该自定义智能体默认模型（可选，需配合 `modelFlag` 或 `{{model}}`） | `my-model` |
| `setAsDefault` | 是否同时设为 `defaultAgent` | `true` / `false` |

- 落盘：`register_custom_agent { scope, workDir?, ...上述字段 }`。
- 注册后建议按用户意愿做一次说明，不主动执行真实任务（避免意外调用外部 CLI）。

### 2.6 删除自定义 CLI 智能体

- 列出当前作用域内的自定义 CLI，让用户选择题选择要删除的 `id` 并二次确认。
- 提示：若 `defaultAgent` 指向该智能体，会被自动清空并回退到自动探测。
- 落盘：`remove_custom_agent { scope, workDir?, id }`。

### 2.7 设置只读侦察推荐引擎 / 模型

- 选择题选择 `reconAgent`（已安装引擎 + 自定义 CLI + 清空）与可选的 `reconModel`（候选同 2.3，可留空）。
- 落盘：`set_config { scope, workDir?, reconAgent, reconModel? }`。

---

## 第三步：落盘与复核

1. 调用对应的 `set_config` / `register_custom_agent` / `remove_custom_agent`；若返回 `isError: true`，把错误原文展示给用户并给出修正选项（不要静默重试或猜测）。
2. 写入成功后调用 `get_config { workDir? }`，核对 `effective.defaultAgent`、`effective.defaultModels`、`effective.agentSettings` 与用户选择一致。
3. 向用户输出紧凑结果：

```markdown
配置已保存（作用域：global / project）
- 文件：<globalConfigPath 或 projectConfigPath>
- 默认执行智能体：<effective.defaultAgent 或 "(空，自动探测: <activeAgent>)" >
- 各引擎默认模型：
  - claude: <defaultModel 或 "(CLI 默认)">
  - codex: ...
- 变更：<逐条列出本次修改的字段与旧值 → 新值>
```

---

## 常见示例

**示例 1：把默认智能体切到 Codex，并设置其默认模型**

1. `detect_agents` → `codex` 已安装。
2. 用户选择「默认执行智能体」→ `codex`；「默认模型」→ `gpt-5-codex`。
3. 调用：
   ```json
   { "scope": "global", "defaultAgent": "codex" }
   { "scope": "global", "agent": "codex", "defaultModel": "gpt-5-codex" }
   ```
4. `get_config` 复核 `effective.defaultAgent === "codex"`、`effective.defaultModels.codex === "gpt-5-codex"`。

**示例 2：为某个项目单独指定默认引擎与模型（项目覆盖）**

```json
{ "scope": "project", "workDir": "D:\\work\\my-repo", "defaultAgent": "opencode", "agent": "opencode", "defaultModel": "anthropic/claude-sonnet-4-5", "defaultMode": "edit" }
```

写入 `D:\work\my-repo\.agents\cli-orchestrator.json`，不影响全局其他项目。

**示例 3：注册自定义 CLI（JSON 输出 + 支持续跑）**

```json
{
  "scope": "global",
  "id": "my-agent",
  "name": "My Agent",
  "command": "my-agent",
  "argsTemplate": ["run", "--json", "--model", "{{model}}"],
  "resumeArgsTemplate": ["run", "--json", "--resume", "{{sessionId}}", "--model", "{{model}}"],
  "inputMode": "stdin",
  "modelFlag": "--model",
  "outputFormat": "json",
  "resultField": "data.result",
  "sessionIdField": "data.sessionId",
  "defaultModel": "my-model",
  "setAsDefault": true
}
```
