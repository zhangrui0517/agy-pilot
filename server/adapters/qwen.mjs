import {
  withReadonlySuffix,
  parseJsonLoose,
  extractStringAtPaths,
  coerceToString,
} from './base.mjs';

export const qwenAdapter = {
  id: 'qwen',
  name: 'Qwen Code',
  command: 'qwen',
  builtin: true,
  defaultMode: 'edit',
  supportsSessionResume: true,
  supportsWorktree: false,
  supportsReadonly: true,
  supportsStreaming: false,
  capabilities: { supportsStreaming: false },

  buildCommand(ctx) {
    const args = ['-p', '--output-format', 'json'];
    if (ctx.isResume && ctx.sessionId) args.push('--resume', ctx.sessionId);
    if (ctx.model) args.push('--model', ctx.model);
    if (Array.isArray(ctx.extraArgs)) args.push(...ctx.extraArgs);
    const prompt = withReadonlySuffix(ctx.prompt, ctx.mode);
    return { command: 'qwen', args, stdin: prompt, env: {} };
  },

  parseOutput({ stdout, stderr, exitCode, ctx }) {
    const parsed = parseJsonLoose(stdout);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      let text = extractStringAtPaths(parsed, [
        'response',
        'result',
        'text',
        'content',
        'output',
        'message',
      ]);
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
      const isError = exitCode !== 0 || Boolean(errorText) || parsed.is_error === true;
      let error = errorText;
      if (isError && !error) error = (stderr || '').trim() || `qwen exited with code ${exitCode}`;
      if (isError && !text) text = error;
      return { text, sessionId, isError, error, usage: parsed.stats };
    }
    const text = (stdout || '').trim() || (stderr || '').trim();
    const isError = exitCode !== 0;
    let error = '';
    if (isError) error = (stderr || '').trim() || `qwen exited with code ${exitCode}`;
    return { text, sessionId: ctx.sessionId || '', isError, error };
  },
};
