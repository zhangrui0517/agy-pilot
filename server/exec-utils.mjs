import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const IS_WINDOWS = process.platform === 'win32';
const WINDOWS_EXECUTABLE_EXTS = ['.exe', '.cmd', '.bat', '.com'];
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath) {
  if (!isFile(filePath)) return false;
  if (IS_WINDOWS) return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI command to an executable path, cross-platform.
 * On Windows, `.exe` is preferred over `.cmd`/`.bat`/`.com` shims.
 */
export function findExecutable(command, options = {}) {
  if (typeof command !== 'string') return null;
  const name = command.trim();
  if (!name) return null;
  const envPath = options.pathEnv ?? process.env.PATH ?? '';
  const hasPathSeparator = /[\\/]/.test(name) || (IS_WINDOWS && /^[A-Za-z]:/.test(name));

  if (hasPathSeparator) {
    const base = path.resolve(name);
    const ext = path.extname(base).toLowerCase();
    const candidates = [];
    if (IS_WINDOWS && !ext) {
      candidates.push(base + '.exe', base + '.cmd', base + '.bat', base + '.com', base);
    } else {
      candidates.push(base);
    }
    for (const candidate of candidates) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return null;
  }

  const dirs = envPath
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  if (IS_WINDOWS) {
    const ext = path.extname(name).toLowerCase();
    if (ext) {
      for (const dir of dirs) {
        const candidate = path.join(dir, name);
        if (isFile(candidate)) return candidate;
      }
      return null;
    }
    // Pass 1: prefer real executables over cmd/bat shims, across every PATH entry.
    for (const extToTry of WINDOWS_EXECUTABLE_EXTS) {
      for (const dir of dirs) {
        const candidate = path.join(dir, name + extToTry);
        if (isFile(candidate)) return candidate;
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Quote a single argument for a Windows command line parsed by CommandLineToArgvW
 * and safely carried through `cmd.exe /d /s /c`.
 */
export function quoteWindowsArg(arg) {
  const s = String(arg ?? '');
  let out = '"';
  let backslashes = 0;
  for (const ch of s) {
    if (ch === '\\') {
      backslashes += 1;
      out += ch;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes) + '\\"';
      backslashes = 0;
    } else {
      backslashes = 0;
      out += ch;
    }
  }
  out += '\\'.repeat(backslashes) + '"';
  return out;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WINDOWS) {
    try {
      if (child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5000,
        });
      }
    } catch {
      // ignore and fall back to child.kill
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  } else {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
  }
}

/**
 * Spawn a CLI process and return a cancellable handle with live byte stats.
 * The returned `promise` never rejects: spawn failures are reported via `spawnError` / `notFound`.
 */
export function startProcess({
  command,
  args = [],
  cwd,
  env,
  stdin,
  timeoutSeconds = 900,
  maxOutputBytes = MAX_CAPTURE_BYTES,
  onOutput,
}) {
  const startedAt = Date.now();
  const resolvedPath = findExecutable(command);
  if (!resolvedPath) {
    const err = new Error(`Executable not found: ${command}`);
    err.code = 'ENOENT';
    const result = {
      exitCode: -1,
      signal: null,
      stdout: '',
      stderr: err.message,
      timedOut: false,
      cancelled: false,
      durationMs: Date.now() - startedAt,
      spawnError: err,
      notFound: true,
      resolvedPath: '',
      outputTruncated: false,
    };
    return {
      pid: null,
      resolvedPath: '',
      promise: Promise.resolve(result),
      cancel: () => false,
      getStats: () => ({
        pid: null,
        elapsedMs: Date.now() - startedAt,
        stdoutBytes: 0,
        stderrBytes: 0,
        lastOutputAt: null,
      }),
    };
  }

  const childEnv = { ...process.env, ...(env || {}) };
  const isCmdShim = IS_WINDOWS && /\.(cmd|bat)$/i.test(resolvedPath);

  let spawnTarget;
  let spawnArgs;
  let spawnOpts;
  if (isCmdShim) {
    // cmd.exe treats CR/LF as command separators even inside quotes, so flatten
    // line breaks in arguments before they cross a .cmd/.bat shim. Prompts that
    // travel over stdin or via files are not affected.
    const safeArgs = args.map((a) => String(a ?? '').replace(/\r\n|\r|\n/g, ' '));
    const line = [quoteWindowsArg(resolvedPath), ...safeArgs.map(quoteWindowsArg)].join(' ');
    spawnTarget = process.env.ComSpec || 'cmd.exe';
    spawnArgs = ['/d', '/s', '/c', `"${line}"`];
    spawnOpts = {
      cwd,
      env: childEnv,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    };
  } else {
    spawnTarget = resolvedPath;
    spawnArgs = args;
    spawnOpts = {
      cwd,
      env: childEnv,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !IS_WINDOWS,
    };
  }

  let settled = false;
  let timedOut = false;
  let cancelled = false;
  let timer = null;
  let outBytes = 0;
  let errBytes = 0;
  let outTruncated = false;
  let errTruncated = false;
  let lastOutputAt = null;
  const outChunks = [];
  const errChunks = [];
  let child = null;

  const promise = new Promise((resolve) => {
    const finish = (exitCode, signal, spawnError) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: typeof exitCode === 'number' ? exitCode : spawnError ? -1 : 1,
        signal: signal || null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr:
          Buffer.concat(errChunks).toString('utf8') + (errTruncated ? '\n...[stderr truncated]' : ''),
        timedOut,
        cancelled,
        durationMs: Date.now() - startedAt,
        spawnError: spawnError || null,
        notFound: Boolean(spawnError && spawnError.code === 'ENOENT'),
        resolvedPath,
        outputTruncated: outTruncated || errTruncated,
      });
    };

    try {
      child = spawn(spawnTarget, spawnArgs, spawnOpts);
    } catch (err) {
      finish(-1, null, err);
      return;
    }

    child.on('error', (err) => finish(-1, null, err));
    child.on('close', (code, signal) => finish(code, signal, null));

    child.stdout?.on('data', (chunk) => {
      lastOutputAt = Date.now();
      let captured = null;
      if (outBytes >= maxOutputBytes) {
        outTruncated = true;
      } else {
        const remain = maxOutputBytes - outBytes;
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
        outChunks.push(slice);
        outBytes += slice.length;
        captured = slice;
        if (slice.length < chunk.length) outTruncated = true;
      }
      if (typeof onOutput === 'function') {
        try {
          onOutput({ stream: 'stdout', bytes: chunk.length, totalBytes: outBytes, chunk: captured });
        } catch {
          // ignore observer errors
        }
      }
    });
    child.stderr?.on('data', (chunk) => {
      lastOutputAt = Date.now();
      let captured = null;
      if (errBytes >= maxOutputBytes) {
        errTruncated = true;
      } else {
        const remain = maxOutputBytes - errBytes;
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
        errChunks.push(slice);
        errBytes += slice.length;
        captured = slice;
        if (slice.length < chunk.length) errTruncated = true;
      }
      if (typeof onOutput === 'function') {
        try {
          onOutput({ stream: 'stderr', bytes: chunk.length, totalBytes: errBytes, chunk: captured });
        } catch {
          // ignore observer errors
        }
      }
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // EPIPE when the child exits before consuming stdin; ignore.
      });
      try {
        if (typeof stdin === 'string' && stdin.length > 0) child.stdin.end(stdin, 'utf8');
        else child.stdin.end();
      } catch {
        // ignore
      }
    }

    if (timeoutSeconds && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) {
      timer = setTimeout(() => {
        if (settled || cancelled) return;
        timedOut = true;
        killProcessTree(child);
      }, timeoutSeconds * 1000);
      if (typeof timer.unref === 'function') timer.unref();
    }
  });

  return {
    get pid() {
      return child && typeof child.pid === 'number' ? child.pid : null;
    },
    resolvedPath,
    promise,
    cancel() {
      if (settled) return false;
      cancelled = true;
      if (timer) clearTimeout(timer);
      killProcessTree(child);
      return true;
    },
    getStats() {
      return {
        pid: child && typeof child.pid === 'number' ? child.pid : null,
        elapsedMs: Date.now() - startedAt,
        stdoutBytes: outBytes,
        stderrBytes: errBytes,
        lastOutputAt,
      };
    },
  };
}

