---
name: cli-orchestrator
description: >-
  Orchestrate external CLI coding agents (Claude Code, OpenCode, Codex, Gemini,
  Aider, Qwen or custom CLIs) through the orchestrator MCP tools: dispatch_task,
  resume_task, get_config, detect_agents and set_config. Activate when a coding
  task needs repository recon, implementation, refactoring, debugging or tests
  delegated to an external CLI agent with structured briefs, evidence-based
  review and session-reusing rework. Also covers choosing which agent/model to
  route to via configuration.
---

# CLI Orchestrator 总控协作手册

本技能定义 **Antigravity（总控 / 验收官）** 调度 **外部 CLI 执行智能体** 的完整闭环。适用于所有内置引擎（`claude`、`opencode`、`codex`、`gemini`、`aider`、`qwen`）与用户注册的自定义 CLI，不绑定任何单一引擎。

> 工具名说明：本插件在 Antigravity 中注册的 MCP 服务名为 `orch`，实际暴露的工具名形如 `mcp_cli-orchestrator_orch_dispatch_task`。下文统一使用工具的短名（`dispatch_task`、`resume_task`、`get_config`、`detect_agents`、`set_config`、`register_custom_agent`、`remove_custom_agent`），请按当前会话工具列表中的实际名称调用。

## 核心铁律（省 Token & 防失控）

1. **读操作下沉**：需要大范围搜索、通读模块或查日志时，先用 `mode: "readonly"` 派发只读侦察任务，总控只接收压缩摘要，不自行连续读取大量实现文件。
2. **契约化派单**：把任务简报写入 UTF-8 文件（Windows 用 `%TEMP%\cli-brief-<slug>.md`，macOS / Linux 用 `/tmp/cli-brief-<slug>.md`），通过 `dispatch_task` 的 `promptFile` 传入；禁止在单个参数里拼接超长多行中文提示词（短任务可直接用 `prompt`）。
3. **保留用户环境与默认配置**：不传 `--bare`；未明确指定模型时沿用「配置中的该智能体默认模型」或「CLI 自身默认配置」，仅在用户明确指定或返工需要升级模型时才在调用参数中传 `model`。
4. **配置驱动路由**：默认智能体、各智能体默认模型 / 权限模式 / 推理强度 / 额外参数来自全局与项目配置（见 `get_config`）；总控不硬编码引擎名，除非用户明确指定。
5. **证据驱动验收**：验收优先依据「压缩回传报告 + `git status/diff --stat` + 局部关键 diff + 真实测试 / 检查命令结果」，不全文重读未变更文件。
6. **复用会话返工 + 2 轮熔断**：返工必须用 `resume_task` 传入上一轮的 `sessionId`（避免重吃全量上下文）；同一子任务最多返工 **2 轮**，超限触发熔断。

---

## 配置速查（先看配置，再派单）

| 配置项 | 存储位置 | 说明 |
| :--- | :--- | :--- |
| `defaultAgent` | 全局 `${PLUGIN_DATA}/config.json` / 项目 `<workDir>/.agents/cli-orchestrator.json` | 默认执行智能体；为空时自动探测已安装且启用的引擎 |
| `agents.<id>.defaultModel` | 同上（按引擎独立） | 该引擎的默认模型；为空时沿用 CLI 自身默认（Claude 即 `~/.claude/settings.json`） |
| `agents.<id>.defaultMode` | 同上 | 默认权限模式：`readonly` / `edit` / `full` |
| `agents.<id>.effort` | 同上 | 推理强度（`low`/`medium`/`high`/`xhigh`/`max`，当前 Claude 使用） |
| `agents.<id>.extraArgs` | 同上 | 追加到 CLI 命令行的额外参数数组 |
| `agents.<id>.enabled` | 同上 | 是否参与自动探测路由 |
| `reconAgent` / `reconModel` | 同上 | 只读侦察推荐使用的引擎与模型（由总控按需在派单时显式传入） |
| `timeoutSeconds` | 同上 | 默认单次执行超时（秒，默认 900） |
| `customAgents.<id>` | 同上 | 用户自定义 CLI 定义（见 `orchestrator-config` Skill） |

- 优先级：**单次调用入参 > 项目级配置 > 全局级配置 > 自动探测兜底**。
- 用户想切换默认智能体、默认模型或注册自定义 CLI 时，引导其运行 `/orchestrator-config`（对应 `orchestrator-config` Skill）；总控也可以直接调用 `set_config` / `register_custom_agent`，但必须得到用户明确确认。
- 不确定环境时先调用 `get_config`（可传 `workDir` 查看项目覆盖）；需要确切安装状态 / 版本 / 可选模型时调用 `detect_agents`（`includeModels: true` 较慢）。

---

## 标准 6 步总控状态机

### 步骤 1：定界、查规范与拆解

1. 明确用户目标、边界与完成标准；若需求存在关键歧义，先向用户澄清，不让执行端盲猜。
2. 检查当前仓库根目录是否存在 `AGENTS.md` / `CLAUDE.md` / 研发规范（若已有则提取必须遵守的规范文件路径，供派单透传）。
3. 调用 `get_config` 查看当前 `effective.defaultAgent`、各引擎默认模型与 `reconAgent` / `reconModel`；若没有任何可用引擎，提示用户先运行 `/orchestrator-config` 或安装对应 CLI。
4. **大 / 未知代码库先侦察**：不了解目录与实现细节时，先派一轮只读侦察任务（`mode: "readonly"`；若配置了 `reconAgent` / `reconModel`，可在该轮显式传入）摸清文件位置、调用链与改动点。
5. **拆分可并行子任务**：确保并行任务的写文件集合互不重叠；若存在同仓并行写需求，使用 `worktree` 参数隔离，完成后由总控审核并合入（仅支持 worktree 的引擎可用，如 `claude`、`codex`、`opencode`、`gemini`）。

