import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { makeTempDir, extractSummary, MOCK_CLI, sleep } from './helpers.mjs';
import {
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  normalizeWaitSeconds,
} from '../server/config-store.mjs';
import { createToolExecutor } from '../server/tools.mjs';
import { readConfig } from '../server/config-store.mjs';
import { createAdapterRegistry } from '../server/adapters/registry.mjs';
import { isProcessAlive, normalizePathForCompare as normalizeExecPathForCompare } from '../server/exec-utils.mjs';
import {
  tasksFilePath,
  extractBriefTitle,
  loadPersistedTasks,
  normalizePathForCompare,
  createTaskManager,
  liveLogFilePath,
  liveLogsDirPath,
  pruneLiveLogs,
} from '../server/task-manager.mjs';
import { claudeAdapter } from '../server/adapters/claude.mjs';

test('normalizeWaitSeconds validates bounds and defaults', () => {
  assert.equal(normalizeWaitSeconds(undefined), DEFAULT_WAIT_SECONDS);
  assert.equal(normalizeWaitSeconds(''), DEFAULT_WAIT_SECONDS);
  assert.equal(normalizeWaitSeconds(0), 0);
  assert.equal(normalizeWaitSeconds(120), 120);
  assert.equal(normalizeWaitSeconds(MAX_WAIT_SECONDS), MAX_WAIT_SECONDS);
  assert.equal(normalizeWaitSeconds('45'), 45);
  assert.throws(() => normalizeWaitSeconds(-1), /waitSeconds/);
  assert.throws(() => normalizeWaitSeconds(MAX_WAIT_SECONDS + 1), /waitSeconds/);
  assert.throws(() => normalizeWaitSeconds(Number.NaN), /waitSeconds/);
  assert.throws(() => normalizeWaitSeconds('nope'), /waitSeconds/);
});

test('task manager emits progress heartbeats, supports maxResultChars override and idempotent cancel', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-');
  const workDir = makeTempDir('agy-pilot-tm-work-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0', progressIntervalMs: 40 });

  const reg = await exec.callTool('register_custom_agent', {
    id: 'tm-mock',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--sleep', '350', '--prefix', 'LONG-OUTPUT:'],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false);

  const progressEvents = [];
  const res = await exec.callTool(
    'dispatch_task',
    {
      workDir,
      prompt: 'A'.repeat(120),
      waitSeconds: 5,
    },
    {
      progressToken: 'tok-1',
      sendProgress: (evt) => progressEvents.push(evt),
    }
  );
  assert.equal(res.isError, false, res.content[0].text);
  const summary = extractSummary(res.content[0].text);
  assert.equal(summary.ok, true);
  assert.equal(summary.status, 'completed');
  assert.ok(progressEvents.length >= 1, `expected >= 1 progress events, got ${progressEvents.length}`);
  assert.match(progressEvents[0].message, /Running tm-mock/);

  // Re-fetching completed task via wait_task supports custom maxResultChars.
  const refetched = await exec.callTool('wait_task', {
    taskId: summary.taskId,
    maxResultChars: 30,
  });
  assert.equal(refetched.isError, false, refetched.content[0].text);
  const trunc = extractSummary(refetched.content[0].text);
  assert.equal(trunc.resultTruncated, true);
  assert.match(trunc.result, /TRUNCATED at 30 chars/);

  // Cancelling an already-finished task returns its completed summary without error.
  const cancelDone = await exec.callTool('cancel_task', { taskId: summary.taskId });
  assert.equal(cancelDone.isError, false, cancelDone.content[0].text);
  const cancelSummary = extractSummary(cancelDone.content[0].text);
  assert.equal(cancelSummary.status, 'completed');
  assert.equal(cancelSummary.ok, true);

  exec.shutdown();
});

