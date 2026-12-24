import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolExecutor } from '../server/tools.mjs';
import { findExecutable } from '../server/exec-utils.mjs';
import { makeTempDir } from './helpers.mjs';

test('get_config reports real local CLI availability and effective settings', async () => {
  const exec = createToolExecutor({ dataDir: makeTempDir('agy-pilot-detect-') });
  const res = await exec.callTool('get_config', {});
  assert.equal(res.isError, false, res.content[0].text);
  const payload = JSON.parse(res.content[0].text);
  assert.ok(Array.isArray(payload.agents));
  assert.deepEqual(
    payload.agents.map((a) => a.id),
    ['claude', 'codex', 'opencode', 'gemini', 'qwen', 'aider']
  );
  for (const agent of payload.agents) {
    assert.equal(typeof agent.installed, 'boolean');
    assert.equal(typeof agent.path, 'string');
    assert.equal(typeof agent.version, 'string');
    assert.equal('enabled' in agent, false);
    assert.equal(agent.installed, Boolean(findExecutable(agent.command)));
    assert.equal(typeof agent.capabilities.supportsSessionResume, 'boolean');
    assert.equal(typeof agent.capabilities.supportsWorktree, 'boolean');
    assert.equal(typeof agent.capabilities.supportsReadonly, 'boolean');
    assert.ok(Array.isArray(agent.models));
  }
  const byId = Object.fromEntries(payload.agents.map((a) => [a.id, a]));
  assert.equal(byId.claude.capabilities.supportsSessionResume, true);
  assert.equal(byId.claude.capabilities.supportsWorktree, true);
  assert.equal(byId.aider.capabilities.supportsSessionResume, false);
  assert.equal(byId.opencode.capabilities.supportsSessionResume, true);
  assert.equal(byId.codex.capabilities.supportsSessionResume, true);
  assert.equal(byId.gemini.capabilities.supportsSessionResume, true);
  assert.equal(byId.qwen.capabilities.supportsSessionResume, true);

  for (const id of ['claude', 'opencode', 'codex']) {
    if (findExecutable(id)) {
      assert.equal(byId[id].installed, true, `${id} should be detected as installed`);
      assert.ok(byId[id].path.length > 0);
    }
  }

  assert.equal(typeof payload.configPath, 'string');
  assert.ok(payload.configPath.endsWith('config.json'));
  assert.equal(typeof payload.effective.defaultAgent, 'string');
  assert.equal(typeof payload.effective.timeoutSeconds, 'number');
  assert.deepEqual(Object.keys(payload.effective).sort(), [
    'agentSettings',
    'configuredDefaultUnavailable',
    'customAgents',
    'defaultAgent',
    'installedAgents',
    'timeoutSeconds',
  ]);
  assert.equal(typeof payload.effective.agentSettings, 'object');
  assert.equal(typeof payload.effective.customAgents, 'object');
  assert.equal(payload.effective.configuredDefaultUnavailable, '');
  assert.ok(Array.isArray(payload.effective.installedAgents));
  assert.equal(payload.effective.installedAgents.length, payload.agents.filter((a) => a.installed).length);
});
