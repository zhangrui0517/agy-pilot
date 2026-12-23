import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson, readJsonFile } from './exec-utils.mjs';

export const VALID_MODES = ['readonly', 'edit', 'full'];
export const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const BUILTIN_AGENT_IDS = ['claude', 'codex', 'opencode', 'gemini', 'qwen', 'aider'];
export const CUSTOM_AGENT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export const VALID_INPUT_MODES = ['stdin', 'arg', 'file'];
export const VALID_OUTPUT_FORMATS = ['text', 'json', 'jsonl'];
export const DEFAULT_TIMEOUT_SECONDS = 900;
export const DEFAULT_MAX_RESULT_CHARS = 12000;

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

export function projectConfigPath(workDir) {
  return path.join(path.resolve(workDir), '.agents', 'agy-pilot.json');
}

export function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...cfg };
  out.agents =
    cfg.agents && typeof cfg.agents === 'object' && !Array.isArray(cfg.agents)
      ? { ...cfg.agents }
      : {};
  out.customAgents =
    cfg.customAgents && typeof cfg.customAgents === 'object' && !Array.isArray(cfg.customAgents)
      ? { ...cfg.customAgents }
      : {};
  return out;
}

export function normalizeAgentSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    defaultModel: typeof src.defaultModel === 'string' ? src.defaultModel : '',
    defaultMode:
      typeof src.defaultMode === 'string' && VALID_MODES.includes(src.defaultMode)
        ? src.defaultMode
        : '',
    effort:
      typeof src.effort === 'string' && VALID_EFFORTS.includes(src.effort) ? src.effort : '',
    extraArgs: Array.isArray(src.extraArgs) ? src.extraArgs.filter((a) => typeof a === 'string') : [],
    enabled: src.enabled !== false,
  };
}

function readScope(filePath) {
  const res = readJsonFile(filePath);
  return {
    exists: res.exists,
    config: res.exists ? normalizeConfig(res.data || {}) : null,
    error: res.error || '',
  };
}

export function readConfigs(dataDir, workDir) {
  const resolvedDataDir = resolveDataDir(dataDir);
  const globalPath = path.join(resolvedDataDir, 'config.json');
  const resolvedWorkDir = typeof workDir === 'string' && workDir.trim() ? path.resolve(workDir) : '';
  const projectPath = resolvedWorkDir ? projectConfigPath(resolvedWorkDir) : '';
  const globalScope = readScope(globalPath);
  const projectScope = resolvedWorkDir
    ? readScope(projectPath)
    : { exists: false, config: null, error: '' };
  return {
    dataDir: resolvedDataDir,
    workDir: resolvedWorkDir,
    globalPath,
    projectPath,
    global: globalScope.config || {},
    globalExists: globalScope.exists,
    globalError: globalScope.error,
    project: projectScope.config || {},
    projectExists: projectScope.exists,
    projectError: projectScope.error,
  };
}

function pickString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function pickPositiveNumber(fallback, ...values) {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return fallback;
}

export function mergeAgentSettings(base, override) {
  const b = normalizeAgentSettings(base);
  const o = override && typeof override === 'object' && !Array.isArray(override) ? override : {};
  const out = { ...b, extraArgs: [...b.extraArgs] };
  if (typeof o.defaultModel === 'string' && o.defaultModel.trim()) out.defaultModel = o.defaultModel.trim();
  if (typeof o.defaultMode === 'string' && VALID_MODES.includes(o.defaultMode)) out.defaultMode = o.defaultMode;
  if (typeof o.effort === 'string' && VALID_EFFORTS.includes(o.effort)) out.effort = o.effort;
  if (Array.isArray(o.extraArgs)) out.extraArgs = o.extraArgs.filter((a) => typeof a === 'string');
  if (typeof o.enabled === 'boolean') out.enabled = o.enabled;
  return out;
}

/**
 * Merge global and project configs. Project values override global values; empty
 * project scalars are treated as "not set" (so they fall through to global).
 */