test('task manager recovers orphaned running task from a previous server process', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-orphan-');
  fs.writeFileSync(
    tasksFilePath(dataDir),
    JSON.stringify(
      {
        version: 1,
        tasks: [
          {
            taskId: 'task-orphan-1234',
            status: 'running',
            serverPid: 999999,
            pid: 999998,
            agent: 'claude',
            agentName: 'Claude Code',
            model: '',
            mode: 'edit',
            workDir: dataDir,
            resumed: false,
            requestedSessionId: '',
            timeoutSeconds: 600,
            label: 'AGY_PILOT_DISPATCH',
            startedAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
            finishedAt: '',
            summary: null,
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  const res = await exec.callTool('wait_task', { taskId: 'task-orphan-1234' });
  assert.equal(res.isError, true, res.content[0].text);
  const summary = extractSummary(res.content[0].text);
  assert.equal(summary.status, 'interrupted');
  assert.equal(summary.running, false);
  assert.equal(summary.ok, false);
  assert.match(summary.error, /previous AGY Pilot server process/);
  exec.shutdown();
});

test('extractBriefTitle handles headings, list markers, truncation and promptFile fallback', () => {
  assert.equal(extractBriefTitle('# 调研任务：梳理鉴权调用链\n正文'), '梳理鉴权调用链');
  assert.equal(extractBriefTitle('# 执行任务：实现登录接口\n正文'), '实现登录接口');
  assert.equal(extractBriefTitle('## 执行任务: 修复空指针'), '修复空指针');
  assert.equal(extractBriefTitle('\n\n# 标题\n正文'), '标题');
  assert.equal(extractBriefTitle('1. 第一步任务\n说明'), '第一步任务');
  assert.equal(extractBriefTitle('* 列表任务'), '列表任务');
  assert.equal(extractBriefTitle('   普通   标题\t文本  '), '普通 标题 文本');
  assert.equal(extractBriefTitle('   \n ', 'briefs/agy-pilot-brief-login.md'), 'agy-pilot-brief-login.md');
  assert.equal(extractBriefTitle('', ''), '');
  const long = extractBriefTitle(`# ${'标'.repeat(200)}`);
  assert.ok(long.length <= 80);
  assert.ok(long.endsWith('…'));
});

test('normalizePathForCompare handles Windows case and slash differences', () => {
  assert.equal(
    normalizePathForCompare('C:\\Users\\Demo\\Project\\'),
    normalizePathForCompare('c:/users/demo/project')
  );
  assert.equal(
    normalizePathForCompare('C:/Users/Demo/Project/Sub/'),
    'c:/users/demo/project/sub'
  );
});

test('exec-utils: isProcessAlive and normalizePathForCompare edge cases', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(1.5), false);
  assert.equal(isProcessAlive(Number.NaN), false);
  assert.equal(isProcessAlive('123'), false);
  assert.equal(isProcessAlive(null), false);
  assert.equal(isProcessAlive(undefined), false);

  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  if (typeof exited.pid === 'number' && exited.pid > 0) {
    assert.equal(isProcessAlive(exited.pid), false);
  }

  assert.equal(normalizeExecPathForCompare(null), '');
  assert.equal(normalizeExecPathForCompare('   '), '');
  if (process.platform === 'win32') {
    assert.equal(normalizeExecPathForCompare('C:\\Users\\Demo\\Project\\'), 'c:/users/demo/project');
    assert.equal(
      normalizeExecPathForCompare('C:\\Users\\Demo\\Project\\'),
      normalizeExecPathForCompare('c:/users/demo/project')
    );
    assert.equal(normalizeExecPathForCompare('C:\\'), 'c:/');
    assert.equal(normalizeExecPathForCompare('C:\\A\\\\B\\Sub\\'), 'c:/a/b/sub');
  } else {
    const resolved = path.resolve('/tmp/demo/');
    assert.equal(normalizeExecPathForCompare('/tmp/demo///'), resolved);
    assert.equal(normalizeExecPathForCompare('/'), '/');
    assert.equal(normalizeExecPathForCompare('demo'), path.resolve('demo'));
  }
});

test('task records persist briefTitle, createdAt and lightweight summary; listTasks merges live and history', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-persist-');
  const workDir = makeTempDir('agy-pilot-tm-persist-work-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0' });

  const reg = await exec.callTool('register_custom_agent', {
    id: 'tm-persist',
    name: 'Persist Mock',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', 'PERSIST:'],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false);
  const regSlow = await exec.callTool('register_custom_agent', {
    id: 'tm-slow',
    name: 'Slow Mock',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--sleep', '5000'],
    inputMode: 'stdin',
    outputFormat: 'json',
  });
  assert.equal(regSlow.isError, false);

  const briefPath = path.join(workDir, 'brief.md');
  const promptBodyMarker = 'FULL_PROMPT_BODY_SHOULD_NOT_BE_PERSISTED';
  fs.writeFileSync(
    briefPath,
    `# 调研任务：梳理鉴权调用链\n${promptBodyMarker}\n${'长'.repeat(500)}\n`,
    'utf8'
  );
  const res = await exec.callTool('dispatch_task', {
    workDir,
    promptFile: 'brief.md',
    waitSeconds: 5,
  });
  assert.equal(res.isError, false, res.content[0].text);
  const summary = extractSummary(res.content[0].text);
  assert.equal(summary.status, 'completed');

  const persisted = loadPersistedTasks(dataDir);
  assert.equal(persisted.length, 1);
  const rec = persisted[0];
  assert.equal(rec.taskId, summary.taskId);
  assert.equal(rec.status, 'completed');
  assert.equal(rec.agent, 'tm-persist');
  assert.equal(rec.agentName, 'Persist Mock');
  assert.equal(rec.mode, 'edit');
  assert.equal(rec.workDir, workDir);
  assert.equal(rec.resumed, false);
  assert.equal(rec.briefTitle, '梳理鉴权调用链');
  assert.equal(typeof rec.model, 'string');
  for (const key of ['createdAt', 'updatedAt', 'startedAt', 'finishedAt']) {
    assert.equal(typeof rec[key], 'string', `expected ${key} on persisted task`);
    assert.ok(rec[key].length > 0, `expected non-empty ${key}`);
  }
  const s = rec.summary;
  assert.ok(s && typeof s === 'object');
  for (const key of [
    'durationMs',
    'turns',
    'exitCode',
    'timedOut',
    'isError',
    'error',
    'sessionId',
    'logFile',
  ]) {
    assert.ok(key in s, `expected summary.${key} in tasks.json`);
  }
  assert.equal(s.status, 'completed');
  assert.equal(s.turns, 1);
  assert.equal(s.exitCode, 0);
  assert.equal(s.isError, false);

  // tasks.json must not contain the full prompt or result body.
  const rawTasksJson = fs.readFileSync(tasksFilePath(dataDir), 'utf8');
  assert.equal(rawTasksJson.includes(promptBodyMarker), false);
  assert.equal(rawTasksJson.includes('PERSIST:' + promptBodyMarker), false);

  // Start a long-running task so a live task exists alongside history.
  const runningRes = await exec.callTool('dispatch_task', {
    workDir,
    agent: 'tm-slow',
    prompt: '# 执行任务：后台长任务\n长任务正文',
    waitSeconds: 0,
  });
  assert.equal(runningRes.isError, false, runningRes.content[0].text);
  const runningSummary = extractSummary(runningRes.content[0].text);
  assert.equal(runningSummary.status, 'running');

  const persistedDuringRun = loadPersistedTasks(dataDir);
  const runningRecord = persistedDuringRun.find((t) => t.taskId === runningSummary.taskId);
  assert.ok(runningRecord, 'running task should be persisted immediately');
  assert.equal(runningRecord.status, 'running');
  assert.equal(runningRecord.briefTitle, '后台长任务');
  assert.equal(typeof runningRecord.createdAt, 'string');
  assert.equal(runningRecord.createdAt, runningRecord.startedAt);
  assert.equal(runningRecord.summary, null);

  const listRes = await exec.callTool('list_tasks', {});
  const listText = listRes.content[0].text;
  assert.equal(listRes.isError, false, listText);
  const listPayload = extractSummary(listText);
  assert.equal(listPayload.count, 2);
  const listedIds = listPayload.tasks.map((t) => t.taskId);
  assert.equal(new Set(listedIds).size, listedIds.length, 'tasks must be deduped by taskId');
  const listedRunning = listPayload.tasks.find((t) => t.taskId === runningSummary.taskId);
  assert.equal(listedRunning.status, 'running');
  assert.equal(listedRunning.briefTitle, '后台长任务');
  assert.equal(typeof listedRunning.elapsedMs, 'number');

  const runningOnly = extractSummary(
    (await exec.callTool('list_tasks', { status: 'running' })).content[0].text
  );
  assert.equal(runningOnly.count, 1);
  assert.equal(runningOnly.tasks[0].taskId, runningSummary.taskId);

  const completedOnly = extractSummary(
    (await exec.callTool('list_tasks', { status: 'completed' })).content[0].text
  );
  assert.equal(completedOnly.count, 1);
  assert.equal(completedOnly.tasks[0].taskId, summary.taskId);
  assert.equal(completedOnly.tasks[0].briefTitle, '梳理鉴权调用链');

  const altWorkDir =
    process.platform === 'win32'
      ? workDir.replace(/\\/g, '/').toUpperCase()
      : workDir.replace(/\\/g, '/');
  const byWorkDir = extractSummary(
    (await exec.callTool('list_tasks', { workDir: altWorkDir })).content[0].text
  );
  assert.equal(byWorkDir.count, 2);

  const limited = extractSummary(
    (await exec.callTool('list_tasks', { limit: 1 })).content[0].text
  );
  assert.equal(limited.count, 1);

  const cancelled = await exec.callTool('cancel_task', { taskId: runningSummary.taskId });
  assert.equal(cancelled.isError, false, cancelled.content[0].text);
  exec.shutdown();
});

test('unlimited timeout by default: snapshots, running text and progress omit totals; explicit 0 overrides positive config', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-unlim-');
  const workDir = makeTempDir('agy-pilot-tm-unlim-work-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0', progressIntervalMs: 30 });

  const reg = await exec.callTool('register_custom_agent', {
    id: 'tm-unlim',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--sleep', '400', '--prefix', 'UNLIM:'],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.text);

  // Zero-config default: timeoutSeconds === 0 (unlimited).
  const cfg0 = JSON.parse((await exec.callTool('get_config', {})).content[0].text);
  assert.equal(cfg0.config.timeoutSeconds, 0);
  assert.equal(cfg0.effective.timeoutSeconds, 0);

  const progressEvents = [];
  const res = await exec.callTool(
    'dispatch_task',
    { workDir, prompt: 'unlimited run', waitSeconds: 0.1 },
    { progressToken: 'tok-unlim', sendProgress: (evt) => progressEvents.push(evt) }
  );
  assert.equal(res.isError, false, res.text);
  const text = res.content[0].text;
  assert.match(text, /timeout_seconds: unlimited/);
  assert.equal(text.includes('remaining_timeout_ms'), false);
  const snap = extractSummary(text);
  assert.equal(snap.status, 'running');
  assert.equal(snap.timeoutSeconds, 0);
  assert.equal(snap.remainingTimeoutMs, null);
  assert.equal(snap.running, true);
  assert.ok(progressEvents.length >= 1, `expected >= 1 progress events, got ${progressEvents.length}`);
  for (const evt of progressEvents) {
    assert.equal('total' in evt, false, `unlimited progress must omit total: ${JSON.stringify(evt)}`);
    assert.match(evt.message, /Running tm-unlim/);
  }

  const done = await exec.callTool('wait_task', { taskId: snap.taskId, waitSeconds: 5 });
  assert.equal(done.isError, false, done.content[0].text);
  const doneSummary = extractSummary(done.content[0].text);
  assert.equal(doneSummary.ok, true);
  assert.equal(doneSummary.timedOut, false);

  // When global config is positive, an explicit call timeoutSeconds: 0 overrides it.
  const setRes = await exec.callTool('set_config', { timeoutSeconds: 30 });
  assert.equal(setRes.isError, false, setRes.content[0].text);
  assert.equal(JSON.parse(setRes.content[0].text).config.effective.timeoutSeconds, 30);

  const limitedRes = await exec.callTool('dispatch_task', {
    workDir,
    prompt: 'configured limit',
    waitSeconds: 0,
  });
  assert.equal(limitedRes.isError, false, limitedRes.text);
  assert.match(limitedRes.content[0].text, /remaining_timeout_ms: \d+/);
  const limitedSnap = extractSummary(limitedRes.content[0].text);
  assert.equal(limitedSnap.timeoutSeconds, 30);
  assert.ok(Number.isFinite(limitedSnap.remainingTimeoutMs) && limitedSnap.remainingTimeoutMs >= 0);
  await exec.callTool('cancel_task', { taskId: limitedSnap.taskId });

  const overrideRes = await exec.callTool('dispatch_task', {
    workDir,
    prompt: 'override to unlimited',
    timeoutSeconds: 0,
    waitSeconds: 0,
  });
  assert.equal(overrideRes.isError, false, overrideRes.text);
  assert.match(overrideRes.content[0].text, /timeout_seconds: unlimited/);
  const overrideSnap = extractSummary(overrideRes.content[0].text);
  assert.equal(overrideSnap.timeoutSeconds, 0);
  assert.equal(overrideSnap.remainingTimeoutMs, null);
  await exec.callTool('cancel_task', { taskId: overrideSnap.taskId });

  exec.shutdown();
});

test('createTaskManager.listTasks dedupes active tasks over persisted snapshots and sorts by updatedAt', () => {
  const dataDir = makeTempDir('agy-pilot-tm-list-');
  const manager = createTaskManager({ dataDir });
  fs.writeFileSync(
    tasksFilePath(dataDir),
    JSON.stringify(
      {
        version: 1,
        tasks: [
          {
            taskId: 'task-older',
            status: 'completed',
            agent: 'claude',
            agentName: 'Claude Code',
            model: 'm1',
            mode: 'edit',
            workDir: '/repo/a',
            resumed: false,
            briefTitle: '旧任务',
            createdAt: '2026-12-24T01:00:00.000Z',
            updatedAt: '2026-12-24T01:01:00.000Z',
            startedAt: '2026-12-24T01:00:00.000Z',
            summary: { ok: true, durationMs: 1000, turns: 1, exitCode: 0, timedOut: false, isError: false, error: '', sessionId: 's1', logFile: '/logs/1.json', result: 'should not leak' },
          },
          {
            taskId: 'task-newer',
            status: 'failed',
            agent: 'codex',
            agentName: 'OpenAI Codex',
            model: '',
            mode: 'readonly',
            workDir: '/repo/b',
            resumed: false,
            briefTitle: '新任务',
            createdAt: '2026-12-24T02:00:00.000Z',
            updatedAt: '2026-12-24T02:05:00.000Z',
            startedAt: '2026-12-24T02:00:00.000Z',
            summary: { ok: false, durationMs: 5000, turns: 1, exitCode: 1, timedOut: false, isError: true, error: 'boom', sessionId: 's2', logFile: '/logs/2.json' },
          },
          {
            taskId: 'task-legacy-no-title',
            status: 'cancelled',
            agent: 'claude',
            workDir: '/repo/a',
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:30.000Z',
            startedAt: '2026-12-24T00:00:00.000Z',
            summary: null,
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  const all = manager.listTasks({});
  assert.equal(all.length, 3);
  assert.equal(all[0].taskId, 'task-newer');
  assert.equal(all[1].taskId, 'task-older');
  assert.equal(all[2].taskId, 'task-legacy-no-title');
  assert.equal(all[2].briefTitle, '');
  assert.equal('result' in all[1], false);

  const byStatus = manager.listTasks({ status: 'failed' });
  assert.equal(byStatus.length, 1);
  assert.equal(byStatus[0].taskId, 'task-newer');
  assert.equal(byStatus[0].error, 'boom');

  const byAgent = manager.listTasks({ agent: 'claude' });
  assert.equal(byAgent.length, 2);

  const byDir = manager.listTasks({ workDir: '/repo/a/' });
  assert.equal(byDir.length, 2);
  assert.equal(byDir.every((t) => t.workDir === '/repo/a'), true);

  const limited = manager.listTasks({ limit: 2 });
  assert.equal(limited.length, 2);

  // Invalid limit falls back safely and small limits are respected.
  assert.equal(manager.listTasks({ limit: 0 }).length, 3);
  assert.equal(manager.listTasks({ limit: 1 }).length, 1);
  manager.shutdown();
});

test('startTask injects AGY_PILOT_WORKER=1 into the child process environment', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-worker-');
  const workDir = makeTempDir('agy-pilot-tm-worker-work-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  const reg = await exec.callTool('register_custom_agent', {
    id: 'tm-worker-env',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', 'ENV:', '--env-key', 'AGY_PILOT_WORKER'],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    env: { AGY_PILOT_WORKER: '0' },
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.content[0].text);

  const res = await exec.callTool('dispatch_task', {
    workDir,
    prompt: 'report worker env',
    waitSeconds: 5,
  });
  assert.equal(res.isError, false, res.content[0].text);
  const summary = extractSummary(res.content[0].text);
  assert.equal(summary.ok, true);
  assert.match(summary.result, /"env":"1"/);
  exec.shutdown();
});

test('AGY_PILOT_WORKER=1 blocks recursive dispatch/resume/wait/cancel with structured errors', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-guard-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  const prevWorker = process.env.AGY_PILOT_WORKER;
  process.env.AGY_PILOT_WORKER = '1';
  try {
    const calls = [
      ['dispatch_task', { workDir: dataDir, prompt: 'blocked' }],
      ['resume_task', { sessionId: 'blocked-session', prompt: 'blocked' }],
      ['wait_task', { taskId: 'task-blocked' }],
      ['cancel_task', { taskId: 'task-blocked' }],
    ];
    for (const [tool, args] of calls) {
      const res = await exec.callTool(tool, args);
      assert.equal(res.isError, true, `expected ${tool} to be blocked`);
      const payload = JSON.parse(res.content[0].text);
      assert.equal(payload.isError, true);
      assert.equal(payload.error, 'recursive_delegation_blocked');
      assert.equal(payload.tool, tool);
      assert.match(payload.message, /AGY_PILOT_WORKER=1/);
    }
    const cfg = await exec.callTool('get_config', {});
    assert.equal(cfg.isError, false, cfg.content[0].text);
  } finally {
    if (prevWorker === undefined) delete process.env.AGY_PILOT_WORKER;
    else process.env.AGY_PILOT_WORKER = prevWorker;
    exec.shutdown();
  }
});

test('resume_task enforces rework limit, workDir lock and mode escalation guardrails', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-resume-');
  const workDir = makeTempDir('agy-pilot-tm-resume-work-');
  const otherWorkDir = makeTempDir('agy-pilot-tm-resume-other-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  const reg = await exec.callTool('register_custom_agent', {
    id: 'tm-resume',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', 'D:'],
    resumeArgsTemplate: [
      MOCK_CLI,
      '--format',
      'json',
      '--resume',
      '{{sessionId}}',
      '--prefix',
      'R:',
    ],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.content[0].text);

  const d1 = await exec.callTool('dispatch_task', {
    workDir,
    prompt: 'initial task',
    mode: 'readonly',
    waitSeconds: 5,
  });
  assert.equal(d1.isError, false, d1.content[0].text);
  const s1 = extractSummary(d1.content[0].text);
  assert.equal(s1.mode, 'readonly');

  const escalated = await exec.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: 'escalate mode',
    mode: 'edit',
  });
  assert.equal(escalated.isError, true);
  const escPayload = JSON.parse(escalated.content[0].text);
  assert.equal(escPayload.isError, true);
  assert.equal(escPayload.error, 'resume_mode_escalation_blocked');
  assert.equal(escPayload.sessionId, s1.sessionId);
  assert.equal(escPayload.currentMode, 'readonly');
  assert.equal(escPayload.requestedMode, 'edit');
  assert.match(escPayload.message, /escalate/i);

  const r1 = await exec.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: 'rework 1',
    mode: 'readonly',
    waitSeconds: 5,
  });
  assert.equal(r1.isError, false, r1.content[0].text);
  const s1r1 = extractSummary(r1.content[0].text);
  assert.equal(s1r1.turns, 2);
  assert.equal(s1r1.mode, 'readonly');

  const r2 = await exec.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: 'rework 2',
    waitSeconds: 5,
  });
  assert.equal(r2.isError, false, r2.content[0].text);
  const s1r2 = extractSummary(r2.content[0].text);
  assert.equal(s1r2.turns, 3);

  const r3 = await exec.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: 'rework 3',
  });
  assert.equal(r3.isError, true);
  const limitPayload = JSON.parse(r3.content[0].text);
  assert.equal(limitPayload.isError, true);
  assert.equal(limitPayload.error, 'rework_limit_exceeded');
  assert.equal(limitPayload.sessionId, s1.sessionId);
  assert.equal(limitPayload.turns, 3);
  assert.equal(limitPayload.maxReworkRounds, 2);
  assert.match(limitPayload.message, /rework/i);

  const d2 = await exec.callTool('dispatch_task', {
    workDir,
    prompt: 'workdir lock task',
    waitSeconds: 5,
  });
  assert.equal(d2.isError, false, d2.content[0].text);
  const s2 = extractSummary(d2.content[0].text);
  const mismatch = await exec.callTool('resume_task', {
    sessionId: s2.sessionId,
    prompt: 'wrong dir',
    workDir: otherWorkDir,
  });
  assert.equal(mismatch.isError, true);
  const mismatchPayload = JSON.parse(mismatch.content[0].text);
  assert.equal(mismatchPayload.error, 'resume_workdir_mismatch');
  assert.equal(mismatchPayload.sessionId, s2.sessionId);
  assert.equal(mismatchPayload.expectedWorkDir, workDir);
  assert.equal(mismatchPayload.requestedWorkDir, otherWorkDir);
  assert.match(mismatchPayload.message, /mismatch/i);

  // Same workDir is accepted; downgrading mode from full -> edit is allowed.
  const d3 = await exec.callTool('dispatch_task', {
    workDir,
    prompt: 'downgrade task',
    mode: 'full',
    waitSeconds: 5,
  });
  assert.equal(d3.isError, false, d3.content[0].text);
  const s3 = extractSummary(d3.content[0].text);
  const downgraded = await exec.callTool('resume_task', {
    sessionId: s3.sessionId,
    prompt: 'lower mode',
    workDir,
    mode: 'edit',
    waitSeconds: 5,
  });
  assert.equal(downgraded.isError, false, downgraded.content[0].text);
  const s3r1 = extractSummary(downgraded.content[0].text);
  assert.equal(s3r1.turns, 2);
  assert.equal(s3r1.mode, 'edit');
  assert.equal(s3r1.sessionId, s3.sessionId);
  exec.shutdown();
});

