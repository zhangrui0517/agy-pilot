import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createToolExecutor } from '../server/tools.mjs';
import { sessionsFilePath, findSession } from '../server/session-store.mjs';
import { makeTempDir, MOCK_CLI, extractSummary } from './helpers.mjs';

function setup() {
  const dataDir = makeTempDir('agy-pilot-data-');
  const workDir = makeTempDir('agy-pilot-work-');
  const exec = createToolExecutor({ dataDir, version: '0.2.0' });
  const call = async (name, args) => {
    const res = await exec.callTool(name, args);
    return { res, text: res.content[0].text, isError: Boolean(res.isError) };
  };
  return { dataDir, workDir, exec, call };
}

test('custom agent: register, dispatch via stdin/json, then resume same session', async () => {
  const { dataDir, workDir, call } = setup();
  const reg = await call('register_custom_agent', {
    id: 'mockjson',
    name: 'Mock JSON',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', '答复:', '--env-key', 'MOCK_TOKEN'],
    resumeArgsTemplate: [
      MOCK_CLI,
      '--format',
      'json',
      '--resume',
      '{{sessionId}}',
      '--prefix',
      '返工:',
      '--env-key',
      'MOCK_TOKEN',
    ],
    inputMode: 'stdin',
    modelFlag: '--model',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    env: { MOCK_TOKEN: 'tok-123' },
    defaultModel: 'mock-model-1',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.text);
  const regPayload = JSON.parse(reg.text);
  assert.equal(regPayload.agent.supportsSessionResume, true);
  assert.equal(regPayload.config.effective.defaultAgent, 'mockjson');
  assert.equal(regPayload.config.effective.agentSettings.mockjson.defaultModel, 'mock-model-1');
  assert.deepEqual(Object.keys(regPayload.config.effective).sort(), [
    'agentSettings',
    'configuredDefaultUnavailable',
    'customAgents',
    'defaultAgent',
    'installedAgents',
    'timeoutSeconds',
  ]);

  const d = await call('dispatch_task', { workDir, prompt: '请实现 X' });
  assert.equal(d.isError, false, d.text);
  const s1 = extractSummary(d.text);
  assert.equal(s1.ok, true);
  assert.equal(s1.agent, 'mockjson');
  assert.equal(s1.agentSelection, 'configured');
  assert.equal(s1.model, 'mock-model-1');
  assert.equal(s1.mode, 'edit');
  assert.equal(s1.nativeSession, true);
  assert.equal(s1.turns, 1);
  assert.ok(s1.sessionId.startsWith('mock-'));
  assert.ok(s1.result.startsWith('答复:请实现 X||meta='), s1.result);
  assert.ok(s1.result.includes('"model":"mock-model-1"'));
  assert.ok(s1.result.includes('"source":"stdin"'));
  assert.ok(s1.result.includes('"env":"tok-123"'));
  assert.ok(fs.existsSync(s1.logFile));
  assert.ok(s1.logFile.startsWith(path.join(dataDir, 'logs')));
  const log = JSON.parse(fs.readFileSync(s1.logFile, 'utf8'));
  assert.equal(log.agent, 'mockjson');
  assert.equal(log.exitCode, 0);
  assert.ok(log.args.includes('--model'));
  assert.ok(log.args.includes('mock-model-1'));

  const stored = findSession(dataDir, s1.sessionId);
  assert.ok(stored);
  assert.equal(stored.turns, 1);
  assert.equal(stored.agent, 'mockjson');
  assert.equal(stored.workDir, workDir);
  assert.equal(stored.logFile, s1.logFile);

  const r = await call('resume_task', { sessionId: s1.sessionId, prompt: '修复 R1' });
  assert.equal(r.isError, false, r.text);
  const s2 = extractSummary(r.text);
  assert.equal(s2.resumed, true);
  assert.equal(s2.turns, 2);
  assert.equal(s2.sessionId, s1.sessionId);
  assert.equal(s2.agent, 'mockjson');
  assert.equal(s2.model, 'mock-model-1');
  assert.ok(s2.result.startsWith('返工:修复 R1||meta='), s2.result);
  assert.ok(s2.result.includes(`"session":"${s1.sessionId}"`));

  const stored2 = findSession(dataDir, s1.sessionId);
  assert.equal(stored2.turns, 2);
  assert.equal(stored2.createdAt, stored.createdAt);
  const sessionsFile = JSON.parse(fs.readFileSync(sessionsFilePath(dataDir), 'utf8'));
  assert.equal(sessionsFile.sessions.length, 1);
});

test('custom agent: arg and file input modes, readonly suffix, non-resumable sessions', async () => {
  const { call, workDir } = setup();
  await call('register_custom_agent', {
    id: 'mockarg',
    name: 'Mock Arg',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--prompt', '{{prompt}}'],
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
  });

  const d1 = await call('dispatch_task', { workDir, agent: 'mockarg', prompt: 'ARG 任务', mode: 'readonly' });
  assert.equal(d1.isError, false, d1.text);
  const s1 = extractSummary(d1.text);
  assert.equal(s1.mode, 'readonly');
  assert.equal(s1.agentSelection, 'explicit');
  assert.ok(s1.result.includes('"source":"arg"'));
  assert.ok(s1.result.includes('【只读约束】'));
  assert.ok(s1.result.includes('ARG 任务'));

  await call('register_custom_agent', {
    id: 'mockfile',
    name: 'Mock File',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'text', '--prompt-file', '{{promptFile}}'],
    outputFormat: 'text',
  });
  const d2 = await call('dispatch_task', { workDir, agent: 'mockfile', prompt: 'FILE 任务' });
  assert.equal(d2.isError, false, d2.text);
  const s2 = extractSummary(d2.text);
  assert.ok(s2.result.startsWith('TEXT[file|(none)|mock-'), s2.result);
  assert.ok(s2.result.endsWith('FILE 任务'));
  assert.equal(s2.nativeSession, false);
  assert.ok(s2.sessionId.startsWith('local-'));

  const r2 = await call('resume_task', { sessionId: s2.sessionId, prompt: '再来' });
  assert.equal(r2.isError, true);
  assert.match(r2.text, /does not support native session resume/);
});

