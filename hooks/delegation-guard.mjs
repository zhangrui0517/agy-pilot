#!/usr/bin/env node
// AGY Pilot PreToolUse guard: hard-blocks the Antigravity controller from
// bypassing delegation (direct workspace edits or built-in subagents/workflows).
//
// Reads the PreToolUse payload from stdin and writes strict protojson:
//   {"decision":"allow"}  or  {"decision":"deny","reason":"..."}
// Always fails open on unexpected input/errors.
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SUBAGENT_DENY_REASON =
  'AGY Pilot 总控红线：禁止调用 invoke_subagent / run_workflow 替代委派，请使用 agy-pilot MCP 工具 dispatch_task 委派给外部 CLI 执行智能体。';

export const EDIT_DENY_REASON_PREFIX = 'AGY Pilot 总控红线：禁止直接修改项目文件';
export const EDIT_DENY_REASON_SUFFIX =
  '，请将任务写入临时简报并通过 dispatch_task 委派给外部 CLI 执行智能体。';

const SUBAGENT_TOOLS = new Set(['invoke_subagent', 'run_workflow']);
const EDIT_TOOLS = new Set(['edit_file', 'write_file']);
const PATH_ARG_KEYS = ['Path', 'path', 'TargetFile', 'file_path'];

const ALLOW = Object.freeze({ decision: 'allow' });

function deny(reason) {
  return { decision: 'deny', reason };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function logError(message) {
  try {
    process.stderr.write(`[agy-pilot-guard] ${message}\n`);
  } catch {
    // stderr unavailable; ignore
  }
}

/**
 * Normalize a filesystem path for containment checks: forward slashes,
 * collapsed `.`/`..` segments, no trailing slash, lowercased on Windows or
 * for Windows-style paths. Returns '' when the path cannot be determined.
 */
export function normalizeGuardPath(value, baseDir = '') {
  if (typeof value !== 'string') return '';
  let s = value.trim();
  if (!s) return '';
  const hadBackslash = s.includes('\\');
  s = s.replace(/\\/g, '/');
  let winLike = /^[A-Za-z]:/.test(s) || hadBackslash;
  if (!/^[A-Za-z]:/.test(s) && !s.startsWith('/')) {
    const base = typeof baseDir === 'string' ? baseDir.trim() : '';
    if (!base) return '';
    const normalizedBase = normalizeGuardPath(base, '');
    if (!normalizedBase) return '';
    s = `${normalizedBase}/${s}`;
  }
  let prefix = '';
  let rest = s;
  if (/^[A-Za-z]:/.test(s)) {
    prefix = s.slice(0, 2);
    rest = s.slice(2);
  }
  const segments = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (segments.length) segments.pop();
      continue;
    }
    segments.push(seg);
  }
  let out = prefix ? `${prefix}/${segments.join('/')}` : `/${segments.join('/')}`;
  if (!segments.length) out = prefix ? `${prefix}/` : '/';
  const lower = process.platform === 'win32' || winLike;
  return lower ? out.toLowerCase() : out;
}

function isWithinPath(child, parent) {
  if (!child || !parent) return false;
  if (child === parent) return true;
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(prefix);
}

function hasAllowedTempSegment(normalizedTarget) {
  const segments = normalizedTarget.split('/').slice(1, -1);
  return segments.some((seg) => seg === 'scratch' || seg === '.gemini');
}

function extractRawTargetPath(toolCall) {
  let args = toolCall.args;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return '';
    }
  }
  if (!isPlainObject(args)) return '';
  for (const key of PATH_ARG_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function payloadWorkspaceRoots(payload) {
  const roots = [];
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) roots.push(p.trim());
    }
  }
  if (!roots.length && typeof payload.cwd === 'string' && payload.cwd.trim()) {
    roots.push(payload.cwd.trim());
  }
  return roots;
}

function evaluateEditTool(payload, toolCall, options) {
  const rawPath = extractRawTargetPath(toolCall);
  if (!rawPath) return ALLOW;
  const baseDir =
    (typeof payload.cwd === 'string' && payload.cwd.trim()) || payloadWorkspaceRoots(payload)[0] || '';
  const target = normalizeGuardPath(rawPath, baseDir);
  if (!target) return ALLOW;

  // 1. System temp dir + artifact dir are always allowed.
  const tmpDir = normalizeGuardPath(
    typeof options.tmpDir === 'string' && options.tmpDir.trim() ? options.tmpDir : os.tmpdir(),
    ''
  );
  if (tmpDir && isWithinPath(target, tmpDir)) return ALLOW;

  if (typeof payload.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath.trim()) {
    const artifactDir = normalizeGuardPath(payload.artifactDirectoryPath, baseDir);
    if (artifactDir && isWithinPath(target, artifactDir)) return ALLOW;
  }

  // 2. scratch/ and .gemini/ directory segments (briefs, rework notes, artifacts).
  if (hasAllowedTempSegment(target)) return ALLOW;

  // 3. Workspace edits are denied.
  for (const root of payloadWorkspaceRoots(payload)) {
    const normalizedRoot = normalizeGuardPath(root, '');
    if (!normalizedRoot) continue;
    if (isWithinPath(target, normalizedRoot)) {
      return deny(`${EDIT_DENY_REASON_PREFIX} (${rawPath})${EDIT_DENY_REASON_SUFFIX}`);
    }
  }

  // Unknown / non-workspace paths default to allow to avoid false positives.
  return ALLOW;
}

/**
 * Pure evaluation of one PreToolUse payload.
 */
export function evaluatePreToolUse(payload, options = {}) {
  try {
    const opts = isPlainObject(options) ? options : {};
    const env = isPlainObject(opts.env) ? opts.env : process.env;
    if (env && env.AGY_PILOT_WORKER === '1') return ALLOW;
    if (!isPlainObject(payload)) return ALLOW;
    const toolCall = payload.toolCall;
    if (!isPlainObject(toolCall)) return ALLOW;
    const name = typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
    if (!name) return ALLOW;
    if (SUBAGENT_TOOLS.has(name)) return deny(SUBAGENT_DENY_REASON);
    if (EDIT_TOOLS.has(name)) return evaluateEditTool(payload, toolCall, opts);
    return ALLOW;
  } catch (err) {
    logError(`${err?.message || err}`);
    return ALLOW;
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
  let result = ALLOW;
  try {
    const raw = await readStdinText();
    if (raw.trim()) {
      let payload = null;
      try {
        payload = JSON.parse(raw);
      } catch (err) {
        logError(`invalid stdin JSON: ${err?.message || err}`);
        payload = null;
      }
      if (isPlainObject(payload)) {
        result = evaluatePreToolUse(payload, { env: process.env });
      }
    }
  } catch (err) {
    logError(`fatal: ${err?.stack || err?.message || err}`);
    result = ALLOW;
  }
  if (!isPlainObject(result) || (result.decision !== 'allow' && result.decision !== 'deny')) {
    result = ALLOW;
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
    return false;
  }
}

if (isMainModule()) {
  runCli();
}