test('cross-process wait_task reads result sidecar and polls alive serverPid without marking interrupted', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-cross-');
  const workDir = makeTempDir('agy-pilot-tm-cross-work-');
  const taskId = 'task-cross-process-1';
  const tasksFile = tasksFilePath(dataDir);
  const now = new Date().toISOString();
  const makeRunningRecord = (serverPid) => ({
    taskId,
    status: 'running',
    serverPid,
    pid: serverPid,
    agent: 'claude',
    agentName: 'Claude Code',
    model: '',
    mode: 'edit',
    workDir,
    resumed: false,
    briefTitle: '跨进程任务',
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: '',
    requestedSessionId: '',
    timeoutSeconds: 0,
    label: 'AGY_PILOT_DISPATCH',
    summary: null,
  });
  const writeTasks = (record) => {
    fs.writeFileSync(tasksFile, JSON.stringify({ version: 1, tasks: [record] }, null, 2), 'utf8');
  };

  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  try {
    writeTasks(makeRunningRecord(child.pid));
    const alive = await exec.callTool('wait_task', { taskId, waitSeconds: 0.3 });
    assert.equal(alive.isError, false, alive.content[0].text);
    const aliveSummary = extractSummary(alive.content[0].text);
    assert.equal(aliveSummary.status, 'running');
    assert.equal(aliveSummary.running, true);
    assert.equal(aliveSummary.taskId, taskId);
    const stillRunning = loadPersistedTasks(dataDir).find((t) => t.taskId === taskId);
    assert.equal(stillRunning.status, 'running');

    const fullResult = 'CROSS_PROCESS_RESULT_PAYLOAD_12345';
    fs.mkdirSync(path.join(dataDir, 'results'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'results', `${taskId}.txt`), fullResult, 'utf8');

    const waitPromise = exec.callTool('wait_task', { taskId, waitSeconds: 5 });
    await sleep(350);
    const finishedAt = new Date().toISOString();
    writeTasks({
      ...makeRunningRecord(child.pid),
      status: 'completed',
      updatedAt: finishedAt,
      finishedAt,
      summary: {
        ok: true,
        status: 'completed',
        running: false,
        cancelled: false,
        taskId,
        agent: 'claude',
        agentName: 'Claude Code',
        model: '',
        mode: 'edit',
        workDir,
        sessionId: 'cross-session-1',
        nativeSession: true,
        resumed: false,
        turns: 1,
        exitCode: 0,
        timedOut: false,
        isError: false,
        error: '',
        durationMs: 250,
        logFile: '',
        costUsd: null,
        usage: null,
        result: '',
        resultChars: fullResult.length,
        resultTruncated: false,
      },
    });
    const done = await waitPromise;
    assert.equal(done.isError, false, done.content[0].text);
    const doneSummary = extractSummary(done.content[0].text);
    assert.equal(doneSummary.status, 'completed');
    assert.equal(doneSummary.ok, true);
    assert.equal(doneSummary.result, fullResult);
    assert.equal(doneSummary.sessionId, 'cross-session-1');
    const persistedAfter = loadPersistedTasks(dataDir).find((t) => t.taskId === taskId);
    assert.equal(persistedAfter.summary.result, '');

    // A dead serverPid still recovers as interrupted.
    const deadId = 'task-cross-dead-2';
    writeTasks({
      ...makeRunningRecord(999999),
      taskId: deadId,
    });
    const dead = await exec.callTool('wait_task', { taskId: deadId, waitSeconds: 0 });
    assert.equal(dead.isError, true);
    const deadSummary = extractSummary(dead.content[0].text);
    assert.equal(deadSummary.status, 'interrupted');
  } finally {
    try {
      child.kill();
    } catch {
      // ignore
    }
    exec.shutdown();
  }
});

