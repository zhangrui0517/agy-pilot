# CLI Orchestrator

> Antigravity 插件：把「总控 + 外部执行智能体 CLI」协作方法通用化，支持 Claude Code、OpenCode、OpenAI Codex、Gemini CLI、Aider、Qwen Code 以及任意用户自定义 CLI。
>
> **English summary**: CLI Orchestrator is a zero-dependency Antigravity plugin (Node.js stdio MCP server + rules + two skills) that lets Antigravity act as the orchestrator/reviewer while delegating heavy coding work to external CLI agents. It supports Claude Code, OpenCode, Codex, Gemini, Aider, Qwen and user-defined CLIs, with configurable default agent, per-agent default model/mode/effort/extraArgs (global + project overrides), session reuse for rework, full logs, and structured summaries.

<p align="center"><img src="assets/logo.svg" alt="CLI Orchestrator logo" width="128" height="128"></p>

## 特性

- **零外部依赖**：全部代码为 Node.js 18+ 原生 ESM（`.mjs`），无第三方 npm 包，其他设备安装插件后无需 `npm install`。
- **跨平台**：Windows（自动解析 `.exe` / `.cmd` / `.bat`，安全处理多行 UTF-8 中文提示词，超时强杀进程树）、macOS、Linux。
- **多引擎 + 自定义 CLI**：内置 `claude`、`codex`、`opencode`、`gemini`、`qwen`、`aider` 六个适配器，并可注册任意自定义 CLI（模板占位符 + stdin/arg/file 输入 + text/json/jsonl 输出解析）。
- **灵活配置**：全局配置 + 项目级覆盖（`<workDir>/.agents/cli-orchestrator.json`）+ 单次调用覆盖；可为每个引擎独立保存 `defaultModel`、`defaultMode`、`effort`、`extraArgs`、`enabled`，并配置默认执行智能体 `defaultAgent`。
- **会话复用**：通过 `sessions.json` 记录原生会话 ID 与工作目录，返工用 `resume_task` 增量续跑；不支持续跑的引擎给出明确错误。
- **可观测**：每次执行落盘完整日志（`${PLUGIN_DATA}/logs/`）并返回「易读摘要 + 结构化 JSON」。
- **完整闭环技能**：总控 6 步状态机、分级验收、Delta 返工单、2 轮熔断、`/orchestrator-config` 交互式配置向导。

## 安装

在 Antigravity 中安装（需要本机已安装 Node.js 18+）：

```bash
agy plugin install https://github.com/zhangrui0517/cli-orchestrator
```

也可以直接指向本地插件目录（开发调试）：

```bash
agy plugin install D:\code\cli-orchestrator
```

安装后请确保至少一个受支持的 CLI 已安装并在 `PATH` 中（例如 `claude`、`codex`、`opencode`、`gemini`、`qwen`、`aider`），或注册自定义 CLI。运行 `/orchestrator-config` 可交互式完成配置。

## 快速开始

1. **查看可用引擎**：让 Antigravity 调用 `detect_agents`，或直接运行 `/orchestrator-config`。
2. **配置默认智能体与模型**：运行 `/orchestrator-config`（`orchestrator-config` Skill），通过选择题选择默认执行智能体、该智能体的默认模型、默认权限模式；也可直接调用 `set_config`。
3. **派发任务**：描述任务后，Antigravity 会按 `rules/AGENTS.md` 与 `cli-orchestrator` Skill 编写任务简报并通过 `dispatch_task` 调用外部 CLI 执行、验收、必要时 `resume_task` 返工。

## 支持的引擎

