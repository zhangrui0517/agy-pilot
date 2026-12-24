#!/usr/bin/env node
// AGY Pilot lifecycle hook: renders concise delegation cards inline in the agy
// CLI via PostInvocation `metadata.user_markdown` (zero model tokens).
//
// Hooks run once per lifecycle event (SessionStart / PreInvocation /
// PostInvocation). Every invocation must write a JSON object to stdout and
// fail open (log diagnostics to stderr only).
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveDataDir } from '../server/config-store.mjs';
import { atomicWriteJson, readJsonFile } from '../server/exec-utils.mjs';
import {
  extractBriefTitle,
  loadPersistedTasks,
  normalizePathForCompare,
} from '../server/task-manager.mjs';

export { extractBriefTitle };

export const HOOK_STATE_FILENAME = '.agy-pilot-hook-state.json';
export const MAX_RENDERED_ENTRIES = 200;

const STATUS_META = {
  running: { icon: '⏳', label: '运行中' },
  completed: { icon: '✅', label: '已完成' },
  failed: { icon: '❌', label: '失败' },
  cancelled: { icon: '⏹️', label: '已取消' },
  interrupted: { icon: '⚠️', label: '已中断' },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function logError(message) {
  try {
    process.stderr.write(`[agy-pilot-hook] ${message}\n`);
  } catch {
    // stderr unavailable; ignore
  }
}

/**
 * Locate the per-conversation hook state file. Prefers
 * `<artifactDirectoryPath>/scratch/.agy-pilot-hook-state.json`; falls back to
 * an os.tmpdir() file keyed by a hash of conversationId.
 */
export function resolveStatePath(payload) {
  const artifactDir =
    isPlainObject(payload) &&
    typeof payload.artifactDirectoryPath === 'string' &&
    payload.artifactDirectoryPath.trim()
      ? payload.artifactDirectoryPath.trim()
      : '';
  if (artifactDir) {
    return path.join(artifactDir, 'scratch', HOOK_STATE_FILENAME);
  }
  const conversationId =
    isPlainObject(payload) && typeof payload.conversationId === 'string'
      ? payload.conversationId
      : '';
  const hash = crypto.createHash('sha1').update(conversationId || 'default').digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `.agy-pilot-hook-state-${hash}.json`);
}

function readHookState(statePath) {
  const res = readJsonFile(statePath);
  if (!res.exists || res.error || !isPlainObject(res.data)) return null;
  const { baselineTime, rendered } = res.data;
  if (typeof baselineTime !== 'string' || !Number.isFinite(Date.parse(baselineTime))) return null;
  if (!isPlainObject(rendered)) return null;
  const cleanRendered = {};
  for (const [taskId, status] of Object.entries(rendered)) {
    if (typeof taskId === 'string' && taskId && typeof status === 'string') {
      cleanRendered[taskId] = status;
    }
  }
  return { baselineTime, rendered: cleanRendered };
}

function writeHookState(statePath, state) {
  try {
    atomicWriteJson(statePath, state);
  } catch (err) {
    logError(`failed to write state ${statePath}: ${err?.message || err}`);
  }
}

function pruneRendered(rendered, maxEntries = MAX_RENDERED_ENTRIES) {
  const entries = Object.entries(rendered);
  if (entries.length <= maxEntries) return rendered;
  return Object.fromEntries(entries.slice(entries.length - maxEntries));
}

function toTimeMs(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function taskMatchesWorkspace(task, payload) {
  const candidates = [];
  if (isPlainObject(payload)) {
    if (Array.isArray(payload.workspacePaths)) {
      for (const p of payload.workspacePaths) {
        if (typeof p === 'string' && p.trim()) candidates.push(p);
      }
    }
    if (typeof payload.cwd === 'string' && payload.cwd.trim()) candidates.push(payload.cwd);
  }
  if (!candidates.length) return true;
  const taskDir = normalizePathForCompare(task.workDir);
  if (!taskDir) return false;
  return candidates.some((candidate) => {
    const cand = normalizePathForCompare(candidate);
    if (!cand) return false;
    if (taskDir === cand) return true;
    const prefix = cand.endsWith('/') ? cand : `${cand}/`;
    return taskDir.startsWith(prefix);
  });
}

function formatDurationMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1000) return `${Math.round(value)}ms`;
  const seconds = value / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds - minutes * 60);
  return `${minutes}m${rem}s`;
}

