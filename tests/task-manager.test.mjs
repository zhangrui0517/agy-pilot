import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeTempDir, extractSummary, MOCK_CLI } from './helpers.mjs';
import {
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  normalizeWaitSeconds,
} from '../server/config-store.mjs';
import { createToolExecutor } from '../server/tools.mjs';
import { tasksFilePath } from '../server/task-manager.mjs';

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
  const exec = createToolExecutor({ dataDir, version: '0.3.0', progressIntervalMs: 40 });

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

  const exec = createToolExecutor({ dataDir, version: '0.3.0' });
  const res = await exec.callTool('wait_task', { taskId: 'task-orphan-1234' });
  assert.equal(res.isError, true, res.content[0].text);
  const summary = extractSummary(res.content[0].text);
  assert.equal(summary.status, 'interrupted');
  assert.equal(summary.running, false);
  assert.equal(summary.ok, false);
  assert.match(summary.error, /previous AGY Pilot server process/);
  exec.shutdown();
});