| 引擎 id | 显示名 | 命令 | 只读 (`readonly`) | 编辑 (`edit`) | 完全 (`full`) | 原生会话续跑 | Git worktree | 备注 |
| :--- | :--- | :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| `claude` | Claude Code | `claude` | `--permission-mode plan` | `--permission-mode auto` | `--permission-mode bypassPermissions` | 是 | 是 | 从不传 `--bare`，保留 `~/.claude/settings.json`；支持 `effort` 与 `appendSystemPrompt`；通过 stdin 传提示词 |
| `codex` | OpenAI Codex | `codex` | `-s read-only` | `-s workspace-write --approve-for-me` | `-s danger-full-access` + `--dangerously-bypass-approvals-and-sandbox` | 是 | 是 | `codex exec --json -o <tmp> -C <workDir> ... -` 走 stdin；返工 `codex exec resume ... <sid> -`；从 `-o` 文件读取最终消息 |
| `opencode` | OpenCode | `opencode` | 追加只读约束提示，不加 `--auto` | `--auto` | `--auto` | 是 | 是 | `opencode run --format json`，提示词作为位置参数；解析 NDJSON 事件流；`opencode models` 探测模型 |
| `gemini` | Google Gemini CLI | `gemini` | `--approval-mode plan` | `--approval-mode auto_edit` | `--approval-mode yolo` | 是 | 是 | `--output-format json` 走 stdin；解析 JSON 结果与 `session_id`；`gemini --list-models` 探测模型 |
| `qwen` | Qwen Code | `qwen` | 追加只读约束提示 | 默认 | 默认 | 是 | 否 | `qwen -p --output-format json` 走 stdin；解析 JSON / 文本回退 |
| `aider` | Aider | `aider` | `--chat-mode ask --dry-run` | 默认 | 默认 | 否 | 否 | `--yes-always --no-auto-commits --message-file <tmp>`；临时文件自动清理 |
| 自定义 | 用户注册 | 任意 | 追加只读约束提示 | 按模板 | 按模板 | 取决于 `resumeArgsTemplate` | 否 | 见下文「自定义 CLI」 |

## 平台说明

- **Windows 可执行文件解析**：优先选择真实 `.exe`，其次 `.cmd` / `.bat` / `.com`；通过 `cmd.exe /d /s /c` 安全传参并设置 `windowsHide: true`。经 `.cmd` / `.bat` shim 传递的参数中，换行符会被折叠为空格（`cmd.exe` 会把换行视为命令分隔符）；通过 stdin 或文件传递的提示词（Claude、Codex、Gemini、Qwen、Aider、自定义 stdin/file 模式以及 `opencode` 之外的内置引擎）保留完整换行。`opencode run` 的提示词是位置参数，若在 Windows 上经 `.cmd` shim 运行且简报为多行 Markdown，换行会被折叠，内容本身不丢失。
- **进程树清理**：超时后 Windows 使用 `taskkill /pid <pid> /T /F`，POSIX 使用进程组 `SIGKILL`，避免僵尸子进程。
- **stdout 纯净**：服务端只向 `stdout` 写 JSON-RPC 帧，所有诊断日志写入 `stderr`。
- **输入编码**：stdin 使用 UTF-8 StringDecoder 增量解码，跨 chunk 的多字节中文字符不会损坏。

## MCP 工具

插件通过 `mcp_config.json` 启动本地 stdio MCP Server：`node ${PLUGIN_ROOT}/server/index.mjs --data-dir ${PLUGIN_DATA}`。

> 说明：MCP 服务键名为 `orch`（完整前缀 `mcp_cli-orchestrator_orch_`），以满足 Antigravity 插件校验对工具名长度的限制。

| 工具 | 作用 |
| :--- | :--- |
| `detect_agents` | 探测内置与自定义引擎的安装状态、路径、版本、能力标记（`supportsSessionResume` / `supportsWorktree` / `supportsReadonly`）及可选模型列表（`includeModels: true`） |
| `get_config` | 返回 `dataDir`、全局/项目配置路径与内容、合并后的 `effective`（默认引擎、各引擎默认模型与设置、最终活跃引擎） |
| `set_config` | 校验并持久化默认引擎、侦察引擎/模型、超时，以及按引擎独立的 `defaultModel` / `defaultMode` / `effort` / `extraArgs` / `enabled` |
| `register_custom_agent` | 注册或更新自定义 CLI 智能体（可选 `setAsDefault`） |
| `remove_custom_agent` | 删除自定义 CLI 智能体；若 `defaultAgent` 指向它则安全清空回退 |
| `dispatch_task` | 路由到目标引擎执行任务，保存完整日志与会话记录，返回易读摘要 + 结构化 JSON |
| `resume_task` | 按 `sessionId` 自动查找原引擎与工作目录并增量续跑；不支持原生续跑时返回清晰错误 |

### `dispatch_task` 返回摘要示例

```text
=== ORCHESTRATOR_DISPATCH ===
ok: true
agent: claude (Claude Code)
model: claude-sonnet-4-5
mode: edit
work_dir: D:\work\my-repo
session_id: 0f2c...
native_session: true
resumed: false
turns: 1
exit_code: 0
is_error: false
timed_out: false
duration_ms: 18234
log_file: C:\Users\me\.gemini\config\cli-orchestrator-data\logs\claude-20261223-101500-a1b2c3d4.json
--- RESULT ---
...（执行端回传的压缩报告，超过 maxResultChars 时截断并指向完整日志）...
--- STRUCTURED JSON ---
{ "ok": true, "agent": "claude", "sessionId": "0f2c...", "logFile": "...", "result": "...", ... }
```

