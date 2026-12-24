import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, extractSummary, MOCK_CLI } from './helpers.mjs';
import {
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  normalizeWaitSeconds,
} from '../server/config-store.mjs';
import { createToolExecutor } from '../server/tools.mjs';
import {
  tasksFilePath,
  extractBriefTitle,
  loadPersistedTasks,
  normalizePathForCompare,
  createTaskManager,
} from '../server/task-manager.mjs';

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
