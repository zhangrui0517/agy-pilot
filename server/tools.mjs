import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveDataDir,
  readConfig,
  normalizeAgentSettings,
  normalizeMode,
  normalizeEffort,
  normalizeExtraArgs,
  normalizeTimeoutSeconds,
  normalizeWaitSeconds,
  normalizePositiveNumber,
  setConfig as storeSetConfig,
  registerCustomAgent as storeRegisterCustomAgent,
  removeCustomAgent as storeRemoveCustomAgent,
  VALID_MODES,
  VALID_EFFORTS,
  DEFAULT_TIMEOUT_SECONDS,
  DEFAULT_MAX_RESULT_CHARS,
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
} from './config-store.mjs';
import { findSession, listSessions, sessionsFilePath } from './session-store.mjs';
import { findExecutable } from './exec-utils.mjs';
import {
  createTaskManager,
  normalizePathForCompare,
  TASK_STATUSES,
} from './task-manager.mjs';
import { createAdapterRegistry, resolveActiveAgent, detectAllAgents } from './adapters/registry.mjs';

const workDirProp = {
  type: 'string',
  description: 'Absolute path to the project working directory.',
};
const modeProp = {
  type: 'string',
  enum: VALID_MODES,
  description:
    'Permission level: readonly (inspect only), edit (modify workspace without bypassing approvals), full (unrestricted / bypass approvals).',
};
const effortProp = {
  type: 'string',
  enum: VALID_EFFORTS,
  description: 'Reasoning effort hint passed to agents that support it (currently Claude Code).',
};
const extraArgsProp = {
  type: 'array',
  items: { type: 'string' },
  description: 'Extra raw CLI arguments appended to the agent command.',
};
const worktreeProp = {
  anyOf: [{ type: 'string' }, { type: 'boolean' }],
  description:
    'Run in an isolated git worktree. Pass true or a worktree name (agent support required).',
};
const waitSecondsProp = {
  type: 'number',
  description: `Maximum seconds to wait in this single MCP call before returning status="running" with a taskId (default ${DEFAULT_WAIT_SECONDS}, range 0-${MAX_WAIT_SECONDS}, safely below Antigravity's 180s MCP timeout). Pass 0 to return immediately. Use wait_task to keep waiting without killing the running task.`,
};
const templateProp = (description) => ({
  anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
  description,
});

const OUTPUT_SNIPPET_MAX_CHARS = 2000;

const MODE_RANKS = { readonly: 0, edit: 1, full: 2 };
const GUARDED_TOOL_NAMES = new Set(['dispatch_task', 'resume_task', 'wait_task', 'cancel_task']);
const MAX_REWORK_ROUNDS = 2;
const MAX_SESSION_TURNS = 1 + MAX_REWORK_ROUNDS;

function structuredToolError(fields) {
  return {
    text: jsonText({ isError: true, ...fields }),
    isError: true,
  };
}