## 配置

### 优先级（从高到低）

1. 单次工具调用参数（如 `dispatch_task` 的 `agent`、`model`、`mode`、`effort`、`extraArgs`、`timeoutSeconds`）；
2. 项目级配置：`<workDir>/.agents/cli-orchestrator.json`；
3. 全局配置：`${PLUGIN_DATA}/config.json`（`--data-dir` 未传时回退到 `PLUGIN_DATA` 环境变量，再回退到 `~/.gemini/config/cli-orchestrator-data`）；
4. 自动探测兜底：`defaultAgent` 为空或不可用时，按 `claude` → `codex` → `opencode` → `gemini` → `qwen` → `aider` → 自定义 CLI 的顺序选择已安装且未禁用的引擎。

### 全局配置示例（`${PLUGIN_DATA}/config.json`）

```json
{
  "defaultAgent": "claude",
  "reconAgent": "claude",
  "reconModel": "claude-haiku",
  "timeoutSeconds": 900,
  "agents": {
    "claude": {
      "defaultModel": "claude-sonnet-4-5",
      "defaultMode": "edit",
      "effort": "high",
      "extraArgs": [],
      "enabled": true
    },
    "codex": {
      "defaultModel": "gpt-5-codex",
      "defaultMode": "edit",
      "extraArgs": [],
      "enabled": true
    },
    "opencode": {
      "defaultModel": "anthropic/claude-sonnet-4-5",
      "defaultMode": "edit",
      "extraArgs": [],
      "enabled": true
    }
  },
  "customAgents": {}
}
```

### 项目级覆盖示例（`<workDir>/.agents/cli-orchestrator.json`）

```json
{
  "defaultAgent": "opencode",
  "agents": {
    "opencode": { "defaultModel": "openai/gpt-5", "defaultMode": "edit" },
    "claude": { "defaultModel": "claude-opus-4-6" }
  }
}
```

### 通过工具/向导配置

- 交互式：运行 `/orchestrator-config`（`orchestrator-config` Skill），依次调用 `detect_agents` + `get_config`，用选择题让用户选择默认智能体、该智能体的默认模型、默认权限模式或注册自定义 CLI，再调用 `set_config` / `register_custom_agent` 落盘。
- 直接调用示例：

```json
// 全局：切换默认引擎为 codex，并为 codex / claude 分别设置默认模型
{ "scope": "global", "defaultAgent": "codex" }
{ "scope": "global", "agent": "codex", "defaultModel": "gpt-5-codex" }
{ "scope": "global", "agent": "claude", "defaultModel": "claude-opus-4-6", "effort": "high" }

// 项目级：仅对当前仓库覆盖默认引擎与模型
{ "scope": "project", "workDir": "D:\\work\\repo", "defaultAgent": "claude", "agent": "claude", "defaultModel": "claude-sonnet-4-5", "defaultMode": "edit" }
```

## 自定义 CLI

通过 `register_custom_agent` 注册任意命令行智能体：

```json
{
  "scope": "global",
  "id": "my-agent",
  "name": "My Agent",
  "command": "my-agent",
  "argsTemplate": ["run", "--json", "--model", "{{model}}", "--dir", "{{workDir}}"],
  "resumeArgsTemplate": ["run", "--json", "--resume", "{{sessionId}}", "--model", "{{model}}"],
  "inputMode": "stdin",
  "modelFlag": "--model",
  "outputFormat": "json",
  "resultField": "data.result",
  "sessionIdField": "data.sessionId",
  "env": { "MY_AGENT_MODE": "headless" },
  "defaultModel": "my-model",
  "setAsDefault": true
}
```

字段说明：

| 字段 | 说明 |
| :--- | :--- |
| `id` / `name` / `command` | 唯一标识（不可与内置 id 冲突）、显示名、可执行命令或路径 |
| `argsTemplate` | 新任务参数模板（字符串或字符串数组），支持占位符 `{{prompt}}`、`{{promptFile}}`、`{{model}}`、`{{sessionId}}`、`{{workDir}}`、`{{mode}}` |
| `resumeArgsTemplate` | 续跑参数模板，必须含 `{{sessionId}}`；提供后自动具备原生续跑能力 |
| `inputMode` | `stdin`（默认）/ `arg` / `file`；省略时按模板自动推断（含 `{{promptFile}}` → file，含 `{{prompt}}` → arg，否则 stdin） |
| `modelFlag` | 模板未含 `{{model}}` 时用于追加模型参数的标志（如 `"--model"`）；两者都没有时传入 `model` 会明确报错 |
| `outputFormat` | `text`（默认）/ `json` / `jsonl` |
| `resultField` / `sessionIdField` | 点路径（如 `data.result`、`meta.sessionId`），用于从 JSON / JSONL 输出提取最终文本与会话 ID |
| `env` | 传给自定义 CLI 的额外环境变量 |
| `defaultModel` | 该自定义智能体的默认模型（可被 `set_config` / 单次调用覆盖） |
| `setAsDefault` | 注册时同时设为默认执行智能体 |

