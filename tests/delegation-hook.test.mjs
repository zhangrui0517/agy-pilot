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
  toFileUri,
  HOOK_STATE_FILENAME,
} from '../hooks/delegation-card.mjs';

const CARD_HINT = '提示：按 Ctrl+O 展开详情，或输入 /agy-pilot-status 查看实时输出';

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
    renderedAt: {},
    workspacePaths: ['/tmp/project'],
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
    renderedAt: {},
    workspacePaths: ['/tmp/project'],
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
    renderedAt: {},
    workspacePaths: ['/tmp/project'],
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
  assert.match(runningMd, /🟢 运行中/);
  assert.match(runningMd, /委派给 \*\*Claude Code\*\*/);
  assert.match(runningMd, /task-1234/);
  assert.match(runningMd, /^🤖 \*\*AGY Pilot 委派记录\*\* · 运行中 1 个/);
  assert.ok(runningMd.includes(CARD_HINT));
  assert.equal(runningMd.includes('看板'), false);
  assert.equal(/https?:\/\//.test(runningMd), false);
  assert.match(readState(artifactDir).rendered['task-1234'], /^running\|/);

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
  assert.ok(doneMd.includes(CARD_HINT));
  assert.equal(doneMd.includes('看板'), false);
  assert.equal(doneMd.includes('实时看板'), false);
  assert.equal(doneMd.includes('点击查看工作状态'), false);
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
  assert.ok(failed.endsWith(CARD_HINT), 'card should end with the terminal hint');
  assert.ok(failed.split('\n').length <= 6, `card should be <= 6 lines:\n${failed}`);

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
  assert.ok(cancelled.endsWith(CARD_HINT));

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

test('extractBriefTitle is re-exported by the hook and prefers task heading lines', () => {  assert.equal(extractBriefTitle('# 任务\n请检查 README 中文内容'), '任务');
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

test('hook cards stay terminal-native and ignore stale legacy dashboard files', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  // Legacy browser-view metadata must be completely ignored.
  fs.writeFileSync(
    path.join(dataDir, 'dashboard.json'),
    JSON.stringify({ url: 'http://127.0.0.1:4321/', pid: process.pid }),
    'utf8'
  );
  processHookPayload(makePayload(artifactDir, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });
  const ts = '2026-12-24T01:00:10.000Z';
  writeTasks(dataDir, [
    makeTask('task/<node>', {
      briefTitle: '终端内联联调',
      createdAt: ts,
      updatedAt: ts,
      startedAt: ts,
    }),
  ]);

  const out = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:12.000Z',
  });
  const md = out.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md, /^🤖 \*\*AGY Pilot 委派记录\*\* · 运行中 1 个/);
  assert.match(md, /终端内联联调/);
  assert.match(md, /🟢 运行中/);
  assert.ok(md.includes(CARD_HINT));
  assert.equal(md.includes('127.0.0.1'), false);
  assert.equal(md.includes('http://'), false);
  assert.equal(md.includes('看板'), false);
  assert.equal(md.includes('打开实时看板'), false);
  assert.equal(md.includes('点击查看工作状态'), false);

  // Header without running tasks omits the running count.
  const artifactDir2 = makeTempDir('agy-pilot-hook-art-');
  processHookPayload(makePayload(artifactDir2, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });
  writeTasks(dataDir, [
    makeTask('task-done', {
      status: 'completed',
      briefTitle: '收尾任务',
      createdAt: ts,
      updatedAt: '2026-12-24T01:00:12.000Z',
      finishedAt: '2026-12-24T01:00:12.000Z',
      summary: { ok: true, durationMs: 2000, turns: 1, exitCode: 0 },
    }),
  ]);
  const out2 = processHookPayload(makePayload(artifactDir2, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:13.000Z',
  });
  const md2 = out2.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md2, /^🤖 \*\*AGY Pilot 委派记录\*\*\n\n/);
  assert.match(md2, /✅ 已完成/);
  assert.ok(md2.includes(CARD_HINT));
});