test('custom agent: jsonl parsing, timeout, truncation and error exits', async () => {
  const { call, workDir } = setup();
  await call('register_custom_agent', {
    id: 'mockjsonl',
    name: 'Mock JSONL',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'jsonl'],
    resumeArgsTemplate: [MOCK_CLI, '--format', 'jsonl', '--resume', '{{sessionId}}'],
    outputFormat: 'jsonl',
  });
  const d = await call('dispatch_task', { workDir, agent: 'mockjsonl', prompt: 'J1' });
  assert.equal(d.isError, false, d.text);
  const s = extractSummary(d.text);
  assert.ok(s.result.startsWith('FINAL:J1||meta='), s.result);
  assert.ok(s.nativeSession);
  const r = await call('resume_task', { sessionId: s.sessionId, prompt: 'J2' });
  assert.equal(r.isError, false, r.text);
  const s2 = extractSummary(r.text);
  assert.equal(s2.turns, 2);
  assert.ok(s2.result.startsWith('FINAL:J2||meta='), s2.result);
  assert.equal(s2.sessionId, s.sessionId);

  await call('register_custom_agent', {
    id: 'mockplain',
    name: 'Mock Plain JSONL',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'jsonl-plain'],
    outputFormat: 'jsonl',
  });
  const dp = await call('dispatch_task', { workDir, agent: 'mockplain', prompt: 'ignored' });
  const sp = extractSummary(dp.text);
  assert.equal(sp.result, 'line1:stdin\nline2:(none)');

  await call('register_custom_agent', {
    id: 'mockslow',
    name: 'Mock Slow',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--sleep', '30000'],
    inputMode: 'stdin',
    outputFormat: 'text',
  });
  const dt = await call('dispatch_task', {
    workDir,
    agent: 'mockslow',
    prompt: 'slow',
    timeoutSeconds: 0.5,
  });
  assert.equal(dt.isError, true);
  const st = extractSummary(dt.text);
  assert.equal(st.timedOut, true);
  assert.equal(st.ok, false);
  assert.match(st.error, /timed out/i);

  await call('register_custom_agent', {
    id: 'mockerr',
    name: 'Mock Err',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--error', '--format', 'json'],
    outputFormat: 'json',
  });
  const de = await call('dispatch_task', { workDir, agent: 'mockerr', prompt: 'boom' });
  assert.equal(de.isError, true);
  const se = extractSummary(de.text);
  assert.equal(se.isError, true);
  assert.equal(se.ok, false);
  assert.equal(se.exitCode, 1);
  assert.equal(se.error, 'mock failure');

  await call('register_custom_agent', {
    id: 'mocktrunc',
    name: 'Mock Trunc',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json'],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
  });
  const dtr = await call('dispatch_task', {
    workDir,
    agent: 'mocktrunc',
    prompt: 'truncate-me',
    maxResultChars: 20,
  });
  assert.equal(dtr.isError, false, dtr.text);
  const str = extractSummary(dtr.text);
  assert.equal(str.resultTruncated, true);
  assert.ok(str.result.includes('[TRUNCATED at 20 chars'));
  assert.ok(str.resultChars > 20);
  const logContent = JSON.parse(fs.readFileSync(str.logFile, 'utf8'));
  assert.ok(logContent.stdout.includes('truncate-me'));
  assert.ok(logContent.stdout.includes('"promptSource":"stdin"'));
});

