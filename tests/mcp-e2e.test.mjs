import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  assert.equal(init.result.serverInfo.version, '0.3.0');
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
    'register_custom_agent',
    'remove_custom_agent',
    'resume_task',
    'set_config',
    'wait_task',
  ]);
  for (const tool of list.result.tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 10);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.inputSchema.properties, 'object');
  }

  const byName = Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName.get_config.inputSchema.properties), ['includeModels']);
  assert.deepEqual(
    Object.keys(byName.set_config.inputSchema.properties).sort(),
    ['agent', 'defaultAgent', 'defaultMode', 'defaultModel', 'effort', 'extraArgs', 'timeoutSeconds']
  );
  assert.deepEqual(Object.keys(byName.remove_custom_agent.inputSchema.properties), ['id']);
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
    timeoutSeconds: 600,
    agents: {},
    customAgents: {},
  });
  assertEffectiveShape(cfg0.effective);
  assert.equal(cfg0.effective.defaultAgent, '');
  assert.equal(cfg0.effective.timeoutSeconds, 600);
  assert.equal(cfg0.effective.configuredDefaultUnavailable, '');
  assert.ok(Array.isArray(cfg0.effective.installedAgents));
  assert.ok(Array.isArray(cfg0.agents));
  assert.equal(cfg0.agents.length, 6);
  for (const agent of cfg0.agents) {
    assert.equal(typeof agent.installed, 'boolean');
    assert.equal(typeof agent.path, 'string');
    assert.equal(typeof agent.version, 'string');
    assert.equal('enabled' in agent, false);
    assert.equal(typeof agent.capabilities.supportsSessionResume, 'boolean');
    assert.equal(typeof agent.capabilities.supportsWorktree, 'boolean');
    assert.equal(typeof agent.capabilities.supportsReadonly, 'boolean');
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

  // 2) wait_task({ waitSeconds: 0 }) checks status without blocking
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
