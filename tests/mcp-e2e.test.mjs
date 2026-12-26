import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTempDir, startMcpServer, sleep, extractSummary, MOCK_CLI } from './helpers.mjs';

const EFFECTIVE_KEYS = [
  'agentSettings',
  'configuredDefaultUnavailable',
  'customAgents',
  'defaultAgent',
  'installedAgents',
  'timeoutSeconds',
];

function assertEffectiveShape(effective) {
  assert.deepEqual(Object.keys(effective).sort(), EFFECTIVE_KEYS);
}

function assertSystemShape(system) {
  assert.equal(typeof system, 'object');
  assert.ok(system !== null);
  assert.ok(Number.isInteger(system.totalMemoryMB) && system.totalMemoryMB > 0);
  assert.ok(Number.isInteger(system.freeMemoryMB) && system.freeMemoryMB >= 0);
  assert.equal(typeof system.freeMemoryRatio, 'number');
  assert.ok(system.freeMemoryRatio >= 0 && system.freeMemoryRatio <= 1);
  assert.ok(Number.isInteger(system.cpuCount) && system.cpuCount >= 1);
  assert.ok(Number.isInteger(system.activeTasks) && system.activeTasks >= 0);
  assert.ok(
    Number.isInteger(system.recommendedMaxParallel) &&
      system.recommendedMaxParallel >= 1 &&
      system.recommendedMaxParallel <= 4
  );
  assert.ok(
    Number.isInteger(system.availableParallelSlots) && system.availableParallelSlots >= 0
  );
  assert.ok(system.availableParallelSlots <= system.recommendedMaxParallel);
}

async function initialize(server, protocolVersion = '2025-06-18') {
  const res = await server.request('initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'agy-pilot-tests', version: '1.0.0' },
  });
  server.notify('notifications/initialized');
  return res;
}

test('MCP stdio: initialize echo, ping, tools/list, protocol errors and stdout purity', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-');
  const server = startMcpServer({ dataDir });

  const init = await initialize(server, '2025-06-18');
  assert.equal(init.jsonrpc, '2.0');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, 'agy-pilot');
  assert.equal(init.result.serverInfo.version, '0.5.0');
  assert.equal(typeof init.result.instructions, 'string');

  const ping = await server.request('ping');
  assert.deepEqual(ping.result, {});

  // Protocol version is echoed back verbatim.
  const init2 = await server.request('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(init2.result.protocolVersion, '2024-11-05');
  const initDefault = await server.request('initialize', {});
  assert.equal(initDefault.result.protocolVersion, '2024-11-05');

  const list = await server.request('tools/list');
  const names = list.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'cancel_task',
    'dispatch_task',
    'get_config',
    'list_sessions',
    'list_tasks',
    'register_custom_agent',
    'remove_custom_agent',
    'resume_task',
    'set_config',
    'wait_task',
  ]);
  for (const tool of list.result.tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 10);
    assert.equal(typeof tool.title, 'string');
    assert.ok(tool.title.length > 0);
    assert.equal(typeof tool.annotations, 'object');
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.inputSchema.properties, 'object');
  }

  const byName = Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
  for (const readOnlyName of ['get_config', 'list_tasks', 'list_sessions', 'wait_task']) {
    assert.equal(byName[readOnlyName].annotations.readOnlyHint, true, `${readOnlyName} should be read-only`);
  }
  for (const mutatingName of ['dispatch_task', 'resume_task', 'cancel_task', 'set_config', 'register_custom_agent', 'remove_custom_agent']) {
    assert.equal(byName[mutatingName].annotations.readOnlyHint, false, `${mutatingName} should not be read-only`);
  }
  assert.deepEqual(Object.keys(byName.get_config.inputSchema.properties), ['includeModels']);
  assert.deepEqual(
    Object.keys(byName.set_config.inputSchema.properties).sort(),
    ['agent', 'defaultAgent', 'defaultMode', 'defaultModel', 'effort', 'extraArgs', 'timeoutSeconds']
  );
  assert.deepEqual(Object.keys(byName.remove_custom_agent.inputSchema.properties), ['id']);
  assert.deepEqual(Object.keys(byName.list_tasks.inputSchema.properties).sort(), [
    'agent',
    'includeOutput',
    'limit',
    'status',
    'workDir',
  ]);
  assert.equal(byName.list_tasks.inputSchema.properties.includeOutput.type, 'boolean');
  assert.equal(byName.list_tasks.inputSchema.properties.includeOutput.default, false);
  assert.deepEqual(byName.list_tasks.inputSchema.properties.status.enum, [
    'running',
    'completed',
    'failed',
    'cancelled',
    'interrupted',
  ]);
  assert.deepEqual(Object.keys(byName.list_sessions.inputSchema.properties).sort(), [
    'agent',
    'limit',
    'workDir',
  ]);
  assert.equal('required' in byName.list_tasks.inputSchema, false);
  assert.equal('required' in byName.list_sessions.inputSchema, false);
  assert.match(init.result.instructions, /list_tasks/);
  assert.match(init.result.instructions, /list_sessions/);
  assert.deepEqual([...byName.register_custom_agent.inputSchema.required].sort(), ['command', 'id']);
  assert.equal('scope' in byName.register_custom_agent.inputSchema.properties, false);
  assert.equal('workDir' in byName.register_custom_agent.inputSchema.properties, false);
  assert.match(
    byName.register_custom_agent.inputSchema.properties.inputMode.description,
    /\{\{prompt\}\}/
  );
  assert.match(byName.register_custom_agent.inputSchema.properties.inputMode.description, /infer/i);

  const unknownMethod = await server.request('does/not/exist');
  assert.equal(unknownMethod.error.code, -32601);

  const retiredToolName = ['detect', 'agents'].join('_');
  const removedDetect = await server.request('tools/call', { name: retiredToolName, arguments: {} });
  assert.equal(removedDetect.error.code, -32602);
  assert.match(removedDetect.error.message, /Unknown tool/);

  const unknownTool = await server.request('tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /Unknown tool/);

  const badArgs = await server.request('tools/call', { name: 'get_config', arguments: [] });
  assert.equal(badArgs.error.code, -32602);

  const missingName = await server.request('tools/call', { arguments: {} });
  assert.equal(missingName.error.code, -32602);

  server.sendRaw('{this is not json');
  const deadline = Date.now() + 3000;
  while (!server.messages.some((m) => m.error?.code === -32700) && Date.now() < deadline) {
    await sleep(30);
  }
  const parseErrMsg = server.messages.find((m) => m.error?.code === -32700);
  assert.ok(parseErrMsg, 'expected -32700 parse error response');
  assert.equal(parseErrMsg.id, null);

  const closed = await server.close();
  assert.equal(closed.code, 0);
  assert.equal(closed.parseErrors.length, 0, `non-JSON stdout lines: ${closed.parseErrors.join('\n')}`);
  for (const line of closed.rawStdoutLines) {
    const parsed = JSON.parse(line);
    assert.equal(parsed.jsonrpc, '2.0');
  }
  // Notifications received no responses; only the null-id parse error was unsolicited.
  assert.equal(closed.messages.length, 1);
  assert.equal(closed.messages[0].error.code, -32700);
});