test('live output buffer, snippet, heartbeat persistence and list_tasks includeOutput expose task state', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-live-');
  const workDir = makeTempDir('agy-pilot-tm-live-work-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0', outputHeartbeatMs: 50 });
  const script =
    "process.stdout.write('EARLY_LIVE_OUTPUT_LINE'); setTimeout(() => { process.stdout.write('FINAL_LIVE_RESULT'); }, 1500);";
  const reg = await exec.callTool('register_custom_agent', {
    id: 'tm-live',
    command: process.execPath,
    argsTemplate: ['-e', script],
    inputMode: 'stdin',
    outputFormat: 'text',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.content[0].text);

  try {
    const started = await exec.callTool('dispatch_task', {
      workDir,
      prompt: 'live output task prompt',
      waitSeconds: 0.25,
    });
    assert.equal(started.isError, false, started.content[0].text);
    const snap = extractSummary(started.content[0].text);
    assert.equal(snap.status, 'running');
    assert.match(snap.lastOutputSnippet, /EARLY_LIVE_OUTPUT_LINE/);
    assert.match(started.content[0].text, /last_output_snippet: EARLY_LIVE_OUTPUT_LINE/);
    assert.equal('dashboardUrl' in snap, false);
    assert.equal('taskUrl' in snap, false);

    const detail = exec.getTaskDetail(snap.taskId);
    assert.ok(detail);
    assert.equal(detail.taskId, snap.taskId);
    assert.match(detail.liveOutput, /EARLY_LIVE_OUTPUT_LINE/);
    assert.match(detail.promptPreview, /live output task prompt/);

    // list_tasks stays lightweight by default but carries running stats.
    const listDefault = extractSummary((await exec.callTool('list_tasks', {})).content[0].text);
    const listedDefault = listDefault.tasks.find((t) => t.taskId === snap.taskId);
    assert.ok(listedDefault);
    assert.equal(listedDefault.status, 'running');
    assert.match(listedDefault.lastOutputSnippet, /EARLY_LIVE_OUTPUT_LINE/);
    assert.ok(listedDefault.stdoutBytes > 0);
    assert.equal('result' in listedDefault, false);
    assert.equal('outputSnippet' in listedDefault, false);

    // includeOutput attaches the in-memory live output tail.
    const listWithOutput = extractSummary(
      (await exec.callTool('list_tasks', { includeOutput: true })).content[0].text
    );
    const listedWithOutput = listWithOutput.tasks.find((t) => t.taskId === snap.taskId);
    assert.ok(listedWithOutput);
    assert.match(listedWithOutput.outputSnippet, /EARLY_LIVE_OUTPUT_LINE/);
    assert.ok(listedWithOutput.outputSnippet.length <= 2000);
    assert.equal('result' in listedWithOutput, false);

    // Throttled heartbeat persists live stats + snippet while running.
    const deadline = Date.now() + 1500;
    let runningRecord = null;
    while (Date.now() < deadline) {
      runningRecord = loadPersistedTasks(dataDir).find((t) => t.taskId === snap.taskId);
      if (runningRecord && /EARLY_LIVE_OUTPUT_LINE/.test(runningRecord.lastOutputSnippet || '')) break;
      await sleep(30);
    }
    assert.ok(runningRecord, 'running record should persist');
    assert.equal(runningRecord.status, 'running');
    assert.match(runningRecord.lastOutputSnippet, /EARLY_LIVE_OUTPUT_LINE/);
    assert.ok(runningRecord.stdoutBytes > 0);

    const done = await exec.callTool('wait_task', { taskId: snap.taskId, waitSeconds: 5 });
    assert.equal(done.isError, false, done.content[0].text);
    const doneSummary = extractSummary(done.content[0].text);
    assert.equal(doneSummary.status, 'completed');
    assert.match(doneSummary.result, /FINAL_LIVE_RESULT/);

    const rawTasksJson = fs.readFileSync(tasksFilePath(dataDir), 'utf8');
    assert.equal(rawTasksJson.includes('FINAL_LIVE_RESULT'), false);
    const sidecarPath = path.join(dataDir, 'results', `${snap.taskId}.txt`);
    assert.ok(fs.existsSync(sidecarPath), 'result sidecar should be written');
    assert.match(fs.readFileSync(sidecarPath, 'utf8'), /FINAL_LIVE_RESULT/);

    // After completion the cached live output tail is still available via includeOutput.
    const doneList = extractSummary(
      (await exec.callTool('list_tasks', { includeOutput: true })).content[0].text
    );
    const doneListed = doneList.tasks.find((t) => t.taskId === snap.taskId);
    assert.equal(doneListed.status, 'completed');
    assert.match(doneListed.outputSnippet, /FINAL_LIVE_RESULT/);
    assert.ok(doneListed.outputSnippet.length <= 2000);
  } finally {
    exec.shutdown();
  }
});