function formatCost(costUsd) {
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd)) return '';
  return `$${Number(costUsd.toFixed(4))}`;
}

function toFileUri(filePath) {
  const normalized = String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  return `file:///${normalized}`;
}

function logLabel(filePath) {
  const parts = String(filePath || '').split(/[\\/]/);
  const base = parts[parts.length - 1];
  return base || '日志';
}

function errorBrief(error, maxChars = 180) {
  const text = String(error || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/**
 * Format one persisted task record as a compact Markdown delegation card
 * (2-4 lines).
 */
export function formatDelegationCard(task, options = {}) {
  if (!isPlainObject(task)) return '';
  const summary = isPlainObject(task.summary) ? task.summary : null;
  const status = typeof task.status === 'string' && task.status ? task.status : 'unknown';
  const meta = STATUS_META[status] || { icon: 'ℹ️', label: status };
  const agent = task.agent || (summary && summary.agent) || 'unknown';
  const agentName = task.agentName || (summary && summary.agentName) || agent;
  const model = task.model || (summary && summary.model) || '';
  const mode = task.mode || (summary && summary.mode) || '';
  const resumed = Boolean(task.resumed ?? (summary ? summary.resumed : false));
  const briefTitle = (typeof task.briefTitle === 'string' && task.briefTitle.trim()) || '(无标题)';
  const taskId = task.taskId || '';
  const sessionId =
    (summary && summary.sessionId) || task.sessionId || task.requestedSessionId || '';
  const logFile = (summary && summary.logFile) || task.logFile || '';

  let durationMs;
  if (summary && Number.isFinite(summary.durationMs)) {
    durationMs = summary.durationMs;
  } else {
    const startMs = toTimeMs(task.startedAt || task.createdAt);
    const endMs = Number.isFinite(toTimeMs(task.finishedAt))
      ? toTimeMs(task.finishedAt)
      : Number.isFinite(toTimeMs(options.now))
        ? toTimeMs(options.now)
        : Number.isFinite(toTimeMs(task.updatedAt))
          ? toTimeMs(task.updatedAt)
          : NaN;
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      durationMs = endMs - startMs;
    }
  }
  const turns = summary && Number.isFinite(summary.turns) ? summary.turns : null;
  const cost = summary ? formatCost(summary.costUsd) : '';
  const error = summary ? errorBrief(summary.error) : errorBrief(task.error);

  const headerParts = [`**${meta.icon} AGY Pilot 委派 · ${meta.label}**`];
  headerParts.push(`${agent} (${agentName})`);
  if (mode) headerParts.push(`模式 \`${mode}\``);
  headerParts.push(`模型 \`${model || '默认'}\``);
  if (resumed) headerParts.push('续跑');
  const lines = [headerParts.join(' · ')];

  lines.push(`任务：**${briefTitle}** · \`${taskId}\``);

  const stats = [`会话 \`${sessionId || '—'}\``];
  const durationText = formatDurationMs(durationMs);
  if (durationText) stats.push(`耗时 ${durationText}`);
  if (turns !== null) stats.push(`轮次 ${turns}`);
  if (cost) stats.push(`费用 ${cost}`);
  if (summary && summary.timedOut) stats.push('超时');
  if (summary && Number.isFinite(summary.exitCode) && summary.exitCode !== 0) {
    stats.push(`退出码 ${summary.exitCode}`);
  }
  lines.push(stats.join(' · '));

  const footer = [];
  if (logFile) footer.push(`日志 [${logLabel(logFile)}](${toFileUri(logFile)})`);
  if (error) footer.push(`错误：${error}`);
  if (footer.length) lines.push(footer.join(' · '));

  return lines.join('\n');
}

function buildInjectSteps(markdown) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  };
}

/**
 * Process one Antigravity hook payload and return the protojson output object.
 * Pure with respect to stdout: the caller decides how to serialize it.
 */
