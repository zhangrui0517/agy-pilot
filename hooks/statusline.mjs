#!/usr/bin/env node
// AGY Pilot native statusLine renderer for the agy CLI bottom bar.
//
// Invoked by agy CLI on state changes (<= 300ms interval, 5s timeout, disabled
// after 30 consecutive failures). Stability requirements:
// - zero external dependencies, self-contained (node builtins only)
// - very fast (< 50ms) and read-only
// - never writes to stderr, always exits 0, silent on any error
//
// stdin: JSON payload ({ cwd, terminal_width, agent_state, ... })
// stdout: ANSI colored plain text lines, or nothing when idle.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_TERMINAL_WIDTH = 100;
export const DEFAULT_RECENT_WINDOW_MS = 180000;
export const MAX_RUNNING_DISPLAY = 4;
export const DEFAULT_SNIPPET_CHARS = 48;

const ANSI = {
  reset: '\x1b[0m',
  title: '\x1b[1;33m',
  running: '\x1b[1;32m',
  ok: '\x1b[1;32m',
  fail: '\x1b[1;31m',
  cancel: '\x1b[1;35m',
  warn: '\x1b[1;33m',
  agent: '\x1b[1;36m',
  task: '\x1b[1m',
  dim: '\x1b[2m',
  snippet: '\x1b[3m\x1b[2m',
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function encodePathSegments(raw) {
  return raw
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
}

/**
 * Build a properly percent-encoded file:// URL (spaces, CJK, etc.) for both
 * Windows drive paths and POSIX paths, independent of the host platform.
 */
export function toFileUrl(filePath) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) return '';
  try {
    if (/^[A-Za-z]:[\\/]/.test(raw)) {
      if (process.platform === 'win32') return pathToFileURL(raw).href;
      const normalized = raw.replace(/\\/g, '/');
      return `file:///${encodePathSegments(normalized).replace(/^\/+/, '')}`;
    }
    if (raw.startsWith('/')) {
      if (process.platform !== 'win32') return pathToFileURL(raw).href;
      // On Windows, pathToFileURL('/tmp/x') would inject the current drive.
      return `file://${encodePathSegments(raw)}`;
    }
    return pathToFileURL(path.resolve(raw)).href;
  } catch {
    return '';
  }
}

/**
 * Wrap plain/styled text in an OSC 8 terminal hyperlink (`Ctrl+Click` opens
 * the target in supporting terminals). Returns the text unchanged when no
 * target URL is available.
 */
export function wrapOsc8(text, url) {
  const label = text === undefined || text === null ? '' : String(text);
  if (!label) return '';
  const href = typeof url === 'string' ? url.trim() : '';
  // Strip control characters so paths cannot break out of the OSC sequence.
  // eslint-disable-next-line no-control-regex
  const safeHref = href.replace(/[\u0000-\u001f\u007f]+/g, '');
  if (!safeHref) return label;
  return `\x1b]8;;${safeHref}\x1b\\${label}\x1b]8;;\x1b\\`;
}

function hasTasksFile(dir) {
  try {
    return fs.existsSync(path.join(dir, 'tasks.json'));
  } catch {
    return false;
  }
}

/**
 * Discover the AGY Pilot data directory that actually holds `tasks.json`.
 * `agy` CLI launches statusLine directly, so PLUGIN_DATA may be absent; probe
 * well-known install locations as fallbacks. Returns '' when none exist.
 */
export function resolveStatusLineDataDir(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const env = isPlainObject(opts.env) ? opts.env : process.env;
  const candidates = [];
  const push = (value) => {
    const raw = nonEmptyString(value);
    if (!raw) return;
    try {
      candidates.push(path.resolve(raw));
    } catch {
      // ignore invalid path
    }
  };
  push(opts.dataDir);
  push(env.PLUGIN_DATA);
  push(env.AGY_PILOT_DATA_DIR);
  let home = '';
  try {
    home = nonEmptyString(opts.homeDir) || os.homedir();
  } catch {
    home = nonEmptyString(opts.homeDir);
  }
  if (home) {
    push(path.join(home, '.gemini', 'antigravity-cli', 'plugin_data', 'agy-pilot'));
    push(path.join(home, '.gemini', 'config', 'agy-pilot-data'));
  }
  const seen = new Set();
  for (const dir of candidates) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    if (hasTasksFile(dir)) return dir;
  }
  return '';
}

