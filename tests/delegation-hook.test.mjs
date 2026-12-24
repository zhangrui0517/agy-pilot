import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTempDir, ROOT_DIR } from './helpers.mjs';
import {
  processHookPayload,
  formatDelegationCard,
  extractBriefTitle,
  resolveStatePath,
  HOOK_STATE_FILENAME,
} from '../hooks/delegation-card.mjs';

const HOOK_ENTRY = path.join(ROOT_DIR, 'hooks', 'delegation-card.mjs');

function makeTask(taskId, overrides = {}) {
  return {
    taskId,
    status: 'running',
    agent: 'claude',
    agentName: 'Claude Code',
    model: 'claude-sonnet-4-5',
    mode: 'edit',
    workDir: '/tmp/project',
    resumed: false,
    briefTitle: '实现登录接口',
    createdAt: '2026-12-24T01:00:00.000Z',
    updatedAt: '2026-12-24T01:00:00.000Z',
    startedAt: '2026-12-24T01:00:00.000Z',
    finishedAt: '',
    summary: null,
    ...overrides,
  };
}

function writeTasks(dataDir, tasks) {
  fs.writeFileSync(
    path.join(dataDir, 'tasks.json'),
    `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`,
    'utf8'
  );
}

function makePayload(artifactDir, event, extra = {}) {
  return {
    conversationId: 'conv-hook-test',
    workspacePaths: ['/tmp/project'],
    artifactDirectoryPath: artifactDir,
    cwd: '/tmp/project',
    hookEventName: event,
    ...extra,
  };
}

function stateFile(artifactDir) {
  return path.join(artifactDir, 'scratch', HOOK_STATE_FILENAME);
}

function readState(artifactDir) {
  return JSON.parse(fs.readFileSync(stateFile(artifactDir), 'utf8'));
}

function runHookProcess(payload, env = {}) {
  return spawnSync(process.execPath, [HOOK_ENTRY], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    cwd: ROOT_DIR,
    env: { ...process.env, ...env },
    windowsHide: true,
    timeout: 10000,
  });
}

test('hook SessionStart sets baseline and never renders tasks older than baseline', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  writeTasks(dataDir, [
    makeTask('task-old', {
      status: 'completed',
      updatedAt: '2026-12-24T00:00:00.000Z',
      createdAt: '2026-12-24T00:00:00.000Z',
      summary: {
        ok: true,
        durationMs: 1000,
        turns: 1,
        exitCode: 0,
        timedOut: false,
        isError: false,
        error: '',
        sessionId: 'old-session',
        logFile: '/tmp/old.log',
      },
    }),
  ]);

  const start = processHookPayload(makePayload(artifactDir, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });
  assert.deepEqual(start, {});
  assert.deepEqual(readState(artifactDir), {
    baselineTime: '2026-12-24T01:00:00.000Z',
    rendered: {},
  });

  const post = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:05.000Z',
  });
  assert.deepEqual(post, {});
  assert.deepEqual(readState(artifactDir).rendered, {});
});

test('hook PreInvocation(0) initializes missing state for legacy sessions without flooding history', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  writeTasks(dataDir, [
    makeTask('task-legacy', {
      updatedAt: '2026-12-24T00:00:00.000Z',
      createdAt: '2026-12-24T00:00:00.000Z',
    }),
  ]);

  assert.equal(fs.existsSync(stateFile(artifactDir)), false);
  const pre = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 0 }),
    { dataDir, now: '2026-12-24T02:00:00.000Z' }
  );
  assert.deepEqual(pre, {});
  assert.deepEqual(readState(artifactDir), {
    baselineTime: '2026-12-24T02:00:00.000Z',
    rendered: {},
  });

  // Existing state is left untouched on later PreInvocation calls.
  const pre2 = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 3 }),
    { dataDir, now: '2026-12-24T02:05:00.000Z' }
  );
  assert.deepEqual(pre2, {});
  assert.equal(readState(artifactDir).baselineTime, '2026-12-24T02:00:00.000Z');

  // Missing state with PreInvocation(2) does nothing; PostInvocation then
  // initializes and returns {} instead of rendering old tasks.
  const artifactDir2 = makeTempDir('agy-pilot-hook-art-');
  const preLate = processHookPayload(
    makePayload(artifactDir2, 'PreInvocation', { invocationNum: 2 }),
    { dataDir, now: '2026-12-24T03:00:00.000Z' }
  );
  assert.deepEqual(preLate, {});
  assert.equal(fs.existsSync(stateFile(artifactDir2)), false);

  const postNoState = processHookPayload(makePayload(artifactDir2, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T03:00:01.000Z',
  });
  assert.deepEqual(postNoState, {});
  assert.deepEqual(readState(artifactDir2), {
    baselineTime: '2026-12-24T03:00:01.000Z',
    rendered: {},
  });
});