test('list_tasks includeOutput falls back to persisted lastOutputSnippet and validates flag', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-snippet-');
  fs.writeFileSync(
    tasksFilePath(dataDir),
    JSON.stringify(
      {
        version: 1,
        tasks: [
          {
            taskId: 'task-persisted-snippet',
            status: 'completed',
            agent: 'claude',
            agentName: 'Claude Code',
            model: '',
            mode: 'edit',
            workDir: dataDir,
            resumed: false,
            briefTitle: '持久化片段',
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:05.000Z',
            startedAt: '2026-12-24T00:00:00.000Z',
            finishedAt: '2026-12-24T00:00:05.000Z',
            pid: 4321,
            stdoutBytes: 321,
            stderrBytes: 12,
            lastOutputAt: '2026-12-24T00:00:04.000Z',
            lastOutputSnippet: 'PERSISTED_LAST_OUTPUT_SNIPPET',
            summary: {
              ok: true,
              durationMs: 5000,
              turns: 1,
              exitCode: 0,
              timedOut: false,
              isError: false,
              error: '',
              sessionId: 'sess-persist',
              logFile: '',
              result: '',
            },
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  try {
    const defaultList = extractSummary((await exec.callTool('list_tasks', {})).content[0].text);
    const defaultTask = defaultList.tasks[0];
    assert.equal(defaultTask.taskId, 'task-persisted-snippet');
    assert.equal(defaultTask.stdoutBytes, 321);
    assert.equal(defaultTask.stderrBytes, 12);
    assert.equal(defaultTask.lastOutputAt, '2026-12-24T00:00:04.000Z');
    assert.equal(defaultTask.lastOutputSnippet, 'PERSISTED_LAST_OUTPUT_SNIPPET');
    assert.equal(defaultTask.pid, 4321);
    assert.equal('result' in defaultTask, false);
    assert.equal('outputSnippet' in defaultTask, false);

    const withOutput = extractSummary(
      (await exec.callTool('list_tasks', { includeOutput: true })).content[0].text
    );
    assert.equal(withOutput.tasks[0].outputSnippet, 'PERSISTED_LAST_OUTPUT_SNIPPET');
    assert.equal('result' in withOutput.tasks[0], false);

    const bad = await exec.callTool('list_tasks', { includeOutput: 'yes' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /includeOutput/);
  } finally {
    exec.shutdown();
  }
});

test('resume_task blocks a concurrent resume while the same session has an active task', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-active-');
  const workDir = makeTempDir('agy-pilot-tm-active-work-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  const reg = await exec.callTool('register_custom_agent', {
    id: 'tm-active',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', 'A:'],
    resumeArgsTemplate: [
      MOCK_CLI,
      '--format',
      'json',
      '--sleep',
      '500',
      '--resume',
      '{{sessionId}}',
      '--prefix',
      'A-R:',
    ],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.content[0].text);

  const initial = await exec.callTool('dispatch_task', {
    workDir,
    prompt: 'initial',
    waitSeconds: 5,
  });
  assert.equal(initial.isError, false, initial.content[0].text);
  const s1 = extractSummary(initial.content[0].text);

  const runningRes = await exec.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: 'slow rework',
    waitSeconds: 0,
  });
  assert.equal(runningRes.isError, false, runningRes.content[0].text);
  const running = extractSummary(runningRes.content[0].text);
  assert.equal(running.status, 'running');
  assert.equal(exec.hasActiveTaskForSession(s1.sessionId), true);

  const concurrent = await exec.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: 'concurrent rework',
  });
  assert.equal(concurrent.isError, true);
  const payload = JSON.parse(concurrent.content[0].text);
  assert.equal(payload.error, 'rework_limit_exceeded');
  assert.equal(payload.sessionId, s1.sessionId);
  assert.equal(payload.maxReworkRounds, 2);
  assert.match(payload.message, /active running task/i);

  const done = await exec.callTool('wait_task', { taskId: running.taskId, waitSeconds: 5 });
  assert.equal(done.isError, false, done.content[0].text);
  const doneSummary = extractSummary(done.content[0].text);
  assert.equal(doneSummary.turns, 2);
  assert.equal(exec.hasActiveTaskForSession(s1.sessionId), false);
  exec.shutdown();
});

