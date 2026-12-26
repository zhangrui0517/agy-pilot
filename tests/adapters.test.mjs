import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { claudeAdapter } from '../server/adapters/claude.mjs';
import { opencodeAdapter } from '../server/adapters/opencode.mjs';
import { codexAdapter } from '../server/adapters/codex.mjs';
import { geminiAdapter } from '../server/adapters/gemini.mjs';
import { aiderAdapter } from '../server/adapters/aider.mjs';
import { qwenAdapter } from '../server/adapters/qwen.mjs';
import {
  DEFAULT_WORKER_SYSTEM_PROMPT,
  READONLY_PROMPT_SUFFIX,
  withReadonlySuffix,
  parseJsonLoose,
  parseJsonLines,
  getByPath,
  deepFindValue,
  createLineBuffer,
  formatActionLabel,
} from '../server/adapters/base.mjs';
import {
  tokenizeArgs,
  createCustomAdapter,
  parseCustomOutput,
  normalizeCustomDefinition,
} from '../server/adapters/custom.mjs';
import { createAdapterRegistry, resolveActiveAgent, probeAdapter, DETECTION_PRIORITY } from '../server/adapters/registry.mjs';
import {
  findExecutable,
  parseCpuTimeToMs,
  buildProcessTreeStats,
  probeProcessTree,
} from '../server/exec-utils.mjs';

const ctx = (over = {}) => ({
  prompt: '请检查 repo',
  workDir: process.cwd(),
  mode: 'edit',
  model: '',
  effort: '',
  worktree: '',
  sessionId: '',
  isResume: false,
  appendSystemPrompt: '',
  extraArgs: [],
  ...over,
});

