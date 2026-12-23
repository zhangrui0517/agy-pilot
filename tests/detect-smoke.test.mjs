import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolExecutor } from '../server/tools.mjs';
import { findExecutable } from '../server/exec-utils.mjs';
import { makeTempDir } from './helpers.mjs';

test('detect_agents reports real local CLI availability', async () => {
  const exec = createToolExecutor({ dataDir: makeTempDir('agy-pilot-detect-') });
  const res = await exec.callTool('detect_agents', {});
  assert.equal(res.isError, false);
  const payload = JSON.parse(res.content[0].text);
  assert.deepEqual(
    payload.agents.map((a) => a.id),
    ['claude', 'codex', 'opencode', 'gemini', 'qwen', 'aider']
  );
  for (const agent of payload.agents) {
    assert.equal(typeof agent.installed, 'boolean');
    assert.equal(typeof agent.path, 'string');
    assert.equal(typeof agent.version, 'string');
    assert.equal(agent.installed, Boolean(findExecutable(agent.command)));
    assert.equal(typeof agent.capabilities.supportsSessionResume, 'boolean');
    assert.equal(typeof agent.capabilities.supportsWorktree, 'boolean');
    assert.equal(typeof agent.capabilities.supportsReadonly, 'boolean');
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
});