/**
 * Spawn a CLI process and capture stdout/stderr with timeout handling.
 * Never rejects: spawn failures are reported via `spawnError` / `notFound`.
 */
export async function runProcess(options) {
  return await startProcess(options).promise;
}

/**
 * Short-lived capture helper used for `--version`, `models`, and similar probes.
 */
export async function runCapture(command, args = [], { timeoutSeconds = 8, cwd } = {}) {
  const run = await runProcess({ command, args, cwd, stdin: '', timeoutSeconds });
  return {
    ok: !run.spawnError && !run.timedOut && run.exitCode === 0,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    timedOut: run.timedOut,
    spawnError: run.spawnError,
  };
}

/**
 * Cross-platform process liveness probe for a positive integer PID.
 * Invalid or non-positive PIDs return false. `EPERM` means the process exists
 * but belongs to another user, so it still counts as alive.
 */
export function isProcessAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

const MAX_ACTIVE_CHILDREN = 6;

/**
 * Parse a POSIX `ps` TIME value (`[[dd-]hh:]mm:ss[.ss]`) into integer millis.
 */
export function parseCpuTimeToMs(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return 0;
  let rest = text;
  let days = 0;
  const dashIdx = rest.indexOf('-');
  if (dashIdx > 0) {
    days = Number(rest.slice(0, dashIdx)) || 0;
    rest = rest.slice(dashIdx + 1);
  }
  const parts = rest.split(':').map((p) => Number(p));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0;
  let seconds = 0;
  if (parts.length === 1) seconds = parts[0];
  else if (parts.length === 2) seconds = parts[0] * 60 + parts[1];
  else if (parts.length === 3) seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else return 0;
  return Math.max(0, Math.round((days * 86400 + seconds) * 1000));
}

