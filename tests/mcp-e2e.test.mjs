import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, startMcpServer, sleep, extractSummary, MOCK_CLI } from './helpers.mjs';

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
  assert.equal(init.result.serverInfo.version, '0.1.0');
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
    'detect_agents',
    'dispatch_task',
    'get_config',
    'register_custom_agent',
    'remove_custom_agent',
    'resume_task',
    'set_config',
  ]);
  for (const tool of list.result.tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 10);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.inputSchema.properties, 'object');
  }

  const unknownMethod = await server.request('does/not/exist');
  assert.equal(unknownMethod.error.code, -32601);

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

test('MCP stdio: config tools persist global/project settings and validate input', async () => {
  const dataDir = makeTempDir('agy-pilot-mcp-');
  const workDir = makeTempDir('agy-pilot-mcp-work-');
  const server = startMcpServer({ dataDir });
  await initialize(server);

  const initial = await server.callTool('get_config', {});
  assert.equal(initial.isError, false);
  const cfg0 = JSON.parse(initial.text);
  assert.equal(cfg0.dataDir, path.resolve(dataDir));
  assert.equal(cfg0.globalConfigExists, false);
  assert.equal(cfg0.effective.defaultAgent, '');
  assert.ok(Array.isArray(cfg0.effective.availableAgents));
  for (const id of ['claude', 'codex', 'opencode', 'gemini', 'qwen', 'aider']) {
    assert.ok(cfg0.effective.availableAgents.includes(id), `missing builtin ${id}`);
  }

  const saved = await server.callTool('set_config', {
    defaultAgent: 'claude',
    agent: 'claude',
    defaultModel: 'claude-sonnet-4-5',
    defaultMode: 'edit',
    effort: 'high',
    extraArgs: ['--verbose'],
    reconAgent: 'claude',
    reconModel: 'claude-haiku',
    timeoutSeconds: 600,
  });
  assert.equal(saved.isError, false, saved.text);
  const cfg1 = JSON.parse(saved.text).config;
  assert.equal(cfg1.effective.defaultAgent, 'claude');
  assert.equal(cfg1.effective.defaultModels.claude, 'claude-sonnet-4-5');
  assert.equal(cfg1.effective.agentSettings.claude.defaultMode, 'edit');
  assert.equal(cfg1.effective.agentSettings.claude.effort, 'high');
  assert.deepEqual(cfg1.effective.agentSettings.claude.extraArgs, ['--verbose']);
  assert.equal(cfg1.effective.reconAgent, 'claude');
  assert.equal(cfg1.effective.reconModel, 'claude-haiku');
  assert.equal(cfg1.effective.timeoutSeconds, 600);

  const proj = await server.callTool('set_config', {
    scope: 'project',
    workDir,
    agent: 'claude',
    defaultModel: 'claude-project-model',
    defaultMode: 'readonly',
  });
  assert.equal(proj.isError, false, proj.text);
  const cfgProj = JSON.parse((await server.callTool('get_config', { workDir })).text);
  assert.equal(cfgProj.projectConfigExists, true);
  assert.equal(cfgProj.effective.defaultModels.claude, 'claude-project-model');
  assert.equal(cfgProj.effective.agentSettings.claude.defaultMode, 'readonly');
  assert.equal(cfgProj.effective.agentSettings.claude.effort, 'high');
  assert.equal(cfgProj.effective.timeoutSeconds, 600);

  const badMode = await server.callTool('set_config', { agent: 'claude', defaultMode: 'invalid' });
  assert.equal(badMode.isError, true);
  assert.match(badMode.text, /Invalid defaultMode/);
  const badAgent = await server.callTool('set_config', { defaultAgent: 'ghost' });
  assert.equal(badAgent.isError, true);
  assert.match(badAgent.text, /Unknown agent/);

  const detect = await server.callTool('detect_agents', {});
  assert.equal(detect.isError, false, detect.text);
  const detected = JSON.parse(detect.text);
  assert.equal(detected.agents.length, 6);
  for (const agent of detected.agents) {
    assert.equal(typeof agent.installed, 'boolean');
    assert.equal(typeof agent.path, 'string');
    assert.equal(typeof agent.version, 'string');
    assert.equal(typeof agent.capabilities.supportsSessionResume, 'boolean');
    assert.equal(typeof agent.capabilities.supportsWorktree, 'boolean');
    assert.equal(typeof agent.capabilities.supportsReadonly, 'boolean');
    assert.ok(Array.isArray(agent.models));
  }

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
  assert.equal(cfg1.effective.defaultModels.claude, 'claude-sonnet-4-5');

  const second = await server.callTool('set_config', {
    defaultAgent: 'opencode',
    defaultModel: 'anthropic/claude-sonnet-4-5',
  });
  assert.equal(second.isError, false, second.text);
  const cfg2 = JSON.parse(second.text).config;
  assert.equal(cfg2.effective.defaultAgent, 'opencode');
  assert.equal(cfg2.effective.defaultModels.opencode, 'anthropic/claude-sonnet-4-5');
  assert.equal(cfg2.effective.defaultModels.claude, 'claude-sonnet-4-5');

  const closed = await server.close();
  assert.equal(closed.parseErrors.length, 0);
});

test('MCP stdio: --data-dir omitted falls back to PLUGIN_DATA', async () => {
  const dataDir = makeTempDir('agy-pilot-env-');
  const server = startMcpServer({ env: { PLUGIN_DATA: dataDir } });
  await initialize(server);
  const cfg = JSON.parse((await server.callTool('get_config', {})).text);
  assert.equal(cfg.dataDir, path.resolve(dataDir));
  const closed = await server.close();
  assert.equal(closed.parseErrors.length, 0);
});