test('hook PostInvocation renders running card, dedupes same status and renders completion transition', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  processHookPayload(makePayload(artifactDir, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });

  const runningTask = makeTask('task-1234', {
    briefTitle: '实现登录接口',
    startedAt: '2026-12-24T01:00:10.000Z',
    createdAt: '2026-12-24T01:00:10.000Z',
    updatedAt: '2026-12-24T01:00:10.000Z',
  });
  writeTasks(dataDir, [runningTask]);

  const first = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:15.000Z',
  });
  // Strict protojson shape.
  assert.deepEqual(Object.keys(first), ['injectSteps']);
  assert.equal(first.injectSteps.length, 1);
  const step = first.injectSteps[0];
  assert.deepEqual(Object.keys(step), ['systemMessage']);
  assert.deepEqual(Object.keys(step.systemMessage).sort(), ['metadata', 'systemMessage']);
  assert.equal(step.systemMessage.systemMessage, '');
  assert.equal(typeof step.systemMessage.metadata.user_markdown, 'string');
  const runningMd = step.systemMessage.metadata.user_markdown;
  assert.ok(runningMd.length > 0);
  assert.match(runningMd, /运行中/);
  assert.match(runningMd, /claude/);
  assert.match(runningMd, /Claude Code/);
  assert.match(runningMd, /模式 `edit`/);
  assert.match(runningMd, /claude-sonnet-4-5/);
  assert.match(runningMd, /实现登录接口/);
  assert.match(runningMd, /task-1234/);
  assert.deepEqual(readState(artifactDir).rendered, { 'task-1234': 'running' });

  // Same status is not rendered again.
  const second = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:20.000Z',
  });
  assert.deepEqual(second, {});

  // Transition running -> completed renders the terminal card.
  const completedTask = {
    ...runningTask,
    status: 'completed',
    finishedAt: '2026-12-24T01:00:22.000Z',
    updatedAt: '2026-12-24T01:00:22.000Z',
    summary: {
      ok: true,
      status: 'completed',
      running: false,
      cancelled: false,
      taskId: 'task-1234',
      agent: 'claude',
      agentName: 'Claude Code',
      model: 'claude-sonnet-4-5',
      mode: 'edit',
      workDir: '/tmp/project',
      sessionId: 'sess-abc',
      nativeSession: true,
      resumed: false,
      turns: 2,
      exitCode: 0,
      timedOut: false,
      isError: false,
      error: '',
      durationMs: 12345,
      logFile: 'C:\\Users\\demo\\logs\\claude-run.json',
      costUsd: 0.0123,
      usage: { input_tokens: 10 },
      result: 'LONG SECRET RESULT BODY',
      resultChars: 22,
      resultTruncated: false,
    },
  };
  writeTasks(dataDir, [completedTask]);

  const third = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:25.000Z',
  });
  const doneMd = third.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(doneMd, /已完成/);
  assert.match(doneMd, /12\.3s/);
  assert.match(doneMd, /轮次 2/);
  assert.match(doneMd, /\$0\.0123/);
  assert.match(doneMd, /sess-abc/);
  assert.match(doneMd, /\[[^\]]+\]\(file:\/\/\/C:\/Users\/demo\/logs\/claude-run\.json\)/);
  assert.equal(doneMd.includes('LONG SECRET RESULT BODY'), false);
  assert.equal(third.injectSteps[0].systemMessage.systemMessage, '');
  assert.deepEqual(readState(artifactDir).rendered, { 'task-1234': 'completed' });

  const fourth = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:30.000Z',
  });
  assert.deepEqual(fourth, {});
});