export function processHookPayload(payload, options = {}) {
  try {
    if (!isPlainObject(payload)) return {};
    const event = typeof payload.hookEventName === 'string' ? payload.hookEventName.trim() : '';
    const nowIso =
      typeof options.now === 'string' && options.now.trim()
        ? options.now
        : new Date().toISOString();
    const statePath = options.statePath || resolveStatePath(payload);

    if (event === 'SessionStart') {
      writeHookState(statePath, { baselineTime: nowIso, rendered: {} });
      return {};
    }

    if (event === 'PreInvocation') {
      const existing = readHookState(statePath);
      if (!existing) {
        const invocationNum = payload.invocationNum;
        const isFirst =
          invocationNum === undefined || invocationNum === null || invocationNum === 0;
        if (isFirst) {
          writeHookState(statePath, { baselineTime: nowIso, rendered: {} });
        }
      }
      return {};
    }

    if (event === 'PostInvocation') {
      const state = readHookState(statePath);
      if (!state) {
        // Never flood an old session with historical tasks: initialize and bail.
        writeHookState(statePath, { baselineTime: nowIso, rendered: {} });
        return {};
      }
      const dataDir = options.dataDir || resolveDataDir();
      const tasks = loadPersistedTasks(dataDir);
      const baselineMs = Date.parse(state.baselineTime);
      const candidates = [];
      for (const task of tasks) {
        if (!isPlainObject(task) || typeof task.taskId !== 'string' || !task.taskId) continue;
        const status = typeof task.status === 'string' ? task.status : '';
        if (!status) continue;
        const updatedMs = toTimeMs(task.updatedAt);
        const createdMs = toTimeMs(task.createdAt || task.startedAt);
        const times = [updatedMs, createdMs].filter((v) => Number.isFinite(v));
        if (!times.length) continue;
        if (Math.max(...times) < baselineMs) continue;
        if (!taskMatchesWorkspace(task, payload)) continue;
        if (state.rendered[task.taskId] === status) continue;
        candidates.push({
          task,
          status,
          timeMs: Math.max(...times),
        });
      }
      if (!candidates.length) return {};
      candidates.sort(
        (a, b) => a.timeMs - b.timeMs || String(a.task.taskId).localeCompare(String(b.task.taskId))
      );
      const cards = candidates
        .map(({ task }) => formatDelegationCard(task, { now: nowIso }))
        .filter((card) => card && card.trim());
      const markdown = cards.join('\n\n').trim();
      if (!markdown) return {};

      const rendered = { ...state.rendered };
      for (const { task, status } of candidates) rendered[task.taskId] = status;
      writeHookState(statePath, {
        baselineTime: state.baselineTime,
        rendered: pruneRendered(rendered),
      });
      return buildInjectSteps(markdown);
    }

    return {};
  } catch (err) {
    logError(`${err?.stack || err?.message || err}`);
    return {};
  }
}

async function readStdinText() {
  return new Promise((resolve) => {
    let data = '';
    try {
      process.stdin.setEncoding('utf8');
    } catch {
      // ignore
    }
    process.stdin.on('data', (chunk) => {
      data += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
    try {
      process.stdin.resume();
    } catch {
      resolve(data);
    }
  });
}

async function runCli() {
  let result = {};
  try {
    const raw = await readStdinText();
    let payload = {};
    if (raw.trim()) {
      try {
        payload = JSON.parse(raw);
      } catch (err) {
        logError(`invalid stdin JSON: ${err?.message || err}`);
        payload = null;
      }
    }
    if (isPlainObject(payload)) {
      result = processHookPayload(payload);
    }
    if (!isPlainObject(result)) result = {};
  } catch (err) {
    logError(`fatal: ${err?.stack || err?.message || err}`);
    result = {};
  }
  try {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    // nothing else we can do; fail open
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fileURLToPath(import.meta.url);
    const argPath = path.resolve(process.argv[1]);
    if (process.platform === 'win32') {
      return selfPath.toLowerCase() === argPath.toLowerCase();
    }
    return selfPath === argPath;
  } catch {
    try {
      return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
    } catch {
      return false;
    }
  }
}

if (isMainModule()) {
  runCli();
}
