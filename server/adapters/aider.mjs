import fs from 'node:fs';
import path from 'node:path';
import { createTempDir, removeDirSafe, stripAnsi } from '../exec-utils.mjs';

export const aiderAdapter = {
  id: 'aider',
  name: 'Aider',
  command: 'aider',
  builtin: true,
  defaultMode: 'edit',
  supportsSessionResume: false,
  supportsWorktree: false,
  supportsReadonly: true,
  supportsStreaming: false,
  capabilities: { supportsStreaming: false },

  buildCommand(ctx) {
    const tmpDir = createTempDir('agy-pilot-aider-');
    const promptFile = path.join(tmpDir, 'prompt.md');
    fs.writeFileSync(promptFile, ctx.prompt, 'utf8');

    const args = ['--yes-always', '--no-auto-commits'];
    if (ctx.mode === 'readonly') args.push('--chat-mode', 'ask', '--dry-run');
    if (ctx.model) args.push('--model', ctx.model);
    if (Array.isArray(ctx.extraArgs)) args.push(...ctx.extraArgs);
    args.push('--message-file', promptFile);

    return {
      command: 'aider',
      args,
      stdin: '',
      env: {},
      meta: { tmpDir, promptFile },
      cleanup: () => removeDirSafe(tmpDir),
    };
  },

  parseOutput({ stdout, stderr, exitCode }) {
    let text = stripAnsi(stdout || '').trim();
    if (!text) text = stripAnsi(stderr || '').trim();
    const isError = exitCode !== 0;
    let error = '';
    if (isError) error = stripAnsi(stderr || '').trim() || `aider exited with code ${exitCode}`;
    if (isError && !text) text = error;
    return { text, sessionId: '', isError, error };
  },
};
