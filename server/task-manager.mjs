import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DEFAULT_MAX_RESULT_CHARS, DEFAULT_WAIT_SECONDS } from './config-store.mjs';
import {
  atomicWriteJson,
  atomicWriteText,
  formatTimestamp,
  isProcessAlive,
  probeProcessTree as defaultProbeProcessTree,
  readJsonFile,
  startProcess,
  stripAnsi,
  truncateText,
  writeLog,
} from './exec-utils.mjs';
import { recordSession } from './session-store.mjs';

export const MAX_TASKS = 100;
export const DEFAULT_PROGRESS_INTERVAL_MS = 15000;
export const DEFAULT_LIVENESS_HEARTBEAT_MS = 15000;
export const DEFAULT_STALL_SECONDS = 180;
export const RECENT_ACTIONS_LIMIT = 8;
export const BRIEF_TITLE_MAX_CHARS = 80;
export const LIVE_OUTPUT_MAX_BYTES = 64 * 1024;
export const OUTPUT_HEARTBEAT_INTERVAL_MS = 1500;
export const OUTPUT_SNIPPET_MAX_CHARS = 160;
export const TASK_STATUSES = ['running', 'completed', 'failed', 'cancelled', 'interrupted'];
export const LIVE_LOG_PROMPT_MAX_CHARS = 8000;
export const LIVE_LOG_RESULT_MAX_CHARS = 16000;
export const LIVE_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const LIVE_LOG_MAX_FILES = 50;

export function tasksFilePath(dataDir) {
  return path.join(path.resolve(dataDir), 'tasks.json');
}

export function resultsDirPath(dataDir) {
  return path.join(path.resolve(dataDir), 'results');
}

export function liveLogsDirPath(dataDir) {
  return path.join(path.resolve(dataDir), 'live');
}

export function liveLogFilePath(dataDir, taskId) {
  const id = typeof taskId === 'string' ? taskId.trim() : '';
  if (!id || id.includes('/') || id.includes('\\') || id.includes('..')) return '';
  return path.join(liveLogsDirPath(dataDir), `${id}.log`);
}

/**
 * Keep at most `maxFiles` non-active live log files in `${dataDir}/live`,
 * deleting the oldest by mtime. Fail-open: never throws.
 */
export function pruneLiveLogs(dataDir, { maxFiles = LIVE_LOG_MAX_FILES, activeTaskIds = [] } = {}) {
  const removed = [];
  try {
    const dir = liveLogsDirPath(dataDir);
    if (!fs.existsSync(dir)) return removed;
    const limit =
      Number.isFinite(maxFiles) && maxFiles >= 0 ? Math.floor(maxFiles) : LIVE_LOG_MAX_FILES;
    const active = new Set(
      Array.isArray(activeTaskIds) ? activeTaskIds.map((id) => String(id)) : []
    );
    const entries = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.log')) continue;
      const taskKey = name.slice(0, -4);
      if (active.has(taskKey)) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile()) entries.push({ full, name, mtimeMs: stat.mtimeMs });
      } catch {
        // skip unreadable entry
      }
    }
    if (entries.length <= limit) return removed;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    for (const entry of entries.slice(0, entries.length - limit)) {
      try {
        fs.unlinkSync(entry.full);
        removed.push(entry.full);
      } catch {
        // ignore individual delete failure
      }
    }
  } catch {
    // fail-open
  }
  return removed;
}

export function taskResultFilePath(dataDir, taskId) {
  const id = typeof taskId === 'string' ? taskId.trim() : '';
  if (!id || id.includes('/') || id.includes('\\') || id.includes('..')) return '';
  return path.join(resultsDirPath(dataDir), `${id}.txt`);
}

