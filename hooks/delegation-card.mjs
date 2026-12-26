#!/usr/bin/env node
// AGY Pilot lifecycle hook: renders prominent delegation cards inline in the
// agy CLI via PreInvocation / PostInvocation `metadata.user_markdown`
// (zero model tokens).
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
export const DEFAULT_REFRESH_INTERVAL_MS = 5000;

const STATUS_META = {
  running: { icon: '🟢', label: '运行中' },
  completed: { icon: '✅', label: '已完成' },
  failed: { icon: '❌', label: '失败' },
  cancelled: { icon: '⛔', label: '已取消' },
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

function dedupeStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sameStringList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function readHookState(statePath) {
  const res = readJsonFile(statePath);
  if (!res.exists || res.error || !isPlainObject(res.data)) return null;
  const { baselineTime, rendered, renderedAt, workspacePaths } = res.data;
  if (typeof baselineTime !== 'string' || !Number.isFinite(Date.parse(baselineTime))) return null;
  if (!isPlainObject(rendered)) return null;
  const cleanRendered = {};
  for (const [taskId, sig] of Object.entries(rendered)) {
    if (typeof taskId === 'string' && taskId && typeof sig === 'string') {
      cleanRendered[taskId] = sig;
    }
  }
  const cleanRenderedAt = {};
  if (isPlainObject(renderedAt)) {
    for (const [taskId, at] of Object.entries(renderedAt)) {
      if (typeof taskId === 'string' && taskId && Number.isFinite(at)) {
        cleanRenderedAt[taskId] = at;
      }
    }
  }
  const cleanRoots = [];
  if (Array.isArray(workspacePaths)) {
    for (const p of workspacePaths) {
      if (typeof p !== 'string' || !p.trim()) continue;
      const normalized = normalizePathForCompare(p);
      if (normalized) cleanRoots.push(normalized);
    }
  }
  return {
    baselineTime,
    rendered: cleanRendered,
    renderedAt: cleanRenderedAt,
    workspacePaths: dedupeStrings(cleanRoots),
  };
}

function writeHookState(statePath, state) {
  try {
    atomicWriteJson(statePath, state);
  } catch (err) {
    logError(`failed to write state ${statePath}: ${err?.message || err}`);
  }
}

function persistState(statePath, state) {
  const rendered = {};
  const renderedAt = {};
  const entries = Object.entries(isPlainObject(state.rendered) ? state.rendered : {});
  const trimmed = entries.slice(Math.max(0, entries.length - MAX_RENDERED_ENTRIES));
  for (const [taskId, sig] of trimmed) {
    rendered[taskId] = sig;
    const at = state.renderedAt ? state.renderedAt[taskId] : undefined;
    if (Number.isFinite(at)) renderedAt[taskId] = at;
  }
  const out = { baselineTime: state.baselineTime, rendered, renderedAt };
  const roots = Array.isArray(state.workspacePaths)
    ? dedupeStrings(state.workspacePaths.map((p) => normalizePathForCompare(p)))
    : [];
  if (roots.length) out.workspacePaths = roots;
  writeHookState(statePath, out);
}

function toTimeMs(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function payloadWorkspaceRoots(payload) {
  const raw = [];
  if (isPlainObject(payload)) {
    if (Array.isArray(payload.workspacePaths)) {
      for (const p of payload.workspacePaths) {
        if (typeof p === 'string' && p.trim()) raw.push(p);
      }
    }
    if (typeof payload.cwd === 'string' && payload.cwd.trim()) raw.push(payload.cwd);
  }
  const normalized = [];
  for (const p of raw) {
    const n = normalizePathForCompare(p);
    if (n) normalized.push(n);
  }
  return dedupeStrings(normalized);
}

function pathContains(parent, child) {
  if (!parent || !child) return false;
  if (parent === child) return true;
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(prefix);
}

function taskMatchesRoots(taskDir, roots) {
  for (const candidate of roots) {
    const cand = normalizePathForCompare(candidate);
    if (!cand) continue;
    // Bidirectional containment: task runs in workspace (or subdir), OR the
    // workspace lives inside the task's workDir (e.g. launched from a subdir).
    if (pathContains(cand, taskDir) || pathContains(taskDir, cand)) return true;
  }
  return false;
}

function taskMatchesWorkspace(task, payload, boundRoots = []) {
  const roots = payloadWorkspaceRoots(payload);
  const taskDir = normalizePathForCompare(task.workDir);
  if (roots.length) {
    if (!taskDir) return false;
    return taskMatchesRoots(taskDir, roots);
  }
  // No workspace info in this payload: fall back to the conversation's earlier
  // explicit workspace binding. Without any binding, the caller's baselineTime
  // filter limits rendering to tasks started in the current session.
  const bound = Array.isArray(boundRoots) ? boundRoots.filter((r) => typeof r === 'string' && r) : [];
  if (bound.length) {
    if (!taskDir) return false;
    return taskMatchesRoots(taskDir, bound);
  }
  return true;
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

function encodeWindowsDriveUri(raw) {
  const normalized = raw.replace(/\\/g, '/');
  const encoded = normalized
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `file:///${encoded.replace(/^\/+/, '')}`;
}

/**
 * Build a properly percent-encoded file:// URI (spaces, CJK, etc.).
 */
export function toFileUri(filePath) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) return '';
  try {
    if (/^[A-Za-z]:[\\/]/.test(raw)) {
      // Windows drive path: keep it platform-independent (file:///C:/...).
      if (process.platform === 'win32') return pathToFileURL(raw).href;
      return encodeWindowsDriveUri(raw);
    }
    if (raw.startsWith('/')) {
      // POSIX-style absolute path: encode segments directly so Windows hosts
      // do not inject the current drive letter.
      const encoded = raw.split('/').map((seg) => encodeURIComponent(seg)).join('/');
      return `file://${encoded}`;
    }
    return pathToFileURL(path.resolve(raw)).href;
  } catch {
    return '';
  }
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

function snippetBrief(snippet, maxChars = 160) {
  const text = String(snippet || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function pickNumber(task, summary, key) {
  if (Number.isFinite(task[key])) return task[key];
  if (summary && Number.isFinite(summary[key])) return summary[key];
  return null;
}

function pickString(task, summary, key) {
  if (typeof task[key] === 'string' && task[key].trim()) return task[key].trim();
  if (summary && typeof summary[key] === 'string' && summary[key].trim()) return summary[key].trim();
  return '';
}

/**
 * Format one persisted task record as a prominent Markdown delegation card.
 */
export function formatDelegationCard(task, options = {}) {
  if (!isPlainObject(task)) return '';
  const summary = isPlainObject(task.summary) ? task.summary : null;
  const status = typeof task.status === 'string' && task.status ? task.status : 'unknown';
  const running = status === 'running';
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
  const liveLogFile = pickString(task, summary, 'liveLogFile');

  const nowMs = Number.isFinite(toTimeMs(options.now)) ? toTimeMs(options.now) : Date.now();

  let durationMs;
  if (summary && Number.isFinite(summary.durationMs)) {
    durationMs = summary.durationMs;
  } else if (running && Number.isFinite(task.elapsedMs) && task.elapsedMs >= 0) {
    durationMs = task.elapsedMs;
  } else {
    const startMs = toTimeMs(task.startedAt || task.createdAt);
    let endMs = NaN;
    const finishedMs = toTimeMs(task.finishedAt);
    if (Number.isFinite(finishedMs)) endMs = finishedMs;
    else if (running) endMs = nowMs;
    else if (Number.isFinite(toTimeMs(options.now))) endMs = toTimeMs(options.now);
    else endMs = toTimeMs(task.updatedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      durationMs = endMs - startMs;
    }
  }
  const error = summary ? errorBrief(summary.error) : errorBrief(task.error);

  const lines = [];

  // Line 1: prominent status + delegation target + mode + model.
  const headParts = [
    `**${meta.icon} ${meta.label}**`,
    `委派给 **${agentName}** (\`${agent}\`)`,
  ];
  if (mode) headParts.push(`模式 \`${mode}\``);
  headParts.push(`模型 \`${model || '默认'}\``);
  if (resumed) headParts.push('续跑');
  lines.push(headParts.join(' · '));

  // Line 2: task identity.
  lines.push(`任务：**${briefTitle}** · \`${taskId}\` · 会话 \`${sessionId || '—'}\``);

  // Line 3: live/terminal stats.
  const stats = [];
  const durationText = formatDurationMs(durationMs);
  if (durationText) stats.push(`耗时 ${durationText}`);
  if (running) {
    const pid = Number.isFinite(task.pid) ? task.pid : Number.isFinite(task.summary?.pid) ? task.summary.pid : null;
    const stdoutBytes = pickNumber(task, summary, 'stdoutBytes');
    const stderrBytes = pickNumber(task, summary, 'stderrBytes');
    const lastOutputAt = pickString(task, summary, 'lastOutputAt');
    if (pid !== null) stats.push(`PID ${pid}`);
    if (stdoutBytes !== null) stats.push(`输出 ${stdoutBytes}B`);
    if (stderrBytes !== null && stderrBytes > 0) stats.push(`错误流 ${stderrBytes}B`);
    if (lastOutputAt) {
      const lastMs = toTimeMs(lastOutputAt);
      if (Number.isFinite(lastMs) && Number.isFinite(nowMs) && nowMs >= lastMs) {
        const ageText = formatDurationMs(nowMs - lastMs);
        stats.push(`最近输出 ${ageText ? `${ageText}前` : '刚刚'}`);
      } else {
        stats.push(`最近输出 ${lastOutputAt}`);
      }
    }
  } else {
    const turns =
      summary && Number.isFinite(summary.turns)
        ? summary.turns
        : Number.isFinite(task.turns)
          ? task.turns
          : null;
    const cost = formatCost(summary ? summary.costUsd : task.costUsd);
    const timedOut = summary ? Boolean(summary.timedOut) : Boolean(task.timedOut);
    const exitCode =
      summary && Number.isFinite(summary.exitCode)
        ? summary.exitCode
        : Number.isFinite(task.exitCode)
          ? task.exitCode
          : null;
    if (turns !== null) stats.push(`轮次 ${turns}`);
    if (cost) stats.push(`费用 ${cost}`);
    if (timedOut) stats.push('超时');
    if (exitCode !== null && exitCode !== 0) stats.push(`退出码 ${exitCode}`);
  }
  if (stats.length) lines.push(stats.join(' · '));

  // Running-task monitoring: current action, process-tree liveness / stall
  // alert, buffered-output hint and a fallback output snippet.
  if (running) {
    const currentAction = snippetBrief(pickString(task, summary, 'currentAction'));
    if (currentAction) lines.push(`当前动作：${currentAction}`);

    const liveness = isPlainObject(task.liveness) ? task.liveness : null;
    const stalled = task.stalled === true || (liveness !== null && liveness.state === 'stalled');
    if (stalled) {
      let silenceText = '';
      const stalledSeconds = pickNumber(task, summary, 'stalledSeconds');
      if (stalledSeconds !== null && stalledSeconds >= 0) {
        silenceText = formatDurationMs(stalledSeconds * 1000);
      } else {
        const lastMs = toTimeMs(
          pickString(task, summary, 'lastEventAt') || pickString(task, summary, 'lastOutputAt')
        );
        if (Number.isFinite(lastMs) && Number.isFinite(nowMs) && nowMs >= lastMs) {
          silenceText = formatDurationMs(nowMs - lastMs);
        }
      }
      lines.push(`⚠️ 疑似卡死（已静默 ${silenceText || '未知'}，无 CPU/子进程活动）`);
    } else if (liveness) {
      const state = typeof liveness.state === 'string' ? liveness.state : '';
      const stateLabel =
        state === 'active' ? '活跃' : state === 'idle' ? '空闲' : state || '未知';
      let livenessLine = `活性：${stateLabel}`;
      const childCount =
        Number.isFinite(liveness.childCount) && liveness.childCount > 0
          ? Math.floor(liveness.childCount)
          : 0;
      if (childCount > 0) {
        livenessLine += ` · ${childCount} 个子进程`;
        const children = Array.isArray(liveness.activeChildren)
          ? liveness.activeChildren
              .filter((c) => typeof c === 'string' && c.trim())
              .map((c) => c.trim())
              .slice(0, 5)
          : [];
        if (children.length) livenessLine += ` (${children.join(', ')})`;
      }
      lines.push(livenessLine);
    }

    const outputMode = pickString(task, summary, 'outputMode') || 'buffered';
    if (outputMode === 'buffered' && pickNumber(task, summary, 'stdoutBytes') === 0) {
      lines.push('聚合输出模式（结束前 stdout 为 0 属正常）');
    }

    const snippet = snippetBrief(pickString(task, summary, 'lastOutputSnippet'));
    if (snippet) lines.push(`> ${snippet}`);
  }

  // Log file links only: visibility is 100% native agy CLI (statusLine +
  // Ctrl+O expanded card + /agy-pilot-status), no browser view. Running tasks
  // expose the live readable log; terminal tasks may list live + JSON logs.
  const links = [];
  if (liveLogFile) {
    const liveUri = toFileUri(liveLogFile);
    if (liveUri) links.push(`${running ? '[实时日志]' : '[详情日志]'}(${liveUri})`);
  }
  if (logFile) {
    const uri = toFileUri(logFile);
    if (uri) {
      if (liveLogFile) links.push(`[JSON 日志](${uri})`);
      else links.push(`日志 [${logLabel(logFile)}](${uri})`);
    }
  }
  if (links.length) lines.push(`🔗 ${links.join(' · ')}`);

  if (error) lines.push(`错误：${error}`);

  lines.push('提示：按 Ctrl+O 展开详情，或输入 /agy-pilot-status 查看实时输出');

  return lines.join('\n');
}

function buildDelegationHeader(runningCount) {
  const parts = ['🤖 **AGY Pilot 委派记录**'];
  if (runningCount > 0) parts.push(`运行中 ${runningCount} 个`);
  return parts.join(' · ');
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

function stateRefreshIntervalMs(options) {
  const value = options && options.refreshIntervalMs;
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_REFRESH_INTERVAL_MS;
}

/**
 * Render signature used for dedupe: terminal statuses dedupe by status, while
 * running tasks also react to progress fields (updatedAt / lastOutputAt /
 * stdoutBytes / stderrBytes).
 */
export function taskRenderSignature(task, status) {
  if (status !== 'running') return status;
  const summary = isPlainObject(task.summary) ? task.summary : null;
  const parts = ['running'];
  const updatedAt = typeof task.updatedAt === 'string' ? task.updatedAt : '';
  if (updatedAt) parts.push(updatedAt);
  const lastOutputAt = pickString(task, summary, 'lastOutputAt');
  if (lastOutputAt) parts.push(lastOutputAt);
  const stdoutBytes = pickNumber(task, summary, 'stdoutBytes');
  if (stdoutBytes !== null) parts.push(`out=${stdoutBytes}`);
  const stderrBytes = pickNumber(task, summary, 'stderrBytes');
  if (stderrBytes !== null) parts.push(`err=${stderrBytes}`);
  const currentAction = pickString(task, summary, 'currentAction');
  if (currentAction) parts.push(`act=${currentAction}`);
  const stepCount = pickNumber(task, summary, 'stepCount');
  if (stepCount !== null) parts.push(`steps=${stepCount}`);
  const liveness = isPlainObject(task.liveness) ? task.liveness : null;
  if (task.stalled === true || (liveness !== null && liveness.state === 'stalled')) {
    parts.push('stalled');
  }
  if (liveness !== null && typeof liveness.state === 'string' && liveness.state) {
    parts.push(`live=${liveness.state}`);
  }
  return parts.join('|');
}

function renderForEvent({ payload, state, statePath, nowIso, nowMs, options, mode, bindingChanged }) {
  const dataDir = options.dataDir || resolveDataDir();
  const refreshIntervalMs = stateRefreshIntervalMs(options);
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
    const timeMs = Math.max(...times);
    if (Number.isFinite(baselineMs) && timeMs < baselineMs) continue;
    if (!taskMatchesWorkspace(task, payload, state.workspacePaths)) continue;

    const sig = taskRenderSignature(task, status);
    const changed = state.rendered[task.taskId] !== sig;
    if (!changed) {
      // Only PostInvocation refreshes unchanged running tasks on a time bucket;
      // PreInvocation injects only on real state changes.
      if (mode !== 'post' || status !== 'running') continue;
      const lastMs = state.renderedAt[task.taskId];
      if (Number.isFinite(lastMs) && !(nowMs - lastMs > refreshIntervalMs)) continue;
    }
    candidates.push({ task, status, timeMs, sig });
  }

  if (!candidates.length) {
    if (bindingChanged) persistState(statePath, state);
    return {};
  }

  candidates.sort(
    (a, b) => a.timeMs - b.timeMs || String(a.task.taskId).localeCompare(String(b.task.taskId))
  );
  const runningCount = candidates.filter(({ status }) => status === 'running').length;
  const cards = candidates
    .map(({ task }) => formatDelegationCard(task, { now: nowIso }))
    .filter((card) => card && card.trim());
  const header = buildDelegationHeader(runningCount);
  const markdown = [header, ...cards].filter((block) => block && block.trim()).join('\n\n').trim();
  if (!markdown) {
    if (bindingChanged) persistState(statePath, state);
    return {};
  }

  const rendered = { ...state.rendered };
  const renderedAt = { ...state.renderedAt };
  for (const { task, sig } of candidates) {
    rendered[task.taskId] = sig;
    renderedAt[task.taskId] = nowMs;
  }
  persistState(statePath, {
    baselineTime: state.baselineTime,
    rendered,
    renderedAt,
    workspacePaths: state.workspacePaths,
  });
  return buildInjectSteps(markdown);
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
      typeof options.now === 'string' && options.now.trim() ? options.now : new Date().toISOString();
    const parsedNow = Date.parse(nowIso);
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const statePath = options.statePath || resolveStatePath(payload);
    const roots = payloadWorkspaceRoots(payload);

    if (event === 'SessionStart') {
      persistState(statePath, {
        baselineTime: nowIso,
        rendered: {},
        renderedAt: {},
        workspacePaths: roots,
      });
      return {};
    }

    if (event === 'PreInvocation') {
      const existing = readHookState(statePath);
      if (!existing) {
        const invocationNum = payload.invocationNum;
        const isFirst =
          invocationNum === undefined || invocationNum === null || invocationNum === 0;
        if (isFirst) {
          persistState(statePath, {
            baselineTime: nowIso,
            rendered: {},
            renderedAt: {},
            workspacePaths: roots,
          });
        }
        return {};
      }
      const bindingChanged = roots.length > 0 && !sameStringList(existing.workspacePaths, roots);
      const state = {
        ...existing,
        workspacePaths: roots.length > 0 ? roots : existing.workspacePaths,
      };
      return renderForEvent({
        payload,
        state,
        statePath,
        nowIso,
        nowMs,
        options,
        mode: 'pre',
        bindingChanged,
      });
    }

    if (event === 'PostInvocation') {
      const existing = readHookState(statePath);
      if (!existing) {
        // Never flood an old session with historical tasks: initialize and bail.
        persistState(statePath, {
          baselineTime: nowIso,
          rendered: {},
          renderedAt: {},
          workspacePaths: roots,
        });
        return {};
      }
      const bindingChanged = roots.length > 0 && !sameStringList(existing.workspacePaths, roots);
      const state = {
        ...existing,
        workspacePaths: roots.length > 0 ? roots : existing.workspacePaths,
      };
      return renderForEvent({
        payload,
        state,
        statePath,
        nowIso,
        nowMs,
        options,
        mode: 'post',
        bindingChanged,
      });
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
