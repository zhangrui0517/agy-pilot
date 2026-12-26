import { findExecutable, runCapture } from '../exec-utils.mjs';
import { normalizeAgentSettings } from '../config-store.mjs';
import { claudeAdapter } from './claude.mjs';
import { codexAdapter } from './codex.mjs';
import { opencodeAdapter } from './opencode.mjs';
import { geminiAdapter } from './gemini.mjs';
import { qwenAdapter } from './qwen.mjs';
import { aiderAdapter } from './aider.mjs';
import { createCustomAdapter } from './custom.mjs';

export const BUILTIN_ADAPTERS = [
  claudeAdapter,
  codexAdapter,
  opencodeAdapter,
  geminiAdapter,
  qwenAdapter,
  aiderAdapter,
];
export const BUILTIN_IDS = BUILTIN_ADAPTERS.map((a) => a.id);
export const DETECTION_PRIORITY = ['claude', 'codex', 'opencode', 'gemini', 'qwen', 'aider'];

export function createAdapterRegistry(config = {}) {
  const builtins = [...BUILTIN_ADAPTERS];
  const customDefs =
    config.customAgents && typeof config.customAgents === 'object'
      ? Object.entries(config.customAgents)
      : [];
  const customs = customDefs
    .filter(([id, def]) => def && typeof def === 'object' && !BUILTIN_IDS.includes(id))
    .map(([id, def]) => createCustomAdapter({ ...def, id: def.id || id }))
    .filter((adapter) => adapter.id && adapter.command);
  const all = [...builtins, ...customs];
  const map = new Map(all.map((a) => [a.id, a]));
  return {
    all,
    builtins,
    customs,
    get: (id) => map.get(id) || null,
    has: (id) => map.has(id),
  };
}

function orderedAgentIds(registry) {
  const ordered = [];
  for (const id of DETECTION_PRIORITY) if (registry.has(id)) ordered.push(id);
  for (const adapter of registry.customs) {
    if (!ordered.includes(adapter.id)) ordered.push(adapter.id);
  }
  for (const adapter of registry.all) {
    if (!ordered.includes(adapter.id)) ordered.push(adapter.id);
  }
  return ordered;
}

/**
 * Resolve which agent a task should route to.
 * - Explicit requestedAgent: only that agent (never falls back).
 * - Configured defaultAgent: only that agent. If it is unknown or not installed,
 *   returns an unavailable result with `configuredDefaultUnavailable` and
 *   `installedAgents`; it never silently falls back to another agent.
 * - Zero configuration (empty defaultAgent): first installed agent in detection
 *   priority order (built-ins first, then custom agents).
 */
export function resolveActiveAgent(config, registry, requestedAgent = '') {
  const cfg = config && typeof config === 'object' ? config : {};
  const configured = typeof cfg.defaultAgent === 'string' ? cfg.defaultAgent.trim() : '';
  const requested = typeof requestedAgent === 'string' ? requestedAgent.trim() : '';

  const installedMap = new Map();
  for (const adapter of registry.all) {
    installedMap.set(adapter.id, Boolean(findExecutable(adapter.command)));
  }
  const installedAgents = orderedAgentIds(registry).filter((id) => installedMap.get(id));
  const base = { requestedAgent: requested, configured, installedAgents };

  if (requested) {
    const adapter = registry.get(requested);
    if (adapter && installedMap.get(requested)) {
      return {
        ...base,
        agentId: requested,
        adapter,
        source: 'explicit',
        configuredDefaultUnavailable: '',
        reason: '',
      };
    }
    const reason = adapter
      ? `Agent "${requested}" is not installed: command "${adapter.command}" was not found in PATH.`
      : `Unknown agent "${requested}". Known agents: ${registry.all.map((a) => a.id).join(', ')}.`;
    return {
      ...base,
      agentId: '',
      adapter: null,
      source: 'unavailable',
      configuredDefaultUnavailable: '',
      reason,
    };
  }

  if (configured) {
    const adapter = registry.get(configured);
    if (adapter && installedMap.get(configured)) {
      return {
        ...base,
        agentId: configured,
        adapter,
        source: 'configured',
        configuredDefaultUnavailable: '',
        reason: '',
      };
    }
    const reason = adapter
      ? `Configured default agent "${configured}" is not installed: command "${adapter.command}" was not found in PATH.`
      : `Configured default agent "${configured}" is not registered.`;
    return {
      ...base,
      agentId: '',
      adapter: null,
      source: 'unavailable',
      configuredDefaultUnavailable: configured,
      reason,
    };
  }

  for (const id of orderedAgentIds(registry)) {
    if (!installedMap.get(id)) continue;
    return {
      ...base,
      agentId: id,
      adapter: registry.get(id),
      source: 'auto-detected',
      configuredDefaultUnavailable: '',
      reason: '',
    };
  }
  return {
    ...base,
    agentId: '',
    adapter: null,
    source: 'none',
    configuredDefaultUnavailable: '',
    reason: 'No installed CLI agent was found.',
  };
}

export async function probeAdapter(adapter, config, { includeModels = false } = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const executablePath = findExecutable(adapter.command);
  const settings = normalizeAgentSettings(cfg.agents?.[adapter.id]);
  const info = {
    id: adapter.id,
    name: adapter.name,
    builtin: Boolean(adapter.builtin),
    custom: Boolean(adapter.custom),
    command: adapter.command,
    installed: Boolean(executablePath),
    path: executablePath || '',
    version: '',
    isDefault: cfg.defaultAgent === adapter.id,
    defaultModel: settings.defaultModel || adapter.defaultModel || '',
    defaultMode: settings.defaultMode || adapter.defaultMode || 'edit',
    defaultEffort: settings.effort || '',
    capabilities: {
      supportsSessionResume: Boolean(adapter.supportsSessionResume),
      supportsWorktree: Boolean(adapter.supportsWorktree),
      supportsReadonly: adapter.supportsReadonly !== false,
      supportsStreaming: Boolean(adapter.supportsStreaming ?? adapter.capabilities?.supportsStreaming),
    },
    models: [],
  };

  if (executablePath) {
    try {
      const res = await runCapture(executablePath, ['--version'], { timeoutSeconds: 6 });
      const line = ((res.stdout || '').trim() || (res.stderr || '').trim())
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      info.version = (line || '').slice(0, 120);
    } catch {
      info.version = '';
    }
  }

  if (includeModels && executablePath && typeof adapter.listModels === 'function') {
    try {
      const models = await adapter.listModels();
      info.models = Array.isArray(models) ? models : [];
    } catch {
      info.models = [];
    }
  }
  return info;
}

export async function detectAllAgents({ config = {}, includeModels = false } = {}) {
  const registry = createAdapterRegistry(config);
  const agents = [];
  for (const adapter of registry.all) {
    agents.push(await probeAdapter(adapter, config, { includeModels }));
  }
  const active = resolveActiveAgent(config, registry);
  return { registry, agents, active };
}