function readTaskResultSidecar(dataDir, taskId) {
  const filePath = taskResultFilePath(dataDir, taskId);
  if (!filePath) return '';
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function writeTaskResultSidecar(dataDir, taskId, fullText) {
  if (typeof fullText !== 'string' || fullText.length === 0) return '';
  const filePath = taskResultFilePath(dataDir, taskId);
  if (!filePath) return '';
  try {
    atomicWriteText(filePath, fullText);
    return filePath;
  } catch {
    return '';
  }
}

function readResultFromLogFile(logFile) {
  if (typeof logFile !== 'string' || !logFile.trim()) return '';
  try {
    if (!fs.existsSync(logFile)) return '';
    const parsed = JSON.parse(fs.readFileSync(logFile, 'utf8'));
    if (parsed && typeof parsed.result === 'string' && parsed.result.length > 0) {
      return parsed.result;
    }
  } catch {
    // ignore unreadable log fallback
  }
  return '';
}

export function makeOutputSnippet(text) {
  const flat = stripAnsi(String(text || ''))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  return flat.length > OUTPUT_SNIPPET_MAX_CHARS
    ? flat.slice(0, OUTPUT_SNIPPET_MAX_CHARS)
    : flat;
}

function appendLiveOutput(liveTask, stream, text) {
  if (!text) return;
  const piece = stream === 'stderr' ? `\n[stderr] ${text}` : text;
  let next = `${liveTask.liveOutput || ''}${piece}`;
  if (Buffer.byteLength(next, 'utf8') > LIVE_OUTPUT_MAX_BYTES) {
    const tail = Buffer.from(next, 'utf8').subarray(-LIVE_OUTPUT_MAX_BYTES).toString('utf8');
    next = tail.replace(/^\uFFFD+/, '');
  }
  liveTask.liveOutput = next;
}

function makePromptPreview(prompt) {
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  if (!text) return '';
  const max = 8000;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatPromptForLiveLog(prompt) {
  const text = typeof prompt === 'string' ? prompt : '';
  if (text.length <= LIVE_LOG_PROMPT_MAX_CHARS) return text;
  return `${text.slice(0, LIVE_LOG_PROMPT_MAX_CHARS)}\n...[TRUNCATED: showing ${LIVE_LOG_PROMPT_MAX_CHARS} of ${text.length} chars]`;
}

function formatResultForLiveLog(text, maxChars, logFile) {
  const body = typeof text === 'string' ? text : '';
  if (body.length <= maxChars) return body;
  const hint = logFile ? `; full output saved to: ${logFile}` : '';
  return `${body.slice(0, maxChars)}\n...[TRUNCATED at ${maxChars} chars; original ${body.length} chars${hint}]`;
}

function buildLiveLogHeader(liveTask, prompt, pid) {
  const lines = [
    '=== AGY_PILOT_LIVE_LOG ===',
    `Task ID: ${liveTask.taskId}`,
    `Agent: ${liveTask.adapter.id} (${liveTask.adapter.name})`,
    `Model: ${liveTask.model || '(agent default)'}`,
    `Mode: ${liveTask.mode}`,
    `WorkDir: ${liveTask.workDir}`,
    `PID: ${pid ?? '(unknown)'}`,
    'Status: running',
    `Started At: ${liveTask.startedAt}`,
    `Brief: ${liveTask.briefTitle || '(none)'}`,
    '',
    '[Prompt / Brief]',
    formatPromptForLiveLog(prompt),
    '',
    '[Live Output]',
    '',
  ];
  return lines.join('\n');
}

function buildLiveLogSummaryBlock(summary) {
  const errorBody = summary.isError
    ? summary.error || summary.result || ''
    : summary.result || '';
  const body = formatResultForLiveLog(errorBody, LIVE_LOG_RESULT_MAX_CHARS, summary.logFile || '');
  const lines = [
    '',
    '[Summary]',
    `Status: ${summary.status}`,
    `Exit Code: ${summary.exitCode}`,
    `Duration: ${summary.durationMs}ms`,
    `Turns: ${summary.turns}`,
    `Session ID: ${summary.sessionId || ''}`,
    `JSON Log: ${summary.logFile || ''}`,
    '',
    '[Result / Error]',
    body || '(empty)',
    '',
  ];
  return `\n${lines.join('\n')}`;
}

function createLiveLogFile(
  liveTask,
  prompt,
  pid,
  { maxFiles = LIVE_LOG_MAX_FILES, activeTaskIds = [] } = {}
) {
  const dataDir = liveTask.dataDir;
  const filePath = liveLogFilePath(dataDir, liveTask.taskId);
  if (!filePath) return '';
  liveTask.liveLogFile = filePath;
  liveTask.liveLogBytes = 0;
  liveTask.liveLogTruncated = false;
  try {
    fs.mkdirSync(liveLogsDirPath(dataDir), { recursive: true });
    pruneLiveLogs(dataDir, {
      maxFiles,
      activeTaskIds: [liveTask.taskId, ...activeTaskIds],
    });
    const header = buildLiveLogHeader(liveTask, prompt, pid);
    fs.writeFileSync(filePath, header, 'utf8');
    liveTask.liveLogBytes = Buffer.byteLength(header, 'utf8');
  } catch {
    // Live log IO must fail open and never break task startup.
  }
  return filePath;
}

function appendLiveLog(liveTask, text) {
  if (!liveTask.liveLogFile || !text || liveTask.liveLogTruncated) return;
  try {
    const data = Buffer.from(text, 'utf8');
    const max = liveTask.liveLogMaxBytes;
    if (liveTask.liveLogBytes + data.length > max) {
      const remaining = Math.max(0, max - liveTask.liveLogBytes);
      const note = `\n[live log truncated at ${max} bytes; further output is not written to this file]\n`;
      const parts = [];
      if (remaining > 0) parts.push(data.subarray(0, remaining));
      parts.push(Buffer.from(note, 'utf8'));
      const chunk = Buffer.concat(parts);
      fs.appendFileSync(liveTask.liveLogFile, chunk);
      liveTask.liveLogBytes += chunk.length;
      liveTask.liveLogTruncated = true;
      return;
    }
    fs.appendFileSync(liveTask.liveLogFile, data);
    liveTask.liveLogBytes += data.length;
  } catch {
    // Live log IO must fail open.
  }
}

function collapseWhitespace(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanBriefLine(line) {
  let t = String(line || '').trim();
  t = t.replace(/^#{1,6}\s*/, '');
  t = t.replace(/^(?:[-*+]|\d+[.)])\s+/, '');
  t = t.replace(/^>\s*/, '');
  return collapseWhitespace(t);
}

/**
 * Extract a short (<= 80 chars) human-readable title from a task prompt or
 * prompt file path. Prefers explicit "# 调研任务：" / "# 执行任务：" heading
 * lines, otherwise falls back to the first non-empty line, then the prompt
 * file name.
 */
export function extractBriefTitle(prompt, promptFile = '') {
  const text = typeof prompt === 'string' ? prompt : '';
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let title = '';
  const taskHeadingRe = /^#{0,6}\s*(?:调研任务|执行任务)\s*[:：]\s*(.+)$/;
  for (const line of lines) {
    const match = line.match(taskHeadingRe);
    if (match && match[1].trim()) {
      title = cleanBriefLine(match[1]);
      if (title) break;
    }
  }
  if (!title && lines.length > 0) {
    title = cleanBriefLine(lines[0]);
  }
  if (!title && typeof promptFile === 'string' && promptFile.trim()) {
    title = path.basename(promptFile.trim());
  }
  if (title.length > BRIEF_TITLE_MAX_CHARS) {
    title = `${title.slice(0, BRIEF_TITLE_MAX_CHARS - 1).trimEnd()}…`;
  }
  return title;
}

/**
 * Normalize a filesystem path for category/filter comparison: forward slashes,
 * no duplicate or trailing separators, and lowercased for Windows-style paths
 * or when running on Windows.
 */
export function normalizePathForCompare(value) {
  if (typeof value !== 'string') return '';
  let s = value.trim();
  if (!s) return '';
  const windowsLike = /^[A-Za-z]:[\\/]/.test(s) || s.includes('\\');
  if (!windowsLike) {
    try {
      if (!path.isAbsolute(s)) s = path.resolve(s);
    } catch {
      // keep original text if resolution fails
    }
  }
  s = s.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  if (process.platform === 'win32' || windowsLike) s = s.toLowerCase();
  return s;
}

export function loadPersistedTasks(dataDir) {
  const filePath = tasksFilePath(dataDir);
  const res = readJsonFile(filePath);
  if (!res.exists || res.error) return [];
  const raw = Array.isArray(res.data?.tasks)
    ? res.data.tasks
    : Array.isArray(res.data)
      ? res.data
      : [];
  return raw.filter((item) => item && typeof item === 'object' && typeof item.taskId === 'string');
}

function upsertPersistedTask(dataDir, record) {
  try {
    const tasks = loadPersistedTasks(dataDir);
    const idx = tasks.findIndex((t) => t.taskId === record.taskId);
    if (idx >= 0) tasks.splice(idx, 1);
    tasks.unshift(record);
    tasks.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    atomicWriteJson(tasksFilePath(dataDir), { version: 1, tasks: tasks.slice(0, MAX_TASKS) });
  } catch {
    // Task persistence failure must not break live task execution.
  }
}

function findPersistedTask(dataDir, taskId) {
  const tasks = loadPersistedTasks(dataDir);
  return tasks.find((t) => t.taskId === taskId) || null;
}

function applyTruncation(fullText, maxResultChars, logFile) {
  const max =
    Number.isFinite(maxResultChars) && maxResultChars > 0
      ? Math.floor(maxResultChars)
      : DEFAULT_MAX_RESULT_CHARS;
  const cut = truncateText(fullText, max);
  let resultText = cut.text;
  if (cut.truncated) {
    resultText += `\n\n...[TRUNCATED at ${max} chars; original ${fullText.length} chars${
      logFile ? `; full output saved to: ${logFile}` : ''
    }]`;
  }
  return { resultText, truncated: cut.truncated };
}

function reformatSummary(entry, maxResultChars) {
  if (!maxResultChars || typeof entry.fullText !== 'string') return entry.summary;
  const { resultText, truncated } = applyTruncation(
    entry.fullText,
    maxResultChars,
    entry.summary.logFile
  );
  return {
    ...entry.summary,
    result: resultText,
    resultTruncated: truncated,
  };
}

function normalizeRecentActions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(-RECENT_ACTIONS_LIMIT)) {
    if (!item || typeof item !== 'object') continue;
    let at = '';
    if (typeof item.at === 'string' && item.at.trim()) {
      at = item.at.trim();
    } else if (typeof item.at === 'number' && Number.isFinite(item.at)) {
      at = new Date(item.at).toISOString();
    } else {
      at = new Date().toISOString();
    }
    const action = typeof item.action === 'string' ? item.action : String(item.action ?? '');
    out.push({ at, action });
  }
  return out;
}

function cloneLiveness(liveness) {
  if (!isPlainObject(liveness)) return null;
  return {
    ...liveness,
    activeChildren: Array.isArray(liveness.activeChildren)
      ? liveness.activeChildren.filter((c) => typeof c === 'string')
      : [],
  };
}

function liveTaskMonitorFields(liveTask) {
  return {
    outputMode: liveTask.outputMode === 'stream' ? 'stream' : 'buffered',
    currentAction: typeof liveTask.currentAction === 'string' ? liveTask.currentAction : '',
    recentActions: normalizeRecentActions(liveTask.recentActions),
    stepCount: Number.isFinite(liveTask.stepCount) ? liveTask.stepCount : 0,
    lastEventAt: typeof liveTask.lastEventAt === 'string' ? liveTask.lastEventAt : '',
    liveness: cloneLiveness(liveTask.liveness),
    stalled: liveTask.stalled === true,
    stalledSeconds: Number.isFinite(liveTask.stalledSeconds) ? liveTask.stalledSeconds : 0,
  };
}

function monitorFieldsFromRecord(record) {
  const rec = isPlainObject(record) ? record : {};
  const liveness = cloneLiveness(rec.liveness);
  const lastEventAt =
    typeof rec.lastEventAt === 'string' && rec.lastEventAt
      ? rec.lastEventAt
      : typeof rec.lastOutputAt === 'string'
        ? rec.lastOutputAt
        : '';
  const stalled =
    rec.stalled === true || (liveness !== null && liveness.state === 'stalled');
  return {
    outputMode: rec.outputMode === 'stream' ? 'stream' : 'buffered',
    currentAction: typeof rec.currentAction === 'string' ? rec.currentAction : '',
    recentActions: normalizeRecentActions(rec.recentActions),
    stepCount: Number.isFinite(rec.stepCount) ? rec.stepCount : 0,
    lastEventAt,
    liveness,
    stalled,
    stalledSeconds: Number.isFinite(rec.stalledSeconds) ? rec.stalledSeconds : 0,
  };
}

function buildRunningSnapshot(liveTask) {
  const stats = liveTask.handle.getStats();
  const limited = Number.isFinite(liveTask.timeoutSeconds) && liveTask.timeoutSeconds > 0;
  const remainingTimeoutMs = limited
    ? Math.max(0, liveTask.timeoutSeconds * 1000 - stats.elapsedMs)
    : null;
  return {
    status: 'running',
    running: true,
    isError: false,
    timedOut: false,
    cancelled: false,
    taskId: liveTask.taskId,
    agent: liveTask.adapter.id,
    agentName: liveTask.adapter.name,
    agentSelection: liveTask.agentSelection,
    model: liveTask.model || '',
    mode: liveTask.mode,
    workDir: liveTask.workDir,
    resumed: liveTask.isResume,
    briefTitle: liveTask.briefTitle || '',
    requestedSessionId: liveTask.requestedSessionId || '',
    liveLogFile: liveTask.liveLogFile || '',
    pid: stats.pid,
    startedAt: liveTask.startedAt,
    elapsedMs: stats.elapsedMs,
    timeoutSeconds: liveTask.timeoutSeconds,
    remainingTimeoutMs,
    stdoutBytes: stats.stdoutBytes,
    stderrBytes: stats.stderrBytes,
    lastOutputAt: stats.lastOutputAt ? new Date(stats.lastOutputAt).toISOString() : '',
    lastOutputAgeMs: stats.lastOutputAt ? Math.max(0, Date.now() - stats.lastOutputAt) : null,
    lastOutputSnippet: liveTask.lastOutputSnippet || '',
    ...liveTaskMonitorFields(liveTask),
  };
}

function buildPersistedRunningSnapshot(record) {
  const startedAt = record.startedAt || record.createdAt || '';
  const startedMs = Date.parse(startedAt);
  const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
  const timeoutSeconds =
    Number.isFinite(record.timeoutSeconds) && record.timeoutSeconds > 0 ? record.timeoutSeconds : 0;
  const remainingTimeoutMs =
    timeoutSeconds > 0 ? Math.max(0, timeoutSeconds * 1000 - elapsedMs) : null;
  const lastOutputAt = typeof record.lastOutputAt === 'string' ? record.lastOutputAt : '';
  const lastOutputMs = Date.parse(lastOutputAt);
  return {
    status: 'running',
    running: true,
    isError: false,
    timedOut: false,
    cancelled: false,
    taskId: record.taskId,
    agent: record.agent || '',
    agentName: record.agentName || record.agent || '',
    agentSelection: record.agentSelection || '',
    model: record.model || '',
    mode: record.mode || '',
    workDir: record.workDir || '',
    resumed: Boolean(record.resumed),
    briefTitle: record.briefTitle || '',
    requestedSessionId: record.requestedSessionId || '',
    liveLogFile: record.liveLogFile || '',
    pid: typeof record.pid === 'number' ? record.pid : null,
    startedAt,
    elapsedMs,
    timeoutSeconds,
    remainingTimeoutMs,
    stdoutBytes: Number.isFinite(record.stdoutBytes) ? record.stdoutBytes : 0,
    stderrBytes: Number.isFinite(record.stderrBytes) ? record.stderrBytes : 0,
    lastOutputAt,
    lastOutputAgeMs: lastOutputAt && Number.isFinite(lastOutputMs) ? Math.max(0, Date.now() - lastOutputMs) : null,
    lastOutputSnippet: record.lastOutputSnippet || '',
    ...monitorFieldsFromRecord(record),
  };
}

function persistedToListSnapshotRecord(record) {
  const base = compactTaskRecord(record);
  if (!record || record.status === 'running') {
    const running = buildPersistedRunningSnapshot(record || {});
    return {
      ...base,
      ...running,
      createdAt: record.createdAt || record.startedAt || base.createdAt,
      updatedAt: record.updatedAt || running.startedAt,
      finishedAt: '',
      outputPreview: running.lastOutputSnippet || '',
    };
  }
  const out = { ...base };
  if (Number.isFinite(record.stdoutBytes)) out.stdoutBytes = record.stdoutBytes;
  if (Number.isFinite(record.stderrBytes)) out.stderrBytes = record.stderrBytes;
  if (record.lastOutputAt) out.lastOutputAt = record.lastOutputAt;
  if (record.lastOutputSnippet) {
    out.lastOutputSnippet = record.lastOutputSnippet;
    out.outputPreview = record.lastOutputSnippet;
  } else if (out.error) {
    out.outputPreview = makeOutputSnippet(out.error);
  }
  if (record.agentSelection) out.agentSelection = record.agentSelection;
  return out;
}

function liveTaskToSnapshotRecord(liveTask) {
  const stats = liveTask.handle.getStats();
  const timeoutSeconds =
    Number.isFinite(liveTask.timeoutSeconds) && liveTask.timeoutSeconds > 0
      ? liveTask.timeoutSeconds
      : 0;
  const remainingTimeoutMs =
    timeoutSeconds > 0 ? Math.max(0, timeoutSeconds * 1000 - stats.elapsedMs) : null;
  const lastOutputAt = stats.lastOutputAt ? new Date(stats.lastOutputAt).toISOString() : '';
  const updatedAt = lastOutputAt || liveTask.startedAt;
  return {
    taskId: liveTask.taskId,
    status: 'running',
    running: true,
    isError: false,
    timedOut: false,
    cancelled: false,
    agent: liveTask.adapter.id,
    agentName: liveTask.adapter.name,
    agentSelection: liveTask.agentSelection || '',
    model: liveTask.model || '',
    mode: liveTask.mode,
    workDir: liveTask.workDir,
    resumed: Boolean(liveTask.isResume),
    briefTitle: liveTask.briefTitle || '',
    createdAt: liveTask.createdAt || liveTask.startedAt,
    updatedAt,
    startedAt: liveTask.startedAt,
    finishedAt: '',
    sessionId: liveTask.requestedSessionId || '',
    requestedSessionId: liveTask.requestedSessionId || '',
    liveLogFile: liveTask.liveLogFile || '',
    pid: stats.pid,
    elapsedMs: stats.elapsedMs,
    timeoutSeconds,
    remainingTimeoutMs,
    stdoutBytes: stats.stdoutBytes,
    stderrBytes: stats.stderrBytes,
    lastOutputAt,
    lastOutputSnippet: liveTask.lastOutputSnippet || '',
    outputPreview: liveTask.lastOutputSnippet || '',
    promptPreview: liveTask.promptPreview || '',
    ...liveTaskMonitorFields(liveTask),
  };
}

function buildInterruptedSummary(record) {
  return {
    ok: false,
    status: 'interrupted',
    running: false,
    cancelled: false,
    taskId: record.taskId,
    agent: record.agent || '',
    agentName: record.agentName || record.agent || '',
    agentSelection: record.agentSelection || '',
    model: record.model || '',
    mode: record.mode || '',
    workDir: record.workDir || '',
    sessionId: record.requestedSessionId || '',
    nativeSession: false,
    resumed: Boolean(record.resumed),
    turns: 0,
    exitCode: -1,
    timedOut: false,
    isError: true,
    error:
      'Task was started by a previous AGY Pilot server process that is no longer running. Inspect workspace state or dispatch a new task.',
    durationMs: 0,
    logFile: '',
    liveLogFile: record.liveLogFile || '',
    costUsd: null,
    usage: null,
    result: '',
    resultChars: 0,
    resultTruncated: false,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compactTaskRecord(record) {
  const summary = isPlainObject(record.summary) ? record.summary : null;
  const status = typeof record.status === 'string' ? record.status : '';
  const createdAt = record.createdAt || record.startedAt || '';
  const startedAt = record.startedAt || createdAt;
  const updatedAt = record.updatedAt || record.finishedAt || startedAt;
  const out = {
    taskId: record.taskId,
    status,
    agent: record.agent || (summary && summary.agent) || '',
    agentName: record.agentName || (summary && summary.agentName) || record.agent || '',
    model: record.model || (summary && summary.model) || '',
    mode: record.mode || (summary && summary.mode) || '',
    workDir: record.workDir || (summary && summary.workDir) || '',
    resumed: Boolean(record.resumed ?? (summary ? summary.resumed : false)),
    briefTitle: typeof record.briefTitle === 'string' ? record.briefTitle : '',
    createdAt,
    updatedAt,
    startedAt,
    finishedAt: record.finishedAt || (summary ? updatedAt : ''),
    sessionId: (summary && summary.sessionId) || record.requestedSessionId || record.sessionId || '',
    logFile: (summary && summary.logFile) || record.logFile || '',
    liveLogFile: record.liveLogFile || (summary && summary.liveLogFile) || '',
    ...monitorFieldsFromRecord(record),
  };
  if (Number.isFinite(record.stdoutBytes)) out.stdoutBytes = record.stdoutBytes;
  if (Number.isFinite(record.stderrBytes)) out.stderrBytes = record.stderrBytes;
  if (typeof record.lastOutputAt === 'string' && record.lastOutputAt) out.lastOutputAt = record.lastOutputAt;
  if (typeof record.lastOutputSnippet === 'string' && record.lastOutputSnippet) {
    out.lastOutputSnippet = record.lastOutputSnippet;
  }
  if (typeof record.pid === 'number') out.pid = record.pid;
  if (Number.isFinite(record.timeoutSeconds)) out.timeoutSeconds = record.timeoutSeconds;
  if (summary) {
    if (Number.isFinite(summary.durationMs)) out.durationMs = summary.durationMs;
    if (Number.isFinite(summary.turns)) out.turns = summary.turns;
    if (Number.isFinite(summary.exitCode)) out.exitCode = summary.exitCode;
    if (typeof summary.timedOut === 'boolean') out.timedOut = summary.timedOut;
    if (typeof summary.isError === 'boolean') out.isError = summary.isError;
    if (typeof summary.ok === 'boolean') out.ok = summary.ok;
    if (summary.error) out.error = String(summary.error);
    if (summary.costUsd !== undefined) out.costUsd = summary.costUsd;
    if (summary.usage !== undefined) out.usage = summary.usage;
    if (typeof summary.resultTruncated === 'boolean') out.resultTruncated = summary.resultTruncated;
    if (Number.isFinite(summary.resultChars)) out.resultChars = summary.resultChars;
  } else if (status === 'running') {
    if (Number.isFinite(record.elapsedMs)) out.elapsedMs = record.elapsedMs;
    if (typeof record.pid === 'number') out.pid = record.pid;
    if (Number.isFinite(record.timeoutSeconds)) out.timeoutSeconds = record.timeoutSeconds;
  }
  return out;
}

function liveTaskToListRecord(liveTask) {
  const stats = liveTask.handle.getStats();
  const lastOutputAt = stats.lastOutputAt ? new Date(stats.lastOutputAt).toISOString() : '';
  return {
    taskId: liveTask.taskId,
    status: 'running',
    agent: liveTask.adapter.id,
    agentName: liveTask.adapter.name,
    model: liveTask.model || '',
    mode: liveTask.mode,
    workDir: liveTask.workDir,
    resumed: Boolean(liveTask.isResume),
    briefTitle: liveTask.briefTitle || '',
    createdAt: liveTask.createdAt || liveTask.startedAt,
    updatedAt: lastOutputAt || liveTask.startedAt,
    startedAt: liveTask.startedAt,
    requestedSessionId: liveTask.requestedSessionId || '',
    elapsedMs: stats.elapsedMs,
    pid: stats.pid,
    stdoutBytes: stats.stdoutBytes,
    stderrBytes: stats.stderrBytes,
    lastOutputAt,
    lastOutputSnippet: liveTask.lastOutputSnippet || '',
    liveLogFile: liveTask.liveLogFile || '',
    timeoutSeconds: liveTask.timeoutSeconds,
    summary: null,
    ...liveTaskMonitorFields(liveTask),
  };
}

export function createTaskManager({
  dataDir,
  progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
  outputHeartbeatMs = OUTPUT_HEARTBEAT_INTERVAL_MS,
  liveLogMaxBytes = LIVE_LOG_MAX_BYTES,
  liveLogMaxFiles = LIVE_LOG_MAX_FILES,
  probeProcessTree,
  heartbeatIntervalMs = DEFAULT_LIVENESS_HEARTBEAT_MS,
  stallSeconds,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const liveTasks = new Map();
  const completedCache = new Map();
  const effectiveHeartbeatMs =
    Number.isFinite(outputHeartbeatMs) && outputHeartbeatMs > 0
      ? outputHeartbeatMs
      : OUTPUT_HEARTBEAT_INTERVAL_MS;
  const effectiveLiveLogMaxBytes =
    Number.isFinite(liveLogMaxBytes) && liveLogMaxBytes > 0
      ? Math.floor(liveLogMaxBytes)
      : LIVE_LOG_MAX_BYTES;
  const effectiveLiveLogMaxFiles =
    Number.isFinite(liveLogMaxFiles) && liveLogMaxFiles >= 0
      ? Math.floor(liveLogMaxFiles)
      : LIVE_LOG_MAX_FILES;
  const envStallSeconds = Number(process.env.AGY_PILOT_STALL_SECONDS);
  const defaultStallSeconds =
    Number.isFinite(envStallSeconds) && envStallSeconds > 0
      ? envStallSeconds
      : DEFAULT_STALL_SECONDS;
  const effectiveStallSeconds =
    Number.isFinite(stallSeconds) && stallSeconds >= 0 ? stallSeconds : defaultStallSeconds;
  const effectiveLivenessHeartbeatMs =
    heartbeatIntervalMs === 0
      ? 0
      : Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0
        ? heartbeatIntervalMs
        : DEFAULT_LIVENESS_HEARTBEAT_MS;
  const effectiveProbeProcessTree =
    typeof probeProcessTree === 'function' ? probeProcessTree : defaultProbeProcessTree;

  function rememberCompleted(taskId, entry) {
    completedCache.set(taskId, entry);
    if (completedCache.size > MAX_TASKS) {
      const oldestKey = completedCache.keys().next().value;
      if (oldestKey !== undefined) completedCache.delete(oldestKey);
    }
  }

  function noteLiveActivity(liveTask, atMs = Date.now()) {
    if (!liveTask) return;
    liveTask.lastEventAtMs = atMs;
    liveTask.lastEventAt = new Date(atMs).toISOString();
    liveTask.inactiveProbeCount = 0;
    liveTask.stalled = false;
    liveTask.stalledSeconds = 0;
  }

  function syncStreamState(liveTask, state, events = 0) {
    if (!state || typeof state !== 'object') return;
    if (typeof state.currentAction === 'string') liveTask.currentAction = state.currentAction;
    if (Array.isArray(state.recentActions)) {
      liveTask.recentActions = normalizeRecentActions(state.recentActions);
    }
    if (Number.isFinite(state.stepCount)) liveTask.stepCount = state.stepCount;
    let eventMs = NaN;
    const rawAt = state.lastEventAt;
    if (typeof rawAt === 'number' && Number.isFinite(rawAt)) eventMs = rawAt;
    else if (typeof rawAt === 'string' && rawAt.trim() && Number.isFinite(Date.parse(rawAt))) {
      eventMs = Date.parse(rawAt);
    }
    if (Number.isFinite(eventMs)) {
      liveTask.lastEventAtMs = eventMs;
      liveTask.lastEventAt = new Date(eventMs).toISOString();
    }
    if (events > 0) {
      if (!Number.isFinite(eventMs)) noteLiveActivity(liveTask, Date.now());
      else {
        liveTask.inactiveProbeCount = 0;
        liveTask.stalled = false;
        liveTask.stalledSeconds = 0;
      }
    }
  }

  function finalizeStreamParser(liveTask) {
    const parser = liveTask?.streamParser;
    if (!parser || typeof parser.finalize !== 'function') return;
    try {
      const fin = parser.finalize();
      if (!fin || typeof fin !== 'object') return;
      const logLines = Array.isArray(fin.logLines) ? fin.logLines : [];
      if (logLines.length) {
        const joined = `${logLines.join('\n')}\n`;
        appendLiveLog(liveTask, joined);
        appendLiveOutput(liveTask, 'stdout', joined);
      }
      const state = fin.state && typeof fin.state === 'object' ? fin.state : fin;
      syncStreamState(liveTask, state, 0);
    } catch {
      // Parser finalization must fail open.
    }
  }

  function liveTaskPid(liveTask) {
    try {
      const stats = liveTask.handle?.getStats?.();
      if (stats && Number.isInteger(stats.pid) && stats.pid > 0) return stats.pid;
    } catch {
      // fall through to stored pid
    }
    return Number.isInteger(liveTask.pid) && liveTask.pid > 0 ? liveTask.pid : null;
  }

  async function sampleLiveness(liveTask) {
    if (!liveTask || liveTask.settled) return liveTask?.liveness || null;
    if (liveTask.livenessSamplePromise) return liveTask.livenessSamplePromise;
    const run = (async () => {
      const pid = liveTaskPid(liveTask);
      let probe = null;
      if (pid) {
        try {
          probe = await effectiveProbeProcessTree(pid);
        } catch {
          probe = null;
        }
      }
      const now = Date.now();
      const sampledAtFallback = new Date(now).toISOString();
      if (!probe || typeof probe !== 'object') {
        probe = {
          alive: Boolean(pid),
          available: false,
          childCount: 0,
          activeChildren: [],
          cpuTimeMs: null,
          memoryBytes: null,
          sampledAt: sampledAtFallback,
        };
      }
      const sampledAt =
        typeof probe.sampledAt === 'string' && probe.sampledAt
          ? probe.sampledAt
          : sampledAtFallback;

      if (probe.alive === false) {
        if (Number.isFinite(probe.cpuTimeMs)) liveTask.lastCpuTimeMs = probe.cpuTimeMs;
        liveTask.inactiveProbeCount = 0;
        liveTask.stalled = false;
        liveTask.stalledSeconds = 0;
        liveTask.liveness = {
          alive: false,
          available: true,
          state: 'idle',
          childCount: 0,
          activeChildren: [],
          cpuDeltaMs: 0,
          memoryBytes: 0,
          sampledAt,
        };
        return liveTask.liveness;
      }

      const available = probe.available !== false;
      const cpuTimeMs = Number.isFinite(probe.cpuTimeMs) ? probe.cpuTimeMs : null;
      let cpuDeltaMs = null;
      if (cpuTimeMs !== null) {
        if (Number.isFinite(liveTask.lastCpuTimeMs)) {
          cpuDeltaMs = Math.max(0, cpuTimeMs - liveTask.lastCpuTimeMs);
        }
        liveTask.lastCpuTimeMs = cpuTimeMs;
      }
      const childCount = Number.isFinite(probe.childCount)
        ? Math.max(0, Math.floor(probe.childCount))
        : 0;
      const activeChildren = Array.isArray(probe.activeChildren)
        ? probe.activeChildren.filter((c) => typeof c === 'string').slice(0, 6)
        : [];
      const lastEventMs =
        liveTask.lastEventAtMs > 0
          ? liveTask.lastEventAtMs
          : Number.isFinite(liveTask.startedAtMs)
            ? liveTask.startedAtMs
            : now;
      const silentMs = Math.max(0, now - lastEventMs);
      const stallMs = effectiveStallSeconds * 1000;

      let state;
      if (
        silentMs < stallMs ||
        (cpuDeltaMs !== null && cpuDeltaMs > 0) ||
        childCount > 0
      ) {
        liveTask.inactiveProbeCount = 0;
        liveTask.stalled = false;
        liveTask.stalledSeconds = 0;
        state = 'active';
      } else if (!available) {
        liveTask.inactiveProbeCount = 0;
        liveTask.stalled = false;
        liveTask.stalledSeconds = 0;
        state = 'idle';
      } else if (cpuDeltaMs === null) {
        // First available sample (baseline only): inconclusive, never stalled.
        liveTask.inactiveProbeCount = 0;
        liveTask.stalled = false;
        liveTask.stalledSeconds = 0;
        state = 'idle';
      } else {
        liveTask.inactiveProbeCount = (liveTask.inactiveProbeCount || 0) + 1;
        if (liveTask.inactiveProbeCount >= 2) {
          liveTask.stalled = true;
          liveTask.stalledSeconds = Math.max(1, Math.floor(silentMs / 1000));
          state = 'stalled';
        } else {
          liveTask.stalled = false;
          liveTask.stalledSeconds = 0;
          state = 'idle';
        }
      }

      liveTask.liveness = {
        alive: true,
        available,
        state,
        childCount,
        activeChildren,
        cpuDeltaMs,
        memoryBytes: Number.isFinite(probe.memoryBytes) ? probe.memoryBytes : null,
        sampledAt,
      };
      return liveTask.liveness;
    })();
    const tracked = run.then((value) => {
      liveTask.livenessSampledWallMs = Date.now();
      return value;
    });
    liveTask.livenessSamplePromise = tracked;
    try {
      return await tracked;
    } finally {
      if (liveTask.livenessSamplePromise === tracked) liveTask.livenessSamplePromise = null;
    }
  }

  function stopLivenessHeartbeat(liveTask) {
    if (liveTask && liveTask.heartbeatTimer) {
      clearInterval(liveTask.heartbeatTimer);
      liveTask.heartbeatTimer = null;
    }
  }

  function startLivenessHeartbeat(liveTask) {
    if (effectiveLivenessHeartbeatMs <= 0 || !liveTask || liveTask.settled) return;
    const timer = setInterval(() => {
      if (liveTask.settled) {
        stopLivenessHeartbeat(liveTask);
        return;
      }
      sampleLiveness(liveTask)
        .then(() => {
          if (!liveTask.settled) persistRunningHeartbeat(liveTask);
        })
        .catch(() => {
          // Liveness sampling must never break a running task.
        });
    }, effectiveLivenessHeartbeatMs);
    if (typeof timer.unref === 'function') timer.unref();
    liveTask.heartbeatTimer = timer;
  }

  function persistRunningHeartbeat(liveTask) {
    if (!liveTask || liveTask.settled || !liveTask.handle) return;
    liveTask.lastOutputPersistAt = Date.now();
    const stats = liveTask.handle.getStats();
    const now = new Date().toISOString();
    try {
      const tasks = loadPersistedTasks(resolvedDataDir);
      const idx = tasks.findIndex((t) => t.taskId === liveTask.taskId);
      if (idx < 0 || tasks[idx].status !== 'running') return;
      const updated = {
        ...tasks[idx],
        ...liveTaskMonitorFields(liveTask),
        stdoutBytes: stats.stdoutBytes,
        stderrBytes: stats.stderrBytes,
        lastOutputAt: stats.lastOutputAt ? new Date(stats.lastOutputAt).toISOString() : '',
        lastOutputSnippet: liveTask.lastOutputSnippet || '',
        updatedAt: now,
      };
      tasks.splice(idx, 1);
      tasks.unshift(updated);
      tasks.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      atomicWriteJson(tasksFilePath(resolvedDataDir), { version: 1, tasks: tasks.slice(0, MAX_TASKS) });
    } catch {
      // Heartbeat persistence is best-effort.
    }
  }

  async function waitForSampleWithTimeout(promise, timeoutMs = 150) {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve(promise).then(
          () => ({ timedOut: false }),
          () => ({ timedOut: false })
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function refreshRunningSnapshot(liveTask, pendingSample = null) {
    let sampleTimedOut = false;
    if (pendingSample) {
      const result = await waitForSampleWithTimeout(pendingSample);
      sampleTimedOut = Boolean(result && result.timedOut);
    }
    try {
      const needsFresh =
        !liveTask.liveness || Date.now() - (liveTask.livenessSampledWallMs || 0) > 1000;
      if (!liveTask.settled && !sampleTimedOut && needsFresh) {
        const result = await waitForSampleWithTimeout(sampleLiveness(liveTask));
        sampleTimedOut = Boolean(result && result.timedOut);
      }
    } catch {
      // fail open
    }
    if (!liveTask.liveness && sampleTimedOut) {
      const pid = liveTaskPid(liveTask);
      liveTask.liveness = {
        alive: Boolean(pid && isProcessAlive(pid)),
        available: false,
        state: 'idle',
        childCount: 0,
        activeChildren: [],
        cpuDeltaMs: null,
        memoryBytes: null,
        sampledAt: new Date().toISOString(),
      };
      liveTask.livenessSampledWallMs = Date.now();
    }
    try {
      if (!liveTask.settled) persistRunningHeartbeat(liveTask);
    } catch {
      // best-effort persistence
    }
    return buildRunningSnapshot(liveTask);
  }

  function scheduleOutputHeartbeat(liveTask) {
    if (!liveTask || liveTask.settled) return;
    const now = Date.now();
    const elapsed = now - (liveTask.lastOutputPersistAt || 0);
    if (elapsed >= effectiveHeartbeatMs) {
      persistRunningHeartbeat(liveTask);
      return;
    }
    if (liveTask.outputHeartbeatTimer) return;
    const delay = Math.max(1, effectiveHeartbeatMs - elapsed);
    liveTask.outputHeartbeatTimer = setTimeout(() => {
      liveTask.outputHeartbeatTimer = null;
      if (!liveTask.settled && liveTask.handle) persistRunningHeartbeat(liveTask);
    }, delay);
    if (typeof liveTask.outputHeartbeatTimer.unref === 'function') {
      liveTask.outputHeartbeatTimer.unref();
    }
  }

  function handleOutputChunk(liveTask, stream, chunk) {
    if (!chunk || !chunk.length) return;
    const decoder = liveTask.decoders?.[stream];
    const text = decoder ? decoder.write(chunk) : Buffer.from(chunk).toString('utf8');
    if (!text) return;
    const parser = liveTask.streamParser;
    if (parser && typeof parser.push === 'function') {
      if (stream === 'stderr') {
        appendLiveOutput(liveTask, 'stderr', text);
        appendLiveLog(liveTask, `[stderr] ${text}`);
        const snippet = makeOutputSnippet(text);
        if (snippet) liveTask.lastOutputSnippet = snippet;
        const now = Date.now();
        liveTask.lastOutputAtMs = now;
        noteLiveActivity(liveTask, now);
        scheduleOutputHeartbeat(liveTask);
        return;
      }
      let result = null;
      try {
        result = parser.push(text, stream);
      } catch {
        result = null;
      }
      const logLines = result && Array.isArray(result.logLines) ? result.logLines : [];
      if (logLines.length) {
        const joined = `${logLines.join('\n')}\n`;
        appendLiveLog(liveTask, joined);
        appendLiveOutput(liveTask, 'stdout', joined);
        const snippet = makeOutputSnippet(logLines.join(' '));
        if (snippet) liveTask.lastOutputSnippet = snippet;
      }
      const events = result && Number.isFinite(result.events) ? result.events : 0;
      const state =
        result && result.state && typeof result.state === 'object'
          ? result.state
          : typeof parser.getState === 'function'
            ? parser.getState()
            : null;
      syncStreamState(liveTask, state, events);
      if (events > 0 || logLines.length > 0) {
        if (!Number.isFinite(liveTask.lastEventAtMs) || liveTask.lastEventAtMs <= 0) {
          noteLiveActivity(liveTask, Date.now());
        } else {
          liveTask.inactiveProbeCount = 0;
          liveTask.stalled = false;
          liveTask.stalledSeconds = 0;
        }
      }
      liveTask.lastOutputAtMs = Date.now();
      scheduleOutputHeartbeat(liveTask);
      return;
    }
    // Buffered mode: keep raw output in the live log and mark activity.
    appendLiveOutput(liveTask, stream, text);
    appendLiveLog(liveTask, stream === 'stderr' ? `[stderr] ${text}` : text);
    const snippet = makeOutputSnippet(text);
    if (snippet) liveTask.lastOutputSnippet = snippet;
    const now = Date.now();
    liveTask.lastOutputAtMs = now;
    noteLiveActivity(liveTask, now);
    scheduleOutputHeartbeat(liveTask);
  }

  function formatPersistedCompletedSummary(persisted, maxResultChars) {
    const summary = isPlainObject(persisted.summary) ? { ...persisted.summary } : {};
    let fullText = typeof summary.result === 'string' ? summary.result : '';
    if (!fullText) {
      fullText =
        readTaskResultSidecar(resolvedDataDir, persisted.taskId) ||
        readResultFromLogFile(summary.logFile);
    }
    if (!fullText) return summary;
    if (
      Number.isFinite(maxResultChars) &&
      maxResultChars > 0
    ) {
      const cut = applyTruncation(fullText, maxResultChars, summary.logFile || '');
      summary.result = cut.resultText;
      summary.resultTruncated = cut.truncated;
    } else if (!summary.result) {
      const cut = applyTruncation(fullText, DEFAULT_MAX_RESULT_CHARS, summary.logFile || '');
      summary.result = cut.resultText;
      summary.resultTruncated = cut.truncated;
    }
    if (!Number.isFinite(summary.resultChars) || summary.resultChars === 0) {
      summary.resultChars = fullText.length;
    }
    return summary;
  }

  function readPersistedCompletedEntry(persisted, maxResultChars) {
    return {
      running: false,
      aborted: false,
      summary: formatPersistedCompletedSummary(persisted, maxResultChars),
      label: persisted.label || 'AGY_PILOT_DISPATCH',
    };
  }

  function waitForAbortableDelay(ms, signal) {
    return new Promise((resolve) => {
      let timer = null;
      let onAbort = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal?.aborted) {
        resolve({ kind: 'aborted' });
        return;
      }
      timer = setTimeout(() => {
        cleanup();
        resolve({ kind: 'tick' });
      }, Math.max(1, ms));
      if (signal) {
        onAbort = () => {
          cleanup();
          resolve({ kind: 'aborted' });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async function startTask({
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
    sessionId,
    isResume,
    previousSession,
    agentSelection,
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
      dataDir: resolvedDataDir,
    };

    const built = await adapter.buildCommand(ctx);
    const effectiveTimeoutSeconds =
      typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
        ? timeoutSeconds
        : 0;
    const taskId = `task-${formatTimestamp()}-${crypto.randomBytes(4).toString('hex')}`;
    const startedAt = new Date().toISOString();
    const briefTitle = extractBriefTitle(prompt, promptFile);
    const label = isResume ? 'AGY_PILOT_RESUME' : 'AGY_PILOT_DISPATCH';
    const outputMode =
      adapter.supportsStreaming ||
      adapter.capabilities?.supportsStreaming ||
      typeof adapter.createStreamParser === 'function'
        ? 'stream'
        : 'buffered';
    let streamParser = null;
    if (typeof adapter.createStreamParser === 'function') {
      try {
        streamParser = adapter.createStreamParser();
      } catch {
        streamParser = null;
      }
    }

    const liveTask = {
      taskId,
      label,
      adapter,
      workDir,
      mode,
      model: model || '',
      briefTitle,
      promptPreview: makePromptPreview(prompt),
      createdAt: startedAt,
      isResume: Boolean(isResume),
      requestedSessionId: sessionId || '',
      previousSession: previousSession || null,
      agentSelection: agentSelection || '',
      timeoutSeconds: effectiveTimeoutSeconds,
      maxResultChars,
      startedAt,
      startedAtMs: Date.parse(startedAt) || Date.now(),
      handle: null,
      pid: null,
      settled: false,
      finished: null,
      donePromise: null,
      outputMode,
      streamParser,
      currentAction: '',
      recentActions: [],
      stepCount: 0,
      lastEventAt: '',
      lastEventAtMs: 0,
      liveness: null,
      stalled: false,
      stalledSeconds: 0,
      inactiveProbeCount: 0,
      lastCpuTimeMs: null,
      livenessSamplePromise: null,
      livenessSampledWallMs: 0,
      heartbeatTimer: null,
      liveOutput: '',
      lastOutputSnippet: '',
      liveLogFile: '',
      liveLogBytes: 0,
      liveLogTruncated: false,
      liveLogMaxBytes: effectiveLiveLogMaxBytes,
      dataDir: resolvedDataDir,
      lastOutputPersistAt: 0,
      lastOutputAtMs: 0,
      outputHeartbeatTimer: null,
      decoders: { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') },
    };

    let handle;
    try {
      handle = startProcess({
        command: built.command,
        args: built.args || [],
        cwd: built.cwd || workDir,
        env: { ...(built.env || {}), AGY_PILOT_WORKER: '1' },
        stdin: typeof built.stdin === 'string' ? built.stdin : undefined,
        timeoutSeconds: effectiveTimeoutSeconds,
        onOutput: ({ stream, chunk }) => handleOutputChunk(liveTask, stream, chunk),
      });
    } catch (err) {
      if (built && typeof built.cleanup === 'function') {
        try {
          await built.cleanup();
        } catch {
          // ignore
        }
      }
      throw err;
    }
    liveTask.handle = handle;
    liveTask.pid = handle.pid;

    createLiveLogFile(liveTask, prompt, handle.pid, {
      maxFiles: effectiveLiveLogMaxFiles,
      activeTaskIds: [...liveTasks.keys()],
    });

    liveTasks.set(taskId, liveTask);
    upsertPersistedTask(resolvedDataDir, {
      taskId,
      status: 'running',
      serverPid: process.pid,
      pid: handle.pid,
      agent: adapter.id,
      agentName: adapter.name,
      agentSelection: liveTask.agentSelection,
      model: liveTask.model,
      mode,
      workDir,
      resumed: liveTask.isResume,
      briefTitle: liveTask.briefTitle,
      createdAt: liveTask.createdAt,
      requestedSessionId: liveTask.requestedSessionId,
      liveLogFile: liveTask.liveLogFile,
      timeoutSeconds: effectiveTimeoutSeconds,
      label,
      startedAt,
      updatedAt: startedAt,
      finishedAt: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      lastOutputAt: '',
      lastOutputSnippet: '',
      summary: null,
      ...liveTaskMonitorFields(liveTask),
    });
    startLivenessHeartbeat(liveTask);

    liveTask.donePromise = (async () => {
      let run;
      let parsed;
      try {
        run = await handle.promise;
        finalizeStreamParser(liveTask);
        try {
          parsed = adapter.parseOutput({
            stdout: run.stdout,
            stderr: run.stderr,
            exitCode: run.exitCode,
            ctx,
            command: built,
            timedOut: run.timedOut,
            spawnError: run.spawnError,
          });
        } catch (parseErr) {
          parsed = {
            text: (run.stdout || '').trim() || (run.stderr || '').trim(),
            sessionId: ctx.sessionId || '',
            isError: true,
            error: `Failed to parse output from "${adapter.id}": ${parseErr?.message || parseErr}`,
          };
        }

        if (run.cancelled) {
          parsed.isError = true;
          parsed.error = 'Task was cancelled by caller.';
        } else if (run.timedOut) {
          parsed.isError = true;
          parsed.error = `Execution timed out after ${effectiveTimeoutSeconds}s and the process tree was terminated.`;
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

      const isCancelled = Boolean(run.cancelled);
      const isError =
        Boolean(parsed.isError) ||
        run.exitCode !== 0 ||
        Boolean(run.timedOut) ||
        isCancelled ||
        Boolean(run.spawnError);
      let error = parsed.error || '';
      if (isError && !error) {
        if (isCancelled) error = 'Task was cancelled by caller.';
        else if (run.spawnError) error = `Failed to start "${built.command}": ${run.spawnError.message}`;
        else if (run.timedOut) error = `Execution timed out after ${effectiveTimeoutSeconds}s.`;
        else error = (run.stderr || '').trim().slice(0, 500) || `Agent exited with code ${run.exitCode}`;
      }

      const supportsResume = adapter.supportsSessionResume !== false;
      const parsedSid =
        parsed.sessionId && String(parsed.sessionId).trim() ? String(parsed.sessionId).trim() : '';
      const nativeSession = supportsResume && Boolean(parsedSid);
      const nativeId = nativeSession ? parsedSid : '';
      const previousKey = previousSession?.sessionId || '';
      const storedId = isResume
        ? previousKey || nativeId || `local-${crypto.randomBytes(6).toString('hex')}`
        : nativeId || `local-${crypto.randomBytes(6).toString('hex')}`;
      const turns = isResume ? (previousSession?.turns || 0) + 1 : 1;
      const status = isCancelled ? 'cancelled' : isError ? 'failed' : 'completed';

      let logFile = '';
      try {
        logFile = writeLog(resolvedDataDir, adapter.id, {
          timestamp: new Date().toISOString(),
          taskId,
          status,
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
          cancelled: isCancelled,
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
      const { resultText, truncated } = applyTruncation(fullText, maxResultChars, logFile);
      // Persist the full result body outside tasks.json (sidecar) so other
      // processes can recover it without bloating tasks.json.
      writeTaskResultSidecar(resolvedDataDir, taskId, fullText);

      const summary = {
        ok: !isError,
        status,
        running: false,
        cancelled: isCancelled,
        taskId,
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
        liveLogFile: liveTask.liveLogFile || '',
        costUsd: parsed.costUsd !== undefined ? parsed.costUsd : null,
        usage: parsed.usage !== undefined ? parsed.usage : null,
        result: resultText,
        resultChars: fullText.length,
        resultTruncated: truncated,
      };
      if (liveTask.agentSelection) summary.agentSelection = liveTask.agentSelection;
      if (parsed.subtype) summary.subtype = parsed.subtype;

      try {
        recordSession(resolvedDataDir, {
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

      if (liveTask.outputHeartbeatTimer) {
        clearTimeout(liveTask.outputHeartbeatTimer);
        liveTask.outputHeartbeatTimer = null;
      }
      stopLivenessHeartbeat(liveTask);
      const finalStats = handle.getStats();
      const finishedAt = new Date().toISOString();
      const monitor = liveTaskMonitorFields(liveTask);
      const entry = {
        summary,
        fullText,
        label,
        promptPreview: liveTask.promptPreview || '',
        liveOutput: liveTask.liveOutput || '',
        lastOutputSnippet: liveTask.lastOutputSnippet || '',
        monitor,
      };
      liveTask.settled = true;
      liveTask.finished = entry;
      liveTasks.delete(taskId);
      rememberCompleted(taskId, entry);
      appendLiveLog(liveTask, buildLiveLogSummaryBlock(summary));
      // Persist only lightweight metadata: keep the full result in sidecar/logs
      // and never store long prompt/result bodies in tasks.json.
      const persistedSummary = { ...summary, result: '' };
      upsertPersistedTask(resolvedDataDir, {
        taskId,
        status,
        serverPid: process.pid,
        pid: handle.pid,
        agent: adapter.id,
        agentName: adapter.name,
        agentSelection: liveTask.agentSelection,
        model: liveTask.model,
        mode,
        workDir,
        resumed: liveTask.isResume,
        briefTitle: liveTask.briefTitle,
        createdAt: liveTask.createdAt,
        requestedSessionId: liveTask.requestedSessionId,
        liveLogFile: liveTask.liveLogFile || '',
        timeoutSeconds: effectiveTimeoutSeconds,
        label,
        startedAt,
        updatedAt: finishedAt,
        finishedAt,
        stdoutBytes: finalStats.stdoutBytes,
        stderrBytes: finalStats.stderrBytes,
        lastOutputAt: finalStats.lastOutputAt ? new Date(finalStats.lastOutputAt).toISOString() : '',
        // Keep tasks.json free of final result/prompt bodies; the full result
        // lives in the sidecar file and logs.
        lastOutputSnippet: '',
        summary: persistedSummary,
        ...monitor,
      });
      return entry;
    })();

    return taskId;
  }

  async function waitForTask(
    taskId,
    {
      waitSeconds = DEFAULT_WAIT_SECONDS,
      maxResultChars,
      signal,
      onProgress,
      progressIntervalMs: callProgressIntervalMs,
    } = {}
  ) {
    const id = typeof taskId === 'string' ? taskId.trim() : '';
    if (!id) throw new Error('"taskId" is required and must be a non-empty string.');

    const liveTask = liveTasks.get(id);
    if (liveTask) {
      if (liveTask.settled && liveTask.finished) {
        return {
          running: false,
          aborted: false,
          summary: reformatSummary(liveTask.finished, maxResultChars),
          label: liveTask.finished.label,
        };
      }
      const pendingSample = sampleLiveness(liveTask).catch(() => null);
      if (signal?.aborted) {
        return {
          running: true,
          aborted: true,
          snapshot: await refreshRunningSnapshot(liveTask, pendingSample),
        };
      }
      if (waitSeconds === 0) {
        return {
          running: true,
          aborted: false,
          snapshot: await refreshRunningSnapshot(liveTask, pendingSample),
        };
      }

      let waitTimer = null;
      let progressTimer = null;
      let abortCleanup = null;

      const intervalMs =
        Number.isFinite(callProgressIntervalMs) && callProgressIntervalMs > 0
          ? callProgressIntervalMs
          : progressIntervalMs;

      if (typeof onProgress === 'function' && intervalMs > 0) {
        progressTimer = setInterval(() => {
          if (liveTask.settled || signal?.aborted) return;
          const stats = liveTask.handle.getStats();
          const elapsedSeconds = Math.max(1, Math.round(stats.elapsedMs / 1000));
          const event = {
            progress: elapsedSeconds,
            message: `Running ${liveTask.adapter.id} (${liveTask.taskId}): ${Math.round(
              stats.elapsedMs / 1000
            )}s elapsed, stdout=${stats.stdoutBytes}B, stderr=${stats.stderrBytes}B`,
          };
          if (liveTask.timeoutSeconds > 0) event.total = liveTask.timeoutSeconds;
          try {
            onProgress(event);
          } catch {
            // ignore progress notification errors
          }
        }, intervalMs);
        if (typeof progressTimer.unref === 'function') progressTimer.unref();
      }

      try {
        const racers = [
          liveTask.donePromise.then((finished) => ({ kind: 'done', finished })),
          new Promise((resolve) => {
            waitTimer = setTimeout(() => resolve({ kind: 'wait_elapsed' }), waitSeconds * 1000);
            if (typeof waitTimer.unref === 'function') waitTimer.unref();
          }),
        ];
        if (signal) {
          racers.push(
            new Promise((resolve) => {
              const onAbort = () => resolve({ kind: 'aborted' });
              if (signal.aborted) {
                resolve({ kind: 'aborted' });
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
              abortCleanup = () => signal.removeEventListener('abort', onAbort);
            })
          );
        }

        const winner = await Promise.race(racers);
        if (winner.kind === 'done') {
          return {
            running: false,
            aborted: false,
            summary: reformatSummary(winner.finished, maxResultChars),
            label: winner.finished.label,
          };
        }
        if (winner.kind === 'aborted') {
          return {
            running: true,
            aborted: true,
            snapshot: await refreshRunningSnapshot(liveTask, pendingSample),
          };
        }
        return {
          running: true,
          aborted: false,
          snapshot: await refreshRunningSnapshot(liveTask, pendingSample),
        };
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
        if (progressTimer) clearInterval(progressTimer);
        if (abortCleanup) abortCleanup();
      }
    }

    const cached = completedCache.get(id);
    if (cached) {
      return {
        running: false,
        aborted: false,
        summary: reformatSummary(cached, maxResultChars),
        label: cached.label,
      };
    }

    const persisted = findPersistedTask(resolvedDataDir, id);
    if (!persisted) {
      throw new Error(
        `Task "${id}" was not found in ${tasksFilePath(resolvedDataDir)}. Only tasks started by dispatch_task or resume_task in this data directory can be queried.`
      );
    }
    if (persisted.status !== 'running' && persisted.summary) {
      return readPersistedCompletedEntry(persisted, maxResultChars);
    }

    const waitMs =
      Number.isFinite(waitSeconds) && waitSeconds > 0 ? Math.floor(waitSeconds * 1000) : 0;
    const deadline = Date.now() + waitMs;
    let current = persisted;

    for (;;) {
      // Another live server process may still own this running task; poll tasks.json.
      if (isProcessAlive(current.serverPid)) {
        if (signal?.aborted) {
          return {
            running: true,
            aborted: true,
            snapshot: buildPersistedRunningSnapshot(current),
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            running: true,
            aborted: false,
            snapshot: buildPersistedRunningSnapshot(current),
          };
        }
        const delay = Math.min(250, remaining);
        const tick = await waitForAbortableDelay(delay, signal);
        if (tick.kind === 'aborted') {
          current = findPersistedTask(resolvedDataDir, id) || current;
          return {
            running: true,
            aborted: true,
            snapshot: buildPersistedRunningSnapshot(current),
          };
        }
        const latest = findPersistedTask(resolvedDataDir, id);
        if (!latest) {
          const interruptedSummary = buildInterruptedSummary(current);
          return {
            running: false,
            aborted: false,
            summary: interruptedSummary,
            label: current.label || 'AGY_PILOT_DISPATCH',
          };
        }
        if (latest.status !== 'running' && latest.summary) {
          return readPersistedCompletedEntry(latest, maxResultChars);
        }
        current = latest;
        continue;
      }

      // The owning MCP server process is gone (or serverPid is invalid): mark interrupted.
      const interruptedSummary = buildInterruptedSummary(current);
      const now = new Date().toISOString();
      upsertPersistedTask(resolvedDataDir, {
        ...current,
        status: 'interrupted',
        updatedAt: now,
        finishedAt: now,
        summary: interruptedSummary,
      });
      return {
        running: false,
        aborted: false,
        summary: interruptedSummary,
        label: current.label || 'AGY_PILOT_DISPATCH',
      };
    }
  }

  async function cancelTask(taskId) {
    const id = typeof taskId === 'string' ? taskId.trim() : '';
    if (!id) throw new Error('"taskId" is required and must be a non-empty string.');

    const liveTask = liveTasks.get(id);
    if (liveTask) {
      stopLivenessHeartbeat(liveTask);
      liveTask.handle.cancel();
      let timer = null;
      try {
        const result = await Promise.race([
          liveTask.donePromise.then((finished) => ({ kind: 'done', finished })),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'timeout' }), 5000);
            if (typeof timer.unref === 'function') timer.unref();
          }),
        ]);
        if (result.kind === 'done') {
          return {
            running: false,
            alreadyFinished: false,
            summary: result.finished.summary,
            label: 'AGY_PILOT_CANCEL',
          };
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
      return {
        running: false,
        alreadyFinished: false,
        summary: {
          ok: false,
          status: 'cancelled',
          running: false,
          cancelled: true,
          taskId: id,
          agent: liveTask.adapter.id,
          agentName: liveTask.adapter.name,
          model: liveTask.model || '',
          mode: liveTask.mode,
          workDir: liveTask.workDir,
          sessionId: liveTask.requestedSessionId || '',
          nativeSession: false,
          resumed: liveTask.isResume,
          turns: 0,
          exitCode: -1,
          timedOut: false,
          isError: true,
          error: 'Cancellation signal sent; process termination is still finalizing.',
          durationMs: liveTask.handle.getStats().elapsedMs,
          logFile: '',
          liveLogFile: liveTask.liveLogFile || '',
          result: '',
          resultChars: 0,
          resultTruncated: false,
        },
        label: 'AGY_PILOT_CANCEL',
      };
    }

    const cached = completedCache.get(id);
    if (cached) {
      return {
        running: false,
        alreadyFinished: true,
        summary: cached.summary,
        label: 'AGY_PILOT_CANCEL',
      };
    }

    const persisted = findPersistedTask(resolvedDataDir, id);
    if (!persisted) {
      throw new Error(
        `Task "${id}" was not found in ${tasksFilePath(resolvedDataDir)}. Only tasks started by dispatch_task or resume_task in this data directory can be cancelled.`
      );
    }
    if (persisted.status !== 'running' && persisted.summary) {
      return {
        running: false,
        alreadyFinished: true,
        summary: persisted.summary,
        label: 'AGY_PILOT_CANCEL',
      };
    }

    const interruptedSummary = buildInterruptedSummary(persisted);
    const now = new Date().toISOString();
    upsertPersistedTask(resolvedDataDir, {
      ...persisted,
      status: 'interrupted',
      updatedAt: now,
      finishedAt: now,
      summary: interruptedSummary,
    });
    return {
      running: false,
      alreadyFinished: false,
      summary: interruptedSummary,
      label: 'AGY_PILOT_CANCEL',
    };
  }

  function listTasks({ limit = 20, status, agent, workDir } = {}) {
    const parsedLimit = Number(limit);
    const effectiveLimit =
      Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(MAX_TASKS, Math.floor(parsedLimit)) : 20;
    const statusFilter =
      typeof status === 'string' && status.trim() ? status.trim().toLowerCase() : '';
    const agentFilter = typeof agent === 'string' && agent.trim() ? agent.trim() : '';
    const workDirFilter =
      typeof workDir === 'string' && workDir.trim() ? normalizePathForCompare(workDir) : '';

    const merged = new Map();
    for (const record of loadPersistedTasks(resolvedDataDir)) {
      if (!record || typeof record.taskId !== 'string' || !record.taskId) continue;
      merged.set(record.taskId, compactTaskRecord(record));
    }
    // Live in-memory tasks win over their persisted "running" snapshot.
    for (const liveTask of liveTasks.values()) {
      merged.set(liveTask.taskId, compactTaskRecord(liveTaskToListRecord(liveTask)));
    }

    let tasks = [...merged.values()];
    if (statusFilter) tasks = tasks.filter((t) => t.status === statusFilter);
    if (agentFilter) tasks = tasks.filter((t) => t.agent === agentFilter);
    if (workDirFilter) {
      tasks = tasks.filter((t) => normalizePathForCompare(t.workDir) === workDirFilter);
    }
    tasks.sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.startedAt || a.createdAt || '');
      const tb = Date.parse(b.updatedAt || b.startedAt || b.createdAt || '');
      const va = Number.isFinite(ta) ? ta : 0;
      const vb = Number.isFinite(tb) ? tb : 0;
      if (vb !== va) return vb - va;
      return String(b.taskId).localeCompare(String(a.taskId));
    });
    return tasks.slice(0, effectiveLimit);
  }

  function hasActiveTaskForSession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return false;
    for (const liveTask of liveTasks.values()) {
      if (!liveTask.settled && liveTask.requestedSessionId === sid) return true;
    }
    for (const record of loadPersistedTasks(resolvedDataDir)) {
      if (!record || record.status !== 'running') continue;
      const recordedSid = record.requestedSessionId || record.sessionId || '';
      if (recordedSid !== sid) continue;
      if (isProcessAlive(record.serverPid)) return true;
    }
    return false;
  }

  function getTaskDetail(taskId) {
    const id = typeof taskId === 'string' ? taskId.trim() : '';
    if (!id) return null;
    const liveTask = liveTasks.get(id);
    if (liveTask && !liveTask.settled) {
      const snap = liveTaskToSnapshotRecord(liveTask);
      return {
        ...snap,
        sessionId: liveTask.requestedSessionId || snap.sessionId || '',
        liveOutput: liveTask.liveOutput || '',
        promptPreview: liveTask.promptPreview || '',
        result: '',
        error: '',
        logFile: '',
        costUsd: null,
      };
    }
    const cached = completedCache.get(id);
    if (cached) {
      const summary = cached.summary || {};
      const monitor =
        isPlainObject(cached.monitor) && cached.monitor
          ? cached.monitor
          : monitorFieldsFromRecord({});
      return {
        ...summary,
        ...monitor,
        liveOutput: cached.liveOutput || '',
        promptPreview: cached.promptPreview || '',
        result:
          typeof cached.fullText === 'string' && cached.fullText.length > 0
            ? cached.fullText
            : summary.result || '',
        error: summary.error || '',
        logFile: summary.logFile || '',
        lastOutputSnippet: cached.lastOutputSnippet || '',
        outputPreview: cached.lastOutputSnippet || '',
      };
    }
    const persisted = findPersistedTask(resolvedDataDir, id);
    if (!persisted) return null;
    const base = persistedToListSnapshotRecord(persisted);
    const summary = isPlainObject(persisted.summary) ? persisted.summary : null;
    let resultText = summary && typeof summary.result === 'string' ? summary.result : '';
    if (!resultText && summary) {
      resultText =
        readTaskResultSidecar(resolvedDataDir, persisted.taskId) ||
        readResultFromLogFile(summary.logFile);
    }
    return {
      ...base,
      sessionId:
        (summary && summary.sessionId) ||
        persisted.requestedSessionId ||
        persisted.sessionId ||
        base.sessionId ||
        '',
      liveOutput: persisted.status === 'running' ? persisted.lastOutputSnippet || '' : '',
      promptPreview:
        typeof persisted.promptPreview === 'string'
          ? persisted.promptPreview
          : persisted.briefTitle || '',
      result: resultText || '',
      error: (summary && summary.error) || base.error || '',
      logFile: (summary && summary.logFile) || persisted.logFile || base.logFile || '',
    };
  }

  function shutdown() {
    for (const liveTask of liveTasks.values()) {
      stopLivenessHeartbeat(liveTask);
      if (liveTask.outputHeartbeatTimer) {
        clearTimeout(liveTask.outputHeartbeatTimer);
        liveTask.outputHeartbeatTimer = null;
      }
      try {
        liveTask.handle.cancel();
      } catch {
        // ignore
      }
    }
  }

  const api = {
    startTask,
    waitForTask,
    cancelTask,
    listTasks,
    shutdown,
    activeCount: () => liveTasks.size,
    getTaskDetail,
    hasActiveTaskForSession,
  };
  lastTaskManager = api;
  return api;
}

let lastTaskManager = null;

export function getTaskDetail(taskId) {
  if (!lastTaskManager) return null;
  return lastTaskManager.getTaskDetail(taskId);
}

export function hasActiveTaskForSession(sessionId) {
  if (!lastTaskManager) return false;
  return lastTaskManager.hasActiveTaskForSession(sessionId);
}