test('hook renders failed / timedOut / cancelled / interrupted cards with concise error text', () => {
  const base = {
    taskId: 'task-fail',
    agent: 'codex',
    agentName: 'OpenAI Codex',
    model: '',
    mode: 'readonly',
    workDir: '/tmp/project',
    briefTitle: '调研任务：检查鉴权链路',
    createdAt: '2026-12-24T01:00:00.000Z',
    updatedAt: '2026-12-24T01:00:00.000Z',
    startedAt: '2026-12-24T01:00:00.000Z',
    finishedAt: '2026-12-24T01:00:02.000Z',
    summary: null,
  };

  const failed = formatDelegationCard({
    ...base,
    status: 'failed',
    summary: {
      ok: false,
      status: 'failed',
      turns: 1,
      exitCode: 1,
      timedOut: true,
      isError: true,
      error: 'Execution timed out after 600s\nand the process tree was terminated.',
      durationMs: 600000,
      sessionId: 'sess-fail',
      logFile: '/tmp/logs/codex-fail.json',
    },
  });
  assert.match(failed, /失败/);
  assert.match(failed, /超时/);
  assert.match(failed, /600\.0s|10m0s/);
  assert.match(failed, /退出码 1/);
  assert.match(failed, /错误：Execution timed out after 600s and the process tree was terminated\./);
  assert.match(failed, /file:\/\/\/tmp\/logs\/codex-fail\.json/);
  assert.match(failed, /模型 `默认`/);
  assert.ok(failed.split('\n').length <= 4, `card should be <= 4 lines:\n${failed}`);

  const cancelled = formatDelegationCard({
    ...base,
    taskId: 'task-cancel',
    status: 'cancelled',
    summary: {
      ok: false,
      status: 'cancelled',
      cancelled: true,
      turns: 1,
      exitCode: -1,
      timedOut: false,
      isError: true,
      error: 'Task was cancelled by caller.',
      durationMs: 450,
      sessionId: 'sess-cancel',
      logFile: '/tmp/logs/codex-cancel.json',
    },
  });
  assert.match(cancelled, /已取消/);
  assert.match(cancelled, /错误：Task was cancelled by caller\./);
  assert.match(cancelled, /450ms/);

  const interrupted = formatDelegationCard({
    ...base,
    taskId: 'task-interrupted',
    status: 'interrupted',
    summary: {
      ok: false,
      status: 'interrupted',
      turns: 0,
      exitCode: -1,
      timedOut: false,
      isError: true,
      error: 'previous server exited',
      durationMs: 0,
      sessionId: '',
      logFile: '',
    },
  });
  assert.match(interrupted, /已中断/);
  assert.match(interrupted, /previous server exited/);

  // Long errors are summarized to a single concise line.
  const longError = `${'x'.repeat(400)}\nsecond line`;
  const clipped = formatDelegationCard({
    ...base,
    status: 'failed',
    summary: { ...base, ok: false, error: longError, durationMs: 10 },
  });
  assert.ok(clipped.includes('…'));
  assert.ok(clipped.split('\n').every((line) => line.length <= 600));
  assert.equal(clipped.includes('x'.repeat(100)), true);
  assert.equal(clipped.includes('x'.repeat(200)), false);
  assert.equal(clipped.includes('\nsecond line'), false);
});

test('hook workspace filtering matches cwd/workspacePaths case-insensitively with slash normalization and subdirs', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  processHookPayload(makePayload(artifactDir, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });

  const ts = '2026-12-24T01:00:10.000Z';
  writeTasks(dataDir, [
    makeTask('task-win-main', {
      workDir: 'C:\\Users\\Demo\\Project',
      briefTitle: '主工程任务',
      createdAt: ts,
      updatedAt: ts,
      startedAt: ts,
    }),
    makeTask('task-win-sub', {
      workDir: 'c:/users/demo/project/sub/dir',
      briefTitle: '子目录任务',
      createdAt: ts,
      updatedAt: ts,
      startedAt: ts,
    }),
    makeTask('task-other', {
      workDir: 'C:\\Users\\Demo\\OtherProject',
      briefTitle: '其它工程任务',
      createdAt: ts,
      updatedAt: ts,
      startedAt: ts,
    }),
  ]);

  const payload = makePayload(artifactDir, 'PostInvocation', {
    workspacePaths: ['c:/users/demo/project/'],
    cwd: 'C:\\Users\\Demo\\Project',
  });
  const out = processHookPayload(payload, { dataDir, now: '2026-12-24T01:00:20.000Z' });
  const md = out.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md, /主工程任务/);
  assert.match(md, /子目录任务/);
  assert.equal(md.includes('其它工程任务'), false);

  // A task from an unrelated workspace is filtered out entirely.
  const artifactDir2 = makeTempDir('agy-pilot-hook-art-');
  processHookPayload(makePayload(artifactDir2, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });
  writeTasks(dataDir, [
    makeTask('task-outside', {
      workDir: '/opt/other-repo',
      createdAt: ts,
      updatedAt: ts,
      startedAt: ts,
    }),
  ]);
  const out2 = processHookPayload(
    makePayload(artifactDir2, 'PostInvocation', {
      workspacePaths: ['/tmp/project'],
      cwd: '/tmp/project',
    }),
    { dataDir, now: '2026-12-24T01:00:20.000Z' }
  );
  assert.deepEqual(out2, {});
});