test('toFileUri percent-encodes spaces and CJK log paths', () => {
  const uri = toFileUri('/tmp/日志 目录/运行 log.json');
  assert.equal(uri.includes(' '), false);
  assert.ok(uri.startsWith('file:///'));
  assert.ok(uri.endsWith('/%E6%97%A5%E5%BF%97%20%E7%9B%AE%E5%BD%95/%E8%BF%90%E8%A1%8C%20log.json'));

  const winUri = toFileUri('C:\\Users\\demo\\日志 目录\\run log.json');
  assert.equal(winUri.includes(' '), false);
  assert.ok(winUri.startsWith('file:///'));
  assert.ok(winUri.toLowerCase().endsWith('/users/demo/%e6%97%a5%e5%bf%97%20%e7%9b%ae%e5%bd%95/run%20log.json'));
});

test('delegation-card exports no browser-dashboard helpers', async () => {
  const mod = await import('../hooks/delegation-card.mjs');
  assert.equal('resolveDashboardInfo' in mod, false);
  assert.equal('buildTaskUrl' in mod, false);
});

test('running cards refresh with progress on PostInvocation and PreInvocation reacts to real changes', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  processHookPayload(makePayload(artifactDir, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });
  const startedAt = '2026-12-24T01:00:10.000Z';
  const running = makeTask('task-live', {
    createdAt: startedAt,
    startedAt,
    updatedAt: startedAt,
    pid: 4242,
    stdoutBytes: 120,
    elapsedMs: 1000,
  });
  writeTasks(dataDir, [running]);

  // First PreInvocation renders the newly discovered running task.
  const first = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 1 }),
    { dataDir, now: '2026-12-24T01:00:11.000Z' }
  );
  const md1 = first.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md1, /🟢 运行中/);
  assert.match(md1, /PID 4242/);
  assert.match(md1, /输出 120B/);

  // No real change -> PreInvocation emits {} even beyond the refresh window.
  const preSame = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 2 }),
    { dataDir, now: '2026-12-24T01:00:30.000Z' }
  );
  assert.deepEqual(preSame, {});

  // PostInvocation within the 5s window dedupes.
  const postSoon = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:14.000Z',
  });
  assert.deepEqual(postSoon, {});

  // PostInvocation beyond the window refreshes the running card (time bucket).
  const postRefresh = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:20.000Z',
  });
  const md2 = postRefresh.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md2, /运行中/);
  assert.match(md2, /PID 4242/);

  // Progress fields change -> PreInvocation renders immediately with new stats.
  writeTasks(dataDir, [
    {
      ...running,
      updatedAt: '2026-12-24T01:00:21.000Z',
      lastOutputAt: '2026-12-24T01:00:22.000Z',
      stdoutBytes: 2048,
      stderrBytes: 16,
      elapsedMs: 12000,
      lastOutputSnippet: '正在运行测试\n第二行输出',
    },
  ]);
  const preChanged = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 3 }),
    { dataDir, now: '2026-12-24T01:00:22.000Z' }
  );
  const md3 = preChanged.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md3, /输出 2048B/);
  assert.match(md3, /错误流 16B/);
  assert.match(md3, /最近输出/);
  assert.match(md3, /正在运行测试 第二行输出/);

  const preAgain = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 4 }),
    { dataDir, now: '2026-12-24T01:00:23.000Z' }
  );
  assert.deepEqual(preAgain, {});

  // Transition running -> completed renders on PreInvocation as well.
  writeTasks(dataDir, [
    {
      ...running,
      status: 'completed',
      finishedAt: '2026-12-24T01:00:30.000Z',
      updatedAt: '2026-12-24T01:00:30.000Z',
      summary: {
        ok: true,
        status: 'completed',
        turns: 3,
        exitCode: 0,
        timedOut: false,
        isError: false,
        error: '',
        durationMs: 20000,
        sessionId: 'sess-live',
        logFile: '/tmp/logs/live.json',
      },
    },
  ]);
  const preDone = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 5 }),
    { dataDir, now: '2026-12-24T01:00:31.000Z' }
  );
  assert.match(preDone.injectSteps[0].systemMessage.metadata.user_markdown, /✅ 已完成/);
  const preDoneAgain = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 6 }),
    { dataDir, now: '2026-12-24T01:00:32.000Z' }
  );
  assert.deepEqual(preDoneAgain, {});
});

