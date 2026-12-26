import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT_DIR } from './helpers.mjs';
import { evaluatePreToolUse, normalizeGuardPath } from '../hooks/delegation-guard.mjs';

const GUARD_ENTRY = path.join(ROOT_DIR, 'hooks', 'delegation-guard.mjs');
const WORKSPACE = 'C:\\Repo\\Project';

function makeEditPayload(args, extra = {}) {
  return {
    hookEventName: 'PreToolUse',
    workspacePaths: [WORKSPACE],
    cwd: WORKSPACE,
    artifactDirectoryPath: 'C:\\Repo\\Project\\.gemini\\antigravity\\brain\\conv-1',
    toolCall: {
      id: 'call-1',
      name: 'edit_file',
      args,
    },
    ...extra,
  };
}

function makeToolPayload(name, args = {}, extra = {}) {
  return {
    hookEventName: 'PreToolUse',
    workspacePaths: [WORKSPACE],
    cwd: WORKSPACE,
    toolCall: { id: 'call-2', name, args },
    ...extra,
  };
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!Object.prototype.hasOwnProperty.call(extra, 'AGY_PILOT_WORKER')) {
    delete env.AGY_PILOT_WORKER;
  }
  return env;
}

function runGuard(payload, env = {}) {
  return spawnSync(process.execPath, [GUARD_ENTRY], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    cwd: ROOT_DIR,
    env: cleanEnv(env),
    windowsHide: true,
    timeout: 10000,
  });
}

test('guard denies direct workspace edits across supported path arg keys', () => {
  for (const key of ['Path', 'path', 'TargetFile', 'file_path']) {
    const res = evaluatePreToolUse(makeEditPayload({ [key]: 'C:\\Repo\\Project\\src\\index.js' }), {
      env: {},
    });
    assert.equal(res.decision, 'deny', `expected deny for ${key}`);
    assert.equal(Object.keys(res).sort().join(','), 'decision,reason');
    assert.match(res.reason, /禁止直接修改项目文件/);
    assert.match(res.reason, /dispatch_task/);
    assert.ok(res.reason.includes('C:\\Repo\\Project\\src\\index.js'));
  }

  const writeRes = evaluatePreToolUse(
    makeToolPayload('write_file', { path: 'C:\\Repo\\Project\\README.md' }),
    { env: {} }
  );
  assert.equal(writeRes.decision, 'deny');

  // Relative paths resolve against payload.cwd and are denied when inside the workspace.
  const relRes = evaluatePreToolUse(makeEditPayload({ path: 'src\\app.js' }), { env: {} });
  assert.equal(relRes.decision, 'deny');
});

test('guard allows temp dir, artifact dir, scratch/ and .gemini/ paths', () => {
  const tmpTarget = path.join(os.tmpdir(), 'agy-pilot-guard-test', 'brief.md');
  const tmpRes = evaluatePreToolUse(
    makePayloadWithWorkspace(WORKSPACE, tmpTarget),
    { env: {} }
  );
  assert.equal(tmpRes.decision, 'allow');

  // Artifact directory inside the workspace.
  const artifactTarget = 'C:\\Repo\\Project\\.gemini\\antigravity\\brain\\conv-1\\notes.md';
  assert.equal(
    evaluatePreToolUse(makeEditPayload({ path: artifactTarget }), { env: {} }).decision,
    'allow'
  );

  // scratch/ under the workspace (briefs / rework notes).
  assert.equal(
    evaluatePreToolUse(makeEditPayload({ path: 'C:\\Repo\\Project\\scratch\\brief.md' }), { env: {} })
      .decision,
    'allow'
  );
  assert.equal(
    evaluatePreToolUse(makeEditPayload({ path: '/tmp/whatever/scratch/brief.md' }), { env: {} })
      .decision,
    'allow'
  );

  // .gemini/ directory segment anywhere.
  assert.equal(
    evaluatePreToolUse(makeEditPayload({ path: 'C:\\Repo\\Project\\.gemini\\settings.json' }), {
      env: {},
    }).decision,
    'allow'
  );
});

function makePayloadWithWorkspace(workspace, targetPath) {
  return {
    hookEventName: 'PreToolUse',
    workspacePaths: [workspace],
    cwd: workspace,
    toolCall: { id: 'call-tmp', name: 'write_file', args: { Path: targetPath } },
  };
}