test('MCP stdio: config tools persist global settings, validate input and report agent status', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-');
  const server = startMcpServer({ dataDir });
  await initialize(server);

  const initial = await server.callTool('get_config', {});
  assert.equal(initial.isError, false, initial.text);
  const cfg0 = JSON.parse(initial.text);
  assert.equal(cfg0.configPath, path.join(path.resolve(dataDir), 'config.json'));
  assert.deepEqual(cfg0.config, {
    defaultAgent: '',
    timeoutSeconds: 0,
    agents: {},
    customAgents: {},
  });
  assertEffectiveShape(cfg0.effective);
  assert.equal(cfg0.effective.defaultAgent, '');
  assert.equal(cfg0.effective.timeoutSeconds, 0);
  assert.equal(cfg0.effective.configuredDefaultUnavailable, '');
  assert.ok(Array.isArray(cfg0.effective.installedAgents));
  assert.ok(Array.isArray(cfg0.agents));
  assert.equal(cfg0.agents.length, 6);
  assertSystemShape(cfg0.system);
  for (const agent of cfg0.agents) {
    assert.equal(typeof agent.installed, 'boolean');
    assert.equal(typeof agent.path, 'string');
    assert.equal(typeof agent.version, 'string');
    assert.equal('enabled' in agent, false);
    assert.equal(typeof agent.capabilities.supportsSessionResume, 'boolean');
    assert.equal(typeof agent.capabilities.supportsWorktree, 'boolean');
    assert.equal(typeof agent.capabilities.supportsReadonly, 'boolean');
    assert.equal(typeof agent.capabilities.supportsStreaming, 'boolean');
    assert.ok(Array.isArray(agent.models));
  }
  for (const id of ['claude', 'codex', 'opencode', 'gemini', 'qwen', 'aider']) {
    assert.ok(id in cfg0.effective.agentSettings, `missing agentSettings ${id}`);
  }

  const saved = await server.callTool('set_config', {
    defaultAgent: 'claude',
    agent: 'claude',
    defaultModel: 'claude-sonnet-4-5',
    defaultMode: 'edit',
    effort: 'high',
    extraArgs: ['--verbose'],
    timeoutSeconds: 600,
  });
  assert.equal(saved.isError, false, saved.text);
  const savedPayload = JSON.parse(saved.text);
  assert.equal(savedPayload.saved, true);
  assert.equal(savedPayload.filePath, path.join(path.resolve(dataDir), 'config.json'));
  const cfg1 = savedPayload.config;
  assertEffectiveShape(cfg1.effective);
  assert.equal(cfg1.configPath, path.join(path.resolve(dataDir), 'config.json'));
  assert.equal(cfg1.effective.defaultAgent, 'claude');
  assert.equal(cfg1.effective.agentSettings.claude.defaultModel, 'claude-sonnet-4-5');
  assert.equal(cfg1.effective.agentSettings.claude.defaultMode, 'edit');
  assert.equal(cfg1.effective.agentSettings.claude.effort, 'high');
  assert.deepEqual(cfg1.effective.agentSettings.claude.extraArgs, ['--verbose']);
  assert.equal(cfg1.effective.timeoutSeconds, 600);

  // Saved defaultAgent is never used implicitly for agent-level fields.
  const implicit = await server.callTool('set_config', { defaultModel: 'should-fail' });
  assert.equal(implicit.isError, true, implicit.text);
  assert.match(implicit.text, /agent/i);

  const badMode = await server.callTool('set_config', { agent: 'claude', defaultMode: 'invalid' });
  assert.equal(badMode.isError, true);
  assert.match(badMode.text, /Invalid defaultMode/);
  const badEffort = await server.callTool('set_config', { agent: 'claude', effort: 'ultra' });
  assert.equal(badEffort.isError, true);
  assert.match(badEffort.text, /Invalid effort/);
  const badAgent = await server.callTool('set_config', { defaultAgent: 'ghost' });
  assert.equal(badAgent.isError, true);
  assert.match(badAgent.text, /Unknown agent/);

  // timeoutSeconds: 0 / null / > 86400 are accepted; negative / non-number are rejected.
  for (const [value, expected] of [
    [0, 0],
    [null, 0],
    [90000, 90000],
  ]) {
    const tRes = await server.callTool('set_config', { timeoutSeconds: value });
    assert.equal(tRes.isError, false, tRes.text);
    assert.equal(JSON.parse(tRes.text).config.effective.timeoutSeconds, expected);
  }
  const negTimeout = await server.callTool('set_config', { timeoutSeconds: -5 });
  assert.equal(negTimeout.isError, true, negTimeout.text);
  assert.match(negTimeout.text, /timeoutSeconds/);
  const badTimeout = await server.callTool('set_config', { timeoutSeconds: 'nope' });
  assert.equal(badTimeout.isError, true, badTimeout.text);
  assert.match(badTimeout.text, /timeoutSeconds/);

  const closed = await server.close();
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: register custom agent, dispatch, resume, promptFile and remove', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-');
  const workDir = makeTempDir('agy-pilot-mcp-work-');
  const server = startMcpServer({ dataDir });
  await initialize(server);

  const reg = await server.callTool('register_custom_agent', {
    id: 'mcp-mock',
    name: 'MCP Mock',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', 'MCP:'],
    resumeArgsTemplate: [MOCK_CLI, '--format', 'json', '--resume', '{{sessionId}}', '--prefix', 'MCP-REWORK:'],
    inputMode: 'stdin',
    modelFlag: '--model',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    defaultModel: 'mcp-model',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.text);

  const brief = path.join(workDir, 'brief.md');
  fs.writeFileSync(brief, '# 任务\n请检查 README 中文内容', 'utf8');
  const dispatched = await server.callTool('dispatch_task', { workDir, promptFile: 'brief.md' });
  assert.equal(dispatched.isError, false, dispatched.text);
  const s1 = extractSummary(dispatched.text);
  assert.equal(s1.ok, true);
  assert.equal(s1.agent, 'mcp-mock');
  assert.equal(s1.model, 'mcp-model');
  assert.equal(s1.nativeSession, true);
  assert.ok(s1.result.startsWith('MCP:# 任务\n请检查 README 中文内容||meta='), s1.result);
  assert.ok(s1.result.includes('"model":"mcp-model"'));
  assert.ok(fs.existsSync(s1.logFile));

  const resumed = await server.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: '返工：补测试',
  });
  assert.equal(resumed.isError, false, resumed.text);
  const s2 = extractSummary(resumed.text);
  assert.equal(s2.resumed, true);
  assert.equal(s2.turns, 2);
  assert.equal(s2.sessionId, s1.sessionId);
  assert.ok(s2.result.startsWith('MCP-REWORK:返工：补测试||meta='), s2.result);

  const noPrompt = await server.callTool('dispatch_task', { workDir });
  assert.equal(noPrompt.isError, true);
  assert.match(noPrompt.text, /Either "prompt" or "promptFile"/);
  const both = await server.callTool('dispatch_task', { workDir, prompt: 'x', promptFile: 'brief.md' });
  assert.equal(both.isError, true);
  assert.match(both.text, /exactly one/);
  const noWorkDir = await server.callTool('dispatch_task', { prompt: 'x' });
  assert.equal(noWorkDir.isError, true);
  assert.match(noWorkDir.text, /workDir/);
  const missingSession = await server.callTool('resume_task', { sessionId: 'nope', prompt: 'x' });
  assert.equal(missingSession.isError, true);
  assert.match(missingSession.text, /not found/);
  const wrongAgent = await server.callTool('resume_task', {
    sessionId: s1.sessionId,
    agent: 'claude',
    prompt: 'x',
  });
  assert.equal(wrongAgent.isError, true);
  assert.match(wrongAgent.text, /belongs to agent/);

  const rm = await server.callTool('remove_custom_agent', { id: 'mcp-mock' });
  assert.equal(rm.isError, false, rm.text);
  const cfg = JSON.parse((await server.callTool('get_config', {})).text);
  assert.equal(cfg.effective.customAgents['mcp-mock'], undefined);
  assert.equal(cfg.effective.defaultAgent, '');

  const closed = await server.close();
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: one set_config call sets defaultAgent and its defaultModel', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-');
  const server = startMcpServer({ dataDir });
  await initialize(server);

  const first = await server.callTool('set_config', {
    defaultAgent: 'claude',
    defaultModel: 'claude-sonnet-4-5',
  });
  assert.equal(first.isError, false, first.text);
  const cfg1 = JSON.parse(first.text).config;
  assert.equal(cfg1.effective.defaultAgent, 'claude');
  assert.equal(cfg1.effective.agentSettings.claude.defaultModel, 'claude-sonnet-4-5');

  const second = await server.callTool('set_config', {
    defaultAgent: 'opencode',
    defaultModel: 'anthropic/claude-sonnet-4-5',
  });
  assert.equal(second.isError, false, second.text);
  const cfg2 = JSON.parse(second.text).config;
  assert.equal(cfg2.effective.defaultAgent, 'opencode');
  assert.equal(cfg2.effective.agentSettings.opencode.defaultModel, 'anthropic/claude-sonnet-4-5');
  assert.equal(cfg2.effective.agentSettings.claude.defaultModel, 'claude-sonnet-4-5');

  const closed = await server.close();
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: --data-dir omitted falls back to PLUGIN_DATA', async () => {
  const dataDir = makeTempDir('agy-pilot-env-');
  const server = startMcpServer({ env: { PLUGIN_DATA: dataDir } });
  await initialize(server);
  const cfg = JSON.parse((await server.callTool('get_config', {})).text);
  assert.equal(cfg.configPath, path.join(path.resolve(dataDir), 'config.json'));
  const closed = await server.close();
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: get_config supports includeModels with deduped effective payload', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-');
  const prevPath = process.env.PATH;
  let server;
  try {
    process.env.PATH = '';
    server = startMcpServer({ dataDir });
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
  await initialize(server);

  const base = await server.callTool('get_config', {});
  assert.equal(base.isError, false, base.text);
  const basePayload = JSON.parse(base.text);
  assertEffectiveShape(basePayload.effective);
  assert.deepEqual(basePayload.effective.installedAgents, []);
  assert.ok(Array.isArray(basePayload.agents));
  assert.equal(basePayload.agents.length, 6);
  for (const agent of basePayload.agents) {
    assert.equal(agent.installed, false);
    assert.deepEqual(agent.models, []);
  }

  const withModels = await server.callTool('get_config', { includeModels: true });
  assert.equal(withModels.isError, false, withModels.text);
  const modelsPayload = JSON.parse(withModels.text);
  assertEffectiveShape(modelsPayload.effective);
  assert.deepEqual(modelsPayload.effective.installedAgents, []);
  assert.ok(Array.isArray(modelsPayload.agents));
  for (const agent of modelsPayload.agents) {
    assert.ok(Array.isArray(agent.models));
  }

  const badFlag = await server.callTool('get_config', { includeModels: 'yes' });
  assert.equal(badFlag.isError, true);
  assert.match(badFlag.text, /includeModels/);

  const closed = await server.close();
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: long tasks return running with taskId and complete via wait_task / cancel_task', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-long-');
  const workDir = makeTempDir('agy-pilot-mcp-long-work-');
  const server = startMcpServer({ dataDir });
  await initialize(server);

  const reg = await server.callTool('register_custom_agent', {
    id: 'slow-mock',
    name: 'Slow Mock',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--sleep', '600', '--prefix', 'SLOW:'],
    resumeArgsTemplate: [
      MOCK_CLI,
      '--format',
      'json',
      '--sleep',
      '500',
      '--resume',
      '{{sessionId}}',
      '--prefix',
      'SLOW-RESUME:',
    ],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.text);

  // 1) dispatch_task exceeds waitSeconds -> returns running cleanly (not an error)
  const first = await server.callTool('dispatch_task', {
    workDir,
    prompt: 'long job',
    waitSeconds: 0.1,
  });
  assert.equal(first.isError, false, first.text);
  assert.match(first.text, /=== AGY_PILOT_RUNNING ===/);
  const running = extractSummary(first.text);
  assert.equal(running.status, 'running');
  assert.equal(running.running, true);
  assert.equal(running.isError, false);
  assert.ok(running.taskId && running.taskId.startsWith('task-'));
  assert.equal(running.timeoutSeconds, 0);
  assert.equal(running.remainingTimeoutMs, null);
  assert.match(first.text, /timeout_seconds: unlimited/);
  assert.equal(first.text.includes('remaining_timeout_ms'), false);

  // 2) wait_task({ waitSeconds: 0 }) checks status without blocking
  // While the task is in flight, get_config reports it via system.activeTasks.
  const busyCfg = await server.callTool('get_config', {});
  assert.equal(busyCfg.isError, false, busyCfg.text);
  const busySystem = JSON.parse(busyCfg.text).system;
  assertSystemShape(busySystem);
  assert.ok(busySystem.activeTasks >= 1, `expected activeTasks >= 1, got ${busySystem.activeTasks}`);

  const peek = await server.callTool('wait_task', { taskId: running.taskId, waitSeconds: 0 });
  assert.equal(peek.isError, false, peek.text);
  const peekSummary = extractSummary(peek.text);
  assert.equal(peekSummary.taskId, running.taskId);

  // 3) wait_task finishes and returns full summary + sessionId
  const done = await server.callTool('wait_task', { taskId: running.taskId, waitSeconds: 10 });
  assert.equal(done.isError, false, done.text);
  const s1 = extractSummary(done.text);
  assert.equal(s1.ok, true);
  assert.equal(s1.status, 'completed');
  assert.equal(s1.running, false);
  assert.equal(s1.taskId, running.taskId);
  assert.equal(s1.nativeSession, true);
  assert.ok(s1.result.startsWith('SLOW:long job||meta='), s1.result);
  assert.ok(fs.existsSync(s1.logFile));

  // 4) resume_task with waitSeconds: 0 returns running immediately, then wait_task collects it
  const resumedRunning = await server.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: 'rework step',
    waitSeconds: 0,
  });
  assert.equal(resumedRunning.isError, false, resumedRunning.text);
  const rSnap = extractSummary(resumedRunning.text);
  assert.equal(rSnap.status, 'running');
  assert.equal(rSnap.resumed, true);

  const resumedDone = await server.callTool('wait_task', { taskId: rSnap.taskId, waitSeconds: 10 });
  assert.equal(resumedDone.isError, false, resumedDone.text);
  const s2 = extractSummary(resumedDone.text);
  assert.equal(s2.ok, true);
  assert.equal(s2.resumed, true);
  assert.equal(s2.turns, 2);
  assert.equal(s2.sessionId, s1.sessionId);
  assert.ok(s2.result.startsWith('SLOW-RESUME:rework step||meta='), s2.result);

  // 5) cancel_task terminates a very slow task cleanly
  await server.callTool('register_custom_agent', {
    id: 'very-slow',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--sleep', '15000'],
    inputMode: 'stdin',
    outputFormat: 'json',
  });
  const startedSlow = await server.callTool('dispatch_task', {
    workDir,
    agent: 'very-slow',
    prompt: 'cancel me',
    waitSeconds: 0,
  });
  assert.equal(startedSlow.isError, false, startedSlow.text);
  const slowSnap = extractSummary(startedSlow.text);
  assert.equal(slowSnap.status, 'running');

  const cancelled = await server.callTool('cancel_task', { taskId: slowSnap.taskId });
  assert.equal(cancelled.isError, false, cancelled.text);
  const cancelSummary = extractSummary(cancelled.text);
  assert.equal(cancelSummary.status, 'cancelled');
  assert.equal(cancelSummary.cancelled, true);
  assert.equal(cancelSummary.ok, false);
  assert.equal(cancelSummary.taskId, slowSnap.taskId);

  // 6) waitSeconds bounds validation
  const tooHigh = await server.callTool('dispatch_task', {
    workDir,
    prompt: 'bad wait',
    waitSeconds: 180,
  });
  assert.equal(tooHigh.isError, true);
  assert.match(tooHigh.text, /waitSeconds.*150/i);

  const negative = await server.callTool('wait_task', {
    taskId: s1.taskId,
    waitSeconds: -1,
  });
  assert.equal(negative.isError, true);
  assert.match(negative.text, /waitSeconds/i);

  const missingTask = await server.callTool('wait_task', { taskId: 'task-does-not-exist' });
  assert.equal(missingTask.isError, true);
  assert.match(missingTask.text, /not found/i);

  const closed = await server.close();
  assert.equal(closed.code, 0);
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: notifications/cancelled aborts wait_task without killing background worker', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-cancel-');
  const workDir = makeTempDir('agy-pilot-mcp-cancel-work-');
  const server = startMcpServer({ dataDir });
  await initialize(server);

  await server.callTool('register_custom_agent', {
    id: 'bg-mock',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--sleep', '600', '--prefix', 'BG:'],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    setAsDefault: true,
  });

  const started = await server.callTool('dispatch_task', {
    workDir,
    prompt: 'keep running after cancel notification',
    waitSeconds: 0,
  });
  const snap = extractSummary(started.text);
  assert.equal(snap.status, 'running');

  // Send a raw tools/call for wait_task with explicit id, then cancel that RPC id.
  const waitReqId = 9999;
  server.sendRaw(
    JSON.stringify({
      jsonrpc: '2.0',
      id: waitReqId,
      method: 'tools/call',
      params: { name: 'wait_task', arguments: { taskId: snap.taskId, waitSeconds: 10 } },
    })
  );
  await sleep(60);
  server.notify('notifications/cancelled', { requestId: waitReqId, reason: 'client timeout' });

  // Worker must still finish cleanly and be retrievable via a fresh wait_task call.
  const recovered = await server.callTool('wait_task', { taskId: snap.taskId, waitSeconds: 10 });
  assert.equal(recovered.isError, false, recovered.text);
  const done = extractSummary(recovered.text);
  assert.equal(done.ok, true);
  assert.equal(done.status, 'completed');
  assert.ok(done.result.startsWith('BG:keep running after cancel notification||meta='), done.result);

  // Cancelled request must not have emitted an unsolicited response.
  assert.equal(
    server.messages.some((m) => m.id === waitReqId),
    false,
    `cancelled request should not receive a response: ${JSON.stringify(server.messages)}`
  );

  const closed = await server.close();
  assert.equal(closed.code, 0);
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: list_tasks and list_sessions query delegation history with filters', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-list-');
  const workDir = makeTempDir('agy-pilot-mcp-list-work-');
  const workDir2 = makeTempDir('agy-pilot-mcp-list-work2-');
  const server = startMcpServer({ dataDir });
  await initialize(server);

  const reg = await server.callTool('register_custom_agent', {
    id: 'hist-mock',
    name: 'History Mock',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', 'HIST:'],
    resumeArgsTemplate: [
      MOCK_CLI,
      '--format',
      'json',
      '--resume',
      '{{sessionId}}',
      '--prefix',
      'HIST-REWORK:',
    ],
    inputMode: 'stdin',
    outputFormat: 'json',
    resultField: 'result',
    sessionIdField: 'meta.sessionId',
    setAsDefault: true,
  });
  assert.equal(reg.isError, false, reg.text);

  const regFail = await server.callTool('register_custom_agent', {
    id: 'fail-mock',
    name: 'Failing Mock',
    command: process.execPath,
    argsTemplate: [MOCK_CLI, '--format', 'json', '--error'],
    inputMode: 'stdin',
    outputFormat: 'json',
  });
  assert.equal(regFail.isError, false, regFail.text);

  const briefPath = path.join(workDir, 'brief.md');
  fs.writeFileSync(
    briefPath,
    '# 执行任务：实现登录校验\nSECRET_RESULT_MARKER_DO_NOT_ECHO\n补充细节\n',
    'utf8'
  );
  const dispatched = await server.callTool('dispatch_task', {
    workDir,
    promptFile: 'brief.md',
  });
  assert.equal(dispatched.isError, false, dispatched.text);
  const s1 = extractSummary(dispatched.text);
  assert.equal(s1.ok, true);
  assert.equal(s1.status, 'completed');

  const resumed = await server.callTool('resume_task', {
    sessionId: s1.sessionId,
    prompt: '返工：补充边界测试',
  });
  assert.equal(resumed.isError, false, resumed.text);
  const s2 = extractSummary(resumed.text);
  assert.equal(s2.turns, 2);
  assert.equal(s2.sessionId, s1.sessionId);

  const failed = await server.callTool('dispatch_task', {
    workDir,
    agent: 'fail-mock',
    prompt: '# 调研任务：会失败的任务\nSECRET_FAIL_BODY',
  });
  assert.equal(failed.isError, true, failed.text);
  const failSummary = extractSummary(failed.text);
  assert.equal(failSummary.status, 'failed');

  const dispatched2 = await server.callTool('dispatch_task', {
    workDir: workDir2,
    prompt: '第二工作区任务',
  });
  assert.equal(dispatched2.isError, false, dispatched2.text);
  const s3 = extractSummary(dispatched2.text);

  // list_tasks without filters returns compact metadata for all tasks.
  const all = await server.callTool('list_tasks', {});
  assert.equal(all.isError, false, all.text);
  assert.match(all.text, /=== AGY_PILOT_TASKS \(count=\d+\) ===/);
  assert.equal(all.text.includes('SECRET_RESULT_MARKER_DO_NOT_ECHO'), false);
  assert.equal(all.text.includes('SECRET_FAIL_BODY'), false);
  const allPayload = extractSummary(all.text);
  assert.equal(allPayload.count, allPayload.tasks.length);
  assert.ok(allPayload.count >= 4, `expected >= 4 tasks, got ${allPayload.count}`);
  assert.equal('dashboardUrl' in allPayload, false);
  assert.equal(all.text.includes('dashboard_url:'), false);
  assert.equal(allPayload.tasks.every((t) => !('taskUrl' in t)), true);
  assert.equal(allPayload.tasks.every((t) => !('outputSnippet' in t)), true);
  const t1 = allPayload.tasks.find((t) => t.taskId === s2.taskId);
  assert.ok(t1, 'completed resumed task should be listed');
  assert.equal(t1.status, 'completed');
  assert.equal(t1.agent, 'hist-mock');
  assert.equal(t1.agentName, 'History Mock');
  assert.equal(t1.briefTitle, '返工：补充边界测试');
  assert.equal(t1.mode, 'edit');
  assert.equal(t1.resumed, true);
  assert.equal(t1.workDir, workDir);
  assert.equal(typeof t1.createdAt, 'string');
  assert.equal(typeof t1.updatedAt, 'string');
  assert.equal(typeof t1.durationMs, 'number');
  assert.equal(t1.turns, 2);
  assert.equal(t1.exitCode, 0);
  assert.equal(t1.timedOut, false);
  assert.equal(t1.isError, false);
  assert.equal(t1.sessionId, s2.sessionId);
  assert.equal(t1.logFile, s2.logFile);
  assert.equal('result' in t1, false);

  const t0 = allPayload.tasks.find((t) => t.taskId === s1.taskId);
  assert.ok(t0, 'original dispatched task should be listed');
  assert.equal(t0.status, 'completed');
  assert.equal(t0.briefTitle, '实现登录校验');
  assert.equal(t0.resumed, false);
  assert.equal(t0.turns, 1);
  assert.equal(t0.sessionId, s1.sessionId);
  assert.equal('result' in t0, false);

  // includeOutput adds a bounded outputSnippet without attaching a result field.
  const withOutput = await server.callTool('list_tasks', { includeOutput: true });
  assert.equal(withOutput.isError, false, withOutput.text);
  const withOutputPayload = extractSummary(withOutput.text);
  assert.equal(withOutputPayload.tasks.every((t) => typeof t.outputSnippet === 'string'), true);
  assert.equal(withOutputPayload.tasks.every((t) => t.outputSnippet.length <= 2000), true);
  assert.equal(withOutputPayload.tasks.every((t) => !('result' in t)), true);
  const t1WithOutput = withOutputPayload.tasks.find((t) => t.taskId === s2.taskId);
  assert.ok(t1WithOutput);
  assert.ok(t1WithOutput.outputSnippet.length > 0);
  assert.equal(t1WithOutput.resultTruncated, false);

  const badIncludeOutput = await server.callTool('list_tasks', { includeOutput: 'yes' });
  assert.equal(badIncludeOutput.isError, true);
  assert.match(badIncludeOutput.text, /includeOutput/);

  // status filter
  const failedList = await server.callTool('list_tasks', { status: 'failed' });
  const failedPayload = extractSummary(failedList.text);
  assert.ok(failedPayload.count >= 1);
  assert.equal(failedPayload.tasks.every((t) => t.status === 'failed'), true);
  assert.ok(failedPayload.tasks.some((t) => t.taskId === failSummary.taskId));

  // agent filter
  const failAgentList = await server.callTool('list_tasks', { agent: 'fail-mock' });
  const failAgentPayload = extractSummary(failAgentList.text);
  assert.ok(failAgentPayload.count >= 1);
  assert.equal(failAgentPayload.tasks.every((t) => t.agent === 'fail-mock'), true);

  // workDir filter (path normalized)
  const byDir = await server.callTool('list_tasks', { workDir: workDir2 });
  const byDirPayload = extractSummary(byDir.text);
  assert.equal(byDirPayload.count, 1);
  assert.equal(byDirPayload.tasks[0].taskId, s3.taskId);
  assert.equal(byDirPayload.tasks[0].briefTitle, '第二工作区任务');

  // limit
  const limited = await server.callTool('list_tasks', { limit: 1 });
  const limitedPayload = extractSummary(limited.text);
  assert.equal(limitedPayload.count, 1);
  assert.equal(limitedPayload.tasks.length, 1);

  const badStatus = await server.callTool('list_tasks', { status: 'bogus' });
  assert.equal(badStatus.isError, true);
  assert.match(badStatus.text, /status/);
  const badLimit = await server.callTool('list_tasks', { limit: 500 });
  assert.equal(badLimit.isError, true);
  assert.match(badLimit.text, /limit/);

  // list_sessions returns recorded sessions with filters.
  const sessionsRes = await server.callTool('list_sessions', {});
  assert.equal(sessionsRes.isError, false, sessionsRes.text);
  assert.match(sessionsRes.text, /=== AGY_PILOT_SESSIONS \(count=\d+\) ===/);
  const sessionsPayload = extractSummary(sessionsRes.text);
  assert.equal(sessionsPayload.count, sessionsPayload.sessions.length);
  const sess1 = sessionsPayload.sessions.find((s) => s.sessionId === s1.sessionId);
  assert.ok(sess1, 'recorded session should be listed');
  assert.equal(sess1.agent, 'hist-mock');
  assert.equal(sess1.workDir, workDir);
  assert.equal(sess1.turns, 2);
  assert.equal(sess1.model, '');

  const sessionsByAgent = await server.callTool('list_sessions', { agent: 'fail-mock' });
  const sessionsByAgentPayload = extractSummary(sessionsByAgent.text);
  assert.ok(sessionsByAgentPayload.count >= 1);
  assert.equal(
    sessionsByAgentPayload.sessions.every((s) => s.agent === 'fail-mock'),
    true
  );

  const sessionsByDir = await server.callTool('list_sessions', { workDir: workDir2 });
  const sessionsByDirPayload = extractSummary(sessionsByDir.text);
  assert.equal(sessionsByDirPayload.count, 1);
  assert.equal(sessionsByDirPayload.sessions[0].workDir, workDir2);

  const sessionsLimited = await server.callTool('list_sessions', { limit: 1 });
  assert.equal(extractSummary(sessionsLimited.text).count, 1);

  const sessionsBadLimit = await server.callTool('list_sessions', { limit: 500 });
  assert.equal(sessionsBadLimit.isError, true);
  assert.match(sessionsBadLimit.text, /limit/);

  const closed = await server.close();
  assert.equal(closed.code, 0);
  assert.equal(closed.parseErrors.length, 0);
});


