# AGY Pilot

> Antigravity 插件：让 Antigravity 当总控，把重上下文的代码调研、实现、重构与排错交给外部 CLI 智能体执行并验收。

<p align="center"><img src="assets/logo.svg" alt="AGY Pilot" width="128" height="128"></p>

## 安装

需要 Node.js 18+，并至少安装一个本地 CLI（或注册自定义 CLI）。

```bash
agy plugin install https://github.com/zhangrui0517/agy-pilot
```

## 配置默认智能体与模型

**方式 1：直接说一句（最快，无需菜单）**

- 「默认用 codex」
- 「默认用 opencode，模型用 `anthropic/claude-sonnet-4-5`」
- 「清空模型，用 CLI 自身默认」

**方式 2：一步向导**

输入 `/agy-pilot-config`，在一次性表单里选择默认智能体和默认模型即可。

**方式 3：仅当前项目生效**

说「仅本项目用 claude」或「这个仓库默认用 codex」，会写入 `<项目>/.agents/agy-pilot.json`，覆盖全局配置（全局配置位于 `${PLUGIN_DATA}/config.json`，默认 `~/.gemini/config/agy-pilot-data/config.json`）。

## 日常使用

- 正常提出需求即可：AGY Pilot 会自动把任务派给默认 CLI 智能体，并验收、必要时返工。
- 临时指定引擎或模型：「这次用 opencode 帮我排查登录问题」「用 claude 跑一下这个重构」。
- 简单问答或极小改动会自动由 Antigravity 直接处理，不派单。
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

## License

[MIT](./LICENSE) © 2026 zhangrui0517