test('global config overrides routing and model; removing a custom agent clears default', async () => {
  const { call, workDir, dataDir } = setup();
  for (const [id, flag] of [
    ['alpha', 'A'],
    ['beta', 'B'],
  ]) {
    const reg = await call('register_custom_agent', {
      id,
      name: `Mock ${id}`,
      command: process.execPath,
      argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', `${flag}:`],
      outputFormat: 'json',
      resultField: 'result',
      sessionIdField: 'meta.sessionId',
      defaultModel: `${id}-model`,
      modelFlag: '--model',
      setAsDefault: id === 'alpha',
    });
    assert.equal(reg.isError, false, reg.text);
  }
  await call('set_config', { agent: 'alpha', defaultModel: 'alpha-override' });
  const scoped = await call('set_config', {
    defaultAgent: 'beta',
    agent: 'alpha',
    defaultModel: 'alpha-config-model',
    defaultMode: 'full',
  });
  assert.equal(scoped.isError, false, scoped.text);
  const scopedPayload = JSON.parse(scoped.text);
  assert.equal(scopedPayload.config.effective.defaultAgent, 'beta');
  assert.equal(scopedPayload.config.effective.agentSettings.alpha.defaultModel, 'alpha-config-model');
  assert.equal(scopedPayload.config.effective.agentSettings.alpha.defaultMode, 'full');

  const d = await call('dispatch_task', { workDir, prompt: 'route me' });
  assert.equal(d.isError, false, d.text);
  const s = extractSummary(d.text);
  assert.equal(s.agent, 'beta');
  assert.equal(s.agentSelection, 'configured');
  assert.equal(s.model, 'beta-model');
  assert.ok(s.result.startsWith('B:route me'), s.result);

  const dAlpha = await call('dispatch_task', { workDir, agent: 'alpha', prompt: 'p' });
  const sA = extractSummary(dAlpha.text);
  assert.equal(sA.model, 'alpha-config-model');
  assert.equal(sA.mode, 'full');
  assert.ok(sA.result.startsWith('A:p'), sA.result);

  const cfg = JSON.parse((await call('get_config', {})).text);
  assert.deepEqual(Object.keys(cfg).sort(), ['agents', 'config', 'configPath', 'effective', 'system']);
  assert.equal('dashboardUrl' in cfg, false);
  assert.equal(cfg.configPath, path.join(path.resolve(dataDir), 'config.json'));
  assert.equal(cfg.config.defaultAgent, 'beta');
  assert.equal(cfg.effective.defaultAgent, 'beta');
  assert.equal(cfg.effective.agentSettings.alpha.defaultModel, 'alpha-config-model');
  assert.equal(cfg.effective.agentSettings.alpha.defaultMode, 'full');
  assert.deepEqual(Object.keys(cfg.effective).sort(), [
    'agentSettings',
    'configuredDefaultUnavailable',
    'customAgents',
    'defaultAgent',
    'installedAgents',
    'timeoutSeconds',
  ]);
  assert.ok(Array.isArray(cfg.agents));

  // Removing the configured default clears defaultAgent.
  await call('set_config', { defaultAgent: 'alpha' });
  const rm = await call('remove_custom_agent', { id: 'alpha' });
  assert.equal(rm.isError, false, rm.text);
  const rmPayload = JSON.parse(rm.text);
  assert.equal(rmPayload.removed, 'alpha');
  assert.equal(rmPayload.config.effective.customAgents.alpha, undefined);
  assert.equal(rmPayload.config.effective.defaultAgent, '');
  assert.equal(rmPayload.config.config.defaultAgent, '');

  const rmBeta = await call('remove_custom_agent', { id: 'beta' });
  assert.equal(rmBeta.isError, false, rmBeta.text);
  const missing = await call('remove_custom_agent', { id: 'alpha' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /not found/);
});

test('configured default unavailable is not silently replaced by dispatch_task', async () => {
  const { call, workDir } = setup();
  const candidate = await call('register_custom_agent', {
    id: 'candidate',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'text'],
    outputFormat: 'text',
  });
  assert.equal(candidate.isError, false, candidate.text);
  assert.equal(JSON.parse(candidate.text).agent.name, 'candidate');

  const missingDefault = await call('register_custom_agent', {
    id: 'ghostcli',
    command: 'agy-pilot-definitely-missing-cli-xyz',
    argsTemplate: [MOCK_CLI],
    setAsDefault: true,
  });
  assert.equal(missingDefault.isError, false, missingDefault.text);

  const res = await call('dispatch_task', { workDir, prompt: 'should not fallback' });
  assert.equal(res.isError, true);
  const payload = JSON.parse(res.text);
  assert.equal(payload.isError, true);
  assert.equal(payload.error, 'configured_default_unavailable');
  assert.equal(payload.configuredDefaultUnavailable, 'ghostcli');
  assert.ok(Array.isArray(payload.installedAgents));
  assert.ok(payload.installedAgents.includes('candidate'), `installedAgents=${payload.installedAgents.join(',')}`);
  assert.ok(!payload.installedAgents.includes('ghostcli'));
  assert.match(payload.message, /请通知用户决定/);
  assert.match(payload.message, /不得静默切换引擎/);
});