### 步骤 2：编写任务简报

- 首次或需要模板时，阅读 [brief-and-report.md](./references/brief-and-report.md)。
- 将简报写入系统临时目录的 UTF-8 文件（如 Windows `%TEMP%\cli-brief-<slug>.md` 或 POSIX `/tmp/cli-brief-<slug>.md`），确保包含 6 要素：**目标、允许修改范围与禁区、必读依据（含项目规范路径）、硬性约束、自验命令、压缩回传格式**。
- 只传文件路径 / 符号指针，不把大段源码贴进简报。
- 简报末尾附防递归声明：执行端只完成本次任务，不得再调度其他智能体或子任务。

### 步骤 3：派发执行

通过 MCP 工具 `dispatch_task` 执行（路由优先级：入参 `agent` > 配置中 `defaultAgent` > 自动探测；`model` / `mode` / `effort` 同样按入参 > 项目配置 > 全局配置 > 引擎默认解析）：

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

可选参数：`prompt`（短任务直接传文本，与 `promptFile` 二选一）、`effort`、`extraArgs`、`timeoutSeconds`、`maxResultChars`、`appendSystemPrompt`（当前 Claude 使用）。

**调用与等待约束**：
- 执行可能需要数分钟；若 Antigravity 将工具调用转入后台，**直接等待完成通知，禁止轮询或 sleep**。
- 若遇到权限阻塞，可在仓库信任程度允许时改用 `mode: "full"`（仅在受控环境、且用户知情的前提下）；不要修改真实权限声明。
- 从返回文本的 `--- STRUCTURED JSON ---` 之后读取结构化摘要：记录 **`sessionId`**、`logFile`、`exitCode`、`isError`、`timedOut`、`resultTruncated`、`nativeSession`。
- 若 `nativeSession: false`（例如 `aider`、未配置 `resumeArgsTemplate` 的自定义 CLI 或未返回会话 ID），返工需重新派发新任务并附带上下文，不能伪装成续跑。

### 步骤 4：分级验收

- 验收细则与判据见 [review-and-rework.md](./references/review-and-rework.md)。
- 每次执行返回后，总控按以下顺序快速验收：
  1. **看摘要**：检查 `ok` / `isError` / `exitCode` / `timedOut`，阅读 `result`（报告）；必要时读取 `logFile` 仅取错误段，不整文件灌入上下文。
  2. **看边界**：在仓库执行 `git status -sb; git diff --stat`，确认无越界修改、无垃圾临时文件、无意外破坏；非 git 仓库则用文件列表 / 目录对比核查。
  3. **看核心逻辑**：按风险等级（L1/L2/L3）定向查看关键文件的 `git diff -- <file>`，核查接口契约、边界条件与项目规范合规性。
  4. **核实真实验证**：对高风险或未提供明确命令输出的改动，总控亲自运行或要求执行端补跑项目的真实测试 / 类型检查 / lint 命令，绝不轻信口头“已通过”。
  5. **必要时的交叉审查**：L3 高风险任务可另开一轮 `mode: "readonly"` 的新会话（无实现者偏见）对照契约做只读审查。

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
- **严禁只给模糊反馈（如“再优化一下”）或无故重开新会话**；必须复用原 `sessionId` 做增量修改。
- **2 轮熔断**：第 2 轮返工后仍未通过，立即停止返工，由总控诊断根因并选择：拆分更细任务 / 显式指定更强 `model` 或 `effort` / 请用户决策 / 若仅剩极小收尾（≤10 行）则由总控亲自收口。

### 步骤 6：收尾与交付

1. 确认工作区干净（无多余临时文件进入项目目录）；如有 worktree，确认已审核并合入或清理。
2. 向用户输出简洁的验收交付摘要：
   - 完成内容与变更文件清单；
   - 实际执行的验证命令及结果（明确区分真实验证与未覆盖项）；
   - 使用的引擎 / 模型与返工轮次（若有）及任何需用户关注的遗留问题 / 风险。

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

---

## 常见场景路由建议

- **只读调研 / 代码审查**：`mode: "readonly"`，优先使用配置中的 `reconAgent` / `reconModel`（无则用默认智能体）。
- **功能实现 / Bug 修复 / 重构**：`mode: "edit"`，按默认智能体与默认模型执行；大任务先侦察再实施。
- **文档 / 小工具函数（L1 低风险）**：`mode: "edit"`，验收时快速扫读变更摘要即可。
- **跨模块契约 / 权限 / 数据迁移（L3 高风险）**：实施完成后追加一轮 `mode: "readonly"` 的独立交叉审查会话。
- **同仓并行写任务**：拆给不同引擎并分别指定 `worktree`（引擎支持时）。
- **显存 / 额度受限或需要特定模型**：用户在 `/orchestrator-config` 中为具体引擎配置 `defaultModel`，或在单次 `dispatch_task` 中传 `model`。