test('hook state path falls back to tmpdir hash when artifactDirectoryPath is empty', () => {
  const pathA = resolveStatePath({ conversationId: 'conv-a', artifactDirectoryPath: '' });
  const pathB = resolveStatePath({ conversationId: 'conv-b' });
  assert.notEqual(pathA, pathB);
  assert.equal(path.basename(pathA).startsWith('.agy-pilot-hook-state-'), true);
  assert.equal(path.basename(pathB).startsWith('.agy-pilot-hook-state-'), true);
  try {
    fs.unlinkSync(pathA);
  } catch {
    // ignore cleanup
  }
  try {
    fs.unlinkSync(pathB);
  } catch {
    // ignore cleanup
  }
});

test('delegation card hook CLI outputs strict protojson on stdout and fails open on bad input', () => {
  const dataDir = makeTempDir('agy-pilot-hook-cli-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-cli-art-');
  const env = { PLUGIN_DATA: dataDir };

  const starting = runHookProcess(
    makePayload(artifactDir, 'SessionStart', {
      workspacePaths: ['/tmp/project'],
      cwd: '/tmp/project',
    }),
    env
  );
  assert.equal(starting.status, 0, starting.stderr);
  assert.deepEqual(JSON.parse(starting.stdout), {});

  const baseline = readState(artifactDir).baselineTime;
  const future = new Date(Date.parse(baseline) + 1000).toISOString();
  writeTasks(dataDir, [
    makeTask('task-cli', {
      workDir: '/tmp/project',
      briefTitle: 'CLI 子进程验证',
      createdAt: future,
      updatedAt: future,
      startedAt: future,
    }),
  ]);

  const post = runHookProcess(
    makePayload(artifactDir, 'PostInvocation', {
      workspacePaths: ['/tmp/project'],
      cwd: '/tmp/project',
    }),
    env
  );
  assert.equal(post.status, 0, post.stderr);
  const parsed = JSON.parse(post.stdout);
  assert.equal(Array.isArray(parsed.injectSteps), true);
  assert.equal(parsed.injectSteps[0].systemMessage.systemMessage, '');
  const md = parsed.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md, /CLI 子进程验证/);
  assert.match(md, /task-cli/);
  assert.match(md, /运行中/);

  // Second PostInvocation emits {} with no duplicate card.
  const post2 = runHookProcess(
    makePayload(artifactDir, 'PostInvocation', {
      workspacePaths: ['/tmp/project'],
      cwd: '/tmp/project',
    }),
    env
  );
  assert.equal(post2.status, 0, post2.stderr);
  assert.equal(post2.stdout.trim(), '{}');

  // Malformed stdin still yields a valid JSON object on stdout (fail-open).
  const bad = runHookProcess('{not json', env);
  assert.equal(bad.status, 0, bad.stderr);
  assert.deepEqual(JSON.parse(bad.stdout), {});
});

test('extractBriefTitle is re-exported by the hook and prefers task heading lines', () => {
  assert.equal(extractBriefTitle('# 任务\n请检查 README 中文内容'), '任务');
  assert.equal(
    extractBriefTitle('\n\n# 执行任务：实现登录接口\n补充细节'),
    '实现登录接口'
  );
  assert.equal(
    extractBriefTitle('# 调研任务：梳理鉴权调用链\n# 执行任务：忽略'),
    '梳理鉴权调用链'
  );
  assert.equal(extractBriefTitle('- 修复空指针异常\n更多内容'), '修复空指针异常');
  assert.equal(extractBriefTitle('   \n  ', 'briefs\\agy-pilot-brief-login.md'), 'agy-pilot-brief-login.md');
  const long = extractBriefTitle(`# ${'长'.repeat(120)}`);
  assert.ok(long.length <= 80);
});