test('guard denies invoke_subagent and run_workflow with the delegation redline reason', () => {
  const expected =
    'AGY Pilot 总控红线：禁止调用 invoke_subagent / run_workflow 替代委派，请使用 agy-pilot MCP 工具 dispatch_task 委派给外部 CLI 执行智能体。';
  for (const name of ['invoke_subagent', 'run_workflow']) {
    const res = evaluatePreToolUse(makeToolPayload(name, { prompt: 'do it' }), { env: {} });
    assert.deepEqual(res, { decision: 'deny', reason: expected });
  }
});

test('guard allows worker sessions when AGY_PILOT_WORKER=1', () => {
  const workerEnv = { AGY_PILOT_WORKER: '1' };
  assert.deepEqual(
    evaluatePreToolUse(makeEditPayload({ path: 'C:\\Repo\\Project\\src\\a.js' }), { env: workerEnv }),
    { decision: 'allow' }
  );
  assert.deepEqual(evaluatePreToolUse(makeToolPayload('run_workflow'), { env: workerEnv }), {
    decision: 'allow',
  });
  // Defaults to process.env when options.env is omitted.
  const prev = process.env.AGY_PILOT_WORKER;
  process.env.AGY_PILOT_WORKER = '1';
  try {
    assert.equal(
      evaluatePreToolUse(makeToolPayload('invoke_subagent')).decision,
      'allow'
    );
  } finally {
    if (prev === undefined) delete process.env.AGY_PILOT_WORKER;
    else process.env.AGY_PILOT_WORKER = prev;
  }
});

test('guard normalizes Windows casing and slashes and allows non-workspace / unknown tools', () => {
  assert.equal(
    evaluatePreToolUse(makeEditPayload({ path: 'c:/repo/PROJECT/Src/App.js' }), { env: {} }).decision,
    'deny'
  );
  assert.equal(
    evaluatePreToolUse(
      {
        ...makeEditPayload({ path: 'c:/repo/project/src/App.js' }),
        workspacePaths: ['C:/Repo/Project'],
        cwd: 'C:/Repo/Project',
      },
      { env: {} }
    ).decision,
    'deny'
  );
  // Non-workspace path defaults to allow.
  assert.equal(
    evaluatePreToolUse(makeEditPayload({ path: 'D:\\Other\\notes.txt' }), { env: {} }).decision,
    'allow'
  );
  // Unknown tools, missing args, malformed payloads default to allow.
  assert.equal(evaluatePreToolUse(makeToolPayload('read_file', {}), { env: {} }).decision, 'allow');
  assert.equal(evaluatePreToolUse(makeEditPayload({}), { env: {} }).decision, 'allow');
  assert.equal(evaluatePreToolUse(null, { env: {} }).decision, 'allow');
  assert.equal(evaluatePreToolUse({}, { env: {} }).decision, 'allow');

  assert.equal(normalizeGuardPath('C:\\Repo\\Project\\..\\Other\\x.js'), 'c:/repo/other/x.js');
});

test('guard CLI outputs strict protojson and fails open on malformed input', () => {
  const deny = runGuard(makeEditPayload({ path: 'C:\\Repo\\Project\\src\\a.js' }));
  assert.equal(deny.status, 0, deny.stderr);
  const denyJson = JSON.parse(deny.stdout);
  assert.equal(denyJson.decision, 'deny');
  assert.deepEqual(Object.keys(denyJson).sort(), ['decision', 'reason']);

  const allow = runGuard(makeToolPayload('read_file', {}));
  assert.equal(allow.status, 0, allow.stderr);
  assert.deepEqual(JSON.parse(allow.stdout), { decision: 'allow' });

  const worker = runGuard(makeToolPayload('invoke_subagent', {}), { AGY_PILOT_WORKER: '1' });
  assert.equal(worker.status, 0, worker.stderr);
  assert.deepEqual(JSON.parse(worker.stdout), { decision: 'allow' });

  const bad = runGuard('{not json');
  assert.equal(bad.status, 0, bad.stderr);
  assert.deepEqual(JSON.parse(bad.stdout), { decision: 'allow' });
});
