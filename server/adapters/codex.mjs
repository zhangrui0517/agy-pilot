import fs from 'node:fs';
import path from 'node:path';
import { createTempDir, removeDirSafe } from '../exec-utils.mjs';
import { parseJsonLines, deepFindValue, firstNonEmptyString } from './base.mjs';

const SANDBOX_BY_MODE = {
  readonly: 'read-only',
  edit: 'workspace-write',
  full: 'danger-full-access',
};

const SESSION_KEYS = ['thread_id', 'threadId', 'session_id', 'sessionId', 'conversation_id'];

export const codexAdapter = {
  id: 'codex',
  name: 'OpenAI Codex',
  command: 'codex',
  builtin: true,
  defaultMode: 'edit',
  supportsSessionResume: true,
  supportsWorktree: true,
  supportsReadonly: true,

  buildCommand(ctx) {
    if (ctx.isResume && !ctx.sessionId) {
      throw new Error('codex resume requires a sessionId.');
    }
    const tmpDir = createTempDir('agy-pilot-codex-');
    const outFile = path.join(tmpDir, 'last-message.txt');
    const args = [];
    const extraArgs = Array.isArray(ctx.extraArgs) ? ctx.extraArgs : [];

    if (ctx.isResume && ctx.sessionId) {
      args.push('exec', 'resume', '--json', '-o', outFile);
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.mode === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
      if (ctx.worktree) args.push('--worktree');
      args.push(...extraArgs);
      args.push('--skip-git-repo-check', ctx.sessionId, '-');
    } else {
      args.push(
        'exec',
        '--json',
        '-o',
        outFile,
        '-C',
        ctx.workDir,
        '-s',
        SANDBOX_BY_MODE[ctx.mode] || 'workspace-write'
      );
      if (ctx.mode === 'edit') args.push('--approve-for-me');
      if (ctx.mode === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.worktree) args.push('--worktree');
      args.push(...extraArgs);
      args.push('--skip-git-repo-check', '-');
    }

    return {
      command: 'codex',
      args,
      stdin: ctx.prompt,
      env: {},
      meta: { tmpDir, outFile },
      cleanup: () => removeDirSafe(tmpDir),
    };
  },

  parseOutput({ stdout, stderr, exitCode, ctx, command }) {
    const events = parseJsonLines(stdout);
    let sessionId = deepFindValue(events, SESSION_KEYS) || (ctx.sessionId || '');
    let errorText = '';
    const messages = [];
    let turns = 0;
    let usage;

    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      const type = typeof ev.type === 'string' ? ev.type : '';
      if (type === 'turn.completed' || type === 'turn.complete') turns += 1;
      if (ev.usage && typeof ev.usage === 'object') usage = ev.usage;
      if (type === 'error' || type === 'turn.failed') {
        const msg = firstNonEmptyString(
          ev.message,
          ev.error?.message,
          typeof ev.error === 'string' ? ev.error : '',
          ev.error?.data?.message
        );
        if (msg) errorText = msg;
      }
      if (type === 'item.completed' && ev.item && typeof ev.item === 'object') {
        const itemType = String(ev.item.type || ev.item.item_type || '');
        if (typeof ev.item.text === 'string' && /message/i.test(itemType)) {
          messages.push(ev.item.text);
        }
        if (itemType === 'error' && typeof ev.item.message === 'string') {
          errorText = ev.item.message;
        }
      }
    }

    let text = '';
    const outFile = command?.meta?.outFile;
    if (outFile) {
      try {
        if (fs.existsSync(outFile)) text = fs.readFileSync(outFile, 'utf8').trim();
      } catch {
        // fall through to event extraction
      }
    }
    if (!text && messages.length) text = messages.join('\n');
    if (!text) text = (stdout || '').trim();
    if (!text && errorText) text = errorText;
    if (!text && stderr) text = stderr.trim();

    const isError = exitCode !== 0 || Boolean(errorText);
    let error = errorText;
    if (isError && !error) {
      error = (stderr || '').trim() || `codex exited with code ${exitCode}`;
    }
    if (isError && !text) text = error;
    return { text, sessionId, isError, error, turns: turns || undefined, usage };
  },
};