test('hook filters tasks with bidirectional containment and workspace binding fallback', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  const ts = '2026-12-24T01:00:10.000Z';

  // SessionStart with workspace info records an explicit conversation binding.
  processHookPayload(
    makePayload(artifactDir, 'SessionStart', {
      workspacePaths: ['C:\\Repo\\Project'],
      cwd: 'C:\\Repo\\Project',
    }),
    { dataDir, now: '2026-12-24T01:00:00.000Z' }
  );
  writeTasks(dataDir, [
    makeTask('task-root', {
      workDir: 'C:\\Repo\\Project',
      briefTitle: '根目录任务',
      createdAt: ts,
      updatedAt: ts,
      startedAt: ts,
    }),
    makeTask('task-other', {
      workDir: 'C:\\Repo\\Other',
      briefTitle: '无关任务',
      createdAt: ts,
      updatedAt: ts,
      startedAt: ts,
    }),
  ]);

  // Payload with no workspacePaths/cwd falls back to the stored binding.
  const out = processHookPayload(
    {
      conversationId: 'conv-hook-test',
      artifactDirectoryPath: artifactDir,
      hookEventName: 'PostInvocation',
    },
    { dataDir, now: '2026-12-24T01:00:15.000Z' }
  );
  const md = out.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md, /根目录任务/);
  assert.equal(md.includes('无关任务'), false);

  // Bidirectional containment: launched from a subdir, task ran in the parent workspace.
  const artifactDir2 = makeTempDir('agy-pilot-hook-art-');
  const subPayload = makePayload(artifactDir2, 'SessionStart', {
    workspacePaths: ['C:/Repo/Project/sub'],
    cwd: 'C:/Repo/Project/sub',
  });
  processHookPayload(subPayload, { dataDir, now: '2026-12-24T01:00:00.000Z' });
  writeTasks(dataDir, [
    makeTask('task-parent', {
      workDir: 'c:\\repo\\project',
      briefTitle: '父目录任务',
      createdAt: ts,
      updatedAt: ts,
      startedAt: ts,
    }),
  ]);
  const out2 = processHookPayload(
    makePayload(artifactDir2, 'PostInvocation', {
      workspacePaths: ['C:/Repo/Project/sub'],
      cwd: 'C:/Repo/Project/sub',
    }),
    { dataDir, now: '2026-12-24T01:00:15.000Z' }
  );
  assert.match(out2.injectSteps[0].systemMessage.metadata.user_markdown, /父目录任务/);

  // No workspace info and no binding: only tasks started after baseline are shown.
  const artifactDir3 = makeTempDir('agy-pilot-hook-art-');
  const noInfoBase = {
    conversationId: 'conv-noinfo',
    artifactDirectoryPath: artifactDir3,
  };
  processHookPayload({ ...noInfoBase, hookEventName: 'SessionStart' }, {
    dataDir,
    now: '2026-12-24T05:00:00.000Z',
  });
  writeTasks(dataDir, [
    makeTask('task-after', {
      workDir: '/somewhere/else',
      briefTitle: '基线后任务',
      createdAt: '2026-12-24T05:00:10.000Z',
      updatedAt: '2026-12-24T05:00:10.000Z',
      startedAt: '2026-12-24T05:00:10.000Z',
    }),
  ]);
  const out3 = processHookPayload({ ...noInfoBase, hookEventName: 'PostInvocation' }, {
    dataDir,
    now: '2026-12-24T05:00:15.000Z',
  });
  assert.match(out3.injectSteps[0].systemMessage.metadata.user_markdown, /基线后任务/);
  assert.equal(readState(artifactDir3).workspacePaths, undefined);
});