export function mergeConfigs(globalCfg, projectCfg) {
  const g = normalizeConfig(globalCfg);
  const p = normalizeConfig(projectCfg);
  const merged = {
    version: 1,
    defaultAgent: pickString(p.defaultAgent, g.defaultAgent),
    reconAgent: pickString(p.reconAgent, g.reconAgent),
    reconModel: pickString(p.reconModel, g.reconModel),
    timeoutSeconds: pickPositiveNumber(
      DEFAULT_TIMEOUT_SECONDS,
      p.timeoutSeconds,
      g.timeoutSeconds
    ),
    maxResultChars: pickPositiveNumber(
      DEFAULT_MAX_RESULT_CHARS,
      p.maxResultChars,
      g.maxResultChars
    ),
    agents: {},
    customAgents: { ...g.customAgents, ...p.customAgents },
  };
  const ids = new Set([...Object.keys(g.agents), ...Object.keys(p.agents)]);
  for (const id of ids) {
    merged.agents[id] = mergeAgentSettings(g.agents[id], p.agents[id]);
  }
  return merged;
}

function normalizeScope(scope) {
  const v = scope === undefined || scope === null || scope === '' ? 'global' : scope;
  if (v !== 'global' && v !== 'project') {
    throw new Error('scope must be either "global" or "project".');
  }
  return v;
}

function normalizeWorkDirParam(workDir, scope) {
  const w = typeof workDir === 'string' ? workDir.trim() : '';
  if (scope === 'project') {
    if (!w) throw new Error('workDir is required when scope is "project".');
    const resolved = path.resolve(w);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`workDir does not exist: ${resolved}`);
    }
    if (!stat.isDirectory()) throw new Error(`workDir is not a directory: ${resolved}`);
    return resolved;
  }
  return w ? path.resolve(w) : '';
}

function targetPath(scope, dataDir, workDir) {
  if (scope === 'project') return projectConfigPath(workDir);
  return path.join(resolveDataDir(dataDir), 'config.json');
}