test('live log file: header at start, realtime stdout/stderr, summary at end and persistence', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-livelog-');
  const workDir = makeTempDir('agy-pilot-tm-livelog-work-');
  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  const expLogPath = liveLogFilePath(dataDir, 'task-example');
  assert.equal(expLogPath, path.join(liveLogsDirPath(dataDir), 'task-example.log'));
  assert.ok(path.isAbsolute(expLogPath));

  const script =
    "process.stderr.write('LIVE_STDERR_MARKER');process.stdout.write('LIVE_STDOUT_EARLY');" +
    "setTimeout(() => { process.stdout.write('LIVE_STDOUT_FINAL_RESULT'); }, 500);";
  const reg = await exec.callTool('register_custom_agent', {
    id: 'tm-livelog',
    name: 'Live Log Mock',
    command: process.execPath,
    argsTemplate: ['-e', script],
    inputMode: 'stdin',
    outputFormat: 'text',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.content[0].text);

  const prompt = '# 执行任务：实时日志任务\nLIVE_LOG_PROMPT_BODY';
  const started = await exec.callTool('dispatch_task', {
    workDir,
    prompt,
    waitSeconds: 0.25,
  });
  assert.equal(started.isError, false, started.content[0].text);
  const snap = extractSummary(started.content[0].text);
  assert.equal(snap.status, 'running');
  assert.equal(snap.liveLogFile, liveLogFilePath(dataDir, snap.taskId));
  assert.ok(started.content[0].text.includes(`live_log_file: ${snap.liveLogFile}`));
  assert.ok(fs.existsSync(snap.liveLogFile), 'live log should exist right after start');

  const runningLog = fs.readFileSync(snap.liveLogFile, 'utf8');
  for (const expected of [
    'AGY_PILOT_LIVE_LOG',
    `Task ID: ${snap.taskId}`,
    'Agent: tm-livelog (Live Log Mock)',
    'Model: ',
    'Mode: edit',
    `WorkDir: ${workDir}`,
    `PID: ${snap.pid}`,
    'Status: running',
    'Started At: ',
    'Brief: 实时日志任务',
    '[Prompt / Brief]',
    prompt,
    '[Live Output]',
    'LIVE_STDOUT_EARLY',
    '[stderr] LIVE_STDERR_MARKER',
  ]) {
    assert.ok(runningLog.includes(expected), `running live log missing "${expected}":\n${runningLog}`);
  }

  const runningList = extractSummary((await exec.callTool('list_tasks', {})).content[0].text);
  const listedRunning = runningList.tasks.find((t) => t.taskId === snap.taskId);
  assert.ok(listedRunning);
  assert.equal(listedRunning.liveLogFile, snap.liveLogFile);

  const detailWhileRunning = exec.getTaskDetail(snap.taskId);
  assert.equal(detailWhileRunning.liveLogFile, snap.liveLogFile);

  const done = await exec.callTool('wait_task', { taskId: snap.taskId, waitSeconds: 5 });
  assert.equal(done.isError, false, done.content[0].text);
  const summary = extractSummary(done.content[0].text);
  assert.equal(summary.status, 'completed');
  assert.equal(summary.liveLogFile, snap.liveLogFile);
  assert.ok(done.content[0].text.includes(`live_log_file: ${snap.liveLogFile}`));
  assert.match(summary.result, /LIVE_STDOUT_FINAL_RESULT/);

  const finalLog = fs.readFileSync(snap.liveLogFile, 'utf8');
  for (const expected of [
    'LIVE_STDOUT_FINAL_RESULT',
    '[Summary]',
    'Status: completed',
    'Exit Code: 0',
    'Duration: ',
    'Turns: 1',
    `Session ID: ${summary.sessionId}`,
    `JSON Log: ${summary.logFile}`,
    '[Result / Error]',
  ]) {
    assert.ok(finalLog.includes(expected), `final live log missing "${expected}":\n${finalLog}`);
  }

  const persisted = loadPersistedTasks(dataDir).find((t) => t.taskId === snap.taskId);
  assert.ok(persisted, 'persisted record should exist');
  assert.equal(persisted.liveLogFile, snap.liveLogFile);
  assert.equal(persisted.summary.liveLogFile, snap.liveLogFile);

  const listAfter = extractSummary((await exec.callTool('list_tasks', {})).content[0].text);
  const listedDone = listAfter.tasks.find((t) => t.taskId === snap.taskId);
  assert.equal(listedDone.liveLogFile, snap.liveLogFile);
  assert.equal(exec.getTaskDetail(snap.taskId).liveLogFile, snap.liveLogFile);

  exec.shutdown();
});

test('live log file: prompt truncation, byte cap and pruning old logs', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-livelog-cap-');
  const workDir = makeTempDir('agy-pilot-tm-livelog-cap-work-');
  const liveDir = liveLogsDirPath(dataDir);
  fs.mkdirSync(liveDir, { recursive: true });

  // Seed 6 old logs with staggered mtimes; active file must never be pruned.
  const baseTime = Date.now() - 100000;
  const names = [];
  for (let i = 0; i < 6; i += 1) {
    const name = `task-old-${i}.log`;
    const full = path.join(liveDir, name);
    fs.writeFileSync(full, `old ${i}`, 'utf8');
    const t = new Date(baseTime + i * 1000);
    fs.utimesSync(full, t, t);
    names.push(full);
  }
  fs.writeFileSync(path.join(liveDir, 'task-old-active.log'), 'active', 'utf8');
  const removed = pruneLiveLogs(dataDir, { maxFiles: 3, activeTaskIds: ['task-old-active'] });
  assert.equal(removed.length, 3);
  assert.equal(removed.includes(path.join(liveDir, 'task-old-active.log')), false);
  const remainingOld = fs.readdirSync(liveDir).filter((n) => n.endsWith('.log'));
  assert.equal(remainingOld.length, 4);
  assert.ok(fs.existsSync(path.join(liveDir, 'task-old-active.log')));
  for (let i = 0; i < 3; i += 1) {
    assert.equal(fs.existsSync(names[i]), false, `oldest log ${i} should be pruned`);
  }
  for (let i = 3; i < 6; i += 1) {
    assert.equal(fs.existsSync(names[i]), true, `newer log ${i} should remain`);
  }

  const exec = createToolExecutor({ dataDir, version: '0.4.0' });
  const regLong = await exec.callTool('register_custom_agent', {
    id: 'tm-livelog-long',
    command: process.execPath,
    argsTemplate: ['-e', 'setTimeout(() => { process.stdout.write("LONG_DONE"); }, 400);'],
    inputMode: 'stdin',
    outputFormat: 'text',
  });
  assert.equal(regLong.isError, false, regLong.content[0].text);

  const longPrompt = `LONG_PROMPT_HEAD\n${'字'.repeat(8100)}`;
  const started = await exec.callTool('dispatch_task', {
    workDir,
    agent: 'tm-livelog-long',
    prompt: longPrompt,
    waitSeconds: 0,
  });
  assert.equal(started.isError, false, started.content[0].text);
  const snap = extractSummary(started.content[0].text);
  assert.equal(snap.status, 'running');
  const liveText = fs.readFileSync(snap.liveLogFile, 'utf8');
  assert.ok(liveText.includes('LONG_PROMPT_HEAD'));
  const totalLen = longPrompt.length;
  assert.ok(
    liveText.includes(`[TRUNCATED: showing 8000 of ${totalLen} chars]`),
    'prompt over 8000 chars should be truncated with total char count'
  );
  assert.equal(liveText.includes('字'.repeat(8100)), false);
  await exec.callTool('cancel_task', { taskId: snap.taskId });
  exec.shutdown();

  // Byte cap: manager with a tiny liveLogMaxBytes truncates once and fails open.
  const capDataDir = makeTempDir('agy-pilot-tm-livelog-bytes-');
  const capWorkDir = makeTempDir('agy-pilot-tm-livelog-bytes-work-');
  const capExec = createToolExecutor({ dataDir: capDataDir, version: '0.4.0' });
  const regCap = await capExec.callTool('register_custom_agent', {
    id: 'tm-livelog-noisy',
    command: process.execPath,
    argsTemplate: ['-e', 'process.stdout.write("X".repeat(5000));'],
    inputMode: 'stdin',
    outputFormat: 'text',
  });
  assert.equal(regCap.isError, false, regCap.content[0].text);
  capExec.shutdown();
  // Exercise the size cap with a small injected limit on a fresh manager.
  const capManager = createTaskManager({ dataDir: capDataDir, liveLogMaxBytes: 300 });
  const capRegistry = createAdapterRegistry(readConfig(capDataDir).config);
  const capAdapter = capRegistry.get('tm-livelog-noisy');
  assert.ok(capAdapter);
  const capTaskId = await capManager.startTask({
    adapter: capAdapter,
    workDir: capWorkDir,
    prompt: 'byte cap test',
    mode: 'edit',
    model: '',
    extraArgs: [],
  });
  const capWaited = await capManager.waitForTask(capTaskId, { waitSeconds: 5 });
  assert.equal(capWaited.summary.ok, true);
  const capFile = liveLogFilePath(capDataDir, capTaskId);
  const capText = fs.readFileSync(capFile, 'utf8');
  assert.ok(capText.includes('[live log truncated at 300 bytes'));
  assert.ok(Buffer.byteLength(capText, 'utf8') < 1000, 'truncated log should stay bounded');
  capManager.shutdown();
});