export const TOOL_DEFINITIONS = [
  {
    name: 'get_config',
    title: '获取 AGY Pilot 配置与系统状态',
    annotations: { readOnlyHint: true },
    description:
      'Read the global configuration (PLUGIN_DATA/config.json), the resolved effective settings (default agent, timeout, per-agent defaults, custom agents, configuredDefaultUnavailable and installedAgents), detect all built-in and custom CLI agents (install status, executable path, version, capabilities and optionally available models), and return a lightweight local resource snapshot in "system" (free/total memory, CPU count, active tasks, recommendedMaxParallel and availableParallelSlots) for deciding how many agents can run in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        includeModels: {
          type: 'boolean',
          description: 'Also probe available models for each installed agent (slower).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'set_config',
    title: '更新 AGY Pilot 全局配置',
    annotations: { readOnlyHint: false, idempotentHint: true },
    description:
      'Validate and persist global AGY Pilot settings. Can set the default agent, timeout and per-agent defaults (defaultModel, defaultMode, effort, extraArgs). Agent-level fields target "agent", or defaultAgent passed in the same call; the saved defaultAgent is never used implicitly. Empty defaultAgent clears it so zero-config auto-detection takes over.',
    inputSchema: {
      type: 'object',
      properties: {
        defaultAgent: {
          type: 'string',
          description:
            'Agent id used by dispatch_task when no explicit agent is given (e.g. "claude", "codex", or a custom id). Empty string clears it (falls back to auto-detect when no agent is configured).',
        },
        agent: {
          type: 'string',
          description:
            'Target agent id for the per-agent fields below. Required when setting agent-level fields unless defaultAgent is passed in the same call.',
        },
        defaultModel: {
          type: 'string',
          description: 'Default model for the target agent. Empty string clears it (uses the CLI own default).',
        },
        defaultMode: {
          type: 'string',
          enum: [...VALID_MODES, ''],
          description: 'Default permission mode for the target agent. Empty string clears it.',
        },
        effort: {
          type: 'string',
          enum: [...VALID_EFFORTS, ''],
          description: 'Default reasoning effort for the target agent. Empty string clears it.',
        },
        extraArgs: extraArgsProp,
        timeoutSeconds: {
          type: 'number',
          minimum: 0,
          description: `Default execution timeout in seconds. 0 (default ${DEFAULT_TIMEOUT_SECONDS}) means no timeout limit; pass a positive number to cap long-running tasks. Setting it back to 0 restores unlimited execution.`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'register_custom_agent',
    title: '注册或更新自定义 CLI 智能体',
    annotations: { readOnlyHint: false, idempotentHint: true },
    description:
      'Register or update a custom CLI agent definition. Placeholders available in argsTemplate/resumeArgsTemplate: {{prompt}}, {{promptFile}}, {{model}}, {{sessionId}}, {{workDir}}, {{mode}}. Providing resumeArgsTemplate enables native session resume. Omit "name" to default it to "id".',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Unique agent id (letters, digits, "_" or "-", starting with a letter; must not collide with built-in ids).',
        },
        name: {
          type: 'string',
          description: 'Optional human-readable agent name; defaults to id when omitted or blank.',
        },
        command: { type: 'string', description: 'Executable name or path to run (e.g. "my-agent" or "node").' },
        argsTemplate: templateProp(
          'Arguments for a new task. Tokens support {{prompt}}, {{promptFile}}, {{model}}, {{sessionId}}, {{workDir}}, {{mode}}. Example: ["--json", "--model", "{{model}}"].'
        ),
        resumeArgsTemplate: templateProp(
          'Arguments for resuming a session. Must include {{sessionId}}. Omit to mark the agent as non-resumable.'
        ),
        inputMode: {
          type: 'string',
          enum: ['stdin', 'arg', 'file'],
          description:
            'How the prompt is delivered: stdin, arg (as {{prompt}}/positional), or file (temp prompt file via {{promptFile}}/positional). Leave empty to infer from the template: {{promptFile}} -> file, {{prompt}} -> arg, otherwise stdin.',
        },
        modelFlag: {
          type: 'string',
          description: 'Flag used to pass --model when the template has no {{model}} placeholder (e.g. "--model").',
        },
        outputFormat: {
          type: 'string',
          enum: ['text', 'json', 'jsonl'],
          description: 'How to parse stdout (default "text").',
        },
        resultField: {
          type: 'string',
          description: 'Dot path to the final text in JSON/JSONL output (e.g. "data.result").',
        },
        sessionIdField: {
          type: 'string',
          description: 'Dot path to the session id in JSON/JSONL output (e.g. "meta.sessionId").',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Extra environment variables passed to the custom CLI.',
        },
        defaultModel: {
          type: 'string',
          description: 'Default model for this custom agent (used when no model is configured via set_config or call args).',
        },
        setAsDefault: {
          type: 'boolean',
          description: 'Also set this agent as the defaultAgent.',
        },
      },
      required: ['id', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'remove_custom_agent',
    title: '移除自定义 CLI 智能体',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description:
      'Remove a registered custom agent from the global config. If defaultAgent points to it, the default is cleared so zero-config auto-detection takes over.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Custom agent id to remove.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_task',
    title: '派发任务给 CLI 智能体',
    annotations: { readOnlyHint: false, openWorldHint: true },
    description:
      'Dispatch a task to a CLI coding agent. Routes to args.agent, otherwise the configured defaultAgent (if unavailable it fails with a structured error listing installed candidates and never silently switches engines), otherwise (zero-config) the first installed agent. Resolves model/mode/effort from call args over per-agent config. Task execution has no timeout limit by default (timeoutSeconds 0); pass a positive timeoutSeconds to cap it. Waits up to waitSeconds (default 120s, max 150s) to stay safely under Antigravity 3-minute MCP timeout: fast tasks return the full result directly; longer tasks return status="running" with a taskId so you can continue waiting via wait_task without losing work.',
    inputSchema: {
      type: 'object',
      properties: {
        workDir: workDirProp,
        prompt: { type: 'string', description: 'Task brief text. Provide exactly one of prompt or promptFile.' },
        promptFile: {
          type: 'string',
          description: 'Path to a UTF-8 brief file (absolute or relative to workDir). Provide exactly one of prompt or promptFile.',
        },
        mode: modeProp,
        agent: {
          type: 'string',
          description: 'Explicit agent id to use (defaults to configured defaultAgent or zero-config auto-detection).',
        },
        model: {
          type: 'string',
          description: 'Model override for this run (defaults to the agent defaultModel from config).',
        },
        effort: effortProp,
        worktree: worktreeProp,
        extraArgs: extraArgsProp,
        timeoutSeconds: {
          type: 'number',
          minimum: 0,
          description:
            'Execution timeout in seconds for the CLI task. 0 (default) means no timeout limit; a positive number caps the run. Defaults to the configured timeoutSeconds (0 = unlimited).',
        },
        waitSeconds: waitSecondsProp,
        maxResultChars: {
          type: 'number',
          description: `Maximum characters of the agent result included in the response (full output stays in the log file). Default ${DEFAULT_MAX_RESULT_CHARS}.`,
        },
        appendSystemPrompt: {
          type: 'string',
          description: 'Optional system prompt suffix (currently supported by Claude Code).',
        },
      },
      required: ['workDir'],
      additionalProperties: false,
    },
  },
  {
    name: 'resume_task',
    title: '续跑会话并返工',
    annotations: { readOnlyHint: false, openWorldHint: true },
    description:
      'Resume an existing agent session (rework round) by sessionId. Looks up the original agent, workDir, mode and model from the session store and passes the incremental prompt. Hard guardrails reject rework past 2 rounds (turns >= 3 -> rework_limit_exceeded) or a concurrent active task on the same session, reject a changed workDir (resume_workdir_mismatch), and block silent permission escalation above the original mode (resume_mode_escalation_blocked). Task execution has no timeout limit by default (timeoutSeconds 0); pass a positive timeoutSeconds to cap it. Waits up to waitSeconds (default 120s, max 150s); if still running, returns status="running" with a taskId to continue via wait_task. Fails with a clear error if the agent does not support native session resume.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Session id returned by a previous dispatch_task / resume_task.',
        },
        prompt: { type: 'string', description: 'Incremental rework instructions. Provide exactly one of prompt or promptFile.' },
        promptFile: {
          type: 'string',
          description: 'Path to a UTF-8 rework brief file (absolute or relative to workDir).',
        },
        workDir: {
          type: 'string',
          description: 'Optional workDir override (defaults to the workDir recorded for the session).',
        },
        agent: {
          type: 'string',
          description: 'Optional agent assertion; must match the agent recorded for the session.',
        },
        model: { type: 'string', description: 'Optional model override for the resumed turn.' },
        mode: modeProp,
        effort: effortProp,
        extraArgs: extraArgsProp,
        timeoutSeconds: {
          type: 'number',
          minimum: 0,
          description:
            'Execution timeout in seconds for this resumed run. 0 (default) means no timeout limit; a positive number caps the run.',
        },
        waitSeconds: waitSecondsProp,
        maxResultChars: {
          type: 'number',
          description: `Maximum characters of the agent result included in the response. Default ${DEFAULT_MAX_RESULT_CHARS}.`,
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_task',
    title: '等待委派任务完成',
    annotations: { readOnlyHint: true },
    description:
      'Wait for a running task started by dispatch_task or resume_task (or fetch its completed result). Blocks up to waitSeconds (default 120s, max 150s) and returns immediately when the CLI agent finishes; if still running when waitSeconds elapses, returns status="running" (isError=false) so you can call wait_task again without hitting Antigravity 3-minute MCP timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Task id returned when dispatch_task or resume_task returned status="running".',
        },
        waitSeconds: waitSecondsProp,
        maxResultChars: {
          type: 'number',
          description: `Optional override for maximum result characters when returning a completed task (default ${DEFAULT_MAX_RESULT_CHARS}).`,
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_task',
    title: '取消运行中的委派任务',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description:
      'Cancel an in-flight task started by dispatch_task or resume_task, terminating its process tree and returning the final structured summary. Safe to call on already-finished tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Task id to cancel.',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    title: '查询委派任务历史',
    annotations: { readOnlyHint: true },
    description:
      'Read-only history query for AGY Pilot delegations: merges currently running in-memory tasks with persisted tasks from tasks.json (deduped by taskId), sorted by updatedAt descending. Returns a compact Markdown list plus structured JSON { count, tasks } without full result bodies. Supports filtering by status, agent and workDir. Pass includeOutput: true to attach a short (up to 2000 chars) outputSnippet per task showing the latest live output or last output snippet.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          minimum: 1,
          maximum: 100,
          default: 20,
          description: 'Maximum number of tasks to return (default 20, range 1-100).',
        },
        status: {
          type: 'string',
          enum: TASK_STATUSES,
          description: 'Only return tasks with this status.',
        },
        agent: {
          type: 'string',
          description: 'Only return tasks dispatched to this agent id (e.g. "claude", "codex").',
        },
        workDir: {
          type: 'string',
          description:
            'Only return tasks for this working directory (normalized; case-insensitive for Windows paths).',
        },
        includeOutput: {
          type: 'boolean',
          default: false,
          description:
            'Attach an outputSnippet (up to 2000 chars) to each task, preferring the tail of in-process live output and falling back to the persisted last output snippet. Default false keeps the response lightweight and omits result bodies.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_sessions',
    title: '查询智能体会话历史',
    annotations: { readOnlyHint: true },
    description:
      'Read-only history query for AGY Pilot agent sessions recorded in sessions.json. Returns a compact Markdown list plus structured JSON { count, sessions } sorted by updatedAt descending. Supports filtering by agent and workDir.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          minimum: 1,
          maximum: 200,
          default: 20,
          description: 'Maximum number of sessions to return (default 20, range 1-200).',
        },
        agent: {
          type: 'string',
          description: 'Only return sessions for this agent id.',
        },
        workDir: {
          type: 'string',
          description:
            'Only return sessions for this working directory (normalized; case-insensitive for Windows paths).',
        },
      },
      additionalProperties: false,
    },
  },
];

