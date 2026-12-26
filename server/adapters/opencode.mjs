import { runCapture, stripAnsi } from '../exec-utils.mjs';
import {
  withReadonlySuffix,
  parseJsonLines,
  parseJsonLoose,
  deepFindValue,
  getByPath,
  coerceToString,
} from './base.mjs';

const SESSION_KEYS = ['sessionID', 'session_id', 'sessionId', 'thread_id', 'threadId'];

function extractErrorText(ev) {
  const candidates = [
    ev?.error?.data?.message,
    ev?.error?.message,
    ev?.part?.error?.message,
    ev?.part?.state === 'error' ? ev?.part?.message : '',
    typeof ev?.error === 'string' ? ev.error : '',
    typeof ev?.error?.data === 'string' ? ev.error.data : '',
    ev?.message,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  if (ev?.error && typeof ev.error === 'object') {
    try {
      return JSON.stringify(ev.error);
    } catch {
      return '';
    }
  }
  return '';
}

export const opencodeAdapter = {
  id: 'opencode',
  name: 'OpenCode',
  command: 'opencode',
  builtin: true,
  defaultMode: 'edit',
  supportsSessionResume: true,
  supportsWorktree: true,
  supportsReadonly: true,
  supportsStreaming: false,
  capabilities: { supportsStreaming: false },

  buildCommand(ctx) {
    const args = ['run', '--format', 'json'];
    if (ctx.isResume && ctx.sessionId) args.push('--session', ctx.sessionId);
    else args.push('--archived');
    if (ctx.model) args.push('--model', ctx.model);
    if (ctx.worktree) args.push(ctx.worktree === true ? '--worktree' : `--worktree=${ctx.worktree}`);
    if (ctx.mode === 'edit' || ctx.mode === 'full') args.push('--auto');
    if (Array.isArray(ctx.extraArgs)) args.push(...ctx.extraArgs);
    // opencode run takes the message as a positional argument.
    args.push(withReadonlySuffix(ctx.prompt, ctx.mode));
    return { command: 'opencode', args, stdin: '', env: {} };
  },

  parseOutput({ stdout, stderr, exitCode, ctx }) {
    const events = parseJsonLines(stdout);
    let sessionId = '';
    let errorText = '';
    let finalText = '';
    const completeParts = [];
    const deltas = [];

    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      const type = typeof ev.type === 'string' ? ev.type.toLowerCase() : '';
      if (!sessionId) {
        sessionId =
          deepFindValue(ev, SESSION_KEYS) ||
          coerceToString(getByPath(ev, 'session.id')) ||
          coerceToString(getByPath(ev, 'info.sessionID')) ||
          '';
      }
      if (type === 'error' || (ev.error && typeof ev.error === 'object')) {
        const msg = extractErrorText(ev);
        if (msg) errorText = msg;
        continue;
      }
      const part = ev.part && typeof ev.part === 'object' ? ev.part : null;
      if ((type === 'text' || (part && part.type === 'text')) && part && typeof part.text === 'string') {
        completeParts.push(part.text);
        continue;
      }
      if (type === 'text' && typeof ev.text === 'string') {
        completeParts.push(ev.text);
        continue;
      }
      if (['result', 'final', 'done', 'completed'].includes(type)) {
        const value = coerceToString(ev.result ?? ev.text ?? ev.response ?? ev.content);
        if (value) finalText = value;
        continue;
      }
      if (/delta|chunk|stream/.test(type)) {
        const d = coerceToString(ev.delta?.text ?? ev.delta ?? ev.text ?? ev.content);
        if (d) deltas.push(d);
        continue;
      }
      if (!part && typeof ev.result === 'string' && ev.result) {
        finalText = ev.result;
        continue;
      }
      if (!part && typeof ev.text === 'string' && ev.text) {
        completeParts.push(ev.text);
      }
    }

    if (!sessionId) {
      const loose = parseJsonLoose(stdout);
      if (loose && typeof loose === 'object') {
        sessionId = deepFindValue(loose, SESSION_KEYS) || coerceToString(getByPath(loose, 'session.id'));
      }
    }

    let text = finalText || completeParts.join('\n') || deltas.join('');
    if (!text && errorText) text = errorText;
    if (!text) text = stripAnsi(stdout || '').trim();
    if (!text) text = stripAnsi(stderr || '').trim();

    const isError = exitCode !== 0 || Boolean(errorText);
    let error = errorText;
    if (isError && !error) {
      error = stripAnsi(stderr || '').trim() || `opencode exited with code ${exitCode}`;
    }
    return { text, sessionId: sessionId || ctx.sessionId || '', isError, error };
  },

  async listModels() {
    const res = await runCapture('opencode', ['models'], { timeoutSeconds: 15 });
    if (!res.stdout) return [];
    const seen = new Set();
    const models = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = stripAnsi(rawLine).trim();
      if (!line || !line.includes('/')) continue;
      const token = line.split(/\s+/)[0];
      if (/^[A-Za-z0-9_.-]+\/[^\s]+$/.test(token) && !seen.has(token)) {
        seen.add(token);
        models.push(token);
      }
    }
    return models;
  },
};
