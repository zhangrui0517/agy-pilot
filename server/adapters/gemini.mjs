import { parseJsonLoose, extractStringAtPaths, coerceToString } from './base.mjs';

const APPROVAL_MODE_MAP = {
  readonly: 'plan',
  edit: 'auto_edit',
  full: 'yolo',
};

export const geminiAdapter = {
  id: 'gemini',
  name: 'Google Gemini CLI',
  command: 'gemini',
  builtin: true,
  defaultMode: 'edit',
  supportsSessionResume: true,
  supportsWorktree: true,
  supportsReadonly: true,
  supportsStreaming: false,
  capabilities: { supportsStreaming: false },

  buildCommand(ctx) {
    const args = [
      '--output-format',
      'json',
      '--approval-mode',
      APPROVAL_MODE_MAP[ctx.mode] || 'auto_edit',
    ];
    if (ctx.isResume && ctx.sessionId) args.push('--resume', ctx.sessionId);
    if (ctx.model) args.push('--model', ctx.model);
    if (ctx.worktree) args.push(ctx.worktree === true ? '--worktree' : `--worktree=${ctx.worktree}`);
    if (Array.isArray(ctx.extraArgs)) args.push(...ctx.extraArgs);
    return { command: 'gemini', args, stdin: ctx.prompt, env: {} };
  },

  parseOutput({ stdout, stderr, exitCode, ctx }) {
    const parsed = parseJsonLoose(stdout);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      let text = extractStringAtPaths(parsed, ['response', 'result', 'text', 'content', 'output']);
      if (!text && parsed.message && typeof parsed.message === 'object') {
        text = extractStringAtPaths(parsed.message, ['content', 'text']);
      }
      const sessionId =
        extractStringAtPaths(parsed, ['session_id', 'sessionId', 'session.id']) ||
        (ctx.sessionId || '');
      let errorText = '';
      if (parsed.error !== undefined && parsed.error !== null && parsed.error !== '' && parsed.error !== false) {
        errorText =
          extractStringAtPaths(parsed, ['error.message', 'error']) ||
          (typeof parsed.error === 'string' ? parsed.error : coerceToString(parsed.error));
      }
      const isError = exitCode !== 0 || Boolean(errorText);
      let error = errorText;
      if (isError && !error) error = (stderr || '').trim() || `gemini exited with code ${exitCode}`;
      if (isError && !text) text = error;
      return { text, sessionId, isError, error, usage: parsed.stats };
    }
    const text = (stdout || '').trim() || (stderr || '').trim();
    const isError = exitCode !== 0;
    let error = '';
    if (isError) error = (stderr || '').trim() || `gemini exited with code ${exitCode}`;
    return { text, sessionId: ctx.sessionId || '', isError, error };
  },

  async listModels() {
    const { runCapture } = await import('../exec-utils.mjs');
    const res = await runCapture('gemini', ['--list-models'], { timeoutSeconds: 15 });
    const models = [];
    const seen = new Set();
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line || /^\s/.test(line)) continue;
      const match = line.match(/^([A-Za-z0-9][A-Za-z0-9_.:-]*)\s+\(/);
      if (match && !seen.has(match[1])) {
        seen.add(match[1]);
        models.push(match[1]);
      }
    }
    return models;
  },
};
