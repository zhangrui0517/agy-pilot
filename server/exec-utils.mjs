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
      if (outBytes >= maxOutputBytes) {
        outTruncated = true;
      } else {
        const remain = maxOutputBytes - outBytes;
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
        outChunks.push(slice);
        outBytes += slice.length;
        if (slice.length < chunk.length) outTruncated = true;
      }
      if (typeof onOutput === 'function') {
        try {
          onOutput({ stream: 'stdout', bytes: chunk.length, totalBytes: outBytes });
        } catch {
          // ignore observer errors
        }
      }
    });
    child.stderr?.on('data', (chunk) => {
      lastOutputAt = Date.now();
      if (errBytes >= maxOutputBytes) {
        errTruncated = true;
      } else {
        const remain = maxOutputBytes - errBytes;
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
        errChunks.push(slice);
        errBytes += slice.length;
        if (slice.length < chunk.length) errTruncated = true;
      }
      if (typeof onOutput === 'function') {
        try {
          onOutput({ stream: 'stderr', bytes: chunk.length, totalBytes: errBytes });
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