自定义输出解析约定：

- `json`：整段 stdout 解析为 JSON；`resultField` 缺省时依次查找 `result` / `text` / `response` / `content` / `output` / `message` / `final`；`error` 字段或 `is_error: true` 视为失败。
- `jsonl`：逐行解析事件；类型含 `delta` / `chunk` / `stream` / `partial` 的文本拼接为流式结果，类型含 `result` / `final` / `done` / `complete` / `end` 或带 `result` / `response` 字段的事件取最后一条作为最终结果，其余 `text` 事件按行拼接；`type: "error"` 事件标记失败。
- `text`：原始 stdout（失败时回退 stderr）。

## 数据与隐私

数据目录（`--data-dir` 或 `PLUGIN_DATA`，默认 `~/.gemini/config/cli-orchestrator-data`）包含：

- `config.json`：全局配置；
- `sessions.json`：最近 200 条会话记录（`sessionId`、`agent`、`model`、`workDir`、`mode`、`turns`、`createdAt`、`updatedAt`、`logFile` 等，时间为 ISO 8601 UTC）；
- `logs/<agent>-<YYYYMMDD-HHmmss>-<hex>.json`：每次执行的完整命令参数、退出码、stdout、stderr 等。

所有配置写入都采用「临时文件 + rename」原子化方式。服务端只向 `stdout` 输出 JSON-RPC 帧，诊断信息仅写入 `stderr`。

## 插件结构

```text
cli-orchestrator/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # 本地 stdio MCP server 声明
├── assets/logo.svg             # 1:1 图标
├── rules/AGENTS.md             # 引擎无关的总控协作规则（角色分工、强制路由、豁免、防递归）
├── skills/
│   ├── cli-orchestrator/
│   │   ├── SKILL.md            # 6 步总控状态机
│   │   └── references/
│   │       ├── brief-and-report.md    # 派单简报模板与压缩回传契约
│   │       └── review-and-rework.md   # 分级验收、Delta 返工与 2 轮熔断
│   └── orchestrator-config/
│       └── SKILL.md            # /orchestrator-config 交互式配置向导
├── server/
│   ├── index.mjs               # MCP stdio 入口（--data-dir 解析）
│   ├── mcp.mjs                 # JSON-RPC 2.0（newline-delimited）协议实现
│   ├── tools.mjs               # 7 个 MCP 工具的定义与处理器
│   ├── config-store.mjs        # 四级配置优先级合并与持久化
│   ├── session-store.mjs       # sessions.json 持久化（最多 200 条）
│   ├── exec-utils.mjs          # 跨平台可执行文件解析、spawn、超时强杀、日志
│   └── adapters/
│       ├── base.mjs            # 通用提示词注入与 JSON/JSONL 提取工具
│       ├── claude.mjs / codex.mjs / opencode.mjs
│       ├── gemini.mjs / qwen.mjs / aider.mjs
│       ├── custom.mjs          # 自定义 CLI 适配器引擎
│       └── registry.mjs        # 内置 + 自定义注册表与自动探测
├── tests/                      # node:test 单测与端到端集成测试（mock CLI）
├── README.md
├── LICENSE
└── .gitignore
```

## 开发与测试

需要 Node.js 18+（开发机使用 Node 24）。

```bash
# 运行全部自动化测试（node:test，无需 npm install）
node --test tests/*.test.mjs

# 官方插件严格校验（要求 0 errors / 0 warnings）
agy plugin validate --strict .
```

测试覆盖：MCP stdio JSON-RPC 端到端协议（initialize/协议版本回显/notifications/ping/tools/list/tools/call/错误码/stdout 纯净性）、配置四级合并与项目覆写、自定义 CLI 注册/执行/删除/续跑（mock node CLI 跑通 stdin/arg/file 与 json/jsonl/text 解析、超时、截断、错误退出）、各内置适配器命令组装与输出解析（claude/opencode/codex/gemini/aider/qwen）、会话持久化与 `resume_task` 路由、本机真实 CLI 探测冒烟。

## License

[MIT](./LICENSE) © 2026 zhangrui0517