function makeSilentAdapter(id = 'tm-silent') {
  return {
    id,
    name: 'Silent Mock',
    command: process.execPath,
    builtin: false,
    custom: true,
    defaultMode: 'edit',
    supportsSessionResume: false,
    supportsWorktree: false,
    supportsReadonly: true,
    supportsStreaming: false,
    capabilities: { supportsStreaming: false },
    buildCommand() {
      return {
        command: process.execPath,
        args: ['-e', "setTimeout(() => { process.stdout.write('SILENT_DONE'); }, 15000);"],
        stdin: '',
        env: {},
      };
    },
    parseOutput({ stdout }) {
      return { text: stdout || 'done', sessionId: '', isError: false, error: '' };
    },
  };
}

function mockProbe(overrides = {}) {
  return async () => ({
    alive: true,
    available: true,
    childCount: 0,
    activeChildren: [],
    cpuTimeMs: 1000,
    memoryBytes: 4096,
    sampledAt: new Date().toISOString(),
    ...overrides,
  });
}

test('streaming adapter integration updates action, steps, recentActions and readable live log', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-stream-');
  const workDir = makeTempDir('agy-pilot-tm-stream-work-');
  const streamScript = [
    "const ev=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');",
    "ev({type:'system',subtype:'init',session_id:'stream-sid',model:'m-stream'});",
    "ev({type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:'server/tools.mjs'}}]}});",
    'setTimeout(()=>ev({type:\'assistant\',message:{content:[{type:\'tool_use\',name:\'Bash\',input:{command:\'node --test\'}}]}}),400);',
    "setTimeout(()=>process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'STREAM_DONE',session_id:'stream-sid'})),1000);",
  ].join('');
  const streamingAdapter = {
    ...claudeAdapter,
    id: 'tm-stream',
    name: 'Stream Mock',
    command: process.execPath,
    builtin: false,
    custom: true,
    supportsStreaming: true,
    capabilities: { supportsStreaming: true },
    buildCommand() {
      return { command: process.execPath, args: ['-e', streamScript], stdin: '', env: {} };
    },
    parseOutput() {
      return {
        text: 'STREAM_FINAL_RESULT',
        sessionId: 'stream-sid',
        isError: false,
        error: '',
      };
    },
  };
  const manager = createTaskManager({
    dataDir,
    heartbeatIntervalMs: 0,
    probeProcessTree: mockProbe(),
  });
  try {
    const taskId = await manager.startTask({
      adapter: streamingAdapter,
      workDir,
      prompt: 'stream integration task',
      mode: 'edit',
      model: '',
      extraArgs: [],
    });
    const first = await manager.waitForTask(taskId, { waitSeconds: 0.15 });
    assert.equal(first.running, true);
    const snap1 = first.snapshot;
    assert.equal(snap1.outputMode, 'stream');
    assert.equal(snap1.currentAction, 'Read server/tools.mjs');
    assert.equal(snap1.stepCount, 1);
    assert.deepEqual(snap1.recentActions.map((a) => a.action), ['Read server/tools.mjs']);
    assert.equal(typeof snap1.recentActions[0].at, 'string');
    assert.match(snap1.recentActions[0].at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(typeof snap1.lastEventAt, 'string');
    assert.ok(snap1.lastEventAt.length > 0);
    assert.equal(snap1.liveness.state, 'active');
    assert.equal(snap1.stalled, false);
    assert.equal(snap1.stalledSeconds, 0);

    const liveFile = liveLogFilePath(dataDir, taskId);
    const liveAfterFirst = fs.readFileSync(liveFile, 'utf8');
    assert.ok(liveAfterFirst.includes('[step #1] Read server/tools.mjs'));
    assert.equal(liveAfterFirst.includes('"type":"assistant"'), false);
    assert.equal(liveAfterFirst.includes('"tool_use"'), false);

    const detail1 = manager.getTaskDetail(taskId);
    assert.equal(detail1.outputMode, 'stream');
    assert.equal(detail1.currentAction, 'Read server/tools.mjs');
    assert.equal(detail1.stepCount, 1);
    assert.deepEqual(detail1.recentActions, snap1.recentActions);
    assert.equal(detail1.liveness.state, 'active');

    const persisted1 = loadPersistedTasks(dataDir).find((t) => t.taskId === taskId);
    assert.ok(persisted1);
    assert.equal(persisted1.outputMode, 'stream');
    assert.equal(persisted1.currentAction, 'Read server/tools.mjs');
    assert.equal(persisted1.stepCount, 1);
    assert.equal(persisted1.recentActions.length, 1);
    assert.equal(typeof persisted1.lastEventAt, 'string');
    assert.equal(persisted1.liveness.state, 'active');
    assert.equal(persisted1.stalled, false);
    assert.equal(persisted1.stalledSeconds, 0);

    const second = await manager.waitForTask(taskId, { waitSeconds: 0.45 });
    assert.equal(second.running, true);
    const snap2 = second.snapshot;
    assert.equal(snap2.outputMode, 'stream');
    assert.equal(snap2.currentAction, 'Bash node --test');
    assert.equal(snap2.stepCount, 2);
    assert.deepEqual(snap2.recentActions.map((a) => a.action), [
      'Read server/tools.mjs',
      'Bash node --test',
    ]);
    const liveAfterSecond = fs.readFileSync(liveFile, 'utf8');
    assert.ok(liveAfterSecond.includes('[step #2] Bash node --test'));

    const done = await manager.waitForTask(taskId, { waitSeconds: 5 });
    assert.equal(done.running, false);
    assert.equal(done.summary.ok, true);
    assert.equal(done.summary.result, 'STREAM_FINAL_RESULT');
    const finalLog = fs.readFileSync(liveFile, 'utf8');
    assert.ok(finalLog.includes('[step #1] Read server/tools.mjs'));
    assert.ok(finalLog.includes('[step #2] Bash node --test'));
    assert.equal(finalLog.includes('"type":"assistant"'), false);
    assert.ok(finalLog.includes('STREAM_FINAL_RESULT'));

    const persistedFinal = loadPersistedTasks(dataDir).find((t) => t.taskId === taskId);
    assert.equal(persistedFinal.outputMode, 'stream');
    assert.equal(persistedFinal.stepCount, 2);
    assert.equal(persistedFinal.recentActions.length, 2);
    assert.equal(persistedFinal.currentAction, '已完成');
    assert.equal(persistedFinal.stalled, false);
    const detailFinal = manager.getTaskDetail(taskId);
    assert.equal(detailFinal.outputMode, 'stream');
    assert.equal(detailFinal.stepCount, 2);
    assert.equal(detailFinal.currentAction, '已完成');
    assert.equal(detailFinal.recentActions.length, 2);
  } finally {
    manager.shutdown();
  }
});