test('delegation card links live log for running tasks and dual logs for terminal tasks', () => {
  const running = formatDelegationCard(
    makeTask('task-live-log', {
      briefTitle: '实时日志任务',
      liveLogFile: '/tmp/agy-pilot/live/task-live-log.log',
      startedAt: '2026-12-24T01:00:10.000Z',
      updatedAt: '2026-12-24T01:00:10.000Z',
    }),
    { now: '2026-12-24T01:00:12.000Z' }
  );
  assert.ok(
    running.includes('[实时日志](file:///tmp/agy-pilot/live/task-live-log.log)'),
    running
  );
  assert.equal(running.includes('[详情日志]'), false);
  assert.equal(running.includes('[JSON 日志]'), false);
  assert.ok(running.endsWith(CARD_HINT));

  const dual = formatDelegationCard(
    makeTask('task-dual', {
      status: 'completed',
      finishedAt: '2026-12-24T01:00:12.000Z',
      updatedAt: '2026-12-24T01:00:12.000Z',
      liveLogFile: '/tmp/agy-pilot/live/task-dual.log',
      summary: { ok: true, durationMs: 2000, turns: 1, logFile: '/tmp/logs/task-dual.json' },
    }),
    { now: '2026-12-24T01:00:13.000Z' }
  );
  assert.ok(
    dual.includes(
      '[详情日志](file:///tmp/agy-pilot/live/task-dual.log) · [JSON 日志](file:///tmp/logs/task-dual.json)'
    ),
    dual
  );
  assert.ok(dual.endsWith(CARD_HINT));

  // Only live log available.
  const liveOnly = formatDelegationCard(
    makeTask('task-live-only', {
      status: 'completed',
      finishedAt: '2026-12-24T01:00:12.000Z',
      liveLogFile: '/tmp/agy-pilot/live/task-live-only.log',
      summary: { ok: true, durationMs: 1000, turns: 1, logFile: '' },
    }),
    { now: '2026-12-24T01:00:13.000Z' }
  );
  assert.ok(liveOnly.includes('[详情日志](file:///tmp/agy-pilot/live/task-live-only.log)'));
  assert.equal(liveOnly.includes('[JSON 日志]'), false);

  // Only JSON audit log available: keep the legacy labeled link.
  const jsonOnly = formatDelegationCard(
    makeTask('task-json-only', {
      status: 'completed',
      finishedAt: '2026-12-24T01:00:12.000Z',
      summary: { ok: true, durationMs: 1000, turns: 1, logFile: '/tmp/logs/task-json-only.json' },
    }),
    { now: '2026-12-24T01:00:13.000Z' }
  );
  assert.ok(jsonOnly.includes('日志 [task-json-only.json](file:///tmp/logs/task-json-only.json)'));
  assert.equal(jsonOnly.includes('[详情日志]'), false);
  assert.equal(jsonOnly.includes('[JSON 日志]'), false);

  // Running + JSON log only (no live log): no live link is fabricated.
  const runningJsonOnly = formatDelegationCard(
    makeTask('task-run-json', {
      logFile: '/tmp/logs/task-run-json.json',
      startedAt: '2026-12-24T01:00:10.000Z',
      updatedAt: '2026-12-24T01:00:10.000Z',
    }),
    { now: '2026-12-24T01:00:12.000Z' }
  );
  assert.equal(runningJsonOnly.includes('[实时日志]'), false);
  assert.ok(runningJsonOnly.includes('日志 [task-run-json.json](file:///tmp/logs/task-run-json.json)'));

  // Windows path with spaces/CJK is percent-encoded in the live link.
  const encoded = formatDelegationCard(
    makeTask('task-enc', {
      liveLogFile: 'C:\\Users\\demo\\日志 目录\\live\\task enc.log',
      startedAt: '2026-12-24T01:00:10.000Z',
      updatedAt: '2026-12-24T01:00:10.000Z',
    }),
    { now: '2026-12-24T01:00:12.000Z' }
  );
  assert.ok(
    encoded.includes(
      '[实时日志](file:///C:/Users/demo/%E6%97%A5%E5%BF%97%20%E7%9B%AE%E5%BD%95/live/task%20enc.log)'
    ),
    encoded
  );
});