function loadTasks(dataDir) {
  if (!dataDir) return [];
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.tasks)
        ? parsed.tasks
        : [];
    return list.filter((t) => isPlainObject(t) && nonEmptyString(t.taskId));
  } catch {
    return [];
  }
}

/** Normalize a path for cross-platform containment comparison. */
export function normalizePath(value) {
  if (typeof value !== 'string') return '';
  let s = value.trim();
  if (!s) return '';
  const windowsLike = /^[A-Za-z]:[\\/]/.test(s) || s.includes('\\');
  if (!windowsLike) {
    try {
      if (!path.isAbsolute(s)) s = path.resolve(s);
    } catch {
      // keep original
    }
  }
  s = s.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  if (process.platform === 'win32' || windowsLike) s = s.toLowerCase();
  return s;
}

function pathContains(parent, child) {
  if (!parent || !child) return false;
  if (parent === child) return true;
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(prefix);
}

function taskMatchesCwd(task, cwdNorm) {
  if (!cwdNorm) return true;
  const taskDir = normalizePath(task.workDir);
  if (!taskDir) return false;
  return pathContains(cwdNorm, taskDir) || pathContains(taskDir, cwdNorm);
}

function defaultIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function taskPid(task) {
  const summary = isPlainObject(task.summary) ? task.summary : null;
  for (const value of [task.serverPid, task.pid, summary && summary.pid]) {
    if (Number.isInteger(value) && value > 0) return value;
  }
  return null;
}

function isRunningAlive(task, isAlive) {
  const pid = taskPid(task);
  if (pid === null) return true;
  try {
    return Boolean(isAlive(pid));
  } catch {
    return true;
  }
}