/**
 * Pure process-tree aggregation over normalized rows:
 * `{ pid, ppid, name, cpuTimeMs, memoryBytes }`.
 * Walks all descendants of `rootPid` (excluding the root itself from child lists)
 * and sums CPU time / memory for the root plus every reachable descendant.
 */
export function buildProcessTreeStats(rootPid, rows) {
  const root = Number(rootPid);
  const result = {
    pid: root,
    rootFound: false,
    childPids: [],
    childCount: 0,
    activeChildren: [],
    cpuTimeMs: 0,
    memoryBytes: 0,
  };
  if (!Number.isInteger(root) || root <= 0 || !Array.isArray(rows)) return result;

  const byPid = new Map();
  const childrenByPpid = new Map();
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const pid = Number(raw.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const ppidNum = Number(raw.ppid);
    const row = {
      pid,
      ppid: Number.isInteger(ppidNum) ? ppidNum : 0,
      name: typeof raw.name === 'string' ? raw.name.trim() : '',
      cpuTimeMs: Number.isFinite(Number(raw.cpuTimeMs)) ? Math.max(0, Number(raw.cpuTimeMs)) : 0,
      memoryBytes: Number.isFinite(Number(raw.memoryBytes)) ? Math.max(0, Number(raw.memoryBytes)) : 0,
    };
    byPid.set(pid, row);
    if (!childrenByPpid.has(row.ppid)) childrenByPpid.set(row.ppid, []);
    childrenByPpid.get(row.ppid).push(pid);
  }

  const rootRow = byPid.get(root);
  result.rootFound = Boolean(rootRow);
  let cpuMs = rootRow ? rootRow.cpuTimeMs : 0;
  let memoryBytes = rootRow ? rootRow.memoryBytes : 0;
  const names = [];
  const seenNames = new Set();

  const visited = new Set([root]);
  const queue = [root];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    const kids = childrenByPpid.get(current) || [];
    for (const kid of kids) {
      if (visited.has(kid)) continue;
      visited.add(kid);
      queue.push(kid);
      result.childPids.push(kid);
      const row = byPid.get(kid);
      if (!row) continue;
      cpuMs += row.cpuTimeMs;
      memoryBytes += row.memoryBytes;
      if (row.name) {
        const key = row.name.toLowerCase();
        if (!seenNames.has(key)) {
          seenNames.add(key);
          names.push(row.name);
        }
      }
    }
  }

  result.childCount = result.childPids.length;
  result.activeChildren = names.slice(0, MAX_ACTIVE_CHILDREN);
  result.cpuTimeMs = Math.round(cpuMs);
  result.memoryBytes = Math.round(memoryBytes);
  return result;
}

function normalizeWindowsProcessRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pid = Number(raw.ProcessId);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const ppid = Number(raw.ParentProcessId);
  // KernelModeTime / UserModeTime are in 100-nanosecond ticks.
  const ticks = (Number(raw.KernelModeTime) || 0) + (Number(raw.UserModeTime) || 0);
  return {
    pid,
    ppid: Number.isInteger(ppid) ? ppid : 0,
    name: typeof raw.Name === 'string' ? raw.Name : '',
    cpuTimeMs: Math.max(0, Math.round(ticks / 10000)),
    memoryBytes: Math.max(0, Number(raw.WorkingSetSize) || 0),
  };
}

function parsePosixProcessRows(stdout) {
  const rows = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      name: match[5].trim(),
      cpuTimeMs: parseCpuTimeToMs(match[4]),
      memoryBytes: Math.max(0, Number(match[3]) || 0) * 1024,
    });
  }
  return rows;
}

async function probeWindowsProcessRows(timeoutMs) {
  const script =
    "$ErrorActionPreference='SilentlyContinue'; " +
    'Get-CimInstance Win32_Process | ' +
    'Select-Object ProcessId,ParentProcessId,Name,KernelModeTime,UserModeTime,WorkingSetSize | ' +
    'ConvertTo-Json -Compress';
  const command = findExecutable('powershell.exe') || findExecutable('powershell') || 'powershell.exe';
  const handle = startProcess({
    command,
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    stdin: '',
    timeoutSeconds: Math.max(0.05, timeoutMs / 1000),
  });
  const probePid = handle.pid;
  const res = await handle.promise;
  if (res.timedOut || res.spawnError || res.exitCode !== 0) return null;
  const text = (res.stdout || '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const rows = [];
  for (const raw of list) {
    const row = normalizeWindowsProcessRow(raw);
    if (!row) continue;
    if (probePid && row.pid === probePid) continue;
    rows.push(row);
  }
  return rows.length ? rows : null;
}

async function probePosixProcessRows(timeoutMs) {
  const command = findExecutable('ps') || 'ps';
  const handle = startProcess({
    command,
    args: ['-eo', 'pid=,ppid=,rss=,time=,comm='],
    stdin: '',
    timeoutSeconds: Math.max(0.05, timeoutMs / 1000),
  });
  const probePid = handle.pid;
  const res = await handle.promise;
  if (res.timedOut || res.spawnError || res.exitCode !== 0) return null;
  const rows = parsePosixProcessRows(res.stdout).filter((r) => r.pid !== probePid);
  return rows.length ? rows : null;
}

/**
 * Cross-platform, zero-dependency process-tree liveness probe.
 * Never rejects: any probe failure fails open with `available: false` and
 * `cpuTimeMs`/`memoryBytes` set to `null`.
 */
export async function probeProcessTree(pid, options = {}) {
  const sampledAt = new Date().toISOString();
  const deadResult = {
    alive: false,
    pid,
    available: true,
    childCount: 0,
    childPids: [],
    activeChildren: [],
    cpuTimeMs: 0,
    memoryBytes: 0,
    sampledAt,
  };
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return deadResult;

  const rawTimeout = Number(options?.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 1500;
  const unavailable = {
    alive: true,
    pid,
    available: false,
    childCount: 0,
    childPids: [],
    activeChildren: [],
    cpuTimeMs: null,
    memoryBytes: null,
    sampledAt,
  };

  let rows = null;
  try {
    rows = IS_WINDOWS
      ? await probeWindowsProcessRows(timeoutMs)
      : await probePosixProcessRows(timeoutMs);
  } catch {
    rows = null;
  }
  if (!rows) {
    return isProcessAlive(pid) ? unavailable : deadResult;
  }
  const stats = buildProcessTreeStats(pid, rows);
  if (!stats.rootFound) {
    return isProcessAlive(pid) ? unavailable : deadResult;
  }
  return {
    alive: true,
    pid,
    available: true,
    childCount: stats.childCount,
    childPids: stats.childPids,
    activeChildren: stats.activeChildren,
    cpuTimeMs: stats.cpuTimeMs,
    memoryBytes: stats.memoryBytes,
    sampledAt,
  };
}

/**
 * Normalize a filesystem path for comparison: resolve it, use forward slashes,
 * drop redundant/trailing separators (keeping POSIX `/` and Windows drive roots),
 * and lowercase on Windows.
 */
export function normalizePathForCompare(inputPath) {
  if (typeof inputPath !== 'string') return '';
  const raw = inputPath.trim();
  if (!raw) return '';
  let resolved;
  try {
    resolved = path.resolve(raw);
  } catch {
    resolved = raw;
  }
  let normalized = resolved.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (normalized.length > 1) {
    const isDriveRoot = /^[A-Za-z]:\/$/.test(normalized);
    if (!isDriveRoot) normalized = normalized.replace(/\/+$/, '');
  }
  if (IS_WINDOWS) normalized = normalized.toLowerCase();
  return normalized;
}

export function formatTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

export function stripAnsi(text) {
  if (typeof text !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g, '');
}

export function truncateText(text, maxChars) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  const max = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0;
  if (!max || value.length <= max) {
    return { text: value, truncated: false, originalLength: value.length };
  }
  let cut = value.slice(0, max);
  // Avoid splitting a surrogate pair.
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut, truncated: true, originalLength: value.length };
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // ignore
  }
}