function expectString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`"${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function expectStringArrayOrString(value, field) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return [...value];
  throw new Error(`"${field}" must be a string or an array of strings.`);
}

function isNonEmptyTemplate(template) {
  if (typeof template === 'string') return template.trim().length > 0;
  if (Array.isArray(template)) return template.some((t) => typeof t === 'string' && t.trim().length > 0);
  return false;
}

function knownAgentIds(configs) {
  return new Set([
    ...BUILTIN_AGENT_IDS,
    ...Object.keys(configs.global.customAgents || {}),
    ...Object.keys(configs.project.customAgents || {}),
  ]);
}

export function setConfig(dataDir, params = {}) {
  const scope = normalizeScope(params.scope);
  const workDir = normalizeWorkDirParam(params.workDir, scope);
  const configs = readConfigs(dataDir, workDir);
  const target = scope === 'global' ? normalizeConfig(configs.global) : normalizeConfig(configs.project);
  const known = knownAgentIds(configs);
  let changed = false;

  if (params.defaultAgent !== undefined) {
    if (typeof params.defaultAgent !== 'string') throw new Error('"defaultAgent" must be a string.');
    const v = params.defaultAgent.trim();
    if (v && !known.has(v)) {
      throw new Error(`Unknown agent "${v}" for defaultAgent. Known agents: ${[...known].join(', ')}.`);
    }
    if (v) target.defaultAgent = v;
    else delete target.defaultAgent;
    changed = true;
  }

  if (params.reconAgent !== undefined) {
    if (typeof params.reconAgent !== 'string') {
      throw new Error('"reconAgent" must be a string.');
    }
    const v = params.reconAgent.trim();
    if (v && !known.has(v)) {
      throw new Error(`Unknown agent "${v}" for reconAgent. Known agents: ${[...known].join(', ')}.`);
    }
    if (v) target.reconAgent = v;
    else delete target.reconAgent;
    changed = true;
  }

  if (params.reconModel !== undefined) {
    if (typeof params.reconModel !== 'string') throw new Error('"reconModel" must be a string.');
    const v = params.reconModel.trim();
    if (v) target.reconModel = v;
    else delete target.reconModel;
    changed = true;
  }

  if (params.timeoutSeconds !== undefined) {
    const n = typeof params.timeoutSeconds === 'string' ? Number(params.timeoutSeconds) : params.timeoutSeconds;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > 86400) {
      throw new Error('"timeoutSeconds" must be a positive number (<= 86400).');
    }
    target.timeoutSeconds = n;
    changed = true;
  }

  const agentFieldKeys = ['defaultModel', 'defaultMode', 'effort', 'extraArgs', 'enabled'];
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
      const merged = mergeConfigs(configs.global, configs.project);
      agentId = merged.defaultAgent || '';
    }
    if (!agentId) {
      throw new Error('No "agent" specified and no defaultAgent configured. Pass "agent" explicitly.');
    }
    if (!known.has(agentId)) {
      throw new Error(`Unknown agent "${agentId}". Known agents: ${[...known].join(', ')}.`);
    }
    if (!providedAgentFields.length) {
      throw new Error(
        'No agent settings provided. Pass at least one of defaultModel, defaultMode, effort, extraArgs, enabled.'
      );
    }
    const current = normalizeAgentSettings(target.agents[agentId]);
    if (params.defaultModel !== undefined) {
      if (typeof params.defaultModel !== 'string') throw new Error('"defaultModel" must be a string.');
      current.defaultModel = params.defaultModel.trim();
    }
    if (params.defaultMode !== undefined) {
      if (typeof params.defaultMode !== 'string') throw new Error('"defaultMode" must be a string.');
      const v = params.defaultMode.trim();
      if (v && !VALID_MODES.includes(v)) {
        throw new Error(`Invalid defaultMode "${v}". Must be one of: ${VALID_MODES.join(', ')}.`);
      }
      current.defaultMode = v;
    }
    if (params.effort !== undefined) {
      if (typeof params.effort !== 'string') throw new Error('"effort" must be a string.');
      const v = params.effort.trim();
      if (v && !VALID_EFFORTS.includes(v)) {
        throw new Error(`Invalid effort "${v}". Must be one of: ${VALID_EFFORTS.join(', ')}.`);
      }
      current.effort = v;
    }
    if (params.extraArgs !== undefined) {
      if (!Array.isArray(params.extraArgs) || params.extraArgs.some((a) => typeof a !== 'string')) {
        throw new Error('"extraArgs" must be an array of strings.');
      }
      current.extraArgs = [...params.extraArgs];
    }
    if (params.enabled !== undefined) {
      if (typeof params.enabled !== 'boolean') throw new Error('"enabled" must be a boolean.');
      current.enabled = params.enabled;
    }
    target.agents[agentId] = current;
    changed = true;
  }

  if (!changed) throw new Error('No configuration fields were provided to update.');

  const filePath = targetPath(scope, dataDir, workDir);
  atomicWriteJson(filePath, target);
  const latest = readConfigs(dataDir, workDir);
  return { scope, workDir, filePath, config: target, ...latest };
}

export function registerCustomAgent(dataDir, params = {}) {
  const scope = normalizeScope(params.scope);
  const workDir = normalizeWorkDirParam(params.workDir, scope);
  const configs = readConfigs(dataDir, workDir);
  const target = scope === 'global' ? normalizeConfig(configs.global) : normalizeConfig(configs.project);

  const id = expectString(params.id, 'id').trim();
  if (!CUSTOM_AGENT_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid custom agent id "${id}". Use 1-32 characters: letters, digits, "_" or "-", starting with a letter.`
    );
  }
  if (BUILTIN_AGENT_IDS.includes(id)) {
    throw new Error(`"${id}" is a built-in agent id and cannot be overridden. Choose another id.`);
  }

  const existing =
    target.customAgents[id] && typeof target.customAgents[id] === 'object'
      ? target.customAgents[id]
      : {};
  const def = { ...existing, id };

  const name =
    params.name !== undefined
      ? expectString(params.name, 'name')
      : typeof existing.name === 'string'
        ? existing.name
        : '';
  if (!name) throw new Error('"name" is required.');
  const command =
    params.command !== undefined
      ? expectString(params.command, 'command')
      : typeof existing.command === 'string'
        ? existing.command
        : '';
  if (!command) throw new Error('"command" is required.');
  def.name = name;
  def.command = command;

  if (params.argsTemplate !== undefined) {
    def.argsTemplate = expectStringArrayOrString(params.argsTemplate, 'argsTemplate');
  } else if (def.argsTemplate === undefined) {
    def.argsTemplate = '';
  }
  if (params.resumeArgsTemplate !== undefined) {
    def.resumeArgsTemplate = expectStringArrayOrString(params.resumeArgsTemplate, 'resumeArgsTemplate');
  } else if (def.resumeArgsTemplate === undefined) {
    def.resumeArgsTemplate = '';
  }
  if (params.inputMode !== undefined) {
    if (typeof params.inputMode !== 'string') throw new Error('"inputMode" must be a string.');
    const v = params.inputMode.trim();
    if (v && !VALID_INPUT_MODES.includes(v)) {
      throw new Error(`Invalid inputMode "${v}". Must be one of: ${VALID_INPUT_MODES.join(', ')}.`);
    }
    def.inputMode = v;
  } else if (def.inputMode === undefined) {
    def.inputMode = '';
  }
  if (params.modelFlag !== undefined) {
    if (typeof params.modelFlag !== 'string') throw new Error('"modelFlag" must be a string.');
    def.modelFlag = params.modelFlag.trim();
  } else if (def.modelFlag === undefined) {
    def.modelFlag = '';
  }
  if (params.outputFormat !== undefined) {
    if (typeof params.outputFormat !== 'string') throw new Error('"outputFormat" must be a string.');
    const v = params.outputFormat.trim();
    if (!VALID_OUTPUT_FORMATS.includes(v)) {
      throw new Error(`Invalid outputFormat "${v}". Must be one of: ${VALID_OUTPUT_FORMATS.join(', ')}.`);
    }
    def.outputFormat = v;
  } else if (!def.outputFormat) {
    def.outputFormat = 'text';
  }
  if (params.resultField !== undefined) {
    if (typeof params.resultField !== 'string') throw new Error('"resultField" must be a string.');
    def.resultField = params.resultField.trim();
  } else if (def.resultField === undefined) {
    def.resultField = '';
  }
  if (params.sessionIdField !== undefined) {
    if (typeof params.sessionIdField !== 'string') throw new Error('"sessionIdField" must be a string.');
    def.sessionIdField = params.sessionIdField.trim();
  } else if (def.sessionIdField === undefined) {
    def.sessionIdField = '';
  }
  if (params.env !== undefined) {
    if (!params.env || typeof params.env !== 'object' || Array.isArray(params.env)) {
      throw new Error('"env" must be an object mapping environment variable names to strings.');
    }
    const env = {};
    for (const [k, v] of Object.entries(params.env)) {
      if (typeof v !== 'string') throw new Error(`"env.${k}" must be a string.`);
      env[k] = v;
    }
    def.env = env;
  } else if (def.env === undefined || typeof def.env !== 'object' || Array.isArray(def.env)) {
    def.env = {};
  }
  if (params.defaultModel !== undefined) {
    if (typeof params.defaultModel !== 'string') throw new Error('"defaultModel" must be a string.');
    def.defaultModel = params.defaultModel.trim();
  } else if (def.defaultModel === undefined) {
    def.defaultModel = '';
  }
  if (params.setAsDefault !== undefined && typeof params.setAsDefault !== 'boolean') {
    throw new Error('"setAsDefault" must be a boolean.');
  }
  def.supportsSessionResume = isNonEmptyTemplate(def.resumeArgsTemplate);

  target.customAgents[id] = def;
  if (params.setAsDefault === true) target.defaultAgent = id;

  const filePath = targetPath(scope, dataDir, workDir);
  atomicWriteJson(filePath, target);
  const latest = readConfigs(dataDir, workDir);
  return { scope, workDir, filePath, agent: def, config: target, ...latest };
}

export function removeCustomAgent(dataDir, params = {}) {
  const scope = normalizeScope(params.scope);
  const workDir = normalizeWorkDirParam(params.workDir, scope);
  const configs = readConfigs(dataDir, workDir);
  const target = scope === 'global' ? normalizeConfig(configs.global) : normalizeConfig(configs.project);
  const id = expectString(params.id, 'id').trim();
  if (!target.customAgents[id]) {
    throw new Error(`Custom agent "${id}" was not found in ${scope} config.`);
  }
  delete target.customAgents[id];
  if (target.defaultAgent === id) delete target.defaultAgent;
  const filePath = targetPath(scope, dataDir, workDir);
  atomicWriteJson(filePath, target);
  const latest = readConfigs(dataDir, workDir);
  return { scope, workDir, removed: id, filePath, config: target, ...latest };
}

export function mergeForDataDir(dataDir, workDir) {
  const configs = readConfigs(dataDir, workDir);
  return { ...configs, merged: mergeConfigs(configs.global, configs.project) };
}
