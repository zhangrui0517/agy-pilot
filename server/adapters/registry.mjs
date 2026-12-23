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

export function createAdapterRegistry(mergedConfig = {}) {
  const builtins = [...BUILTIN_ADAPTERS];
  const customDefs =
    mergedConfig.customAgents && typeof mergedConfig.customAgents === 'object'
      ? Object.entries(mergedConfig.customAgents)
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

export function isAgentEnabled(mergedConfig, id) {
  return normalizeAgentSettings(mergedConfig.agents?.[id]).enabled !== false;
}

/**
 * Resolve which agent a task should route to: the configured defaultAgent (if it
 * is registered and installed), otherwise the first installed + enabled agent in
 * detection priority order (built-ins first, then custom agents).
 */
export function resolveActiveAgent(mergedConfig, registry) {
  const configured =
    typeof mergedConfig.defaultAgent === 'string' ? mergedConfig.defaultAgent.trim() : '';
  if (configured) {
    const adapter = registry.get(configured);
    if (adapter && findExecutable(adapter.command)) {
      return {
        agentId: configured,
        source: 'configured',
        configured,
        configuredUnavailable: '',
      };
    }
  }

  const orderedIds = [];
  for (const id of DETECTION_PRIORITY) if (registry.has(id)) orderedIds.push(id);
  for (const adapter of registry.customs) orderedIds.push(adapter.id);
  for (const adapter of registry.all) {
    if (!orderedIds.includes(adapter.id)) orderedIds.push(adapter.id);
  }

  for (const id of orderedIds) {
    if (!isAgentEnabled(mergedConfig, id)) continue;
    const adapter = registry.get(id);
    if (adapter && findExecutable(adapter.command)) {
      return {
        agentId: id,
        source: 'auto-detected',
        configured,
        configuredUnavailable: configured || '',
      };
    }
  }
  return { agentId: '', source: 'none', configured, configuredUnavailable: configured || '' };
}

export async function probeAdapter(adapter, mergedConfig, { includeModels = false } = {}) {
  const executablePath = findExecutable(adapter.command);
  const settings = normalizeAgentSettings(mergedConfig.agents?.[adapter.id]);
  const info = {
    id: adapter.id,
    name: adapter.name,
    builtin: Boolean(adapter.builtin),
    custom: Boolean(adapter.custom),
    command: adapter.command,
    installed: Boolean(executablePath),
    path: executablePath || '',
    version: '',
    enabled: settings.enabled !== false,
    isDefault: mergedConfig.defaultAgent === adapter.id,
    defaultModel: settings.defaultModel || adapter.defaultModel || '',
    defaultMode: settings.defaultMode || adapter.defaultMode || 'edit',
    defaultEffort: settings.effort || '',
    capabilities: {
      supportsSessionResume: Boolean(adapter.supportsSessionResume),
      supportsWorktree: Boolean(adapter.supportsWorktree),
      supportsReadonly: adapter.supportsReadonly !== false,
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

export async function detectAllAgents({ mergedConfig, includeModels = false }) {
  const registry = createAdapterRegistry(mergedConfig);
  const agents = [];
  for (const adapter of registry.all) {
    agents.push(await probeAdapter(adapter, mergedConfig, { includeModels }));
  }
  const active = resolveActiveAgent(mergedConfig, registry);
  return { registry, agents, active };
}