test('MCP stdio: zero-port server omits dashboard fields and list_tasks includeOutput exposes live output', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-no-dash-');
  const workDir = makeTempDir('agy-pilot-mcp-no-dash-work-');
  const server = startMcpServer({ dataDir });
  let closed;
  try {
    await initialize(server);
    const cfgRes = await server.callTool('get_config', {});
    assert.equal(cfgRes.isError, false, cfgRes.text);
    const cfg = JSON.parse(cfgRes.text);
    assert.equal('dashboardUrl' in cfg, false);
    assert.equal(fs.existsSync(path.join(dataDir, 'dashboard.json')), false);

    const reg = await server.callTool('register_custom_agent', {
      id: 'live-mock',
      name: 'Live Mock',
      command: process.execPath,
      argsTemplate: [
        '-e',
        "process.stdout.write('LIVE_EARLY_OUTPUT_MARKER'); setTimeout(() => { process.stdout.write('LIVE_FINAL_OUTPUT_MARKER'); }, 1500);",
      ],
      inputMode: 'stdin',
      outputFormat: 'text',
      setAsDefault: true,
    });
    assert.equal(reg.isError, false, reg.text);

    const dispatched = await server.callTool('dispatch_task', {
      workDir,
      prompt: '# 执行任务：实时输出查询\n运行中查看输出',
      waitSeconds: 0.25,
    });
    assert.equal(dispatched.isError, false, dispatched.text);
    const running = extractSummary(dispatched.text);
    assert.equal(running.status, 'running');
    assert.equal('dashboardUrl' in running, false);
    assert.equal('taskUrl' in running, false);
    assert.equal(dispatched.text.includes('dashboard_url:'), false);
    assert.equal(dispatched.text.includes('task_url:'), false);

    const listDefault = await server.callTool('list_tasks', { status: 'running' });
    assert.equal(listDefault.isError, false, listDefault.text);
    const defaultPayload = extractSummary(listDefault.text);
    const defaultTask = defaultPayload.tasks.find((t) => t.taskId === running.taskId);
    assert.ok(defaultTask);
    assert.equal(defaultTask.status, 'running');
    assert.equal('result' in defaultTask, false);
    assert.equal('outputSnippet' in defaultTask, false);
    assert.equal(typeof defaultTask.lastOutputSnippet, 'string');
    assert.equal(typeof defaultTask.stdoutBytes, 'number');

    const listLive = await server.callTool('list_tasks', { status: 'running', includeOutput: true });
    assert.equal(listLive.isError, false, listLive.text);
    const livePayload = extractSummary(listLive.text);
    const liveTask = livePayload.tasks.find((t) => t.taskId === running.taskId);
    assert.ok(liveTask);
    assert.match(liveTask.outputSnippet, /LIVE_EARLY_OUTPUT_MARKER/);
    assert.ok(liveTask.outputSnippet.length <= 2000);
    assert.equal('result' in liveTask, false);

    const done = await server.callTool('wait_task', { taskId: running.taskId, waitSeconds: 10 });
    assert.equal(done.isError, false, done.text);
    const doneSummary = extractSummary(done.text);
    assert.equal(doneSummary.status, 'completed');
    assert.match(doneSummary.result, /LIVE_FINAL_OUTPUT_MARKER/);

    const listDone = await server.callTool('list_tasks', { includeOutput: true });
    const doneTask = extractSummary(listDone.text).tasks.find((t) => t.taskId === running.taskId);
    assert.ok(doneTask);
    assert.equal(doneTask.status, 'completed');
    assert.match(doneTask.outputSnippet, /LIVE_FINAL_OUTPUT_MARKER/);
    assert.ok(doneTask.outputSnippet.length <= 2000);
    assert.equal('result' in doneTask, false);

    assert.equal(fs.existsSync(path.join(dataDir, 'dashboard.json')), false);
  } finally {
    closed = await server.close();
  }
  assert.equal(closed.code, 0);
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: dispatch_task and list_tasks expose readable liveLogFile for running and completed tasks', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-livelog-');
  const workDir = makeTempDir('agy-pilot-mcp-livelog-work-');
  const server = startMcpServer({ dataDir });
  let closed;
  try {
    await initialize(server);
    const reg = await server.callTool('register_custom_agent', {
      id: 'live-file-mock',
      name: 'Live File Mock',
      command: process.execPath,
      argsTemplate: [
        '-e',
        "process.stdout.write('MCP_LIVE_EARLY');setTimeout(() => { process.stdout.write('MCP_LIVE_DONE'); }, 500);",
      ],
      inputMode: 'stdin',
      outputFormat: 'text',
      setAsDefault: true,
    });
    assert.equal(reg.isError, false, reg.text);

    const dispatched = await server.callTool('dispatch_task', {
      workDir,
      prompt: '# 执行任务：直播日志\nMCP_LIVE_PROMPT_BODY',
      waitSeconds: 0.25,
    });
    assert.equal(dispatched.isError, false, dispatched.text);
    const running = extractSummary(dispatched.text);
    assert.equal(running.status, 'running');
    assert.equal(typeof running.liveLogFile, 'string');
    assert.ok(running.liveLogFile.startsWith(path.join(dataDir, 'live')));
    assert.ok(running.liveLogFile.endsWith(`${running.taskId}.log`));
    assert.equal(dispatched.text.includes(`live_log_file: ${running.liveLogFile}`), true);
    assert.ok(fs.existsSync(running.liveLogFile), 'running live log file must exist');

    const runningList = await server.callTool('list_tasks', { status: 'running' });
    assert.equal(runningList.isError, false, runningList.text);
    const listedRunning = extractSummary(runningList.text).tasks.find(
      (t) => t.taskId === running.taskId
    );
    assert.ok(listedRunning);
    assert.equal(listedRunning.liveLogFile, running.liveLogFile);
    assert.ok(runningList.text.includes(`liveLogFile=${running.liveLogFile}`));

    const done = await server.callTool('wait_task', { taskId: running.taskId, waitSeconds: 10 });
    assert.equal(done.isError, false, done.text);
    const completed = extractSummary(done.text);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.liveLogFile, running.liveLogFile);
    assert.equal(done.text.includes(`live_log_file: ${running.liveLogFile}`), true);

    const liveText = fs.readFileSync(completed.liveLogFile, 'utf8');
    assert.match(liveText, /Task ID: /);
    assert.match(liveText, /MCP_LIVE_PROMPT_BODY/);
    assert.match(liveText, /MCP_LIVE_EARLY/);
    assert.match(liveText, /\[Summary\]/);
    assert.match(liveText, /MCP_LIVE_DONE/);

    const doneList = await server.callTool('list_tasks', { status: 'completed' });
    assert.equal(doneList.isError, false, doneList.text);
    const listedDone = extractSummary(doneList.text).tasks.find(
      (t) => t.taskId === running.taskId
    );
    assert.ok(listedDone);
    assert.equal(listedDone.liveLogFile, running.liveLogFile);
    assert.ok(fs.existsSync(listedDone.liveLogFile));
  } finally {
    closed = await server.close();
  }
  assert.equal(closed.code, 0);
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: loadPrompt allows workDir/tmpdir promptFiles and rejects outside or traversal paths', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-prompt-');
  const root = makeTempDir('agy-pilot-mcp-prompt-root-');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const outsideDir = fs.mkdtempSync(path.join(os.homedir(), '.agy-pilot-outside-prompt-'));
  const server = startMcpServer({ dataDir });
  let closed;
  try {
    await initialize(server);
    const reg = await server.callTool('register_custom_agent', {
      id: 'prompt-mock',
      name: 'Prompt Mock',
      command: process.execPath,
      argsTemplate: [MOCK_CLI, '--format', 'json', '--prefix', 'PROMPT:'],
      inputMode: 'stdin',
      outputFormat: 'json',
      resultField: 'result',
      sessionIdField: 'meta.sessionId',
      setAsDefault: true,
    });
    assert.equal(reg.isError, false, reg.text);

    const briefInWork = path.join(workDir, 'brief.md');
    fs.writeFileSync(briefInWork, '# 执行任务：相对简报\nRELATIVE_PROMPT_OK', 'utf8');
    const relativeRes = await server.callTool('dispatch_task', {
      workDir,
      promptFile: 'brief.md',
    });
    assert.equal(relativeRes.isError, false, relativeRes.text);
    const relativeSummary = extractSummary(relativeRes.text);
    assert.equal(relativeSummary.ok, true);
    assert.ok(relativeSummary.result.includes('RELATIVE_PROMPT_OK'));

    const absoluteWorkRes = await server.callTool('dispatch_task', {
      workDir,
      promptFile: briefInWork,
    });
    assert.equal(absoluteWorkRes.isError, false, absoluteWorkRes.text);
    const absoluteWorkSummary = extractSummary(absoluteWorkRes.text);
    assert.ok(absoluteWorkSummary.result.includes('RELATIVE_PROMPT_OK'));

    const tmpPromptDir = makeTempDir('agy-pilot-mcp-prompt-tmp-');
    const tmpPrompt = path.join(tmpPromptDir, 'outside-tmp.md');
    fs.writeFileSync(tmpPrompt, '# 执行任务：临时简报\nTMPDIR_PROMPT_OK', 'utf8');
    const tmpRes = await server.callTool('dispatch_task', {
      workDir,
      promptFile: tmpPrompt,
    });
    assert.equal(tmpRes.isError, false, tmpRes.text);
    const tmpSummary = extractSummary(tmpRes.text);
    assert.ok(tmpSummary.result.includes('TMPDIR_PROMPT_OK'));

    // Relative traversal out of workDir is rejected.
    const escapeFile = path.join(root, 'escape.md');
    fs.writeFileSync(escapeFile, '# 执行任务：越权\nESCAPE_PROMPT_MARKER', 'utf8');
    const escapeRes = await server.callTool('dispatch_task', {
      workDir,
      promptFile: '../escape.md',
    });
    assert.equal(escapeRes.isError, true, escapeRes.text);
    assert.match(escapeRes.text, /stay inside workDir|traversal/i);
    assert.equal(escapeRes.text.includes('ESCAPE_PROMPT_MARKER'), false);

    // Absolute path outside every allowed directory is rejected.
    const outsideFile = path.join(outsideDir, 'secret.md');
    fs.writeFileSync(outsideFile, '# 执行任务：外部\nOUTSIDE_PROMPT_MARKER', 'utf8');
    const outsideRes = await server.callTool('dispatch_task', {
      workDir,
      promptFile: outsideFile,
    });
    assert.equal(outsideRes.isError, true, outsideRes.text);
    assert.match(outsideRes.text, /outside the allowed directories/i);
    assert.equal(outsideRes.text.includes('OUTSIDE_PROMPT_MARKER'), false);
  } finally {
    closed = await server.close();
    try {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
  }
  assert.equal(closed.code, 0);
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: wait_task and list_tasks expose outputMode and liveness monitoring fields', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-monitor-');
  const workDir = makeTempDir('agy-pilot-mcp-monitor-work-');
  const server = startMcpServer({ dataDir });
  let closed;
  try {
    await initialize(server);
    const reg = await server.callTool('register_custom_agent', {
      id: 'monitor-mock',
      name: 'Monitor Mock',
      command: process.execPath,
      argsTemplate: [MOCK_CLI, '--format', 'json', '--sleep', '1500', '--prefix', 'MON:'],
      inputMode: 'stdin',
      outputFormat: 'json',
      resultField: 'result',
      sessionIdField: 'meta.sessionId',
      setAsDefault: true,
    });
    assert.equal(reg.isError, false, reg.text);

    const dispatched = await server.callTool('dispatch_task', {
      workDir,
      prompt: '# 执行任务：监控字段任务\nmonitor body',
      waitSeconds: 0.15,
    });
    assert.equal(dispatched.isError, false, dispatched.text);
    const running = extractSummary(dispatched.text);
    assert.equal(running.status, 'running');
    assert.equal(running.outputMode, 'buffered');
    assert.equal(typeof running.currentAction, 'string');
    assert.ok(Array.isArray(running.recentActions));
    assert.equal(typeof running.stepCount, 'number');
    assert.equal(typeof running.lastEventAt, 'string');
    assert.equal(typeof running.liveness, 'object');
    assert.ok(running.liveness);
    assert.equal(running.liveness.alive, true);
    assert.equal(typeof running.liveness.state, 'string');
    assert.ok(Array.isArray(running.liveness.activeChildren));
    assert.equal(running.stalled, false);
    assert.equal(typeof running.stalledSeconds, 'number');
    assert.match(dispatched.text, /output_mode: buffered/);
    assert.match(dispatched.text, /liveness: (active|idle|stalled)/);
    assert.match(dispatched.text, /stalled: false/);

    const listRes = await server.callTool('list_tasks', { status: 'running' });
    assert.equal(listRes.isError, false, listRes.text);
    const listPayload = extractSummary(listRes.text);
    const listed = listPayload.tasks.find((t) => t.taskId === running.taskId);
    assert.ok(listed, `running task missing from list: ${listRes.text}`);
    assert.equal(listed.outputMode, 'buffered');
    assert.equal(typeof listed.currentAction, 'string');
    assert.ok(Array.isArray(listed.recentActions));
    assert.equal(typeof listed.stepCount, 'number');
    assert.equal(typeof listed.liveness, 'object');
    assert.ok(listed.liveness);
    assert.equal(listed.stalled, false);
    assert.equal(typeof listed.stalledSeconds, 'number');
    assert.match(listRes.text, /outputMode=buffered/);
    assert.match(listRes.text, /currentAction=/);
    assert.match(listRes.text, /recentActions=/);
    assert.match(listRes.text, /stepCount=0/);
    assert.match(listRes.text, /liveness=(active|idle|stalled)/);
    assert.match(listRes.text, /stalled=false/);

    const done = await server.callTool('wait_task', { taskId: running.taskId, waitSeconds: 10 });
    assert.equal(done.isError, false, done.text);
    const summary = extractSummary(done.text);
    assert.equal(summary.ok, true);
    assert.equal(summary.status, 'completed');
  } finally {
    closed = await server.close();
  }
  assert.equal(closed.code, 0);
  assert.equal(closed.parseErrors.length, 0);
});
