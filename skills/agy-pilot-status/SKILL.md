---
name: agy-pilot-status
description: >-
  Inspect live AGY Pilot delegated-agent status inside the agy CLI: view
  running/recent tasks, elapsed time, turns, outputMode, currentAction,
  liveness (state/child count/names), recentActions, stalled warnings, latest
  output snippets and liveLogFile paths via list_tasks({ includeOutput: true }),
  and enable or configure the native agy CLI bottom statusLine
  (hooks/statusline.mjs with stack_with_default: true). Use when the user runs
  /agy-pilot-status, asks what delegated agents are doing right now, wants to
  see live output or task details in the terminal, or wants to turn on/configure
  the fixed bottom status bar for AGY Pilot.
---

# AGY Pilot 状态查看与底部状态栏

本技能只读：不修改项目源码，不派发新的委派任务。所有可视化均为 `agy` CLI 原生能力，不依赖浏览器页面或本地 HTTP 服务。

## 1. 查看当前工作状态（运行中与最近任务）

调用 MCP 只读工具 `list_tasks({ includeOutput: true, limit: 10 })`：

- 只关心当前工作区时，可附加 `workDir: "<当前工作区绝对路径>"` 过滤；
- 需要查看历史会话时再调用 `list_sessions`（可选，`limit` / `agent` / `workDir` 过滤）；
- 不要整段粘贴 `result` 正文：仅提取结构化摘要与最新输出片段。

用终端可读的紧凑 Markdown 表格回显（≤10 行，无任务时直接说明“当前没有委派任务”），列为：

| 任务 | 引擎 / 模型 | 模式 | 状态 | 耗时 | 轮次 | outputMode | 当前动作 | 活性 liveness | 最近动作 recentActions | 最新输出摘要 | liveLogFile |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |

填写要点：

- **任务**：`briefTitle` + 短 `taskId`（如 `实现登录接口 · task-1a2b`）；
- **引擎 / 模型**：`agent`（`agentName`）/ `model`（为空显示“CLI 默认”）；
- **状态**：`运行中` / `已完成` / `失败` / `已取消` / `已中断`；若 `stalled: true` 或 `liveness.state === 'stalled'`，在状态列显著标注 **`⚠ 疑似卡死`**（可选附 `stalledSeconds`）；
- **耗时**：运行中取 `elapsedMs`，已结束取 `summary.durationMs`；
- **轮次**：`summary.turns`（运行中可留空）；
- **outputMode**：`stream` / `buffered`（聚合输出模式下退出前 `stdoutBytes === 0` 属常态）；
- **当前动作**：`currentAction`（如 `Read src/x.mjs` / `Bash npm test`，运行中缺失显示 `—`）；
- **活性 liveness**：`state`（`active` / `idle` / `stalled`）+ 子进程数 `childCount` + 活跃子进程名 `activeChildren`（如 `active · 2子进程(node, bash)`；`alive: false` 标“进程已退出”）；
- **最近动作 recentActions**：最近 3~5 条动作轨迹按时间正序单行压缩（缺失显示 `—`）；
- **最新输出摘要**：`lastOutputSnippet` / `outputPreview`（单行压缩到 ≤60 字，失败时可显示 `error` 摘要）；
- **liveLogFile**：优先实时日志 `live/<taskId>.log` 的 `liveLogFile` 路径（缺失回退 `logFile`，再缺显示 `—`；可用 `file:///` 链接展示）；失败排查时仅定向读取日志错误段，不整文件灌入上下文。
- 运行中任务可按需补充 PID、`stdoutBytes` / `stderrBytes`；等待期间提示用户：底部状态栏会实时刷新（当前动作、子进程数、`⚠ 疑似卡死` 预警），内联卡片可按 `Ctrl+O` 展开 / 折叠对话步骤，随时可再次 `/agy-pilot-status` 查看完整工作详情与最近动作轨迹。
- **防误判提示**：看到 `stdoutBytes === 0` 或输出停更不要立即判定卡死；结合 `outputMode`（`buffered` 模式退出前无输出属常态）、`currentAction` 与 `liveness`（`state === 'active'` 表示有新流式事件、CPU 增量 > 0 或子进程树推进，属正常执行）；仅当 `stalled: true` / `liveness.state === 'stalled'` 持续触发才提示疑似卡死。

## 2. 开启 / 配置 `agy` CLI 底部固定状态栏（`statusLine`）

`agy` CLI 原生支持 `statusLine` 命令：每次状态变化时（最多每 300ms 一次，单次超时 5s）以 JSON 形式向 stdin 传入 `{ cwd, terminal_width, agent_state, ... }`，脚本向 stdout 输出纯文本或 ANSI 彩色行，显示在终端底部。