function parseTimeMs(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1000) return `${Math.round(value)}ms`;
  const seconds = value / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds - minutes * 60);
  return `${minutes}m${rem}s`;
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${Math.round(value)}B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}KB`;
  return `${(value / (1024 * 1024)).toFixed(1)}MB`;
}

function cleanSnippet(snippet, maxChars = DEFAULT_SNIPPET_CHARS) {
  let text = String(snippet || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length > maxChars) text = `${text.slice(0, Math.max(1, maxChars - 1))}…`;
  return text;
}

const NOISE_LINE_PATTERN = /\[claude-code:unrecognized_model\]/i;

/**
 * Drop known stderr noise lines (e.g. CLI model warnings) before showing a
 * raw output snippet in the status line.
 */
function filterNoiseSnippet(snippet) {
  if (typeof snippet !== 'string' || !snippet.trim()) return '';
  return snippet
    .split(/\r?\n/)
    .filter((line) => !NOISE_LINE_PATTERN.test(line))
    .join('\n');
}

function stalledSecondsText(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  return `${Math.round(seconds)}s`;
}

function pickNumber(task, summary, key) {
  if (Number.isFinite(task[key])) return task[key];
  if (summary && Number.isFinite(summary[key])) return summary[key];
  return null;
}

function pickString(task, summary, key) {
  const a = nonEmptyString(task[key]);
  if (a) return a;
  if (summary) return nonEmptyString(summary[key]);
  return '';
}

function agentLabel(task) {
  const summary = isPlainObject(task.summary) ? task.summary : null;
  const agent = pickString(task, summary, 'agent') || 'unknown';
  const mode = pickString(task, summary, 'mode');
  return mode ? `${agent}(${mode})` : agent;
}

function charWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Combining marks
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function textWidth(text) {
  let width = 0;
  for (const ch of text) width += charWidth(ch.codePointAt(0));
  return width;
}

function takeByWidth(text, budget) {
  let width = 0;
  let out = '';
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0));
    if (width + w > budget) break;
    width += w;
    out += ch;
  }
  return out;
}

function renderSegments(segments, { noColor, width, hyperlinks = false }) {
  let out = '';
  let used = 0;
  let truncated = false;
  let runLink = '';
  let runText = '';
  const flush = () => {
    if (!runText) return;
    out += runLink ? wrapOsc8(runText, runLink) : runText;
    runText = '';
  };
  for (const seg of segments) {
    const text = typeof seg?.text === 'string' ? seg.text : '';
    if (!text) continue;
    const remaining = width - used;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const segWidth = textWidth(text);
    let piece = text;
    if (segWidth > remaining) {
      // Leave one cell for the ellipsis when possible.
      piece = takeByWidth(text, Math.max(0, remaining - 1)) + '…';
      truncated = true;
    }
    // Truncation happens on plain text only; ANSI styles and OSC 8 hyperlinks
    // wrap the already-sized visible text so no escape sequence is ever cut.
    const href = hyperlinks ? nonEmptyString(seg.link) : '';
    if (href !== runLink) {
      flush();
      runLink = href;
    }
    const style = noColor ? '' : ANSI[seg.style] || '';
    runText += style ? `${style}${piece}${ANSI.reset}` : piece;
    used += textWidth(piece);
    if (truncated) break;
  }
  flush();
  return out;
}

function withLink(segments, url) {
  if (!url) return segments;
  return segments.map((seg) => ({ ...seg, link: url }));
}

/**
 * Resolve the clickable log target for a task: prefer the live readable log,
 * then fall back to the terminal JSON audit log.
 */
function taskLogUrl(task) {
  const summary = isPlainObject(task.summary) ? task.summary : null;
  const target =
    nonEmptyString(task.liveLogFile) ||
    (summary ? nonEmptyString(summary.logFile) : '') ||
    nonEmptyString(task.logFile);
  return target ? toFileUrl(target) : '';
}

function joinParts(parts) {
  const segs = [];
  for (const part of parts) {
    if (!part || !part.length) continue;
    if (segs.length) segs.push({ text: ' · ', style: 'dim' });
    segs.push(...part);
  }
  return segs;
}

function runningEntrySegments(task, nowMs) {
  const summary = isPlainObject(task.summary) ? task.summary : null;
  const liveness = isPlainObject(task.liveness) ? task.liveness : null;
  const stalled = task.stalled === true || (liveness !== null && liveness.state === 'stalled');
  const segs = stalled
    ? [{ text: '⚠ ', style: 'warn' }]
    : [{ text: '● ', style: 'running' }];
  const parts = [];

  const label = agentLabel(task);
  if (label) parts.push([{ text: label, style: 'agent' }]);

  const title = pickString(task, summary, 'briefTitle');
  if (title) parts.push([{ text: title, style: 'task' }]);

  const startMs = parseTimeMs(task.startedAt || task.createdAt);
  let elapsedMs = null;
  if (Number.isFinite(startMs) && nowMs >= startMs) elapsedMs = nowMs - startMs;
  else elapsedMs = pickNumber(task, summary, 'elapsedMs');
  const durationText = formatDuration(elapsedMs);
  if (durationText) parts.push([{ text: durationText, style: 'dim' }]);

  if (stalled) {
    const secText = stalledSecondsText(pickNumber(task, summary, 'stalledSeconds'));
    parts.push([{ text: secText ? `疑似卡死(${secText})` : '疑似卡死', style: 'warn' }]);
  }

  const stdoutBytes = pickNumber(task, summary, 'stdoutBytes');
  if (stdoutBytes !== null) {
    const bytesText = formatBytes(stdoutBytes);
    if (bytesText) parts.push([{ text: `输出 ${bytesText}`, style: 'dim' }]);
  }

  // Live progress: prefer the structured current action, then explain empty
  // buffered output, and only fall back to a noise-filtered raw snippet.
  const currentAction = cleanSnippet(pickString(task, summary, 'currentAction'), 64);
  const outputMode = pickString(task, summary, 'outputMode') || 'buffered';
  if (currentAction) {
    parts.push([{ text: `[${currentAction}]`, style: 'agent' }]);
  } else if (outputMode === 'buffered' && stdoutBytes === 0) {
    parts.push([{ text: '聚合输出中', style: 'dim' }]);
  } else {
    const snippet = cleanSnippet(
      filterNoiseSnippet(pickString(task, summary, 'lastOutputSnippet'))
    );
    if (snippet) parts.push([{ text: `"${snippet}"`, style: 'snippet' }]);
  }

  if (liveness) {
    const childCount = Number.isFinite(liveness.childCount) ? Math.floor(liveness.childCount) : 0;
    if (childCount > 0) {
      let childText = `${childCount}子进程`;
      const children = Array.isArray(liveness.activeChildren)
        ? liveness.activeChildren
            .map((c) => (typeof c === 'string' ? c.trim() : ''))
            .filter(Boolean)
        : [];
      if (children.length) {
        const first = cleanSnippet(children[0].replace(/\.exe$/i, ''), 16);
        if (first) childText += `(${first})`;
      }
      parts.push([{ text: childText, style: 'dim' }]);
    }
  }

  const stepCount = pickNumber(task, summary, 'stepCount');
  if (stepCount !== null && stepCount > 0) {
    parts.push([{ text: `${Math.floor(stepCount)}步`, style: 'dim' }]);
  }

  return [...segs, ...joinParts(parts)];
}

const TERMINAL_META = {
  completed: { icon: '✓', style: 'ok', label: '完成' },
  failed: { icon: '✗', style: 'fail', label: '失败' },
  cancelled: { icon: '⊘', style: 'cancel', label: '已取消' },
  interrupted: { icon: '⚠', style: 'warn', label: '中断' },
};

function terminalEntrySegments(task, nowMs) {
  const summary = isPlainObject(task.summary) ? task.summary : null;
  const status = nonEmptyString(task.status);
  const meta = TERMINAL_META[status] || { icon: '✓', style: 'ok', label: status || '完成' };
  const parts = [];

  const label = agentLabel(task);
  if (label) parts.push([{ text: label, style: 'agent' }]);

  const title = pickString(task, summary, 'briefTitle');
  if (title) parts.push([{ text: title, style: 'task' }]);

  let durationMs = summary && Number.isFinite(summary.durationMs) ? summary.durationMs : null;
  if (durationMs === null) {
    const startMs = parseTimeMs(task.startedAt || task.createdAt);
    const endMs = parseTimeMs(task.finishedAt || task.updatedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      durationMs = endMs - startMs;
    }
  }
  const durationText = formatDuration(durationMs);
  parts.push([
    { text: durationText ? `${meta.label} ${durationText}` : meta.label, style: meta.style },
  ]);

  const turns =
    summary && Number.isFinite(summary.turns)
      ? summary.turns
      : Number.isFinite(task.turns)
        ? task.turns
        : null;
  if (turns !== null) parts.push([{ text: `${turns}轮`, style: 'dim' }]);

  return [
    { text: meta.icon, style: meta.style },
    { text: ' ', style: '' },
    { text: 'AGY Pilot', style: meta.style },
    { text: ' · ', style: 'dim' },
    ...joinParts(parts),
  ];
}

function sortRunning(tasks) {
  return [...tasks].sort((a, b) => {
    const sa = parseTimeMs(a.startedAt || a.createdAt);
    const sb = parseTimeMs(b.startedAt || b.createdAt);
    const va = Number.isFinite(sa) ? sa : 0;
    const vb = Number.isFinite(sb) ? sb : 0;
    if (va !== vb) return va - vb;
    return String(a.taskId).localeCompare(String(b.taskId));
  });
}

/**
 * Pure renderer: turn an agy CLI statusLine payload into plain/ANSI text.
 * Returns '' when there is nothing worth showing (idle).
 */
export function renderStatusLine(payload, options = {}) {
  try {
    const opts = isPlainObject(options) ? options : {};
    const data = isPlainObject(payload) ? payload : {};
    const env = isPlainObject(opts.env) ? opts.env : process.env;

    const dataDir = resolveStatusLineDataDir({
      dataDir: opts.dataDir,
      env,
      homeDir: opts.homeDir,
    });
    const allTasks = loadTasks(dataDir);
    if (!allTasks.length) return '';

    const noColor =
      opts.noColor === true ||
      (typeof env.NO_COLOR === 'string' && env.NO_COLOR !== '');
    // OSC 8 hyperlinks are opt-in: the agy CLI renderer strips/ignores them,
    // so default to plain styled text (zero redundant escapes). Enable via
    // options.hyperlinks === true or AGY_PILOT_HYPERLINKS=1.
    const hyperlinks =
      opts.hyperlinks === true ||
      (typeof env.AGY_PILOT_HYPERLINKS === 'string' && env.AGY_PILOT_HYPERLINKS.trim() === '1');
    const rawWidth = [opts.terminalWidth, data.terminal_width, data.terminalWidth].find(
      (v) => typeof v === 'number' && Number.isFinite(v) && v > 0
    );
    const width = Math.max(10, Math.floor(rawWidth || DEFAULT_TERMINAL_WIDTH));

    let nowMs;
    if (Number.isFinite(opts.now)) nowMs = opts.now;
    else if (typeof opts.now === 'string' && Number.isFinite(parseTimeMs(opts.now))) {
      nowMs = parseTimeMs(opts.now);
    } else nowMs = Date.now();

    const recentWindowMs =
      Number.isFinite(opts.recentWindowMs) && opts.recentWindowMs >= 0
        ? opts.recentWindowMs
        : DEFAULT_RECENT_WINDOW_MS;
    const isAlive = typeof opts.isAlive === 'function' ? opts.isAlive : defaultIsAlive;
    const maxRunning =
      Number.isInteger(opts.maxRunning) && opts.maxRunning >= 1
        ? opts.maxRunning
        : MAX_RUNNING_DISPLAY;

    const cwdNorm = normalizePath(data.cwd);
    const scoped = allTasks.filter((task) => taskMatchesCwd(task, cwdNorm));

    const running = sortRunning(
      scoped.filter(
        (task) => nonEmptyString(task.status) === 'running' && isRunningAlive(task, isAlive)
      )
    );

    const renderOpts = { noColor, width, hyperlinks };
    const lines = [];

    if (running.length === 1) {
      const segs = [
        { text: '⚡ AGY Pilot', style: 'title' },
        { text: ' · ', style: 'dim' },
        ...withLink(runningEntrySegments(running[0], nowMs), taskLogUrl(running[0])),
      ];
      lines.push(renderSegments(segs, renderOpts));
      return lines.join('\n');
    }

    if (running.length > 1) {
      lines.push(
        renderSegments(
          [
            { text: '⚡ AGY Pilot', style: 'title' },
            { text: ' · ', style: 'dim' },
            { text: `运行中 ${running.length} 个`, style: 'title' },
          ],
          renderOpts
        )
      );
      const shown = running.slice(0, maxRunning);
      for (const task of shown) {
        lines.push(
          renderSegments(
            [
              { text: '  ', style: '' },
              ...withLink(runningEntrySegments(task, nowMs), taskLogUrl(task)),
            ],
            renderOpts
          )
        );
      }
      const hidden = running.length - shown.length;
      if (hidden > 0) {
        lines.push(renderSegments([{ text: `  +${hidden} 个`, style: 'dim' }], renderOpts));
      }
      return lines.join('\n');
    }

    // No live running task: show the single most recent terminal task within
    // the recent window; otherwise stay silent.
    let latest = null;
    for (const task of scoped) {
      const status = nonEmptyString(task.status);
      if (!TERMINAL_META[status]) continue;
      const finishedMs = parseTimeMs(task.finishedAt || task.updatedAt);
      if (!Number.isFinite(finishedMs)) continue;
      const age = nowMs - finishedMs;
      if (age < -5000 || age > recentWindowMs) continue;
      if (
        !latest ||
        finishedMs > latest.finishedMs ||
        (finishedMs === latest.finishedMs && String(task.taskId) > String(latest.task.taskId))
      ) {
        latest = { task, finishedMs };
      }
    }
    if (!latest) return '';
    lines.push(
      renderSegments(
        withLink(terminalEntrySegments(latest.task, nowMs), taskLogUrl(latest.task)),
        renderOpts
      )
    );
    return lines.join('\n');
  } catch {
    return '';
  }
}

function readStdinText() {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve(data);
    };
    try {
      process.stdin.setEncoding('utf8');
    } catch {
      done();
      return;
    }
    process.stdin.on('data', (chunk) => {
      data += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    try {
      process.stdin.resume();
    } catch {
      done();
    }
  });
}

async function runCli() {
  let output = '';
  try {
    const raw = await readStdinText();
    let payload = {};
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        payload = isPlainObject(parsed) ? parsed : {};
      } catch {
        // invalid JSON: fail silent, never disable statusLine on transient errors
        return;
      }
    }
    output = renderStatusLine(payload);
  } catch {
    output = '';
  }
  if (output) {
    try {
      process.stdout.write(`${output}\n`);
    } catch {
      // ignore broken pipe
    }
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
