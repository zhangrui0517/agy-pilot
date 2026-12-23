import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  resolveDataDir,
  readConfigs,
  mergeConfigs,
  normalizeAgentSettings,
  setConfig as storeSetConfig,
  registerCustomAgent as storeRegisterCustomAgent,
  removeCustomAgent as storeRemoveCustomAgent,
  VALID_MODES,
  VALID_EFFORTS,
  DEFAULT_TIMEOUT_SECONDS,
  DEFAULT_MAX_RESULT_CHARS,
} from './config-store.mjs';
import { recordSession, findSession, sessionsFilePath } from './session-store.mjs';
import { findExecutable, runProcess, writeLog, truncateText } from './exec-utils.mjs';
import { createAdapterRegistry, resolveActiveAgent, detectAllAgents } from './adapters/registry.mjs';

const AGENT_SETTING_KEYS = ['defaultModel', 'defaultMode', 'effort', 'extraArgs', 'enabled'];

const workDirProp = {
  type: 'string',
  description:
    'Absolute path to the project working directory. Required for dispatch_task; optional for config tools (enables project-level overrides in <workDir>/.agents/agy-pilot.json).',
};
const scopeProp = {
  type: 'string',
  enum: ['global', 'project'],
  description:
    'Where to persist settings: "global" (default, PLUGIN_DATA/config.json) or "project" (requires workDir, stored in <workDir>/.agents/agy-pilot.json).',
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
const templateProp = (description) => ({
  anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
  description,
});

export const TOOL_DEFINITIONS = [
  {
    name: 'detect_agents',
    description:
      'Detect installed CLI agents (built-in: claude, codex, opencode, gemini, qwen, aider; plus registered custom agents). Returns install status, executable path, version, capabilities, per-agent default model/mode and optionally available models.',
    inputSchema: {
      type: 'object',
      properties: {
        includeModels: {
          type: 'boolean',
          description: 'Also probe available models for each installed agent (slower).',
        },
        workDir: {
          type: 'string',
          description:
            'Optional project directory; when given, project-level config overrides are included.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_config',
    description:
      'Read the global and project configuration, the merged effective settings (default agent, per-agent default model/mode, active agent resolved by installation + priority) and custom agent definitions.',
    inputSchema: {
      type: 'object',
      properties: {
        workDir: {
          type: 'string',
          description:
            'Optional project directory whose .agents/agy-pilot.json is merged over the global config.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'set_config',
    description:
      'Validate and persist AGY Pilot settings. Can set the default agent (and its defaultModel/defaultMode in the same call), default agent for recon, timeout, and per-agent defaults (defaultModel, defaultMode, effort, extraArgs, enabled). When "agent" is omitted, agent-level fields target the new defaultAgent if defaultAgent is passed, otherwise the currently configured or auto-detected agent. Scope "project" writes <workDir>/.agents/agy-pilot.json.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: scopeProp,
        workDir: workDirProp,
        defaultAgent: {
          type: 'string',
          description: 'Agent id used by dispatch_task when no explicit agent is given (e.g. "claude", "codex", or a custom id). Empty string clears it (falls back to auto-detect).',
        },
        agent: {
          type: 'string',
          description: 'Target agent id for the per-agent fields below (defaults to the effective defaultAgent).',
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
        enabled: {
          type: 'boolean',
          description: 'Whether the target agent participates in auto-detection.',
        },
        timeoutSeconds: {
          type: 'number',
          description: `Default execution timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS}).`,
        },
        reconAgent: {
          type: 'string',
          description: 'Recommended agent id for read-only recon tasks (used by the skill workflow). Empty string clears it.',
        },
        reconModel: {
          type: 'string',
          description: 'Recommended model for read-only recon tasks. Empty string clears it.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'register_custom_agent',
    description:
      'Register or update a custom CLI agent definition. Placeholders available in argsTemplate/resumeArgsTemplate: {{prompt}}, {{promptFile}}, {{model}}, {{sessionId}}, {{workDir}}, {{mode}}. Providing resumeArgsTemplate enables native session resume.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: scopeProp,
        workDir: workDirProp,
        id: {
          type: 'string',
          description: 'Unique agent id (letters, digits, "_" or "-", starting with a letter; must not collide with built-in ids).',
        },
        name: { type: 'string', description: 'Human-readable agent name.' },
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
          description: 'How the prompt is delivered: stdin (default), arg (as {{prompt}}/positional), or file (temp prompt file via {{promptFile}}/positional).',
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
      required: ['id', 'name', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'remove_custom_agent',
    description:
      'Remove a registered custom agent from the chosen scope. If defaultAgent points to it, the default is cleared so auto-detection takes over.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: scopeProp,
        workDir: workDirProp,
        id: { type: 'string', description: 'Custom agent id to remove.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_task',
    description:
      'Dispatch a task to a CLI coding agent. Routes to args.agent, otherwise the configured defaultAgent, otherwise the first installed enabled agent. Resolves model/mode/effort from call args over project config over global config. Saves a full log and session record, returns a readable summary plus structured JSON.',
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
          description: 'Explicit agent id to use (defaults to configured defaultAgent or auto-detection).',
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
          description: 'Timeout in seconds for this run.',
        },
        maxResultChars: {
          type: 'number',
          description: 'Maximum characters of the agent result included in the response (full output stays in the log file).',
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
    description:
      'Resume an existing agent session (rework round) by sessionId. Looks up the original agent, workDir, mode and model from the session store and passes the incremental prompt. Fails with a clear error if the agent does not support native session resume.',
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
        timeoutSeconds: { type: 'number', description: 'Timeout in seconds for this run.' },
        maxResultChars: {
          type: 'number',
          description: 'Maximum characters of the agent result included in the response.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
];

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

function optionalDir(value, field = 'workDir') {
  if (value === undefined || value === null || value === '') return '';
  return requiredDir(value, field);
}

function parseScope(value) {
  if (value === undefined || value === null || value === '') return 'global';
  if (value === 'global' || value === 'project') return value;
  throw new Error('"scope" must be either "global" or "project".');
}

function pickNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function resolveMode(value, fallback) {
  const v = value === undefined || value === null || value === '' ? fallback : String(value).trim();
  if (!VALID_MODES.includes(v)) {
    throw new Error(`Invalid mode "${v}". Must be one of: ${VALID_MODES.join(', ')}.`);
  }
  return v;
}

function resolveEffort(value, fallback) {
  const v = value === undefined || value === null || value === '' ? fallback || '' : String(value).trim();
  if (v && !VALID_EFFORTS.includes(v)) {
    throw new Error(`Invalid effort "${v}". Must be one of: ${VALID_EFFORTS.join(', ')}.`);
  }
  return v;
}

function resolvePositiveNumber(value, fallback, field) {
  const v = value === undefined || value === null || value === '' ? fallback : value;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
    throw new Error(`"${field}" must be a positive number.`);
  }
  return n;
}

function validateExtraArgs(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((a) => typeof a !== 'string')) {
    throw new Error('"extraArgs" must be an array of strings.');
  }
  return [...value];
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
    const resolved = path.isAbsolute(promptFile) ? promptFile : path.resolve(workDir, promptFile);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`promptFile not found: ${resolved}`);
    }
    if (!stat.isFile()) throw new Error(`promptFile is not a file: ${resolved}`);
    const text = fs.readFileSync(resolved, 'utf8');
    if (!text.trim()) throw new Error(`promptFile is empty: ${resolved}`);
    return text;
  }
  if (!prompt.trim()) throw new Error('Prompt is empty.');
  return prompt;
}

function buildConfigPayload(configs) {
  const merged = mergeConfigs(configs.global, configs.project);
  const registry = createAdapterRegistry(merged);
  const active = resolveActiveAgent(merged, registry);
  const agentSettings = {};
  const defaultModels = {};
  for (const adapter of registry.all) {
    const s = normalizeAgentSettings(merged.agents[adapter.id]);
    const defaultModel = s.defaultModel || adapter.defaultModel || '';
    agentSettings[adapter.id] = {
      defaultModel,
      defaultMode: s.defaultMode || adapter.defaultMode || 'edit',
      effort: s.effort,
      extraArgs: s.extraArgs,
      enabled: s.enabled,
    };
    defaultModels[adapter.id] = defaultModel;
  }
  const effective = {
    defaultAgent: merged.defaultAgent || '',
    activeAgent: active.agentId || '',
    activeAgentSource: active.source,
    configuredDefaultUnavailable: active.configuredUnavailable || '',
    reconAgent: merged.reconAgent || '',
    reconModel: merged.reconModel || '',
    timeoutSeconds: merged.timeoutSeconds,
    maxResultChars: merged.maxResultChars,
    availableAgents: registry.all.map((a) => a.id),
    defaultModels,
    agentSettings,
    customAgents: merged.customAgents || {},
  };
  return {
    dataDir: configs.dataDir,
    workDir: configs.workDir || '',
    globalConfigPath: configs.globalPath,
    projectConfigPath: configs.projectPath,
    globalConfig: configs.global,
    globalConfigExists: configs.globalExists,
    globalConfigError: configs.globalError || '',
    projectConfig: configs.project,
    projectConfigExists: configs.projectExists,
    projectConfigError: configs.projectError || '',
    effective,
  };
}

function formatSummaryText(summary, label) {
  const lines = [
    `=== ${label} ===`,
    `ok: ${summary.ok}`,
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
  if (summary.error) lines.push(`error: ${summary.error}`);
  lines.push('--- RESULT ---');
  lines.push(summary.result || '(empty)');
  lines.push('--- STRUCTURED JSON ---');
  lines.push(JSON.stringify(summary, null, 2));
  return lines.join('\n');
}

async function executeAdapterTask({
  dataDir,
  adapter,
  workDir,
  prompt,
  mode,
  model,
  effort,
  worktree,
  extraArgs,
  timeoutSeconds,
  maxResultChars,
  appendSystemPrompt,
  sessionId,
  isResume,
  previousSession,
}) {
  const ctx = {
    prompt,
    workDir,
    mode,
    model: model || '',
    effort: effort || '',
    worktree: worktree || '',
    sessionId: sessionId || '',
    isResume: Boolean(isResume),
    appendSystemPrompt: appendSystemPrompt || '',
    extraArgs,
    dataDir,
  };

  const built = await adapter.buildCommand(ctx);
  let run;
  let parsed;
  try {
    run = await runProcess({
      command: built.command,
      args: built.args || [],
      cwd: built.cwd || workDir,
      env: built.env || {},
      stdin: typeof built.stdin === 'string' ? built.stdin : undefined,
      timeoutSeconds,
    });
    parsed = adapter.parseOutput({
      stdout: run.stdout,
      stderr: run.stderr,
      exitCode: run.exitCode,
      ctx,
      command: built,
      timedOut: run.timedOut,
      spawnError: run.spawnError,
    });
    if (run.timedOut) {
      parsed.isError = true;
      parsed.error = `Execution timed out after ${timeoutSeconds}s and the process tree was terminated.`;
    } else if (run.spawnError) {
      parsed.isError = true;
      parsed.error = `Failed to start "${built.command}": ${run.spawnError.message}`;
    }
  } finally {
    if (built && typeof built.cleanup === 'function') {
      try {
        await built.cleanup();
      } catch {
        // best-effort cleanup
      }
    }
  }

  const isError =
    Boolean(parsed.isError) || run.exitCode !== 0 || Boolean(run.timedOut) || Boolean(run.spawnError);
  let error = parsed.error || '';
  if (isError && !error) {
    if (run.spawnError) error = `Failed to start "${built.command}": ${run.spawnError.message}`;
    else if (run.timedOut) error = `Execution timed out after ${timeoutSeconds}s.`;
    else error = (run.stderr || '').trim().slice(0, 500) || `Agent exited with code ${run.exitCode}`;
  }

  const supportsResume = adapter.supportsSessionResume !== false;
  const parsedSid = parsed.sessionId && String(parsed.sessionId).trim() ? String(parsed.sessionId).trim() : '';
  const nativeSession = supportsResume && Boolean(parsedSid);
  const nativeId = nativeSession ? parsedSid : '';
  const previousKey = previousSession?.sessionId || '';
  const storedId = isResume
    ? previousKey || nativeId || `local-${crypto.randomBytes(6).toString('hex')}`
    : nativeId || `local-${crypto.randomBytes(6).toString('hex')}`;
  const turns = isResume ? (previousSession?.turns || 0) + 1 : 1;

  let logFile = '';
  try {
    logFile = writeLog(dataDir, adapter.id, {
      timestamp: new Date().toISOString(),
      agent: adapter.id,
      agentName: adapter.name,
      model: model || '',
      mode,
      workDir,
      resumed: Boolean(isResume),
      requestedSessionId: sessionId || '',
      sessionId: storedId,
      nativeSession,
      command: built.command,
      args: built.args || [],
      exitCode: run.exitCode,
      timedOut: Boolean(run.timedOut),
      durationMs: run.durationMs,
      isError,
      error,
      stdout: run.stdout,
      stderr: run.stderr,
    });
  } catch {
    logFile = '';
  }

  const fullText = typeof parsed.text === 'string' ? parsed.text : '';
  const max = Number.isFinite(maxResultChars) && maxResultChars > 0
    ? Math.floor(maxResultChars)
    : DEFAULT_MAX_RESULT_CHARS;
  const cut = truncateText(fullText, max);
  let resultText = cut.text;
  if (cut.truncated) {
    resultText += `\n\n...[TRUNCATED at ${max} chars; original ${fullText.length} chars${
      logFile ? `; full output saved to: ${logFile}` : ''
    }]`;
  }

  const summary = {
    ok: !isError,
    agent: adapter.id,
    agentName: adapter.name,
    model: model || '',
    mode,
    workDir,
    sessionId: storedId,
    nativeSession,
    resumed: Boolean(isResume),
    turns,
    exitCode: run.exitCode,
    timedOut: Boolean(run.timedOut),
    isError,
    error,
    durationMs: run.durationMs,
    logFile,
    result: resultText,
    resultChars: fullText.length,
    resultTruncated: cut.truncated,
  };
  if (parsed.usage !== undefined) summary.usage = parsed.usage;
  if (parsed.costUsd !== undefined) summary.costUsd = parsed.costUsd;
  if (parsed.subtype) summary.subtype = parsed.subtype;

  try {
    recordSession(dataDir, {
      sessionId: storedId,
      nativeSession,
      agent: adapter.id,
      model: model || '',
      workDir,
      mode,
      turns,
      logFile,
    });
  } catch {
    // session persistence failure must not discard the task result
  }
  return summary;
}

export function createToolExecutor({ dataDir, version = '0.1.0', name = 'agy-pilot' } = {}) {
  const resolvedDataDir = resolveDataDir(dataDir);
  const ctx = { dataDir: resolvedDataDir, version, name };

  async function handleDetectAgents(args) {
    if (args.includeModels !== undefined && typeof args.includeModels !== 'boolean') {
      throw new Error('"includeModels" must be a boolean.');
    }
    const workDir = optionalDir(args.workDir, 'workDir');
    const configs = readConfigs(ctx.dataDir, workDir);
    const merged = mergeConfigs(configs.global, configs.project);
    const { agents, active } = await detectAllAgents({
      mergedConfig: merged,
      includeModels: args.includeModels === true,
    });
    const payload = {
      dataDir: ctx.dataDir,
      workDir,
      defaultAgent: merged.defaultAgent || '',
      activeAgent: active.agentId || '',
      activeAgentSource: active.source,
      configuredDefaultUnavailable: active.configuredUnavailable || '',
      agents,
    };
    return { text: jsonText(payload), isError: false };
  }

  async function handleGetConfig(args) {
    const workDir = optionalDir(args.workDir, 'workDir');
    const configs = readConfigs(ctx.dataDir, workDir);
    return { text: jsonText(buildConfigPayload(configs)), isError: false };
  }

  async function handleSetConfig(args) {
    const scope = parseScope(args.scope);
    const workDir = scope === 'project' ? requiredDir(args.workDir, 'workDir') : optionalDir(args.workDir, 'workDir');
    const params = {
      scope,
      workDir,
      defaultAgent: args.defaultAgent,
      agent: args.agent,
      defaultModel: args.defaultModel,
      defaultMode: args.defaultMode,
      effort: args.effort,
      extraArgs: args.extraArgs,
      enabled: args.enabled,
      timeoutSeconds: args.timeoutSeconds,
      reconAgent: args.reconAgent,
      reconModel: args.reconModel,
    };
    if (!params.agent && AGENT_SETTING_KEYS.some((k) => params[k] !== undefined)) {
      let targetId =
        typeof params.defaultAgent === 'string' ? params.defaultAgent.trim() : '';
      if (!targetId) {
        const configs = readConfigs(ctx.dataDir, workDir);
        const merged = mergeConfigs(configs.global, configs.project);
        targetId = merged.defaultAgent || '';
        if (!targetId) {
          const registry = createAdapterRegistry(merged);
          targetId = resolveActiveAgent(merged, registry).agentId;
        }
      }
      if (targetId) params.agent = targetId;
    }
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
    const result = storeSetConfig(ctx.dataDir, clean);
    const configs = readConfigs(ctx.dataDir, result.workDir || workDir);
    return {
      text: jsonText({
        saved: true,
        scope: result.scope,
        filePath: result.filePath,
        config: buildConfigPayload(configs),
      }),
      isError: false,
    };
  }

  async function handleRegisterCustomAgent(args) {
    const scope = parseScope(args.scope);
    const workDir = scope === 'project' ? requiredDir(args.workDir, 'workDir') : optionalDir(args.workDir, 'workDir');
    const params = {
      scope,
      workDir,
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
    const configs = readConfigs(ctx.dataDir, result.workDir || workDir);
    return {
      text: jsonText({
        registered: true,
        scope: result.scope,
        filePath: result.filePath,
        agent: result.agent,
        config: buildConfigPayload(configs),
      }),
      isError: false,
    };
  }

  async function handleRemoveCustomAgent(args) {
    const scope = parseScope(args.scope);
    const workDir = scope === 'project' ? requiredDir(args.workDir, 'workDir') : optionalDir(args.workDir, 'workDir');
    const result = storeRemoveCustomAgent(ctx.dataDir, { scope, workDir, id: args.id });
    const configs = readConfigs(ctx.dataDir, result.workDir || workDir);
    return {
      text: jsonText({
        removed: result.removed,
        scope: result.scope,
        filePath: result.filePath,
        config: buildConfigPayload(configs),
      }),
      isError: false,
    };
  }

  async function handleDispatchTask(args) {
    const workDir = requiredDir(args.workDir, 'workDir');
    const prompt = loadPrompt(args, workDir);
    const configs = readConfigs(ctx.dataDir, workDir);
    const merged = mergeConfigs(configs.global, configs.project);
    const registry = createAdapterRegistry(merged);

    const explicitAgent = (optString(args, 'agent') || '').trim();
    let agentId = explicitAgent;
    let selectionSource = 'explicit';
    if (!agentId) {
      const active = resolveActiveAgent(merged, registry);
      agentId = active.agentId;
      selectionSource = active.source;
      if (!agentId) {
        const hint = active.configuredUnavailable
          ? ` Configured default agent "${active.configuredUnavailable}" is not installed.`
          : '';
        throw new Error(
          `No CLI agent is available.${hint} Run detect_agents to inspect installed agents, or configure one with set_config / register_custom_agent.`
        );
      }
    }
    const adapter = registry.get(agentId);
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

    const agentCfg = normalizeAgentSettings(merged.agents[adapter.id]);
    const mode = resolveMode(optString(args, 'mode'), agentCfg.defaultMode || adapter.defaultMode || 'edit');
    const model = pickNonEmpty(optString(args, 'model'), agentCfg.defaultModel, adapter.defaultModel);
    const effort = resolveEffort(optString(args, 'effort'), agentCfg.effort);
    const worktree = resolveWorktree(args.worktree, adapter);
    const extraArgs = [...agentCfg.extraArgs, ...validateExtraArgs(args.extraArgs)];
    const timeoutSeconds = resolvePositiveNumber(
      args.timeoutSeconds,
      merged.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS,
      'timeoutSeconds'
    );
    const maxResultChars = resolvePositiveNumber(
      args.maxResultChars,
      merged.maxResultChars || DEFAULT_MAX_RESULT_CHARS,
      'maxResultChars'
    );
    const appendSystemPrompt = optString(args, 'appendSystemPrompt') || '';

    const summary = await executeAdapterTask({
      dataDir: ctx.dataDir,
      adapter,
      workDir,
      prompt,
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
    });
    summary.agentSelection = selectionSource;
    return { text: formatSummaryText(summary, 'AGY_PILOT_DISPATCH'), isError: !summary.ok };
  }

  async function handleResumeTask(args) {
    const requested = (optString(args, 'sessionId') || '').trim();
    if (!requested) throw new Error('"sessionId" is required and must be a non-empty string.');
    const previous = findSession(ctx.dataDir, requested);
    if (!previous) {
      throw new Error(
        `Session "${requested}" was not found in ${sessionsFilePath(ctx.dataDir)}. Only sessions created by dispatch_task in this data directory can be resumed.`
      );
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
    const prompt = loadPrompt(args, workDir);
    const configs = readConfigs(ctx.dataDir, workDir);
    const merged = mergeConfigs(configs.global, configs.project);
    const registry = createAdapterRegistry(merged);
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

    const agentCfg = normalizeAgentSettings(merged.agents[adapter.id]);
    const mode = resolveMode(
      optString(args, 'mode'),
      previous.mode || agentCfg.defaultMode || adapter.defaultMode || 'edit'
    );
    const model = pickNonEmpty(optString(args, 'model'), previous.model, agentCfg.defaultModel, adapter.defaultModel);
    const effort = resolveEffort(optString(args, 'effort'), agentCfg.effort);
    const extraArgs = [...agentCfg.extraArgs, ...validateExtraArgs(args.extraArgs)];
    const timeoutSeconds = resolvePositiveNumber(
      args.timeoutSeconds,
      merged.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS,
      'timeoutSeconds'
    );
    const maxResultChars = resolvePositiveNumber(
      args.maxResultChars,
      merged.maxResultChars || DEFAULT_MAX_RESULT_CHARS,
      'maxResultChars'
    );
    if (args.worktree) {
      throw new Error('"worktree" is not supported by resume_task; resume uses the original workspace.');
    }

    const summary = await executeAdapterTask({
      dataDir: ctx.dataDir,
      adapter,
      workDir,
      prompt,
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
    });
    summary.agentSelection = 'session';
    return { text: formatSummaryText(summary, 'AGY_PILOT_RESUME'), isError: !summary.ok };
  }

  const handlers = {
    detect_agents: handleDetectAgents,
    get_config: handleGetConfig,
    set_config: handleSetConfig,
    register_custom_agent: handleRegisterCustomAgent,
    remove_custom_agent: handleRemoveCustomAgent,
    dispatch_task: handleDispatchTask,
    resume_task: handleResumeTask,
  };

  return {
    definitions: TOOL_DEFINITIONS,
    async callTool(toolName, rawArgs = {}) {
      const handler = handlers[toolName];
      if (!handler) {
        return { content: [{ type: 'text', text: `Unknown tool: ${toolName}` }], isError: true };
      }
      if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        return {
          content: [{ type: 'text', text: 'Error: tool arguments must be a JSON object.' }],
          isError: true,
        };
      }
      try {
        const out = await handler(rawArgs || {});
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