插件已内置 `hooks/statusline.mjs`（零外部依赖、<50ms、静默失败退出 0），会自动发现任务数据目录并展示：

- 运行中委派任务：`⚡ AGY Pilot · ● claude(edit) · 任务标题 · 已耗时 · 输出字节 · [当前动作] · 子进程数 · 最新输出片段`（如 `[Read server/tools.mjs]`、`2子进程(python)`、`3步`；聚合输出模式且尚无输出时显示 `聚合输出中`；多个任务时首行显示 `运行中 N 个`，最多展示 4 条，超出折叠为 `+N 个`）；
- **`⚠ 疑似卡死` 预警**：任务 `stalled: true` 或 `liveness.state === 'stalled'` 时，以 `⚠` 替换 `●` 并显示 `疑似卡死`（有 `stalledSeconds` 时附秒数，如 `疑似卡死(190s)`）；
- 无运行中任务但 3 分钟内有刚完成任务：单行 `✓ AGY Pilot · ... · 完成 耗时 · 轮次`（失败 `✗`、取消 `⊘`）；
- 空闲时无输出，不占终端行。
- **OSC 8 超链接（默认关闭）**：由于 `agy` CLI 渲染 `statusLine` 时不透传 OSC 8，脚本默认输出纯样式文本、不输出冗余超链接转义；如需在兼容终端手动开启 OSC 8 超链接（指向 `live/<taskId>.log` 实时日志）可设置环境变量 `AGY_PILOT_HYPERLINKS=1`（`NO_COLOR` 仅关闭颜色，两者互不影响）。

### 方式 A：使用 `/statusline` 命令管理

在 `agy` CLI 中输入 `/statusline`，按引导添加命令类型状态栏；命令填：

```text
node "<插件根目录>/hooks/statusline.mjs"
```

将“叠加在默认状态栏下方（stack with default）”设为开启（对应 `stack_with_default: true`），padding 设为 `0`。

### 方式 B：写入 `~/.gemini/antigravity-cli/settings.json`

在用户设置文件中加入（保留其它已有字段）：

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"<插件根目录>/hooks/statusline.mjs\"",
    "enabled": true,
    "padding": 0,
    "stack_with_default": true
  }
}
```

说明：

- `<插件根目录>` 为 AGY Pilot 插件安装目录（其下存在 `hooks/statusline.mjs`；可用 `agy plugin list` 核对插件版本与位置）。路径含空格时必须保留双引号。
- 脚本自包含：读取 stdin JSON 的 `cwd` 做工作区双向包含过滤，`terminal_width`（默认 100）截断每行防止折行（先截断纯文本再包裹颜色与超链接，不会截断转义序列）；运行中任务会校验 `serverPid` / `pid` 是否存活，已死进程不会显示为运行中；遵循 `NO_COLOR` 环境变量（仅关闭颜色），OSC 8 超链接默认关闭、仅在 `AGY_PILOT_HYPERLINKS=1` 时启用。
- 数据目录自动发现顺序：`PLUGIN_DATA` / `AGY_PILOT_DATA_DIR` → `~/.gemini/antigravity-cli/plugin_data/agy-pilot` → `~/.gemini/config/agy-pilot-data`（选择首个存在 `tasks.json` 的目录）。
- 任何错误都会静默退出 0 且不写 stderr，不会触发连续失败自动禁用。
- 总控红线提醒：按本项目委派规则，总控不得直接对配置目录执行 `edit_file` / `write_file`。优先引导用户执行 `/statusline` 或由用户手动写入上述 JSON；如用户明确要求代为写入，按规则委派执行端完成后再让用户重启 / 新开会话验证状态栏。

## 3. 交互速查

| 需求 | 方式 |
| :--- | :--- |
| 实时看谁在工作（固定底部） | `statusLine`（`hooks/statusline.mjs`，`stack_with_default: true`），显示当前动作、子进程数与 `⚠ 疑似卡死` 预警 |
| 固定置顶进度清单 | 总控使用原生 `update_steps` |
| 查看完整工作详情与最近动作轨迹 | 输入 `/agy-pilot-status`（`list_tasks({ includeOutput: true, limit: 10 })`），表格含 `outputMode` / `currentAction` / `liveness` / `recentActions` / `stalled` / `liveLogFile` |
| 查看本次委派内联卡片详情 | 在 `agy` CLI 按 `Ctrl+O` 展开 / 折叠对话步骤（`hooks/delegation-card.mjs` 渲染，运行中任务附 `[实时日志]` 链接，终态任务附 `[详情日志]` / `[JSON 日志]` 链接） |
| 查看实时输出片段与 `liveLogFile` | 输入 `/agy-pilot-status`，或查看内联卡片中的 `live/<taskId>.log` 链接 |