test('hook renders live log link on running card and both log links after completion', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  processHookPayload(makePayload(artifactDir, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });
  const ts = '2026-12-24T01:00:10.000Z';
  const liveLogFile = path.join(dataDir, 'live', 'task-hooks-live.log');
  const jsonLogFile = path.join(dataDir, 'logs', 'task-hooks-live.json');
  const running = makeTask('task-hooks-live', {
    briefTitle: 'Hook 实时日志',
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    liveLogFile,
  });
  writeTasks(dataDir, [running]);

  const first = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:12.000Z',
  });
  const md = first.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md, /\[实时日志\]\(file:\/\/\/[^)\s]+task-hooks-live\.log\)/);
  assert.equal(md.includes('[详情日志]'), false);
  assert.equal(md.includes('[JSON 日志]'), false);

  writeTasks(dataDir, [
    {
      ...running,
      status: 'completed',
      finishedAt: '2026-12-24T01:00:20.000Z',
      updatedAt: '2026-12-24T01:00:20.000Z',
      summary: { ok: true, durationMs: 10000, turns: 2, logFile: jsonLogFile },
    },
  ]);
  const second = processHookPayload(makePayload(artifactDir, 'PostInvocation'), {
    dataDir,
    now: '2026-12-24T01:00:25.000Z',
  });
  const md2 = second.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(
    md2,
    /\[详情日志\]\(file:\/\/\/[^)\s]+task-hooks-live\.log\) · \[JSON 日志\]\(file:\/\/\/[^)\s]+task-hooks-live\.json\)/
  );
  assert.equal(md2.includes('[实时日志]'), false);
  assert.ok(md2.includes(CARD_HINT));
});

test('running card shows currentAction, process-tree liveness and step progress', () => {
  const card = formatDelegationCard(
    makeTask('task-monitor', {
      briefTitle: '监控任务',
      pid: 4242,
      outputMode: 'stream',
      currentAction: 'Read server/tools.mjs',
      stepCount: 5,
      stdoutBytes: 0,
      liveness: {
        alive: true,
        state: 'active',
        childCount: 2,
        activeChildren: ['python.exe', 'docker.exe'],
        cpuDeltaMs: 120,
        sampledAt: '2026-12-24T01:00:11.000Z',
      },
    }),
    { now: '2026-12-24T01:00:12.000Z' }
  );
  assert.match(card, /🟢 运行中/);
  assert.match(card, /当前动作：Read server\/tools\.mjs/);
  assert.match(card, /活性：活跃 · 2 个子进程 \(python\.exe, docker\.exe\)/);
  assert.ok(card.includes(CARD_HINT));
  assert.ok(card.endsWith(CARD_HINT));
  // stream mode with 0 bytes must not show the buffered-output hint.
  assert.equal(card.includes('聚合输出模式'), false);

  // Idle liveness without active children keeps the compact label.
  const idle = formatDelegationCard(
    makeTask('task-idle', {
      briefTitle: '空闲任务',
      liveness: { alive: true, state: 'idle', childCount: 0, activeChildren: [] },
    }),
    { now: '2026-12-24T01:00:12.000Z' }
  );
  assert.match(idle, /活性：空闲/);
  assert.equal(idle.includes('个子进程'), false);

  // Legacy records without monitoring fields render unchanged.
  const legacy = formatDelegationCard(makeTask('task-legacy-card', { briefTitle: '旧卡片' }), {
    now: '2026-12-24T01:00:12.000Z',
  });
  assert.equal(legacy.includes('当前动作'), false);
  assert.equal(legacy.includes('活性：'), false);
  assert.equal(legacy.includes('疑似卡死'), false);
  assert.equal(legacy.includes('聚合输出模式'), false);
});

test('running card shows buffered-output hint and stalled warning', () => {
  const buffered = formatDelegationCard(
    makeTask('task-buffered-card', {
      briefTitle: '聚合任务',
      outputMode: 'buffered',
      stdoutBytes: 0,
      currentAction: 'Bash node --test',
    }),
    { now: '2026-12-24T01:00:12.000Z' }
  );
  assert.match(buffered, /当前动作：Bash node --test/);
  assert.match(buffered, /聚合输出模式（结束前 stdout 为 0 属正常）/);
  assert.equal(buffered.includes('疑似卡死'), false);
  assert.ok(buffered.endsWith(CARD_HINT));

  const stalled = formatDelegationCard(
    makeTask('task-stalled-card', {
      briefTitle: '卡死任务',
      outputMode: 'stream',
      stdoutBytes: 0,
      currentAction: 'Read server/tools.mjs',
      stalled: true,
      stalledSeconds: 190,
      liveness: {
        alive: true,
        state: 'stalled',
        childCount: 0,
        activeChildren: [],
        cpuDeltaMs: 0,
        sampledAt: '2026-12-24T01:00:30.000Z',
      },
    }),
    { now: '2026-12-24T01:00:30.000Z' }
  );
  assert.match(stalled, /当前动作：Read server\/tools\.mjs/);
  assert.match(stalled, /⚠️ 疑似卡死（已静默 3m10s，无 CPU\/子进程活动）/);
  assert.equal(stalled.includes('活性：'), false);
  assert.equal(stalled.includes('聚合输出模式'), false);
  assert.ok(stalled.endsWith(CARD_HINT));

  // liveness.state === 'stalled' alone triggers the warning and derives the
  // silence duration from lastEventAt when stalledSeconds is absent.
  const livenessStalled = formatDelegationCard(
    makeTask('task-liveness-card', {
      briefTitle: '活性卡死任务',
      lastEventAt: '2026-12-24T01:00:10.000Z',
      liveness: { alive: true, state: 'stalled', childCount: 0, activeChildren: [] },
    }),
    { now: '2026-12-24T01:00:30.000Z' }
  );
  assert.match(livenessStalled, /⚠️ 疑似卡死（已静默 20\.0s，无 CPU\/子进程活动）/);
});