const MB = 1024 * 1024;
const SYSTEM_RESERVED_MEMORY_MB = 2048;
const AGENT_MEMORY_ESTIMATE_MB = 1536;
const MAX_PARALLEL_CAP = 4;

export function computeSystemResources({
  totalMemBytes,
  freeMemBytes,
  cpuCount,
  activeTasks,
} = {}) {
  const totalBytes =
    typeof totalMemBytes === 'number' && Number.isFinite(totalMemBytes) && totalMemBytes > 0
      ? totalMemBytes
      : os.totalmem();
  const freeBytes =
    typeof freeMemBytes === 'number' && Number.isFinite(freeMemBytes) && freeMemBytes >= 0
      ? freeMemBytes
      : Math.max(0, os.freemem());
  const rawCpuCount =
    typeof cpuCount === 'number' && Number.isFinite(cpuCount) ? cpuCount : os.cpus().length;
  const cpus = Math.max(1, Math.floor(rawCpuCount) || 1);
  const active = Math.max(
    0,
    Math.floor(typeof activeTasks === 'number' && Number.isFinite(activeTasks) ? activeTasks : 0) || 0
  );

  const totalMemoryMB = Math.max(0, Math.round(totalBytes / MB));
  const freeMemoryMB = Math.max(0, Math.round(freeBytes / MB));
  const freeMemoryRatio =
    totalBytes > 0 ? Math.min(1, Math.max(0, Number((freeBytes / totalBytes).toFixed(3)))) : 0;

  const maxByMem =
    freeMemoryMB > SYSTEM_RESERVED_MEMORY_MB
      ? Math.floor((freeMemoryMB - SYSTEM_RESERVED_MEMORY_MB) / AGENT_MEMORY_ESTIMATE_MB)
      : 1;
  const maxByCpu = Math.max(1, Math.floor(cpus / 2));
  const recommendedMaxParallel = Math.max(
    1,
    Math.min(MAX_PARALLEL_CAP, maxByMem, maxByCpu)
  );
  const availableParallelSlots = Math.max(0, recommendedMaxParallel - active);

  return {
    totalMemoryMB,
    freeMemoryMB,
    freeMemoryRatio,
    cpuCount: cpus,
    activeTasks: active,
    recommendedMaxParallel,
    availableParallelSlots,
  };
}

function jsonText(obj) {
  return JSON.stringify(obj, null, 2);
}

function optString(args, key) {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new Error(`"${key}" must be a string.`);
  return v;
}