test('liveness probe prevents false stall for child processes, cpu delta and unavailable probes', async () => {
  // 1) stdoutBytes === 0 beyond stallSeconds, but children are active -> active, never stalled.
  {
    const dataDir = makeTempDir('agy-pilot-tm-live-child-');
    const workDir = makeTempDir('agy-pilot-tm-live-child-work-');
    const manager = createTaskManager({
      dataDir,
      heartbeatIntervalMs: 0,
      stallSeconds: 0.05,
      probeProcessTree: mockProbe({
        childCount: 2,
        activeChildren: ['python.exe', 'docker.exe'],
        cpuTimeMs: 500,
      }),
    });
    try {
      const taskId = await manager.startTask({
        adapter: makeSilentAdapter('tm-child'),
        workDir,
        prompt: 'silent with children',
        mode: 'edit',
        model: '',
        extraArgs: [],
      });
      await sleep(100);
      const waited = await manager.waitForTask(taskId, { waitSeconds: 0 });
      assert.equal(waited.running, true);
      const snap = waited.snapshot;
      assert.equal(snap.stdoutBytes, 0);
      assert.equal(snap.liveness.state, 'active');
      assert.equal(snap.liveness.childCount, 2);
      assert.deepEqual(snap.liveness.activeChildren, ['python.exe', 'docker.exe']);
      assert.equal(snap.liveness.available, true);
      assert.equal(snap.stalled, false);
      assert.equal(snap.stalledSeconds, 0);
      await manager.cancelTask(taskId);
    } finally {
      manager.shutdown();
    }
  }

  // 2) no children, but CPU delta > 0 -> active, never stalled.
  {
    const dataDir = makeTempDir('agy-pilot-tm-live-cpu-');
    const workDir = makeTempDir('agy-pilot-tm-live-cpu-work-');
    let cpuTimeMs = 100;
    const manager = createTaskManager({
      dataDir,
      heartbeatIntervalMs: 0,
      stallSeconds: 0.05,
      probeProcessTree: async () => ({
        alive: true,
        available: true,
        childCount: 0,
        activeChildren: [],
        cpuTimeMs,
        memoryBytes: 4096,
        sampledAt: new Date().toISOString(),
      }),
    });
    try {
      const taskId = await manager.startTask({
        adapter: makeSilentAdapter('tm-cpu'),
        workDir,
        prompt: 'silent cpu active',
        mode: 'edit',
        model: '',
        extraArgs: [],
      });
      await sleep(100);
      const first = await manager.waitForTask(taskId, { waitSeconds: 0 });
      assert.equal(first.snapshot.stdoutBytes, 0);
      assert.equal(first.snapshot.liveness.cpuDeltaMs, null);
      assert.equal(first.snapshot.stalled, false);
      cpuTimeMs = 160;
      const second = await manager.waitForTask(taskId, { waitSeconds: 0 });
      const snap = second.snapshot;
      assert.equal(snap.stdoutBytes, 0);
      assert.equal(snap.liveness.cpuDeltaMs, 60);
      assert.equal(snap.liveness.state, 'active');
      assert.equal(snap.stalled, false);
      assert.equal(snap.stalledSeconds, 0);
      await manager.cancelTask(taskId);
    } finally {
      manager.shutdown();
    }
  }

  // 3) probe unavailable must fail open as idle, never stalled.
  {
    const dataDir = makeTempDir('agy-pilot-tm-live-unavail-');
    const workDir = makeTempDir('agy-pilot-tm-live-unavail-work-');
    const manager = createTaskManager({
      dataDir,
      heartbeatIntervalMs: 0,
      stallSeconds: 0.05,
      probeProcessTree: mockProbe({
        alive: true,
        available: false,
        childCount: 0,
        activeChildren: [],
        cpuTimeMs: null,
        memoryBytes: null,
      }),
    });
    try {
      const taskId = await manager.startTask({
        adapter: makeSilentAdapter('tm-unavail'),
        workDir,
        prompt: 'silent unavailable probe',
        mode: 'edit',
        model: '',
        extraArgs: [],
      });
      await sleep(100);
      for (let i = 0; i < 3; i += 1) {
        const waited = await manager.waitForTask(taskId, { waitSeconds: 0 });
        const snap = waited.snapshot;
        assert.equal(snap.liveness.available, false);
        assert.equal(snap.liveness.state, 'idle');
        assert.equal(snap.stalled, false);
        assert.equal(snap.stalledSeconds, 0);
      }
      await manager.cancelTask(taskId);
    } finally {
      manager.shutdown();
    }
  }
});

test('liveness probe detects real stalls after two consecutive inactive samples and persists state', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-stall-');
  const workDir = makeTempDir('agy-pilot-tm-stall-work-');
  let probeCalls = 0;
  const manager = createTaskManager({
    dataDir,
    heartbeatIntervalMs: 0,
    stallSeconds: 0.05,
    probeProcessTree: async () => {
      probeCalls += 1;
      return {
        alive: true,
        available: true,
        childCount: 0,
        activeChildren: [],
        cpuTimeMs: 1000,
        memoryBytes: 4096,
        sampledAt: new Date().toISOString(),
      };
    },
  });
  try {
    const taskId = await manager.startTask({
      adapter: makeSilentAdapter('tm-stall'),
      workDir,
      prompt: 'silent real stall',
      mode: 'edit',
      model: '',
      extraArgs: [],
    });
    await sleep(100);

    const first = await manager.waitForTask(taskId, { waitSeconds: 0 });
    assert.equal(probeCalls, 1);
    assert.equal(first.snapshot.stdoutBytes, 0);
    assert.equal(first.snapshot.liveness.cpuDeltaMs, null);
    assert.equal(first.snapshot.liveness.state, 'idle');
    assert.equal(first.snapshot.stalled, false);

    const second = await manager.waitForTask(taskId, { waitSeconds: 0 });
    assert.equal(probeCalls, 2);
    assert.equal(second.snapshot.liveness.cpuDeltaMs, 0);
    assert.equal(second.snapshot.liveness.state, 'idle');
    assert.equal(second.snapshot.stalled, false);

    const third = await manager.waitForTask(taskId, { waitSeconds: 0 });
    assert.equal(probeCalls, 3);
    const snap = third.snapshot;
    assert.equal(snap.stdoutBytes, 0);
    assert.equal(snap.liveness.cpuDeltaMs, 0);
    assert.equal(snap.liveness.state, 'stalled');
    assert.equal(snap.liveness.childCount, 0);
    assert.equal(snap.stalled, true);
    assert.ok(snap.stalledSeconds > 0);

    const persisted = loadPersistedTasks(dataDir).find((t) => t.taskId === taskId);
    assert.ok(persisted);
    assert.equal(persisted.stalled, true);
    assert.ok(persisted.stalledSeconds > 0);
    assert.equal(persisted.liveness.state, 'stalled');

    const detail = manager.getTaskDetail(taskId);
    assert.equal(detail.stalled, true);
    assert.equal(detail.liveness.state, 'stalled');
    assert.ok(detail.stalledSeconds > 0);

    await manager.cancelTask(taskId);
  } finally {
    manager.shutdown();
  }
});

test('liveness heartbeat timer persists monitoring fields and clears on shutdown', async () => {
  const dataDir = makeTempDir('agy-pilot-tm-hb-');
  const workDir = makeTempDir('agy-pilot-tm-hb-work-');
  const manager = createTaskManager({
    dataDir,
    heartbeatIntervalMs: 25,
    stallSeconds: 5,
    probeProcessTree: mockProbe({
      childCount: 1,
      activeChildren: ['node.exe'],
      cpuTimeMs: 200,
    }),
  });
  try {
    const taskId = await manager.startTask({
      adapter: makeSilentAdapter('tm-hb'),
      workDir,
      prompt: 'heartbeat task',
      mode: 'edit',
      model: '',
      extraArgs: [],
    });
    let record = null;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      record = loadPersistedTasks(dataDir).find((t) => t.taskId === taskId);
      if (record && record.liveness && typeof record.liveness === 'object') break;
      await sleep(30);
    }
    assert.ok(record, 'running task record should be persisted');
    assert.equal(record.outputMode, 'buffered');
    assert.equal(record.stalled, false);
    assert.equal(record.stalledSeconds, 0);
    assert.ok(record.liveness, 'heartbeat should persist liveness');
    assert.equal(record.liveness.state, 'active');
    assert.equal(record.liveness.childCount, 1);
    await manager.cancelTask(taskId);
  } finally {
    manager.shutdown();
  }
});