test('currentAction, stepCount and stall state changes trigger immediate card refresh', () => {
  const dataDir = makeTempDir('agy-pilot-hook-data-');
  const artifactDir = makeTempDir('agy-pilot-hook-art-');
  processHookPayload(makePayload(artifactDir, 'SessionStart'), {
    dataDir,
    now: '2026-12-24T01:00:00.000Z',
  });
  const ts = '2026-12-24T01:00:10.000Z';
  const base = makeTask('task-action-refresh', {
    briefTitle: '动作推进任务',
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    outputMode: 'stream',
    stdoutBytes: 64,
    currentAction: 'Read server/tools.mjs',
    stepCount: 2,
    liveness: { alive: true, state: 'active', childCount: 0, activeChildren: [] },
  });
  writeTasks(dataDir, [base]);

  const first = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 1 }),
    { dataDir, now: '2026-12-24T01:00:11.000Z' }
  );
  const md1 = first.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md1, /当前动作：Read server\/tools\.mjs/);
  assert.equal(md1.includes('Bash node --test'), false);
  const sig1 = readState(artifactDir).rendered['task-action-refresh'];
  assert.match(sig1, /act=Read server\/tools\.mjs/);
  assert.match(sig1, /steps=2/);
  assert.match(sig1, /live=active/);

  // Unchanged currentAction dedupes even when the same timestamps repeat.
  const same = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 2 }),
    { dataDir, now: '2026-12-24T01:00:12.000Z' }
  );
  assert.deepEqual(same, {});

  // Only currentAction changes (timestamps untouched) -> refresh immediately.
  writeTasks(dataDir, [
    { ...base, currentAction: 'Bash node --test', stepCount: 3 },
  ]);
  const second = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 3 }),
    { dataDir, now: '2026-12-24T01:00:13.000Z' }
  );
  const md2 = second.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md2, /当前动作：Bash node --test/);
  assert.equal(md2.includes('Read server/tools.mjs'), false);
  const sig2 = readState(artifactDir).rendered['task-action-refresh'];
  assert.match(sig2, /act=Bash node --test/);
  assert.match(sig2, /steps=3/);

  // Entering stalled state triggers another refresh with the warning line.
  writeTasks(dataDir, [
    {
      ...base,
      currentAction: 'Bash node --test',
      stepCount: 3,
      stalled: true,
      stalledSeconds: 75,
      liveness: { alive: true, state: 'stalled', childCount: 0, activeChildren: [] },
    },
  ]);
  const third = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 4 }),
    { dataDir, now: '2026-12-24T01:00:14.000Z' }
  );
  const md3 = third.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md3, /⚠️ 疑似卡死（已静默 1m15s，无 CPU\/子进程活动）/);
  const sig3 = readState(artifactDir).rendered['task-action-refresh'];
  assert.match(sig3, /stalled/);
  assert.match(sig3, /live=stalled/);

  const fourth = processHookPayload(
    makePayload(artifactDir, 'PreInvocation', { invocationNum: 5 }),
    { dataDir, now: '2026-12-24T01:00:15.000Z' }
  );
  assert.deepEqual(fourth, {});
});