function requiredDir(value, field = 'workDir') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`"${field}" is required and must be a non-empty string.`);
  }
  const resolved = path.resolve(value.trim());
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`${field} does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) throw new Error(`${field} is not a directory: ${resolved}`);
  return resolved;
}

function pickNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function resolveWorktree(value, adapter) {
  if (value === undefined || value === null || value === false) return '';
  if (typeof value !== 'string' && typeof value !== 'boolean') {
    throw new Error('"worktree" must be a string or boolean.');
  }
  const normalized = typeof value === 'string' ? value.trim() : true;
  if (!normalized) return '';
  if (!adapter.supportsWorktree) {
    throw new Error(`Agent "${adapter.id}" (${adapter.name}) does not support git worktrees.`);
  }
  return normalized;
}

function realPathOrResolved(target) {
  const resolved = path.resolve(target);
  try {
    if (typeof fs.realpathSync.native === 'function') return fs.realpathSync.native(resolved);
    return fs.realpathSync(resolved);
  } catch {
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
}

function isPathInsideDir(parentDir, targetPath) {
  if (typeof parentDir !== 'string' || !parentDir.trim()) return false;
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const parent = realPathOrResolved(parentDir);
  const target = realPathOrResolved(targetPath);
  const win = process.platform === 'win32';
  const parentCmp = win ? parent.toLowerCase() : parent;
  const targetCmp = win ? target.toLowerCase() : target;
  let rel = '';
  try {
    rel = path.relative(parentCmp, targetCmp);
  } catch {
    return false;
  }
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../');
}

function allowedPromptDirs(workDir) {
  const dirs = [workDir, os.tmpdir(), path.join(os.homedir(), '.gemini')];
  for (const key of ['AGY_PILOT_DATA_DIR', 'PLUGIN_DATA']) {
    const value = process.env[key];
    if (typeof value === 'string' && value.trim()) dirs.push(value.trim());
  }
  return dirs.filter((dir) => typeof dir === 'string' && dir.trim());
}

function loadPrompt(args, workDir) {
  const prompt = typeof args.prompt === 'string' ? args.prompt : '';
  const promptFile = typeof args.promptFile === 'string' ? args.promptFile.trim() : '';
  if (!prompt.trim() && !promptFile) {
    throw new Error('Either "prompt" or "promptFile" must be provided and non-empty.');
  }
  if (prompt.trim() && promptFile) {
    throw new Error('Provide exactly one of "prompt" or "promptFile", not both.');
  }
  if (promptFile) {
    const absolute = path.isAbsolute(promptFile);
    const resolved = absolute ? path.resolve(promptFile) : path.resolve(workDir, promptFile);
    if (!absolute) {
      if (!isPathInsideDir(workDir, resolved)) {
        throw new Error(
          `promptFile must stay inside workDir (path traversal blocked): ${promptFile}`
        );
      }
    } else {
      const permitted = allowedPromptDirs(workDir).some((dir) => isPathInsideDir(dir, resolved));
      if (!permitted) {
        throw new Error(
          `promptFile is outside the allowed directories (workDir, temp dir, ~/.gemini or data dir): ${resolved}`
        );
      }
    }
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`promptFile not found: ${resolved}`);
    }
    if (!stat.isFile()) throw new Error(`promptFile is not a file: ${resolved}`);
    const text = fs.readFileSync(resolved, 'utf8');
    if (!text.trim()) throw new Error(`promptFile is empty: ${resolved}`);
    return { text, promptFile: path.basename(resolved) };
  }
  if (!prompt.trim()) throw new Error('Prompt is empty.');
  return { text: prompt, promptFile: '' };
}

function buildStatusPayload(read, { active, agents } = {}) {
  const config = read.config;
  const registry = createAdapterRegistry(config);
  const resolved = active || resolveActiveAgent(config, registry);
  const agentSettings = {};
  for (const adapter of registry.all) {
    const s = normalizeAgentSettings(config.agents[adapter.id]);
    agentSettings[adapter.id] = {
      defaultModel: s.defaultModel || adapter.defaultModel || '',
      defaultMode: s.defaultMode || adapter.defaultMode || 'edit',
      effort: s.effort,
      extraArgs: s.extraArgs,
    };
  }
  const effective = {
    defaultAgent: config.defaultAgent || '',
    timeoutSeconds: config.timeoutSeconds,
    agentSettings,
    customAgents: config.customAgents || {},
    configuredDefaultUnavailable: resolved.configuredDefaultUnavailable || '',
    installedAgents: resolved.installedAgents || [],
  };
  const payload = { configPath: read.filePath, config, effective };
  if (Array.isArray(agents)) payload.agents = agents;
  return payload;
}

function formatSummaryText(summary, label) {
  const lines = [
    `=== ${label} ===`,
    `ok: ${summary.ok}`,
    `status: ${summary.status || (summary.ok ? 'completed' : 'failed')}`,
    `task_id: ${summary.taskId || ''}`,
    `agent: ${summary.agent} (${summary.agentName})`,
    `model: ${summary.model || '(agent default)'}`,
    `mode: ${summary.mode}`,
    `work_dir: ${summary.workDir}`,
    `session_id: ${summary.sessionId}`,
    `native_session: ${summary.nativeSession}`,
    `resumed: ${summary.resumed}`,
    `turns: ${summary.turns}`,
    `exit_code: ${summary.exitCode}`,
    `is_error: ${summary.isError}`,
    `timed_out: ${summary.timedOut}`,
    `duration_ms: ${summary.durationMs}`,
    `log_file: ${summary.logFile || '(not written)'}`,
  ];
  if (summary.liveLogFile) lines.push(`live_log_file: ${summary.liveLogFile}`);
  if (summary.cancelled) lines.push('cancelled: true');
  if (summary.error) lines.push(`error: ${summary.error}`);
  lines.push('--- RESULT ---');
  lines.push(summary.result || '(empty)');
  lines.push('--- STRUCTURED JSON ---');
  lines.push(JSON.stringify(summary, null, 2));
  return lines.join('\n');
}

function formatLivenessText(liveness) {
  if (!liveness || typeof liveness !== 'object') return '';
  const state =
    typeof liveness.state === 'string' && liveness.state
      ? liveness.state
      : liveness.alive === false
        ? 'dead'
        : 'idle';
  const details = [];
  if (Number.isFinite(liveness.childCount) && liveness.childCount >= 0) {
    const count = Math.floor(liveness.childCount);
    const children = Array.isArray(liveness.activeChildren)
      ? liveness.activeChildren
          .filter((c) => typeof c === 'string' && c.trim())
          .map((c) => c.trim())
      : [];
    details.push(`children=${count}${children.length ? ` [${children.join(', ')}]` : ''}`);
  }
  if (
    liveness.cpuDeltaMs !== null &&
    liveness.cpuDeltaMs !== undefined &&
    Number.isFinite(liveness.cpuDeltaMs)
  ) {
    details.push(`cpu_delta_ms=${liveness.cpuDeltaMs}`);
  }
  if (liveness.available === false) details.push('probe=unavailable');
  if (liveness.alive === false) details.push('alive=false');
  return details.length ? `${state} (${details.join(', ')})` : state;
}

function formatRunningText(snapshot) {
  const timeoutLines =
    snapshot.timeoutSeconds > 0
      ? [
          `timeout_seconds: ${snapshot.timeoutSeconds}`,
          `remaining_timeout_ms: ${snapshot.remainingTimeoutMs}`,
        ]
      : ['timeout_seconds: unlimited'];
  const lines = [
    '=== AGY_PILOT_RUNNING ===',
    `status: ${snapshot.status}`,
    `task_id: ${snapshot.taskId}`,
    `agent: ${snapshot.agent} (${snapshot.agentName})`,
    `model: ${snapshot.model || '(agent default)'}`,
    `mode: ${snapshot.mode}`,
    `work_dir: ${snapshot.workDir}`,
    `resumed: ${snapshot.resumed}`,
    `pid: ${snapshot.pid ?? '(unknown)'}`,
    `elapsed_ms: ${snapshot.elapsedMs}`,
    ...timeoutLines,
    `stdout_bytes: ${snapshot.stdoutBytes}`,
    `stderr_bytes: ${snapshot.stderrBytes}`,
    `last_output_at: ${snapshot.lastOutputAt || '(none yet)'}`,
    `last_output_snippet: ${snapshot.lastOutputSnippet || '(none yet)'}`,
    `output_mode: ${snapshot.outputMode || 'buffered'}`,
  ];
  if (snapshot.currentAction) lines.push(`current_action: ${snapshot.currentAction}`);
  if (Number.isFinite(snapshot.stepCount) && snapshot.stepCount > 0) {
    lines.push(`step_count: ${Math.floor(snapshot.stepCount)}`);
  }
  if (snapshot.liveness && typeof snapshot.liveness === 'object') {
    lines.push(`liveness: ${formatLivenessText(snapshot.liveness)}`);
  }
  const isStalled =
    snapshot.stalled === true ||
    (snapshot.liveness && typeof snapshot.liveness === 'object' && snapshot.liveness.state === 'stalled');
  lines.push(`stalled: ${isStalled}`);
  if (isStalled && Number.isFinite(snapshot.stalledSeconds)) {
    lines.push(`stalled_seconds: ${Math.floor(snapshot.stalledSeconds)}`);
  }
  if (snapshot.liveLogFile) lines.push(`live_log_file: ${snapshot.liveLogFile}`);
  lines.push(
    `next_action: Task is still running (NOT an error). Call wait_task with {"taskId": "${snapshot.taskId}"} to continue waiting, or cancel_task to abort.`,
    '--- STRUCTURED JSON ---',
    JSON.stringify(snapshot, null, 2)
  );
  return lines.join('\n');
}

export function createToolExecutor({
  dataDir,
  version = '0.4.0',
  name = 'agy-pilot',
  progressIntervalMs,
  outputHeartbeatMs,
} = {}) {
  const resolvedDataDir = resolveDataDir(dataDir);
  const ctx = { dataDir: resolvedDataDir, version, name };
  const taskManager = createTaskManager({
    dataDir: resolvedDataDir,
    progressIntervalMs,
    outputHeartbeatMs,
  });

  function getSystemSnapshot() {
    return computeSystemResources({ activeTasks: taskManager.activeCount() });
  }

  async function handleGetConfig(args) {
    if (args.includeModels !== undefined && typeof args.includeModels !== 'boolean') {
      throw new Error('"includeModels" must be a boolean.');
    }
    const read = readConfig(ctx.dataDir);
    const { agents, active } = await detectAllAgents({
      config: read.config,
      includeModels: args.includeModels === true,
    });
    return {
      text: jsonText({
        ...buildStatusPayload(read, { active, agents }),
        system: getSystemSnapshot(),
      }),
      isError: false,
    };
  }

  async function handleSetConfig(args) {
    const params = {
      defaultAgent: args.defaultAgent,
      agent: args.agent,
      defaultModel: args.defaultModel,
      defaultMode: args.defaultMode,
      effort: args.effort,
      extraArgs: args.extraArgs,
      timeoutSeconds: args.timeoutSeconds,
    };
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
    const result = storeSetConfig(ctx.dataDir, clean);
    const read = readConfig(ctx.dataDir);
    return {
      text: jsonText({
        saved: true,
        filePath: result.filePath,
        config: buildStatusPayload(read),
      }),
      isError: false,
    };
  }

  async function handleRegisterCustomAgent(args) {
    const params = {
      id: args.id,
      name: args.name,
      command: args.command,
      argsTemplate: args.argsTemplate,
      resumeArgsTemplate: args.resumeArgsTemplate,
      inputMode: args.inputMode,
      modelFlag: args.modelFlag,
      outputFormat: args.outputFormat,
      resultField: args.resultField,
      sessionIdField: args.sessionIdField,
      env: args.env,
      defaultModel: args.defaultModel,
      setAsDefault: args.setAsDefault,
    };
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
    const result = storeRegisterCustomAgent(ctx.dataDir, clean);
    const read = readConfig(ctx.dataDir);
    return {
      text: jsonText({
        registered: true,
        filePath: result.filePath,
        agent: result.agent,
        config: buildStatusPayload(read),
      }),
      isError: false,
    };
  }

  async function handleRemoveCustomAgent(args) {
    const result = storeRemoveCustomAgent(ctx.dataDir, { id: args.id });
    const read = readConfig(ctx.dataDir);
    return {
      text: jsonText({
        removed: result.removed,
        filePath: result.filePath,
        config: buildStatusPayload(read),
      }),
      isError: false,
    };
  }

  function formatWaitResult(waited) {
    if (waited.running) {
      return { text: formatRunningText(waited.snapshot), isError: false };
    }
    const summary = waited.summary;
    return { text: formatSummaryText(summary, waited.label), isError: !summary.ok };
  }

  async function handleDispatchTask(args, context) {
    const workDir = requiredDir(args.workDir, 'workDir');
    const { text: prompt, promptFile } = loadPrompt(args, workDir);
    const read = readConfig(ctx.dataDir);
    const config = read.config;
    const registry = createAdapterRegistry(config);

    const explicitAgent = (optString(args, 'agent') || '').trim();
    let agentId;
    let adapter;
    let selectionSource;
    if (explicitAgent) {
      agentId = explicitAgent;
      selectionSource = 'explicit';
      adapter = registry.get(agentId);
      if (!adapter) {
        throw new Error(
          `Unknown agent "${agentId}". Available agents: ${registry.all.map((a) => a.id).join(', ')}.`
        );
      }
      if (!findExecutable(adapter.command)) {
        throw new Error(
          `Agent "${adapter.id}" (${adapter.name}) is not installed: command "${adapter.command}" was not found in PATH.`
        );
      }
    } else {
      const active = resolveActiveAgent(config, registry);
      if (!active.agentId) {
        if (active.configuredDefaultUnavailable) {
          const candidates = active.installedAgents.length
            ? active.installedAgents.join(', ')
            : '(none)';
          const message =
            `Configured default agent "${active.configuredDefaultUnavailable}" is unavailable: ${active.reason} ` +
            `Installed candidate agents: ${candidates}. 请通知用户决定，不得静默切换引擎。`;
          return {
            text: jsonText({
              isError: true,
              error: 'configured_default_unavailable',
              configuredDefaultUnavailable: active.configuredDefaultUnavailable,
              reason: active.reason,
              installedAgents: active.installedAgents,
              message,
            }),
            isError: true,
          };
        }
        throw new Error(
          'No CLI agent is available. Run get_config to inspect installed agents, or configure one with set_config / register_custom_agent.'
        );
      }
      agentId = active.agentId;
      adapter = active.adapter;
      selectionSource = active.source;
    }

    const agentCfg = normalizeAgentSettings(config.agents[adapter.id]);
    const mode = normalizeMode(args.mode, {
      fallback: agentCfg.defaultMode || adapter.defaultMode || 'edit',
      field: 'mode',
    });
    const model = pickNonEmpty(optString(args, 'model'), agentCfg.defaultModel, adapter.defaultModel);
    const effort = normalizeEffort(args.effort, { fallback: agentCfg.effort, field: 'effort' });
    const worktree = resolveWorktree(args.worktree, adapter);
    const extraArgs = [...agentCfg.extraArgs, ...normalizeExtraArgs(args.extraArgs)];
    const timeoutSeconds =
      args.timeoutSeconds !== undefined
        ? normalizeTimeoutSeconds(args.timeoutSeconds)
        : config.timeoutSeconds;
    const waitSeconds = normalizeWaitSeconds(args.waitSeconds, {
      fallback: DEFAULT_WAIT_SECONDS,
    });
    const maxResultChars = normalizePositiveNumber(args.maxResultChars, {
      fallback: DEFAULT_MAX_RESULT_CHARS,
      field: 'maxResultChars',
    });
    const appendSystemPrompt = optString(args, 'appendSystemPrompt') || '';

    const taskId = await taskManager.startTask({
      adapter,
      workDir,
      prompt,
      promptFile,
      mode,
      model,
      effort,
      worktree,
      extraArgs,
      timeoutSeconds,
      maxResultChars,
      appendSystemPrompt,
      sessionId: '',
      isResume: false,
      previousSession: null,
      agentSelection: selectionSource,
    });
    const waited = await taskManager.waitForTask(taskId, {
      waitSeconds,
      maxResultChars,
      signal: context?.signal,
      onProgress: context?.sendProgress,
    });
    return formatWaitResult(waited);
  }

  async function handleResumeTask(args, context) {
    const requested = (optString(args, 'sessionId') || '').trim();
    if (!requested) throw new Error('"sessionId" is required and must be a non-empty string.');
    const previous = findSession(ctx.dataDir, requested);
    if (!previous) {
      throw new Error(
        `Session "${requested}" was not found in ${sessionsFilePath(ctx.dataDir)}. Only sessions created by dispatch_task in this data directory can be resumed.`
      );
    }
    const previousTurns = Number.isFinite(previous.turns) ? previous.turns : 1;
    const activeForSession = taskManager.hasActiveTaskForSession(requested);
    if (activeForSession || previousTurns >= MAX_SESSION_TURNS) {
      const message = activeForSession
        ? `Session "${requested}" already has an active running task; wait for it to finish before resuming again.`
        : `Session "${requested}" has already used ${Math.max(0, previousTurns - 1)} rework rounds (turns=${previousTurns}, max rework rounds ${MAX_REWORK_ROUNDS}). Rework limit exceeded; stop and notify the user instead of retrying.`;
      return structuredToolError({
        error: 'rework_limit_exceeded',
        sessionId: requested,
        turns: previousTurns,
        maxReworkRounds: MAX_REWORK_ROUNDS,
        message,
      });
    }
    const requestedWorkDir = typeof args.workDir === 'string' ? args.workDir.trim() : '';
    if (
      requestedWorkDir &&
      normalizePathForCompare(args.workDir) !== normalizePathForCompare(previous.workDir)
    ) {
      return structuredToolError({
        error: 'resume_workdir_mismatch',
        sessionId: requested,
        expectedWorkDir: previous.workDir,
        requestedWorkDir: args.workDir,
        message: `Resume workDir mismatch: session "${requested}" is locked to "${previous.workDir}", but "${args.workDir}" was requested. Resume the original workspace or notify the user.`,
      });
    }
    const explicitAgent = (optString(args, 'agent') || '').trim();
    if (explicitAgent && explicitAgent !== previous.agent) {
      throw new Error(
        `Session "${requested}" belongs to agent "${previous.agent}", but agent "${explicitAgent}" was requested. Native sessions can only be resumed with the same agent.`
      );
    }
    const workDir =
      args.workDir !== undefined && args.workDir !== null && args.workDir !== ''
        ? requiredDir(args.workDir, 'workDir')
        : requiredDir(previous.workDir, 'session.workDir');
    const { text: prompt, promptFile } = loadPrompt(args, workDir);
    const read = readConfig(ctx.dataDir);
    const config = read.config;
    const registry = createAdapterRegistry(config);
    const agentId = previous.agent;
    const adapter = registry.get(agentId);
    if (!adapter) {
      throw new Error(
        `The agent "${agentId}" recorded for session "${requested}" is no longer registered.`
      );
    }
    if (!adapter.supportsSessionResume || previous.nativeSession === false) {
      throw new Error(
        `Agent "${agentId}" (${adapter.name}) does not support native session resume. Start a new task with dispatch_task and include the necessary context instead.`
      );
    }
    if (!findExecutable(adapter.command)) {
      throw new Error(
        `Agent "${adapter.id}" (${adapter.name}) is not installed: command "${adapter.command}" was not found in PATH.`
      );
    }

    const agentCfg = normalizeAgentSettings(config.agents[adapter.id]);
    const mode = normalizeMode(args.mode, {
      fallback: previous.mode || agentCfg.defaultMode || adapter.defaultMode || 'edit',
      field: 'mode',
    });
    if (args.mode !== undefined && args.mode !== null && args.mode !== '') {
      const currentRank = MODE_RANKS[previous.mode];
      const requestedRank = MODE_RANKS[mode];
      if (
        Number.isInteger(currentRank) &&
        Number.isInteger(requestedRank) &&
        requestedRank > currentRank
      ) {
        return structuredToolError({
          error: 'resume_mode_escalation_blocked',
          sessionId: requested,
          currentMode: previous.mode,
          requestedMode: args.mode,
          message: `Resume cannot escalate permission mode from "${previous.mode}" to "${args.mode}". Resume with the same or a lower mode, or ask the user to explicitly authorize a new dispatch_task session.`,
        });
      }
    }
    const model = pickNonEmpty(optString(args, 'model'), previous.model, agentCfg.defaultModel, adapter.defaultModel);
    const effort = normalizeEffort(args.effort, { fallback: agentCfg.effort, field: 'effort' });
    const extraArgs = [...agentCfg.extraArgs, ...normalizeExtraArgs(args.extraArgs)];
    const timeoutSeconds =
      args.timeoutSeconds !== undefined
        ? normalizeTimeoutSeconds(args.timeoutSeconds)
        : config.timeoutSeconds;
    const waitSeconds = normalizeWaitSeconds(args.waitSeconds, {
      fallback: DEFAULT_WAIT_SECONDS,
    });
    const maxResultChars = normalizePositiveNumber(args.maxResultChars, {
      fallback: DEFAULT_MAX_RESULT_CHARS,
      field: 'maxResultChars',
    });
    if (args.worktree) {
      throw new Error('"worktree" is not supported by resume_task; resume uses the original workspace.');
    }

    const taskId = await taskManager.startTask({
      adapter,
      workDir,
      prompt,
      promptFile,
      mode,
      model,
      effort,
      worktree: '',
      extraArgs,
      timeoutSeconds,
      maxResultChars,
      appendSystemPrompt: '',
      sessionId: requested,
      isResume: true,
      previousSession: previous,
      agentSelection: 'session',
    });
    const waited = await taskManager.waitForTask(taskId, {
      waitSeconds,
      maxResultChars,
      signal: context?.signal,
      onProgress: context?.sendProgress,
    });
    return formatWaitResult(waited);
  }

  async function handleWaitTask(args, context) {
    const taskId = (optString(args, 'taskId') || '').trim();
    if (!taskId) throw new Error('"taskId" is required and must be a non-empty string.');
    const waitSeconds = normalizeWaitSeconds(args.waitSeconds, {
      fallback: DEFAULT_WAIT_SECONDS,
    });
    const maxResultChars =
      args.maxResultChars !== undefined && args.maxResultChars !== null && args.maxResultChars !== ''
        ? normalizePositiveNumber(args.maxResultChars, { field: 'maxResultChars' })
        : undefined;
    const waited = await taskManager.waitForTask(taskId, {
      waitSeconds,
      maxResultChars,
      signal: context?.signal,
      onProgress: context?.sendProgress,
    });
    return formatWaitResult(waited);
  }

  async function handleCancelTask(args) {
    const taskId = (optString(args, 'taskId') || '').trim();
    if (!taskId) throw new Error('"taskId" is required and must be a non-empty string.');
    const cancelled = await taskManager.cancelTask(taskId);
    return { text: formatSummaryText(cancelled.summary, cancelled.label), isError: false };
  }

  function formatTaskListText(tasks, payload) {
    const lines = [`=== AGY_PILOT_TASKS (count=${tasks.length}) ===`];
    if (!tasks.length) lines.push('(no matching tasks)');
    for (const t of tasks) {
      const head = [`- [${t.status || 'unknown'}] ${t.taskId}`];
      head.push(`${t.agent || 'unknown'}${t.agentName ? ` (${t.agentName})` : ''}`);
      head.push(`mode=${t.mode || 'unknown'}`);
      head.push(`model=${t.model || '(agent default)'}`);
      if (t.resumed) head.push('resumed=true');
      if (t.briefTitle) head.push(`title="${t.briefTitle}"`);
      lines.push(head.join(' · '));
      const detail = [];
      if (t.workDir) detail.push(`workDir=${t.workDir}`);
      if (t.sessionId) detail.push(`sessionId=${t.sessionId}`);
      if (Number.isFinite(t.durationMs)) detail.push(`durationMs=${t.durationMs}`);
      if (Number.isFinite(t.elapsedMs)) detail.push(`elapsedMs=${t.elapsedMs}`);
      if (Number.isFinite(t.turns)) detail.push(`turns=${t.turns}`);
      if (Number.isFinite(t.exitCode)) detail.push(`exitCode=${t.exitCode}`);
      if (typeof t.timedOut === 'boolean') detail.push(`timedOut=${t.timedOut}`);
      if (typeof t.isError === 'boolean') detail.push(`isError=${t.isError}`);
      if (Number.isFinite(t.pid)) detail.push(`pid=${t.pid}`);
      if (Number.isFinite(t.stdoutBytes)) detail.push(`stdoutBytes=${t.stdoutBytes}`);
      if (Number.isFinite(t.stderrBytes)) detail.push(`stderrBytes=${t.stderrBytes}`);
      if (t.lastOutputAt) detail.push(`lastOutputAt=${t.lastOutputAt}`);
      const running = t.status === 'running';
      if (t.outputMode) detail.push(`outputMode=${t.outputMode}`);
      if (running || t.currentAction) detail.push(`currentAction=${t.currentAction || ''}`);
      if (Array.isArray(t.recentActions) && (running || t.recentActions.length)) {
        const actions = t.recentActions
          .map((a) => (typeof a === 'string' ? a : a && typeof a.action === 'string' ? a.action : ''))
          .filter(Boolean);
        detail.push(`recentActions=${actions.length ? actions.join(' > ') : '(none)'}`);
      }
      if (Number.isFinite(t.stepCount) && (running || t.stepCount > 0)) {
        detail.push(`stepCount=${Math.floor(t.stepCount)}`);
      }
      if (t.liveness && typeof t.liveness === 'object') {
        detail.push(`liveness=${formatLivenessText(t.liveness)}`);
      } else if (running) {
        detail.push('liveness=(pending)');
      }
      if (typeof t.stalled === 'boolean') detail.push(`stalled=${t.stalled}`);
      if (Number.isFinite(t.stalledSeconds) && (running || t.stalledSeconds > 0)) {
        detail.push(`stalledSeconds=${Math.floor(t.stalledSeconds)}`);
      }
      if (t.costUsd !== undefined) detail.push(`costUsd=${t.costUsd}`);
      if (t.logFile) detail.push(`logFile=${t.logFile}`);
      if (t.liveLogFile) detail.push(`liveLogFile=${t.liveLogFile}`);
      if (t.updatedAt) detail.push(`updatedAt=${t.updatedAt}`);
      if (detail.length) lines.push(`  ${detail.join(' · ')}`);
      if (t.lastOutputSnippet) {
        lines.push(`  lastOutputSnippet: ${String(t.lastOutputSnippet).replace(/\s+/g, ' ').slice(0, 200)}`);
      }
      if (t.error) {
        lines.push(`  error: ${String(t.error).replace(/\s+/g, ' ').slice(0, 240)}`);
      }
      if (t.outputSnippet) {
        lines.push(`  outputSnippet: ${String(t.outputSnippet).replace(/\s+/g, ' ').slice(0, 400)}`);
      }
    }
    lines.push('--- STRUCTURED JSON ---');
    lines.push(JSON.stringify(payload, null, 2));
    return lines.join('\n');
  }

  function formatSessionListText(sessions, payload) {
    const lines = [`=== AGY_PILOT_SESSIONS (count=${sessions.length}) ===`];
    if (!sessions.length) lines.push('(no matching sessions)');
    for (const s of sessions) {
      lines.push(
        `- ${s.sessionId} · ${s.agent || 'unknown'} · mode=${s.mode || 'unknown'} · model=${
          s.model || '(agent default)'
        }${s.nativeSession ? ' · native=true' : ' · native=false'}${s.resumed ? ' · resumed=true' : ''}`
      );
      const detail = [`turns=${s.turns ?? 1}`];
      if (s.workDir) detail.push(`workDir=${s.workDir}`);
      if (s.logFile) detail.push(`logFile=${s.logFile}`);
      detail.push(`createdAt=${s.createdAt || ''}`);
      detail.push(`updatedAt=${s.updatedAt || ''}`);
      lines.push(`  ${detail.join(' · ')}`);
    }
    lines.push('--- STRUCTURED JSON ---');
    lines.push(JSON.stringify(payload, null, 2));
    return lines.join('\n');
  }

  function resolveOutputSnippet(taskId, task) {
    let detail = null;
    try {
      detail = taskManager.getTaskDetail(taskId);
    } catch {
      detail = null;
    }
    const candidates = [
      detail && typeof detail.liveOutput === 'string' ? detail.liveOutput : '',
      detail && typeof detail.lastOutputSnippet === 'string' ? detail.lastOutputSnippet : '',
      task && typeof task.lastOutputSnippet === 'string' ? task.lastOutputSnippet : '',
      detail && typeof detail.result === 'string' ? detail.result : '',
      detail && typeof detail.error === 'string' ? detail.error : '',
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        const text = candidate.replace(/\s+$/, '');
        return text.length > OUTPUT_SNIPPET_MAX_CHARS
          ? text.slice(text.length - OUTPUT_SNIPPET_MAX_CHARS)
          : text;
      }
    }
    return '';
  }

  async function handleListTasks(args) {
    const limit = normalizePositiveNumber(args.limit, { fallback: 20, field: 'limit', max: 100 });
    if (args.includeOutput !== undefined && typeof args.includeOutput !== 'boolean') {
      throw new Error('"includeOutput" must be a boolean.');
    }
    const includeOutput = args.includeOutput === true;
    let status;
    if (args.status !== undefined && args.status !== null && args.status !== '') {
      if (typeof args.status !== 'string') throw new Error('"status" must be a string.');
      status = args.status.trim().toLowerCase();
      if (!TASK_STATUSES.includes(status)) {
        throw new Error(
          `Invalid status "${args.status}". Must be one of: ${TASK_STATUSES.join(', ')}.`
        );
      }
    }
    const agent = optString(args, 'agent');
    const workDir = optString(args, 'workDir');
    const tasks = taskManager.listTasks({
      limit: Math.floor(limit),
      status,
      agent: agent && agent.trim() ? agent.trim() : undefined,
      workDir: workDir && workDir.trim() ? workDir.trim() : undefined,
    });
    const outputTasks = includeOutput
      ? tasks.map((t) => ({ ...t, outputSnippet: resolveOutputSnippet(t.taskId, t) }))
      : tasks;
    const payload = { count: outputTasks.length, tasks: outputTasks };
    return { text: formatTaskListText(outputTasks, payload), isError: false };
  }

  async function handleListSessions(args) {
    const limit = normalizePositiveNumber(args.limit, { fallback: 20, field: 'limit', max: 200 });
    const agent = optString(args, 'agent');
    const workDir = optString(args, 'workDir');
    const agentFilter = agent && agent.trim() ? agent.trim() : '';
    const workDirFilter =
      workDir && workDir.trim() ? normalizePathForCompare(workDir) : '';
    let sessions = listSessions(ctx.dataDir);
    if (agentFilter) sessions = sessions.filter((s) => s.agent === agentFilter);
    if (workDirFilter) {
      sessions = sessions.filter((s) => normalizePathForCompare(s.workDir) === workDirFilter);
    }
    sessions = [...sessions].sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
    sessions = sessions.slice(0, Math.floor(limit));
    const payload = { count: sessions.length, sessions };
    return { text: formatSessionListText(sessions, payload), isError: false };
  }

  const handlers = {
    get_config: handleGetConfig,
    set_config: handleSetConfig,
    register_custom_agent: handleRegisterCustomAgent,
    remove_custom_agent: handleRemoveCustomAgent,
    dispatch_task: handleDispatchTask,
    resume_task: handleResumeTask,
    wait_task: handleWaitTask,
    cancel_task: handleCancelTask,
    list_tasks: handleListTasks,
    list_sessions: handleListSessions,
  };

  return {
    definitions: TOOL_DEFINITIONS,
    taskManager,
    shutdown: () => taskManager.shutdown(),
    activeTaskCount: () => taskManager.activeCount(),
    getSystemSnapshot,
    getTaskDetail: (taskId) => taskManager.getTaskDetail(taskId),
    hasActiveTaskForSession: (sessionId) => taskManager.hasActiveTaskForSession(sessionId),
    async callTool(toolName, rawArgs = {}, context = {}) {
      const handler = handlers[toolName];
      if (!handler) {
        return { content: [{ type: 'text', text: `Unknown tool: ${toolName}` }], isError: true };
      }
      if (GUARDED_TOOL_NAMES.has(toolName) && process.env.AGY_PILOT_WORKER === '1') {
        const blocked = structuredToolError({
          error: 'recursive_delegation_blocked',
          tool: toolName,
          message: `Recursive delegation blocked: AGY_PILOT_WORKER=1 marks this process as a delegated worker, so "${toolName}" cannot be called. Complete the assigned task directly instead of dispatching or managing other agents.`,
        });
        return { content: [{ type: 'text', text: blocked.text }], isError: true };
      }
      if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        return {
          content: [{ type: 'text', text: 'Error: tool arguments must be a JSON object.' }],
          isError: true,
        };
      }
      try {
        const out = await handler(rawArgs || {}, context);
        return { content: [{ type: 'text', text: out.text }], isError: Boolean(out.isError) };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Error: ${err && err.message ? err.message : String(err)}` }],
          isError: true,
        };
      }
    },
  };
}