export function atomicWriteText(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return filePath;
    } catch (err) {
      lastErr = err;
      if (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.writeFileSync(filePath, content, 'utf8');
  } catch {
    // fall through to throwing lastErr below
  }
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {
    // ignore cleanup errors
  }
  if (lastErr && !fs.existsSync(filePath)) throw lastErr;
  return filePath;
}

export function atomicWriteJson(filePath, data) {
  return atomicWriteText(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function readJsonFile(filePath) {
  let raw;
  try {
    if (!fs.existsSync(filePath)) return { exists: false, data: null, error: null };
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { exists: true, data: null, error: err.message };
  }
  if (!raw.trim()) return { exists: true, data: null, error: null };
  try {
    return { exists: true, data: JSON.parse(raw), error: null };
  } catch (err) {
    return { exists: true, data: null, error: `Invalid JSON in ${filePath}: ${err.message}` };
  }
}

export function writeLog(dataDir, agentId, payload) {
  const dir = path.join(path.resolve(dataDir), 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const safeAgent = String(agentId || 'agent')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 32) || 'agent';
  const filePath = path.join(
    dir,
    `${safeAgent}-${formatTimestamp()}-${crypto.randomBytes(4).toString('hex')}.json`
  );
  const content =
    typeof payload === 'string' ? payload : `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

export function createTempDir(prefix = 'agy-pilot-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // best-effort cleanup
  }
}
