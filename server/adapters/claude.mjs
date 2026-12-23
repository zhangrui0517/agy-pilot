import { DEFAULT_WORKER_SYSTEM_PROMPT, parseJsonLoose, extractStringAtPaths } from './base.mjs';

const PERMISSION_MODE_MAP = {
  readonly: 'plan',
  edit: 'auto',
  full: 'bypassPermissions',
};

export const claudeAdapter = {
  id: 'claude',
  name: 'Claude Code',
  command: 'claude',
  builtin: true,
  defaultMode: 'edit',
  supportsSessionResume: true,
  supportsWorktree: true,
  supportsReadonly: true,

  buildCommand(ctx) {
    // Never pass --bare: keep the user's ~/.claude/settings.json intact.
    const args = [
      '-p',
      '--output-format',
      'json',
      '--permission-mode',
      PERMISSION_MODE_MAP[ctx.mode] || 'auto',
    ];
    if (ctx.isResume && ctx.sessionId) args.push('--resume', ctx.sessionId);
    if (ctx.model) args.push('--model', ctx.model);
    if (ctx.effort) args.push('--effort', ctx.effort);
    if (ctx.worktree) args.push(ctx.worktree === true ? '--worktree' : `--worktree=${ctx.worktree}`);

    const appended = ctx.appendSystemPrompt || (!ctx.isResume ? DEFAULT_WORKER_SYSTEM_PROMPT : '');
    if (appended) args.push('--append-system-prompt', appended);
    if (Array.isArray(ctx.extraArgs)) args.push(...ctx.extraArgs);

    return { command: 'claude', args, stdin: ctx.prompt, env: {} };
  },

  parseOutput({ stdout, stderr, exitCode, ctx }) {
    const parsed = parseJsonLoose(stdout);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      let text = extractStringAtPaths(parsed, ['result', 'message', 'text', 'response']);
      const sessionId =
        extractStringAtPaths(parsed, ['session_id', 'sessionId', 'session.id']) || (ctx.sessionId || '');
      const isError =
        typeof parsed.is_error === 'boolean' ? parsed.is_error || exitCode !== 0 : exitCode !== 0;
      let error = '';
      if (isError) {
        error =
          extractStringAtPaths(parsed, ['error.message', 'error', 'message', 'subtype']) ||
          (stderr || '').trim() ||
          `claude reported an error (exit code ${exitCode})`;
        if (!text) text = error;
      }
      return {
        text,
        sessionId,
        isError,
        error,
        turns: Number.isFinite(parsed.num_turns) ? parsed.num_turns : undefined,
        durationMs: Number.isFinite(parsed.duration_ms) ? parsed.duration_ms : undefined,
        usage: parsed.usage,
        costUsd: parsed.total_cost_usd,
        subtype: typeof parsed.subtype === 'string' ? parsed.subtype : '',
      };
    }
    const rawText = (stdout || '').trim() || (stderr || '').trim();
    const isError = exitCode !== 0;
    let error = '';
    if (isError) error = (stderr || '').trim() || `claude exited with code ${exitCode}`;
    return { text: rawText, sessionId: ctx.sessionId || '', isError, error };
  },
};