test('base helpers: JSON extraction, dot paths and readonly suffix', () => {
  assert.deepEqual(parseJsonLoose('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonLoose('log line\n{"a":2}\ntrailer'), { a: 2 });
  assert.deepEqual(parseJsonLoose('```json\n{"a":3}\n```'), { a: 3 });
  assert.equal(parseJsonLoose('no json here'), null);

  const lines = parseJsonLines('{"type":"a"}\nnot json\n\n{"type":"b"}\n');
  assert.deepEqual(lines, [{ type: 'a' }, { type: 'b' }]);
  assert.deepEqual(parseJsonLines('{\n  "type": "pretty"\n}'), [{ type: 'pretty' }]);

  assert.equal(getByPath({ a: { b: [{ c: 'x' }] } }, 'a.b.0.c'), 'x');
  assert.equal(getByPath({ a: 1 }, 'a.b'), undefined);
  assert.equal(deepFindValue([{ nested: { sessionID: 'ses_1' } }], ['sessionID']), 'ses_1');
  assert.equal(deepFindValue({}, ['sessionID']), '');

  assert.equal(withReadonlySuffix('p', 'edit'), 'p');
  assert.equal(withReadonlySuffix('p', 'readonly'), `p${READONLY_PROMPT_SUFFIX}`);
});

test('claude adapter: command assembly (no --bare) and JSON parsing', () => {
  const cmd = claudeAdapter.buildCommand(
    ctx({ model: 'sonnet', effort: 'high', worktree: 'feat', extraArgs: ['--verbose'] })
  );
  assert.equal(cmd.command, 'claude');
  assert.equal(cmd.stdin, '请检查 repo');
  assert.deepEqual(cmd.args.slice(0, 6), [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'auto',
  ]);
  assert.ok(!cmd.args.includes('--dangerously-skip-permissions'));
  assert.ok(!cmd.args.includes('--bare'));
  assert.ok(cmd.args.includes('--model'));
  assert.equal(cmd.args[cmd.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(cmd.args[cmd.args.indexOf('--effort') + 1], 'high');
  assert.ok(cmd.args.includes('--worktree=feat'));
  assert.equal(cmd.args[cmd.args.indexOf('--append-system-prompt') + 1], DEFAULT_WORKER_SYSTEM_PROMPT);
  assert.equal(cmd.args[cmd.args.length - 1], '--verbose');
  assert.ok(!cmd.args.includes('--resume'));

  const readonly = claudeAdapter.buildCommand(ctx({ mode: 'readonly' }));
  assert.equal(readonly.args[readonly.args.indexOf('--permission-mode') + 1], 'plan');
  const full = claudeAdapter.buildCommand(ctx({ mode: 'full', worktree: true }));
  assert.equal(full.args[full.args.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.ok(full.args.includes('--dangerously-skip-permissions'));
  assert.ok(full.args.includes('--worktree'));

  const resume = claudeAdapter.buildCommand(
    ctx({ isResume: true, sessionId: 'sid-1', appendSystemPrompt: 'custom suffix' })
  );
  assert.equal(resume.args[resume.args.indexOf('--resume') + 1], 'sid-1');
  assert.equal(resume.args[resume.args.indexOf('--append-system-prompt') + 1], 'custom suffix');
  const resumeNoSys = claudeAdapter.buildCommand(ctx({ isResume: true, sessionId: 'sid-1' }));
  assert.equal(
    resumeNoSys.args[resumeNoSys.args.indexOf('--append-system-prompt') + 1],
    DEFAULT_WORKER_SYSTEM_PROMPT
  );
  const resumeEmptySys = claudeAdapter.buildCommand(
    ctx({ isResume: true, sessionId: 'sid-1', appendSystemPrompt: '' })
  );
  assert.equal(
    resumeEmptySys.args[resumeEmptySys.args.indexOf('--append-system-prompt') + 1],
    DEFAULT_WORKER_SYSTEM_PROMPT
  );
  const resumeUndefinedSys = claudeAdapter.buildCommand({
    isResume: true,
    sessionId: 'sid-1',
    prompt: '继续',
    workDir: process.cwd(),
    mode: 'edit',
  });
  assert.equal(
    resumeUndefinedSys.args[resumeUndefinedSys.args.indexOf('--append-system-prompt') + 1],
    DEFAULT_WORKER_SYSTEM_PROMPT
  );
  const firstEmptySys = claudeAdapter.buildCommand(ctx({ appendSystemPrompt: '' }));
  assert.equal(
    firstEmptySys.args[firstEmptySys.args.indexOf('--append-system-prompt') + 1],
    DEFAULT_WORKER_SYSTEM_PROMPT
  );

  const parsed = claudeAdapter.parseOutput({
    stdout: JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '完成',
      session_id: 'c-1',
      num_turns: 3,
      duration_ms: 1234,
      total_cost_usd: 0.02,
      usage: { input_tokens: 10 },
    }),
    stderr: '',
    exitCode: 0,
    ctx: ctx(),
  });
  assert.equal(parsed.text, '完成');
  assert.equal(parsed.sessionId, 'c-1');
  assert.equal(parsed.isError, false);
  assert.equal(parsed.turns, 3);
  assert.equal(parsed.costUsd, 0.02);
  assert.deepEqual(parsed.usage, { input_tokens: 10 });

  const err = claudeAdapter.parseOutput({
    stdout: JSON.stringify({
      is_error: true,
      subtype: 'error_during_execution',
      result: '',
      session_id: 'c-2',
    }),
    stderr: '',
    exitCode: 0,
    ctx: ctx(),
  });
  assert.equal(err.isError, true);
  assert.ok(err.error.length > 0);
  assert.equal(err.text, err.error);

  const raw = claudeAdapter.parseOutput({
    stdout: 'plain text output',
    stderr: 'warning',
    exitCode: 0,
    ctx: ctx(),
  });
  assert.equal(raw.text, 'plain text output');
  assert.equal(raw.isError, false);

  const failed = claudeAdapter.parseOutput({
    stdout: '',
    stderr: 'boom',
    exitCode: 2,
    ctx: ctx({ sessionId: 'keep-me', isResume: true }),
  });
  assert.equal(failed.isError, true);
  assert.equal(failed.error, 'boom');
  assert.equal(failed.sessionId, 'keep-me');
});

test('opencode adapter: args, readonly suffix and NDJSON parsing', () => {
  const cmd = opencodeAdapter.buildCommand(
    ctx({ model: 'openai/gpt-5', worktree: 'wt', extraArgs: ['--thinking'] })
  );
  assert.equal(cmd.command, 'opencode');
  assert.equal(cmd.stdin, '');
  assert.deepEqual(cmd.args.slice(0, 2), ['run', '--format']);
  assert.equal(cmd.args[2], 'json');
  assert.ok(cmd.args.includes('--archived'));
  assert.equal(cmd.args[cmd.args.indexOf('--model') + 1], 'openai/gpt-5');
  assert.ok(cmd.args.includes('--worktree=wt'));
  assert.ok(cmd.args.includes('--auto'));
  assert.ok(cmd.args.includes('--thinking'));
  assert.equal(cmd.args[cmd.args.length - 1], '请检查 repo');

  const ro = opencodeAdapter.buildCommand(ctx({ mode: 'readonly' }));
  assert.ok(!ro.args.includes('--auto'));
  assert.ok(ro.args[ro.args.length - 1].startsWith('请检查 repo'));
  assert.ok(ro.args[ro.args.length - 1].endsWith(READONLY_PROMPT_SUFFIX));
  const full = opencodeAdapter.buildCommand(ctx({ mode: 'full' }));
  assert.ok(full.args.includes('--auto'));

  const resume = opencodeAdapter.buildCommand(ctx({ isResume: true, sessionId: 'ses_r' }));
  assert.equal(resume.args[resume.args.indexOf('--session') + 1], 'ses_r');
  assert.ok(!resume.args.includes('--archived'));

  const ndjson = [
    JSON.stringify({ type: 'session.updated', sessionID: 'ses_abc', properties: { info: { id: 'ses_abc' } } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { type: 'text', text: '第一段' } }),
    JSON.stringify({ type: 'tool', sessionID: 'ses_abc', part: { type: 'tool', tool: 'bash' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { type: 'text', text: '第二段' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc', part: { reason: 'stop' } }),
  ].join('\n');
  const parsed = opencodeAdapter.parseOutput({ stdout: ndjson, stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(parsed.text, '第一段\n第二段');
  assert.equal(parsed.sessionId, 'ses_abc');
  assert.equal(parsed.isError, false);

  const deltaAndFinal = [
    JSON.stringify({ type: 'session', session_id: 'ses_d' }),
    JSON.stringify({ type: 'delta', delta: { text: 'Hel' } }),
    JSON.stringify({ type: 'delta', delta: { text: 'lo' } }),
    JSON.stringify({ type: 'result', result: 'Hello world', sessionID: 'ses_d' }),
  ].join('\n');
  const parsed2 = opencodeAdapter.parseOutput({ stdout: deltaAndFinal, stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(parsed2.text, 'Hello world');
  assert.equal(parsed2.sessionId, 'ses_d');

  const deltaOnly = [
    JSON.stringify({ type: 'delta', delta: { text: 'A' } }),
    JSON.stringify({ type: 'delta', delta: { text: 'B' } }),
  ].join('\n');
  const parsed3 = opencodeAdapter.parseOutput({ stdout: deltaOnly, stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(parsed3.text, 'AB');

  const errEvent = JSON.stringify({
    type: 'error',
    sessionID: 'ses_err',
    error: { name: 'APIError', data: { message: 'quota exceeded' } },
  });
  const parsedErr = opencodeAdapter.parseOutput({ stdout: errEvent, stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(parsedErr.isError, true);
  assert.equal(parsedErr.error, 'quota exceeded');
  assert.equal(parsedErr.text, 'quota exceeded');

  const raw = opencodeAdapter.parseOutput({ stdout: 'oops', stderr: 'boom', exitCode: 2, ctx: ctx() });
  assert.equal(raw.isError, true);
  assert.equal(raw.text, 'oops');
  assert.equal(raw.error, 'boom');
});

test('codex adapter: new/resume commands, temp out file parsing and cleanup', () => {
  const workDir = process.cwd();
  const cmd = codexAdapter.buildCommand(
    ctx({ workDir, model: 'gpt-5-codex', worktree: true, extraArgs: ['--color', 'never'] })
  );
  assert.equal(cmd.command, 'codex');
  assert.equal(cmd.stdin, '请检查 repo');
  const args = cmd.args;
  assert.deepEqual(args.slice(0, 3), ['exec', '--json', '-o']);
  assert.equal(args[3], cmd.meta.outFile);
  assert.equal(args[args.indexOf('-C') + 1], workDir);
  assert.equal(args[args.indexOf('-s') + 1], 'workspace-write');
  assert.ok(args.includes('--full-auto'));
  assert.ok(!args.includes('--approve-for-me'));
  assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-5-codex');
  assert.ok(args.includes('--worktree'));
  assert.ok(args.includes('--color'));
  assert.deepEqual(args.slice(-2), ['--skip-git-repo-check', '-']);
  assert.ok(fs.existsSync(cmd.meta.tmpDir));

  fs.writeFileSync(cmd.meta.outFile, 'Final answer from file', 'utf8');
  const jsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thread-123' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'from events' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5 } }),
  ].join('\n');
  const parsed = codexAdapter.parseOutput({
    stdout: jsonl,
    stderr: '',
    exitCode: 0,
    ctx: ctx(),
    command: cmd,
  });
  assert.equal(parsed.text, 'Final answer from file');
  assert.equal(parsed.sessionId, 'thread-123');
  assert.equal(parsed.turns, 1);
  assert.deepEqual(parsed.usage, { input_tokens: 5 });
  assert.equal(parsed.isError, false);

  cmd.cleanup();
  assert.equal(fs.existsSync(cmd.meta.tmpDir), false);

  const roCmd = codexAdapter.buildCommand(ctx({ mode: 'readonly' }));
  assert.equal(roCmd.args[roCmd.args.indexOf('-s') + 1], 'read-only');
  assert.ok(!roCmd.args.includes('--approve-for-me'));
  assert.ok(!roCmd.args.includes('--full-auto'));
  roCmd.cleanup();

  const fullCmd = codexAdapter.buildCommand(ctx({ mode: 'full' }));
  assert.equal(fullCmd.args[fullCmd.args.indexOf('-s') + 1], 'danger-full-access');
  assert.ok(fullCmd.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!fullCmd.args.includes('--full-auto'));
  fullCmd.cleanup();

  const resume = codexAdapter.buildCommand(
    ctx({ workDir, isResume: true, sessionId: '11111111-2222-3333-4444-555555555555', model: 'o3' })
  );
  assert.deepEqual(resume.args.slice(0, 6), [
    'exec',
    'resume',
    '--json',
    '-o',
    resume.meta.outFile,
    '-C',
  ]);
  assert.equal(resume.args[resume.args.indexOf('-C') + 1], workDir);
  assert.equal(resume.args[resume.args.indexOf('-s') + 1], 'workspace-write');
  assert.equal(resume.args[resume.args.indexOf('-m') + 1], 'o3');
  assert.ok(!resume.args.includes('--approve-for-me'));
  assert.deepEqual(resume.args.slice(-3), [
    '--skip-git-repo-check',
    '11111111-2222-3333-4444-555555555555',
    '-',
  ]);
  resume.cleanup();

  const resumeFull = codexAdapter.buildCommand(
    ctx({ mode: 'full', isResume: true, sessionId: 'sid-full' })
  );
  assert.equal(resumeFull.args[resumeFull.args.indexOf('-s') + 1], 'danger-full-access');
  assert.ok(resumeFull.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.equal(resumeFull.args[resumeFull.args.indexOf('-C') + 1], workDir);
  resumeFull.cleanup();

  const resumeRo = codexAdapter.buildCommand(
    ctx({ mode: 'readonly', isResume: true, sessionId: 'sid-ro' })
  );
  assert.equal(resumeRo.args[resumeRo.args.indexOf('-s') + 1], 'read-only');
  assert.equal(resumeRo.args[resumeRo.args.indexOf('-C') + 1], workDir);
  resumeRo.cleanup();

  assert.throws(() => codexAdapter.buildCommand(ctx({ isResume: true, sessionId: '' })), /sessionId/);

  const noFileCmd = codexAdapter.buildCommand(ctx({ workDir }));
  const parsedFallback = codexAdapter.parseOutput({
    stdout: jsonl,
    stderr: '',
    exitCode: 0,
    ctx: ctx(),
    command: noFileCmd,
  });
  assert.equal(parsedFallback.text, 'from events');
  noFileCmd.cleanup();

  const parsedErr = codexAdapter.parseOutput({
    stdout: JSON.stringify({ type: 'turn.failed', message: 'rate limited' }),
    stderr: '',
    exitCode: 0,
    ctx: ctx(),
    command: { meta: {} },
  });
  assert.equal(parsedErr.isError, true);
  assert.equal(parsedErr.error, 'rate limited');
});

test('gemini adapter: approval modes and JSON parsing', () => {
  const readonly = geminiAdapter.buildCommand(ctx({ mode: 'readonly', model: 'gemini-2.5-pro' }));
  assert.equal(readonly.command, 'gemini');
  assert.equal(readonly.stdin, '请检查 repo');
  assert.equal(readonly.args[readonly.args.indexOf('--output-format') + 1], 'json');
  assert.equal(readonly.args[readonly.args.indexOf('--approval-mode') + 1], 'plan');
  assert.equal(readonly.args[readonly.args.indexOf('--model') + 1], 'gemini-2.5-pro');
  const edit = geminiAdapter.buildCommand(ctx({ mode: 'edit' }));
  assert.equal(edit.args[edit.args.indexOf('--approval-mode') + 1], 'auto_edit');
  const full = geminiAdapter.buildCommand(ctx({ mode: 'full', worktree: 'wt' }));
  assert.equal(full.args[full.args.indexOf('--approval-mode') + 1], 'yolo');
  assert.ok(full.args.includes('--worktree=wt'));
  const resume = geminiAdapter.buildCommand(ctx({ isResume: true, sessionId: 'gem-s' }));
  assert.equal(resume.args[resume.args.indexOf('--resume') + 1], 'gem-s');

  const parsed = geminiAdapter.parseOutput({
    stdout: JSON.stringify({ response: 'gemini answer', session_id: 'gem-1', stats: { models: {} } }),
    stderr: '',
    exitCode: 0,
    ctx: ctx(),
  });
  assert.equal(parsed.text, 'gemini answer');
  assert.equal(parsed.sessionId, 'gem-1');
  assert.equal(parsed.isError, false);
  assert.deepEqual(parsed.usage, { models: {} });

  const err = geminiAdapter.parseOutput({
    stdout: JSON.stringify({ error: { message: 'invalid api key' } }),
    stderr: '',
    exitCode: 0,
    ctx: ctx(),
  });
  assert.equal(err.isError, true);
  assert.equal(err.error, 'invalid api key');

  const raw = geminiAdapter.parseOutput({ stdout: 'plain', stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(raw.text, 'plain');
});

test('aider adapter: temp prompt file, readonly flags, parsing and cleanup', () => {
  const cmd = aiderAdapter.buildCommand(ctx({ mode: 'readonly', model: 'gpt-4o' }));
  assert.equal(cmd.command, 'aider');
  assert.equal(cmd.stdin, '');
  assert.ok(fs.existsSync(cmd.meta.promptFile));
  assert.equal(fs.readFileSync(cmd.meta.promptFile, 'utf8'), '请检查 repo');
  assert.ok(cmd.args.includes('--yes-always'));
  assert.ok(cmd.args.includes('--no-auto-commits'));
  assert.equal(cmd.args[cmd.args.indexOf('--chat-mode') + 1], 'ask');
  assert.ok(cmd.args.includes('--dry-run'));
  assert.equal(cmd.args[cmd.args.indexOf('--model') + 1], 'gpt-4o');
  assert.equal(cmd.args[cmd.args.indexOf('--message-file') + 1], cmd.meta.promptFile);
  cmd.cleanup();
  assert.equal(fs.existsSync(cmd.meta.tmpDir), false);

  const edit = aiderAdapter.buildCommand(ctx({ mode: 'edit' }));
  assert.ok(!edit.args.includes('--dry-run'));
  assert.ok(!edit.args.includes('--chat-mode'));
  edit.cleanup();

  assert.equal(aiderAdapter.supportsSessionResume, false);
  const parsed = aiderAdapter.parseOutput({
    stdout: '\u001b[32mDone\u001b[0m editing',
    stderr: '',
    exitCode: 0,
  });
  assert.equal(parsed.text, 'Done editing');
  assert.equal(parsed.isError, false);
  const failed = aiderAdapter.parseOutput({ stdout: '', stderr: 'bad things', exitCode: 1 });
  assert.equal(failed.isError, true);
  assert.equal(failed.error, 'bad things');
  assert.equal(failed.text, 'bad things');
});

test('qwen adapter: command assembly and parsing with fallback', () => {
  const cmd = qwenAdapter.buildCommand(ctx({ model: 'qwen-max', extraArgs: ['--foo'] }));
  assert.equal(cmd.command, 'qwen');
  assert.deepEqual(cmd.args.slice(0, 3), ['-p', '--output-format', 'json']);
  assert.equal(cmd.stdin, '请检查 repo');
  assert.ok(cmd.args.includes('--foo'));
  assert.ok(!cmd.args.includes('--resume'));

  const resume = qwenAdapter.buildCommand(ctx({ isResume: true, sessionId: 'q-1', mode: 'readonly', model: 'm' }));
  assert.equal(resume.args[resume.args.indexOf('--resume') + 1], 'q-1');
  assert.equal(resume.args[resume.args.indexOf('--model') + 1], 'm');
  assert.ok(resume.stdin.endsWith(READONLY_PROMPT_SUFFIX));

  const parsed = qwenAdapter.parseOutput({
    stdout: JSON.stringify({ result: 'qwen answer', session_id: 'q-1' }),
    stderr: '',
    exitCode: 0,
    ctx: ctx(),
  });
  assert.equal(parsed.text, 'qwen answer');
  assert.equal(parsed.sessionId, 'q-1');
  assert.equal(parsed.isError, false);

  const raw = qwenAdapter.parseOutput({ stdout: 'plain qwen', stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(raw.text, 'plain qwen');
  assert.equal(raw.sessionId, '');
});

test('custom adapter: tokenizer, templates, placeholders and model flags', () => {
  assert.deepEqual(
    tokenizeArgs('--flag "hello world" \'a b\' C:\\path\\x --model={{model}}'),
    ['--flag', 'hello world', 'a b', 'C:\\path\\x', '--model={{model}}']
  );
  assert.deepEqual(tokenizeArgs(''), []);
  assert.deepEqual(tokenizeArgs(['a', 'b c']), ['a', 'b c']);

  const def = normalizeCustomDefinition({ id: 'c1', name: '', argsTemplate: ['x'], outputFormat: 'bogus' });
  assert.equal(def.outputFormat, 'text');
  assert.equal(def.argsTemplate[0], 'x');

  const stdinAdapter = createCustomAdapter({
    id: 'c-stdin',
    name: 'C Stdin',
    command: 'node',
    argsTemplate: ['a.js', '--json'],
    modelFlag: '--model',
    outputFormat: 'json',
  });
  assert.equal(stdinAdapter.supportsReadonly, true);
  assert.equal(stdinAdapter.supportsSessionResume, false);
  const stdinCmd = stdinAdapter.buildCommand(ctx({ prompt: 'P', model: 'm-x' }));
  assert.deepEqual(stdinCmd.args, ['a.js', '--json', '--model', 'm-x']);
  assert.equal(stdinCmd.stdin, 'P');

  const argAdapter = createCustomAdapter({
    id: 'c-arg',
    name: 'C Arg',
    command: 'node',
    argsTemplate: 'a.js --prompt "{{prompt}}" --model {{model}} --cwd {{workDir}} --mode {{mode}}',
    outputFormat: 'json',
  });
  const argCmd = argAdapter.buildCommand(ctx({ prompt: 'hello world', model: 'm1', workDir: 'W', mode: 'readonly' }));
  assert.equal(argCmd.stdin, '');
  assert.equal(argCmd.args[0], 'a.js');
  assert.equal(argCmd.args[1], '--prompt');
  assert.ok(argCmd.args[2].startsWith('hello world'));
  assert.ok(argCmd.args[2].endsWith(READONLY_PROMPT_SUFFIX));
  assert.equal(argCmd.args[argCmd.args.indexOf('--model') + 1], 'm1');
  assert.equal(argCmd.args[argCmd.args.indexOf('--cwd') + 1], 'W');
  assert.equal(argCmd.args[argCmd.args.indexOf('--mode') + 1], 'readonly');

  const argAppend = createCustomAdapter({
    id: 'c-arg2',
    name: 'C Arg 2',
    command: 'node',
    argsTemplate: ['a.js', '--json'],
    inputMode: 'arg',
    modelFlag: '--model',
  });
  const argAppendCmd = argAppend.buildCommand(ctx({ prompt: 'P2', model: 'm2' }));
  assert.deepEqual(argAppendCmd.args, ['a.js', '--json', '--model', 'm2', 'P2']);
  assert.equal(argAppendCmd.stdin, '');

  const fileAdapter = createCustomAdapter({
    id: 'c-file',
    name: 'C File',
    command: 'node',
    argsTemplate: ['a.js', '--prompt-file', '{{promptFile}}'],
  });
  const fileCmd = fileAdapter.buildCommand(ctx({ prompt: 'P3' }));
  assert.equal(fileCmd.stdin, '');
  assert.equal(fileCmd.args[1], '--prompt-file');
  assert.ok(fs.existsSync(fileCmd.args[2]));
  assert.equal(fs.readFileSync(fileCmd.args[2], 'utf8'), 'P3');
  fileCmd.cleanup();
  assert.equal(fs.existsSync(fileCmd.args[2]), false);

  const noModel = createCustomAdapter({ id: 'c-nomodel', name: 'NoModel', command: 'node', argsTemplate: ['a.js'] });
  assert.throws(() => noModel.buildCommand(ctx({ model: 'x' })), /does not support model override/);

  const resumable = createCustomAdapter({
    id: 'c-resume',
    name: 'Resume',
    command: 'node',
    argsTemplate: ['a.js', '--stdin'],
    resumeArgsTemplate: ['a.js', '--resume', '{{sessionId}}'],
  });
  assert.equal(resumable.supportsSessionResume, true);
  const resumeCmd = resumable.buildCommand(ctx({ isResume: true, sessionId: 'S-9' }));
  assert.deepEqual(resumeCmd.args, ['a.js', '--resume', 'S-9']);
  assert.throws(() => stdinAdapter.buildCommand(ctx({ isResume: true, sessionId: 'S' })), /cannot resume/);
  const badResume = createCustomAdapter({
    id: 'c-badresume',
    name: 'BadResume',
    command: 'node',
    argsTemplate: ['a.js'],
    resumeArgsTemplate: ['a.js', '--continue'],
  });
  assert.throws(() => badResume.buildCommand(ctx({ isResume: true, sessionId: 'S' })), /\{\{sessionId\}\}/);

  const envAdapter = createCustomAdapter({
    id: 'c-env',
    name: 'Env',
    command: 'node',
    argsTemplate: ['a.js'],
    env: { MY_VAR: 'v1' },
  });
  assert.deepEqual(envAdapter.buildCommand(ctx()).env, { MY_VAR: 'v1' });
});

test('custom adapter: output parsing for json, jsonl and text formats', () => {
  const jsonDef = {
    id: 'x',
    name: 'X',
    command: 'node',
    outputFormat: 'json',
    resultField: 'data.result',
    sessionIdField: 'data.sessionId',
  };
  const jsonOut = parseCustomOutput(
    { stdout: JSON.stringify({ data: { result: 'ok-result', sessionId: 'sess-9' } }), stderr: '', exitCode: 0, ctx: ctx() },
    jsonDef
  );
  assert.equal(jsonOut.text, 'ok-result');
  assert.equal(jsonOut.sessionId, 'sess-9');
  assert.equal(jsonOut.isError, false);

  const autoJson = parseCustomOutput(
    { stdout: JSON.stringify({ result: 'auto', session_id: 's-2' }), stderr: '', exitCode: 0, ctx: ctx() },
    { id: 'y', outputFormat: 'json' }
  );
  assert.equal(autoJson.text, 'auto');
  assert.equal(autoJson.sessionId, 's-2');

  const jsonErr = parseCustomOutput(
    { stdout: JSON.stringify({ error: { message: 'bad input' } }), stderr: '', exitCode: 0, ctx: ctx() },
    { id: 'z', outputFormat: 'json' }
  );
  assert.equal(jsonErr.isError, true);
  assert.equal(jsonErr.error, 'bad input');

  const notJson = parseCustomOutput(
    { stdout: 'not json at all', stderr: '', exitCode: 0, ctx: ctx() },
    { id: 'z', outputFormat: 'json' }
  );
  assert.equal(notJson.text, 'not json at all');
  assert.equal(notJson.isError, false);

  const jsonlStdout = [
    JSON.stringify({ type: 'session', sessionID: 'jsonl-sess' }),
    JSON.stringify({ type: 'delta', delta: 'part1-' }),
    JSON.stringify({ type: 'delta', delta: 'part2' }),
    JSON.stringify({ type: 'result', result: 'final-answer', session_id: 'jsonl-sess' }),
  ].join('\n');
  const jsonlOut = parseCustomOutput(
    { stdout: jsonlStdout, stderr: '', exitCode: 0, ctx: ctx() },
    { id: 'j', outputFormat: 'jsonl' }
  );
  assert.equal(jsonlOut.text, 'final-answer');
  assert.equal(jsonlOut.sessionId, 'jsonl-sess');
  assert.equal(jsonlOut.isError, false);

  const deltaOnly = [
    JSON.stringify({ type: 'chunk', delta: { text: 'A' } }),
    JSON.stringify({ type: 'chunk', delta: { text: 'B' } }),
  ].join('\n');
  const deltaOut = parseCustomOutput(
    { stdout: deltaOnly, stderr: '', exitCode: 0, ctx: ctx() },
    { id: 'j', outputFormat: 'jsonl' }
  );
  assert.equal(deltaOut.text, 'AB');

  const plainParts = [
    JSON.stringify({ type: 'text', text: 'line one' }),
    JSON.stringify({ type: 'text', text: 'line two' }),
  ].join('\n');
  const partsOut = parseCustomOutput(
    { stdout: plainParts, stderr: '', exitCode: 0, ctx: ctx() },
    { id: 'j', outputFormat: 'jsonl' }
  );
  assert.equal(partsOut.text, 'line one\nline two');

  const jsonlErr = parseCustomOutput(
    {
      stdout: [
        JSON.stringify({ type: 'session', sessionId: 'e1' }),
        JSON.stringify({ type: 'error', message: 'stream failed' }),
      ].join('\n'),
      stderr: '',
      exitCode: 0,
      ctx: ctx(),
    },
    { id: 'j', outputFormat: 'jsonl' }
  );
  assert.equal(jsonlErr.isError, true);
  assert.equal(jsonlErr.error, 'stream failed');

  const textOut = parseCustomOutput(
    { stdout: '  hello world  ', stderr: '', exitCode: 0, ctx: ctx() },
    { id: 't', outputFormat: 'text' }
  );
  assert.equal(textOut.text, 'hello world');
  assert.equal(textOut.sessionId, '');

  const textFail = parseCustomOutput(
    { stdout: '', stderr: 'oops', exitCode: 2, ctx: ctx() },
    { id: 't', outputFormat: 'text' }
  );
  assert.equal(textFail.isError, true);
  assert.equal(textFail.error, 'oops');
  assert.equal(textFail.text, 'oops');
});

function makeFakeAdapter(id, command, extra = {}) {
  return {
    id,
    name: id,
    command,
    builtin: false,
    custom: true,
    defaultMode: 'edit',
    defaultModel: '',
    supportsSessionResume: false,
    supportsWorktree: false,
    supportsReadonly: true,
    ...extra,
  };
}

function makeFakeRegistry(adapters) {
  const map = new Map(adapters.map((a) => [a.id, a]));
  return {
    all: adapters,
    builtins: adapters.filter((a) => a.builtin),
    customs: adapters.filter((a) => a.custom),
    get: (id) => map.get(id) || null,
    has: (id) => map.has(id),
  };
}

test('registry merges builtins and custom agents', () => {
  const config = {
    defaultAgent: '',
    customAgents: {
      mynode: {
        id: 'mynode',
        name: 'My Node',
        command: process.execPath,
        argsTemplate: ['-e', 'console.log(1)'],
        outputFormat: 'text',
      },
    },
  };
  const registry = createAdapterRegistry(config);
  assert.deepEqual(
    registry.all.map((a) => a.id),
    ['claude', 'codex', 'opencode', 'gemini', 'qwen', 'aider', 'mynode']
  );
  assert.ok(registry.get('mynode').custom);
  assert.equal(registry.get('claude').builtin, true);
  assert.equal(registry.get('missing'), null);
});

test('probeAdapter reports install state, capabilities and optional models without enabled flag', async () => {
  const adapter = {
    id: 'fake',
    name: 'Fake',
    command: process.execPath,
    builtin: false,
    custom: true,
    defaultMode: 'edit',
    defaultModel: '',
    supportsSessionResume: true,
    supportsWorktree: false,
    supportsReadonly: true,
    async listModels() {
      return ['fake-model-1', 'fake-model-2'];
    },
  };
  const config = {
    defaultAgent: 'fake',
    agents: {
      fake: { defaultModel: 'cfg-model', defaultMode: 'readonly', effort: 'high', extraArgs: ['--x'] },
    },
  };
  const without = await probeAdapter(adapter, config, { includeModels: false });
  assert.equal(without.installed, true);
  assert.equal(without.isDefault, true);
  assert.equal(without.defaultModel, 'cfg-model');
  assert.equal(without.defaultMode, 'readonly');
  assert.equal(without.defaultEffort, 'high');
  assert.equal('enabled' in without, false);
  assert.deepEqual(without.models, []);

  const withModels = await probeAdapter(adapter, config, { includeModels: true });
  assert.deepEqual(withModels.models, ['fake-model-1', 'fake-model-2']);
  assert.equal('enabled' in withModels, false);
});

test('resolveActiveAgent never falls back when configured default or requested agent is unavailable', () => {
  const registry = makeFakeRegistry([
    makeFakeAdapter('missingcl', 'agy-pilot-definitely-missing-cli-xyz'),
    makeFakeAdapter('mynode', process.execPath),
  ]);

  const configuredMissing = resolveActiveAgent({ defaultAgent: 'missingcl' }, registry);
  assert.equal(configuredMissing.agentId, '');
  assert.equal(configuredMissing.adapter, null);
  assert.equal(configuredMissing.source, 'unavailable');
  assert.equal(configuredMissing.configuredDefaultUnavailable, 'missingcl');
  assert.deepEqual(configuredMissing.installedAgents, ['mynode']);
  assert.match(configuredMissing.reason, /not installed/);

  const configuredUnknown = resolveActiveAgent({ defaultAgent: 'ghost' }, registry);
  assert.equal(configuredUnknown.adapter, null);
  assert.equal(configuredUnknown.configuredDefaultUnavailable, 'ghost');
  assert.deepEqual(configuredUnknown.installedAgents, ['mynode']);
  assert.match(configuredUnknown.reason, /not registered/);

  const configuredInstalled = resolveActiveAgent({ defaultAgent: 'mynode' }, registry);
  assert.equal(configuredInstalled.agentId, 'mynode');
  assert.equal(configuredInstalled.source, 'configured');
  assert.equal(configuredInstalled.adapter.id, 'mynode');
  assert.equal(configuredInstalled.configuredDefaultUnavailable, '');

  const explicit = resolveActiveAgent({ defaultAgent: '' }, registry, 'mynode');
  assert.equal(explicit.agentId, 'mynode');
  assert.equal(explicit.source, 'explicit');
  assert.equal(explicit.adapter.id, 'mynode');

  const explicitMissing = resolveActiveAgent({ defaultAgent: 'mynode' }, registry, 'missingcl');
  assert.equal(explicitMissing.agentId, '');
  assert.equal(explicitMissing.adapter, null);
  assert.equal(explicitMissing.configuredDefaultUnavailable, '');
  assert.match(explicitMissing.reason, /not installed/);
  assert.deepEqual(explicitMissing.installedAgents, ['mynode']);

  const explicitUnknown = resolveActiveAgent({ defaultAgent: 'mynode' }, registry, 'ghost');
  assert.equal(explicitUnknown.adapter, null);
  assert.match(explicitUnknown.reason, /Unknown agent/);

  const none = resolveActiveAgent(
    { defaultAgent: '' },
    makeFakeRegistry([makeFakeAdapter('missingcl', 'agy-pilot-definitely-missing-cli-xyz')])
  );
  assert.equal(none.agentId, '');
  assert.equal(none.source, 'none');
  assert.equal(none.adapter, null);
  assert.deepEqual(none.installedAgents, []);
});

test('resolveActiveAgent zero-config auto-detects the first installed agent', () => {
  const registry = makeFakeRegistry([
    makeFakeAdapter('missingcl', 'agy-pilot-definitely-missing-cli-xyz'),
    makeFakeAdapter('mynode', process.execPath),
  ]);
  const auto = resolveActiveAgent({ defaultAgent: '' }, registry);
  assert.equal(auto.agentId, 'mynode');
  assert.equal(auto.source, 'auto-detected');
  assert.equal(auto.adapter.id, 'mynode');
  assert.equal(auto.configuredDefaultUnavailable, '');
  assert.deepEqual(auto.installedAgents, ['mynode']);

  const real = createAdapterRegistry({});
  const realResult = resolveActiveAgent({ defaultAgent: '' }, real);
  const expected =
    DETECTION_PRIORITY.find((id) => {
      const adapter = real.get(id);
      return adapter && findExecutable(adapter.command);
    }) || '';
  assert.equal(realResult.agentId, expected);
  assert.equal(realResult.configuredDefaultUnavailable, '');
  if (expected) assert.equal(realResult.source, 'auto-detected');
});

test('base streaming helpers: line buffer splits chunks and strips CRLF', () => {
  const lines = [];
  const buffer = createLineBuffer((line) => lines.push(line));
  buffer.push('{"a":1}\n{"b":');
  assert.deepEqual(lines, ['{"a":1}']);
  buffer.push('2}\r\n{"c":3}');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  assert.equal(buffer.pending(), '{"c":3}');
  buffer.flush();
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
  buffer.flush();
  assert.equal(lines.length, 3);
  buffer.push(Buffer.from('buffered line\n'));
  assert.equal(lines[lines.length - 1], 'buffered line');
  assert.equal(buffer.pending(), '');
  buffer.push(null);
  buffer.push('');
  assert.equal(lines.length, 4);
});

test('base streaming helpers: formatActionLabel builds compact readable labels', () => {
  assert.equal(
    formatActionLabel('Read', { file_path: 'C:\\code\\agy-pilot\\server\\tools.mjs' }),
    'Read server/tools.mjs'
  );
  assert.equal(formatActionLabel('view', { path: 'README.md' }), 'Read README.md');
  assert.equal(formatActionLabel('Edit', { file_path: '/repo/src/app.js' }), 'Edit src/app.js');
  assert.equal(formatActionLabel('write_file', { path: 'new.txt' }), 'Edit new.txt');
  assert.equal(
    formatActionLabel('Bash', { command: 'node --test\n  tests/adapters.test.mjs' }),
    'Bash node --test tests/adapters.test.mjs'
  );
  assert.equal(
    formatActionLabel('run_command', { command: 'x'.repeat(80) }),
    `Bash ${'x'.repeat(44)}…`
  );
  assert.equal(formatActionLabel('Grep', { pattern: 'probeProcessTree' }), 'Search probeProcessTree');
  assert.equal(
    formatActionLabel('Search', { query: 'q'.repeat(60) }),
    `Search ${'q'.repeat(39)}…`
  );
  assert.equal(formatActionLabel('mcp__foo__bar', { description: 'do thing' }), 'mcp__foo__bar do thing');
  assert.equal(formatActionLabel('mcp__foo__bar', undefined), 'mcp__foo__bar');
  assert.equal(formatActionLabel('', {}), 'action');
  const long = formatActionLabel('mcp__something__tool', { description: 'y'.repeat(200) });
  assert.ok(long.length <= 72);
  assert.ok(long.endsWith('…'));
});

test('adapters declare supportsStreaming capability', () => {
  assert.equal(claudeAdapter.supportsStreaming, true);
  assert.equal(claudeAdapter.capabilities.supportsStreaming, true);
  assert.equal(codexAdapter.supportsStreaming, true);
  assert.equal(codexAdapter.capabilities.supportsStreaming, true);
  for (const adapter of [opencodeAdapter, geminiAdapter, qwenAdapter, aiderAdapter]) {
    assert.equal(adapter.supportsStreaming, false);
    assert.equal(adapter.capabilities.supportsStreaming, false);
  }
  const custom = createCustomAdapter({
    id: 'c-stream',
    name: 'C Stream',
    command: 'node',
    argsTemplate: ['a.js'],
  });
  assert.equal(custom.supportsStreaming, false);
  assert.equal(custom.capabilities.supportsStreaming, false);
  assert.equal(typeof claudeAdapter.createStreamParser, 'function');
  assert.equal(typeof codexAdapter.createStreamParser, 'function');
});

test('claude stream parser: chunked stream-json events, live logs and finalize', () => {
  const parser = claudeAdapter.createStreamParser();
  const events = [
    { type: 'system', subtype: 'init', session_id: 'sid-stream', model: 'claude-sonnet-4-5' },
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'C:/repo/server/tools.mjs' } },
        ],
      },
    },
    {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            is_error: true,
            content: [{ type: 'text', text: 'ENOENT: no such file\nstack...' }],
          },
        ],
      },
    },
    {
      type: 'assistant',
      message: { content: [{ type: 'text', text: '第一行摘要\n第二行细节' }] },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '最终答复',
      session_id: 'sid-stream',
      num_turns: 2,
      duration_ms: 500,
      total_cost_usd: 0.03,
      usage: { input_tokens: 7 },
    },
  ];
  const payload = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
  const noisy = `not a json line\n${payload}`;
  const midpoint = Math.floor(noisy.length / 2);
  const first = parser.push(noisy.slice(0, midpoint), 'stdout');
  const second = parser.push(noisy.slice(midpoint), 'stdout');
  const stderrPush = parser.push('stderr noise\n', 'stderr');
  const logs = [...first.logLines, ...second.logLines];
  assert.equal(first.events + second.events, events.length);
  assert.equal(stderrPush.events, 0);
  assert.deepEqual(stderrPush.logLines, []);
  assert.deepEqual(logs, ['[step #1] Read server/tools.mjs', '[tool_error] ENOENT: no such file']);
  const state = parser.getState();
  assert.equal(state.sessionId, 'sid-stream');
  assert.equal(state.model, 'claude-sonnet-4-5');
  assert.equal(state.stepCount, 1);
  assert.deepEqual(state.recentActions.map((a) => a.action), ['Read server/tools.mjs']);
  assert.equal(state.currentAction, '已完成');
  assert.equal(state.lastError, 'ENOENT: no such file');
  assert.equal(state.textPreview, '第一行摘要');
  assert.equal(state.lastText, '最终答复');
  assert.equal(state.isError, false);
  assert.equal(state.numTurns, 2);
  assert.equal(state.durationMs, 500);
  assert.equal(state.totalCostUsd, 0.03);
  assert.deepEqual(state.usage, { input_tokens: 7 });
  assert.equal(state.result.result, '最终答复');
  assert.ok(Number.isFinite(state.lastEventAt));

  // partial trailing line is only processed on finalize()
  const partialParser = claudeAdapter.createStreamParser();
  const partial = partialParser.push(JSON.stringify(events[0]));
  assert.equal(partial.events, 0);
  assert.equal(partialParser.getState().sessionId, '');
  const finalized = partialParser.finalize();
  assert.equal(finalized.sessionId, 'sid-stream');
  assert.equal(finalized.model, 'claude-sonnet-4-5');

  // recentActions ring is capped at 8
  const ringParser = claudeAdapter.createStreamParser();
  for (let i = 0; i < 10; i++) {
    ringParser.push(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'Bash', input: { command: `cmd-${i}` } }],
        },
      })}\n`
    );
  }
  const ringState = ringParser.getState();
  assert.equal(ringState.stepCount, 10);
  assert.equal(ringState.recentActions.length, 8);
  assert.equal(ringState.recentActions[0].action, 'Bash cmd-2');
  assert.equal(ringState.recentActions[7].action, 'Bash cmd-9');
  assert.equal(ringState.currentAction, 'Bash cmd-9');
});

test('claude parseOutput supports stream-json NDJSON alongside legacy JSON', () => {
  const ndjson = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-nd', model: 'm-1' }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] },
    }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '中间文本' }] },
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '流式完成',
      session_id: 'sid-nd',
      num_turns: 4,
      duration_ms: 987,
      total_cost_usd: 0.05,
      usage: { output_tokens: 20 },
    }),
    'non-json trailer line',
  ].join('\n');
  const parsed = claudeAdapter.parseOutput({ stdout: ndjson, stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(parsed.text, '流式完成');
  assert.equal(parsed.sessionId, 'sid-nd');
  assert.equal(parsed.isError, false);
  assert.equal(parsed.error, '');
  assert.equal(parsed.turns, 4);
  assert.equal(parsed.durationMs, 987);
  assert.equal(parsed.costUsd, 0.05);
  assert.deepEqual(parsed.usage, { output_tokens: 20 });
  assert.equal(parsed.subtype, 'success');
  assert.equal(parsed.model, 'm-1');

  // assistant text backfills when the result event has no textual result
  const noResultText = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-nd2' }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '来自 assistant' }] },
    }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: 'sid-nd2' }),
  ].join('\n');
  const parsed2 = claudeAdapter.parseOutput({ stdout: noResultText, stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(parsed2.text, '来自 assistant');
  assert.equal(parsed2.sessionId, 'sid-nd2');
  assert.equal(parsed2.isError, false);

  // error result event in stream mode
  const errStream = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-err' }),
    JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'API Error: overloaded',
      session_id: 'sid-err',
    }),
  ].join('\n');
  const parsedErr = claudeAdapter.parseOutput({ stdout: errStream, stderr: '', exitCode: 0, ctx: ctx() });
  assert.equal(parsedErr.isError, true);
  assert.equal(parsedErr.error, 'API Error: overloaded');
  assert.equal(parsedErr.text, 'API Error: overloaded');

  // truncated stream with no terminal result event
  const truncated = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-cut' }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '半截输出' }] },
    }),
  ].join('\n');
  const parsedCut = claudeAdapter.parseOutput({
    stdout: truncated,
    stderr: 'killed',
    exitCode: 137,
    ctx: ctx(),
  });
  assert.equal(parsedCut.isError, true);
  assert.equal(parsedCut.error, 'killed');
  assert.equal(parsedCut.text, '半截输出');
  assert.equal(parsedCut.sessionId, 'sid-cut');
});

test('codex stream parser: thread/turn/item events and live logs', () => {
  const parser = codexAdapter.createStreamParser();
  const lines = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thread-live' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({
      type: 'item.started',
      item: {
        id: 'i1',
        type: 'command_execution',
        command: 'node --test tests/adapters.test.mjs',
        status: 'in_progress',
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'i1',
        type: 'command_execution',
        command: 'node --test tests/adapters.test.mjs',
        exit_code: 0,
        status: 'completed',
      },
    }),
    JSON.stringify({
      type: 'item.started',
      item: {
        id: 'i2',
        type: 'file_change',
        changes: [{ path: 'C:\\repo\\server\\exec-utils.mjs', kind: 'update' }],
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'i2',
        type: 'file_change',
        status: 'completed',
        changes: [{ path: 'C:\\repo\\server\\exec-utils.mjs', kind: 'update' }],
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'i3', type: 'agent_message', text: '完成报告\n细节' },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'i4', type: 'error', message: 'sandbox denied' },
    }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 11 } }),
  ];
  const payload = `${lines.join('\n')}\n`;
  const mid = Math.floor(payload.length / 2);
  const first = parser.push(payload.slice(0, mid));
  const second = parser.push(payload.slice(mid));
  const logs = [...first.logLines, ...second.logLines];
  assert.equal(first.events + second.events, lines.length);
  const state = parser.getState();
  assert.equal(state.sessionId, 'thread-live');
  assert.equal(state.stepCount, 2);
  assert.deepEqual(logs, [
    '[step #1] Bash node --test tests/adapters.test.mjs',
    '[step #2] Edit server/exec-utils.mjs',
    '[tool_error] sandbox denied',
  ]);
  assert.equal(state.currentAction, '已完成');
  assert.equal(state.turns, 1);
  assert.deepEqual(state.usage, { input_tokens: 11 });
  assert.equal(state.lastText, '完成报告\n细节');
  assert.equal(state.textPreview, '完成报告');
  assert.equal(state.lastError, 'sandbox denied');
  assert.deepEqual(state.recentActions.map((a) => a.action), [
    'Bash node --test tests/adapters.test.mjs',
    'Edit server/exec-utils.mjs',
  ]);

  // non-zero exit code and turn.failed produce tool errors
  const failParser = codexAdapter.createStreamParser();
  failParser.push(
    `${JSON.stringify({
      type: 'item.completed',
      item: { id: 'e1', type: 'command_execution', command: 'bad-cmd', exit_code: 2 },
    })}\n${JSON.stringify({ type: 'turn.failed', message: 'rate limited' })}\n`
  );
  const failState = failParser.finalize();
  assert.equal(failState.stepCount, 1);
  assert.equal(failState.lastError, 'rate limited');
  assert.equal(failState.currentAction, '出错');
  assert.equal(failState.recentActions[0].action, 'Bash bad-cmd');
});

test('process tree probe helpers: cpu parsing and tree aggregation', () => {
  assert.equal(parseCpuTimeToMs('00:00:01.50'), 1500);
  assert.equal(parseCpuTimeToMs('1:02'), 62000);
  assert.equal(parseCpuTimeToMs('01:02:03'), 3723000);
  assert.equal(parseCpuTimeToMs('2-01:00:00'), (2 * 86400 + 3600) * 1000);
  assert.equal(parseCpuTimeToMs(''), 0);
  assert.equal(parseCpuTimeToMs('bogus'), 0);

  const rows = [
    { pid: 100, ppid: 1, name: 'node.exe', cpuTimeMs: 1000, memoryBytes: 50_000_000 },
    { pid: 200, ppid: 100, name: 'node.exe', cpuTimeMs: 250, memoryBytes: 10_000_000 },
    { pid: 300, ppid: 200, name: 'python.exe', cpuTimeMs: 500, memoryBytes: 20_000_000 },
    { pid: 400, ppid: 100, name: 'PYTHON.EXE', cpuTimeMs: 125, memoryBytes: 5_000_000 },
    { pid: 500, ppid: 400, name: 'rg.exe', cpuTimeMs: 25, memoryBytes: 1_000_000 },
    { pid: 600, ppid: 999, name: 'unrelated.exe', cpuTimeMs: 9999, memoryBytes: 99_000_000 },
  ];
  const stats = buildProcessTreeStats(100, rows);
  assert.equal(stats.rootFound, true);
  assert.deepEqual(stats.childPids, [200, 400, 300, 500]);
  assert.equal(stats.childCount, 4);
  assert.deepEqual(stats.activeChildren, ['node.exe', 'PYTHON.EXE', 'rg.exe']);
  assert.equal(stats.cpuTimeMs, 1900);
  assert.equal(stats.memoryBytes, 86_000_000);

  // Cycles and malformed rows must terminate and never include the root as a child
  const cyclic = [
    { pid: 10, ppid: 20, name: 'a', cpuTimeMs: 5, memoryBytes: 10 },
    { pid: 20, ppid: 10, name: 'b', cpuTimeMs: 5, memoryBytes: 10 },
    { pid: 30, ppid: 20, name: 'a', cpuTimeMs: 5, memoryBytes: 10 },
    { pid: 'bad', ppid: 10 },
    null,
  ];
  const cycleStats = buildProcessTreeStats(10, cyclic);
  assert.equal(cycleStats.rootFound, true);
  assert.deepEqual(cycleStats.childPids, [20, 30]);
  assert.equal(cycleStats.childCount, 2);
  assert.deepEqual(cycleStats.activeChildren, ['b', 'a']);
  assert.equal(cycleStats.cpuTimeMs, 15);
  assert.equal(cycleStats.memoryBytes, 30);
  assert.ok(!cycleStats.childPids.includes(10));

  const missing = buildProcessTreeStats(123456, rows);
  assert.equal(missing.rootFound, false);
});

test('probeProcessTree reports local liveness and fails open for dead pids', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    const alive = await probeProcessTree(process.pid);
    assert.equal(alive.alive, true);
    assert.equal(alive.pid, process.pid);
    assert.equal(typeof alive.sampledAt, 'string');
    assert.ok(alive.sampledAt.length > 0);
    assert.ok(Array.isArray(alive.childPids));
    assert.ok(Array.isArray(alive.activeChildren));
    if (alive.available) {
      assert.ok(Number.isFinite(alive.cpuTimeMs));
      assert.ok(Number.isFinite(alive.memoryBytes));
      assert.equal(alive.childCount, alive.childPids.length);
      assert.ok(alive.childPids.includes(child.pid));
      assert.ok(alive.childCount >= 1);
      assert.ok(alive.activeChildren.length >= 1);
    } else {
      assert.equal(alive.childCount, 0);
      assert.deepEqual(alive.childPids, []);
      assert.equal(alive.cpuTimeMs, null);
      assert.equal(alive.memoryBytes, null);
    }
  } finally {
    try {
      child.kill('SIGKILL');
    } catch {
      // already exited
    }
  }

  const dead = await probeProcessTree(2147483647);
  assert.equal(dead.alive, false);
  assert.equal(dead.available, true);
  assert.equal(dead.childCount, 0);
  assert.deepEqual(dead.childPids, []);
  assert.deepEqual(dead.activeChildren, []);
  assert.equal(dead.cpuTimeMs, 0);
  assert.equal(dead.memoryBytes, 0);

  const invalid = await probeProcessTree(-1);
  assert.equal(invalid.alive, false);
  assert.equal(invalid.available, true);
});
