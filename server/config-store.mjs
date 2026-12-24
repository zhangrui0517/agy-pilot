import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson, readJsonFile } from './exec-utils.mjs';

export const VALID_MODES = ['readonly', 'edit', 'full'];
export const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const BUILTIN_AGENT_IDS = ['claude', 'codex', 'opencode', 'gemini', 'qwen', 'aider'];
export const CUSTOM_AGENT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export const VALID_INPUT_MODES = ['stdin', 'arg', 'file'];
export const VALID_OUTPUT_FORMATS = ['text', 'json', 'jsonl'];
export const DEFAULT_TIMEOUT_SECONDS = 0;
export const DEFAULT_MAX_RESULT_CHARS = 12000;
export const DEFAULT_WAIT_SECONDS = 120;
export const MAX_WAIT_SECONDS = 150;

export function resolveDataDir(explicit) {
  const flagValue = typeof explicit === 'string' && explicit.trim() ? explicit.trim() : '';
  const envValue =
    typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()
      ? process.env.PLUGIN_DATA.trim()
      : '';
  const fallback = path.join(os.homedir(), '.gemini', 'config', 'agy-pilot-data');
  return path.resolve(flagValue || envValue || fallback);
}

export function globalConfigPath(dataDir) {
  return path.join(resolveDataDir(dataDir), 'config.json');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeMode(value, { fallback = 'edit', field = 'mode', allowEmpty = false } = {}) {
  let v;
  if (value === undefined || value === null || value === '') {
    v = fallback;
  } else {
    if (typeof value !== 'string') throw new Error(`"${field}" must be a string.`);
    v = value.trim();
  }
  if (v === '' && allowEmpty) return '';
  if (!VALID_MODES.includes(v)) {
    throw new Error(`Invalid ${field} "${v}". Must be one of: ${VALID_MODES.join(', ')}.`);
  }
  return v;
}

export function normalizeEffort(value, { fallback = '', field = 'effort' } = {}) {
  let v;
  if (value === undefined || value === null || value === '') {
    v = fallback || '';
  } else {
    if (typeof value !== 'string') throw new Error(`"${field}" must be a string.`);
    v = value.trim();
  }
  if (v && !VALID_EFFORTS.includes(v)) {
    throw new Error(`Invalid ${field} "${v}". Must be one of: ${VALID_EFFORTS.join(', ')}.`);
  }
  return v || '';
}

export function normalizeExtraArgs(value, { fallback = [] } = {}) {
  if (value === undefined || value === null) return [...fallback];
  if (!Array.isArray(value) || value.some((a) => typeof a !== 'string')) {
    throw new Error('"extraArgs" must be an array of strings.');
  }
  return [...value];
}

export function normalizePositiveNumber(value, { fallback, field, max = Infinity } = {}) {
  if (value === undefined || value === null || value === '') {
    if (fallback === undefined) throw new Error(`"${field}" must be a positive number.`);
    return fallback;
  }
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > max) {
    const limit = Number.isFinite(max) ? ` (<= ${max})` : '';
    throw new Error(`"${field}" must be a positive number${limit}.`);
  }
  return n;
}

export function normalizeTimeoutSeconds(value, { fallback = DEFAULT_TIMEOUT_SECONDS } = {}) {
  if (value === undefined) return fallback;
  if (value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(
      '"timeoutSeconds" must be 0 (no timeout limit) or a positive number of seconds.'
    );
  }
  return value;
}

export function normalizeWaitSeconds(value, { fallback = DEFAULT_WAIT_SECONDS } = {}) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > MAX_WAIT_SECONDS) {
    throw new Error(
      `"waitSeconds" must be a number between 0 and ${MAX_WAIT_SECONDS} (capped below Antigravity's 180s MCP call timeout; use wait_task to continue waiting for longer tasks).`
    );
  }
  return n;
}

function expectNonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`"${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function expectTrimmedString(value, field) {
  if (typeof value !== 'string') throw new Error(`"${field}" must be a string.`);
  return value.trim();
}

export function normalizeTemplateValue(value, field) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return [...value];
  throw new Error(`"${field}" must be a string or an array of strings.`);
}

export function normalizeInputMode(value) {
  if (typeof value !== 'string') throw new Error('"inputMode" must be a string.');
  const v = value.trim();
  if (v && !VALID_INPUT_MODES.includes(v)) {
    throw new Error(`Invalid inputMode "${v}". Must be one of: ${VALID_INPUT_MODES.join(', ')}.`);
  }
  return v;
}

export function normalizeOutputFormat(value) {
  if (typeof value !== 'string') throw new Error('"outputFormat" must be a string.');
  const v = value.trim();
  if (!VALID_OUTPUT_FORMATS.includes(v)) {
    throw new Error(`Invalid outputFormat "${v}". Must be one of: ${VALID_OUTPUT_FORMATS.join(', ')}.`);
  }
  return v;
}

export function normalizeEnv(value) {
  if (!isPlainObject(value)) {
    throw new Error('"env" must be an object mapping environment variable names to strings.');
  }
  const env = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') throw new Error(`"env.${k}" must be a string.`);
    env[k] = v;
  }
  return env;
}

function lenientTemplate(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string');
  return '';
}

function lenientEnv(value) {
  const env = {};
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string') env[k] = v;
    }
  }
  return env;
}

function isNonEmptyTemplate(template) {
  if (typeof template === 'string') return template.trim().length > 0;
  if (Array.isArray(template)) return template.some((t) => typeof t === 'string' && t.trim().length > 0);
  return false;
}

export function normalizeCustomDefinition(raw) {
  const def = isPlainObject(raw) ? raw : {};
  const id = typeof def.id === 'string' ? def.id.trim() : '';
  const rawName = typeof def.name === 'string' ? def.name.trim() : '';
  const resumeArgsTemplate = lenientTemplate(def.resumeArgsTemplate);
  return {
    id,
    name: rawName || id,
    command: typeof def.command === 'string' ? def.command.trim() : '',
    argsTemplate: lenientTemplate(def.argsTemplate),
    resumeArgsTemplate,
    inputMode:
      typeof def.inputMode === 'string' && VALID_INPUT_MODES.includes(def.inputMode.trim())
        ? def.inputMode.trim()
        : '',
    modelFlag: typeof def.modelFlag === 'string' ? def.modelFlag.trim() : '',
    outputFormat: VALID_OUTPUT_FORMATS.includes(def.outputFormat) ? def.outputFormat : 'text',
    resultField: typeof def.resultField === 'string' ? def.resultField.trim() : '',
    sessionIdField: typeof def.sessionIdField === 'string' ? def.sessionIdField.trim() : '',
    env: lenientEnv(def.env),
    defaultModel: typeof def.defaultModel === 'string' ? def.defaultModel.trim() : '',
    supportsSessionResume: isNonEmptyTemplate(resumeArgsTemplate),
  };
}

export function normalizeAgentSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    defaultModel: typeof src.defaultModel === 'string' ? src.defaultModel.trim() : '',
    defaultMode:
      typeof src.defaultMode === 'string' && VALID_MODES.includes(src.defaultMode)
        ? src.defaultMode
        : '',
    effort:
      typeof src.effort === 'string' && VALID_EFFORTS.includes(src.effort) ? src.effort : '',
    extraArgs: Array.isArray(src.extraArgs) ? src.extraArgs.filter((a) => typeof a === 'string') : [],
  };
}

/**
 * Normalize a persisted global config. Unknown and deprecated fields (for
 * example legacy recon fields, per-agent enabled flags or maxResultChars) are
 * silently ignored.
 */
export function normalizeConfig(raw) {
  const cfg = isPlainObject(raw) ? raw : {};
  const out = {
    defaultAgent: '',
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    agents: {},
    customAgents: {},
  };
  if (typeof cfg.defaultAgent === 'string' && cfg.defaultAgent.trim()) {
    out.defaultAgent = cfg.defaultAgent.trim();
  }
  if (cfg.timeoutSeconds === 0 || cfg.timeoutSeconds === null) {
    out.timeoutSeconds = 0;
  } else if (
    typeof cfg.timeoutSeconds === 'number' &&
    Number.isFinite(cfg.timeoutSeconds) &&
    cfg.timeoutSeconds > 0
  ) {
    out.timeoutSeconds = cfg.timeoutSeconds;
  }
  if (isPlainObject(cfg.agents)) {
    for (const [id, settings] of Object.entries(cfg.agents)) {
      if (!isPlainObject(settings)) continue;
      out.agents[id] = normalizeAgentSettings(settings);
    }
  }
  if (isPlainObject(cfg.customAgents)) {
    for (const [id, def] of Object.entries(cfg.customAgents)) {
      if (!isPlainObject(def)) continue;
      out.customAgents[id] = normalizeCustomDefinition({ ...def, id: def.id || id });
    }
  }
  return out;
}

export function readConfig(dataDir) {
  const resolvedDataDir = resolveDataDir(dataDir);
  const filePath = path.join(resolvedDataDir, 'config.json');
  const res = readJsonFile(filePath);
  return {
    dataDir: resolvedDataDir,
    filePath,
    exists: res.exists,
    config: res.exists ? normalizeConfig(res.data || {}) : normalizeConfig({}),
    error: res.error || '',
  };
}

function knownAgentIds(config) {
  return new Set([...BUILTIN_AGENT_IDS, ...Object.keys(config.customAgents || {})]);
}

export function setConfig(dataDir, params = {}) {
  const read = readConfig(dataDir);
  const target = read.config;
  const known = knownAgentIds(target);
  let changed = false;

  if (params.defaultAgent !== undefined) {
    if (typeof params.defaultAgent !== 'string') throw new Error('"defaultAgent" must be a string.');
    const v = params.defaultAgent.trim();
    if (v && !known.has(v)) {
      throw new Error(`Unknown agent "${v}" for defaultAgent. Known agents: ${[...known].join(', ')}.`);
    }
    target.defaultAgent = v;
    changed = true;
  }

  if (params.timeoutSeconds !== undefined) {
    target.timeoutSeconds = normalizeTimeoutSeconds(params.timeoutSeconds);
    changed = true;
  }

  const agentFieldKeys = ['defaultModel', 'defaultMode', 'effort', 'extraArgs'];
  const providedAgentFields = agentFieldKeys.filter((k) => params[k] !== undefined);
  if (providedAgentFields.length || params.agent !== undefined) {
    if (params.agent !== undefined && typeof params.agent !== 'string') {
      throw new Error('"agent" must be a string.');
    }
    let agentId = typeof params.agent === 'string' ? params.agent.trim() : '';
    if (!agentId && typeof params.defaultAgent === 'string') {
      agentId = params.defaultAgent.trim();
    }
    if (!agentId) {
      throw new Error(
        'No "agent" specified and no "defaultAgent" passed in this call. Pass "agent" explicitly to set agent-level fields.'
      );
    }
    if (!known.has(agentId)) {
      throw new Error(`Unknown agent "${agentId}". Known agents: ${[...known].join(', ')}.`);
    }
    if (!providedAgentFields.length) {
      throw new Error(
        'No agent settings provided. Pass at least one of defaultModel, defaultMode, effort, extraArgs.'
      );
    }
    const current = normalizeAgentSettings(target.agents[agentId]);
    if (params.defaultModel !== undefined) {
      if (typeof params.defaultModel !== 'string') throw new Error('"defaultModel" must be a string.');
      current.defaultModel = params.defaultModel.trim();
    }
    if (params.defaultMode !== undefined) {
      current.defaultMode = normalizeMode(params.defaultMode, {
        fallback: '',
        allowEmpty: true,
        field: 'defaultMode',
      });
    }
    if (params.effort !== undefined) {
      current.effort = normalizeEffort(params.effort, { fallback: '', field: 'effort' });
    }
    if (params.extraArgs !== undefined) {
      current.extraArgs = normalizeExtraArgs(params.extraArgs);
    }
    target.agents[agentId] = current;
    changed = true;
  }

  if (!changed) throw new Error('No configuration fields were provided to update.');

  atomicWriteJson(read.filePath, target);
  return { filePath: read.filePath, config: target };
}

export function registerCustomAgent(dataDir, params = {}) {
  const read = readConfig(dataDir);
  const target = read.config;

  const id = expectNonEmptyString(params.id, 'id');
  if (!CUSTOM_AGENT_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid custom agent id "${id}". Use 1-32 characters: letters, digits, "_" or "-", starting with a letter.`
    );
  }
  if (BUILTIN_AGENT_IDS.includes(id)) {
    throw new Error(`"${id}" is a built-in agent id and cannot be overridden. Choose another id.`);
  }

  const existing = target.customAgents[id] || {};
  let name;
  if (params.name !== undefined) {
    if (typeof params.name !== 'string') throw new Error('"name" must be a string.');
    name = params.name.trim();
  } else {
    name = typeof existing.name === 'string' ? existing.name.trim() : '';
  }
  const command =
    params.command !== undefined
      ? expectNonEmptyString(params.command, 'command')
      : typeof existing.command === 'string'
        ? existing.command.trim()
        : '';
  if (!command) throw new Error('"command" is required.');

  const def = { ...existing, id, name: name || id, command };
  if (params.argsTemplate !== undefined) {
    def.argsTemplate = normalizeTemplateValue(params.argsTemplate, 'argsTemplate');
  }
  if (params.resumeArgsTemplate !== undefined) {
    def.resumeArgsTemplate = normalizeTemplateValue(params.resumeArgsTemplate, 'resumeArgsTemplate');
  }
  if (params.inputMode !== undefined) def.inputMode = normalizeInputMode(params.inputMode);
  if (params.modelFlag !== undefined) def.modelFlag = expectTrimmedString(params.modelFlag, 'modelFlag');
  if (params.outputFormat !== undefined) {
    def.outputFormat = normalizeOutputFormat(params.outputFormat);
  }
  if (params.resultField !== undefined) {
    def.resultField = expectTrimmedString(params.resultField, 'resultField');
  }
  if (params.sessionIdField !== undefined) {
    def.sessionIdField = expectTrimmedString(params.sessionIdField, 'sessionIdField');
  }
  if (params.env !== undefined) def.env = normalizeEnv(params.env);
  if (params.defaultModel !== undefined) {
    def.defaultModel = expectTrimmedString(params.defaultModel, 'defaultModel');
  }
  if (params.setAsDefault !== undefined && typeof params.setAsDefault !== 'boolean') {
    throw new Error('"setAsDefault" must be a boolean.');
  }

  const normalized = normalizeCustomDefinition(def);
  target.customAgents[id] = normalized;
  if (params.setAsDefault === true) target.defaultAgent = id;

  atomicWriteJson(read.filePath, target);
  return { filePath: read.filePath, agent: normalized, config: target };
}

export function removeCustomAgent(dataDir, params = {}) {
  const read = readConfig(dataDir);
  const target = read.config;
  const id = expectNonEmptyString(params.id, 'id');
  if (!target.customAgents[id]) {
    throw new Error(`Custom agent "${id}" was not found in config.`);
  }
  delete target.customAgents[id];
  if (target.defaultAgent === id) target.defaultAgent = '';
  atomicWriteJson(read.filePath, target);
  return { filePath: read.filePath, removed: id, config: target };
}
