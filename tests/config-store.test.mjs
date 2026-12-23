import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveDataDir,
  readConfigs,
  mergeConfigs,
  setConfig,
  registerCustomAgent,
  removeCustomAgent,
  normalizeAgentSettings,
  projectConfigPath,
  VALID_MODES,
  VALID_EFFORTS,
} from '../server/config-store.mjs';
import { makeTempDir } from './helpers.mjs';

test('resolveDataDir priority: explicit flag > PLUGIN_DATA > home fallback', () => {
  const prev = process.env.PLUGIN_DATA;
  try {
    const explicit = makeTempDir();
    const envDir = makeTempDir();
    process.env.PLUGIN_DATA = envDir;
    assert.equal(resolveDataDir(explicit), path.resolve(explicit));
    assert.equal(resolveDataDir(''), path.resolve(envDir));
    assert.equal(resolveDataDir(undefined), path.resolve(envDir));
    delete process.env.PLUGIN_DATA;
    const fallback = resolveDataDir('');
    assert.ok(fallback.endsWith(path.join('.gemini', 'config', 'agy-pilot-data')));
  } finally {
    if (prev === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prev;
  }
});

test('mergeConfigs applies four-level precedence semantics (project over global, empty falls through)', () => {
  const globalCfg = {
    defaultAgent: 'claude',
    reconAgent: 'gemini',
    reconModel: 'gemini-2.5-pro',
    timeoutSeconds: 100,
    maxResultChars: 5000,
    agents: {
      claude: {
        defaultModel: 'global-model',
        defaultMode: 'edit',
        effort: 'medium',
        extraArgs: ['--global'],
        enabled: true,
      },
      codex: { defaultModel: 'gpt-5', defaultMode: 'edit' },
    },
    customAgents: {
      mine: { id: 'mine', name: 'Global Mine', command: 'mine-cli', argsTemplate: '--a' },
      onlyGlobal: { id: 'onlyGlobal', name: 'G', command: 'g' },
    },
  };
  const projectCfg = {
    defaultAgent: 'codex',
    reconAgent: '',
    timeoutSeconds: 300,
    agents: {
      claude: {
        defaultModel: 'project-model',
        defaultMode: 'readonly',
        extraArgs: ['--project'],
      },
      codex: { defaultMode: 'full' },
    },
    customAgents: {
      mine: { id: 'mine', name: 'Project Mine', command: 'mine-cli', argsTemplate: '--b' },
    },
  };
  const merged = mergeConfigs(globalCfg, projectCfg);
  assert.equal(merged.defaultAgent, 'codex');
  assert.equal(merged.reconAgent, 'gemini'); // empty project value falls through
  assert.equal(merged.reconModel, 'gemini-2.5-pro');
  assert.equal(merged.timeoutSeconds, 300);
  assert.equal(merged.maxResultChars, 5000);

  assert.equal(merged.agents.claude.defaultModel, 'project-model');
  assert.equal(merged.agents.claude.defaultMode, 'readonly');
  assert.equal(merged.agents.claude.effort, 'medium');
  assert.deepEqual(merged.agents.claude.extraArgs, ['--project']);
  assert.equal(merged.agents.claude.enabled, true);

  assert.equal(merged.agents.codex.defaultModel, 'gpt-5');
  assert.equal(merged.agents.codex.defaultMode, 'full');

  assert.equal(merged.customAgents.mine.name, 'Project Mine');
  assert.equal(merged.customAgents.onlyGlobal.command, 'g');

  const empty = mergeConfigs({}, {});
  assert.equal(empty.timeoutSeconds, 900);
  assert.equal(empty.maxResultChars, 12000);
  assert.equal(empty.defaultAgent, '');
});

test('normalizeAgentSettings fills defaults and sanitizes invalid values', () => {
  assert.deepEqual(normalizeAgentSettings(undefined), {
    defaultModel: '',
    defaultMode: '',
    effort: '',
    extraArgs: [],
    enabled: true,
  });
  assert.deepEqual(
    normalizeAgentSettings({
      defaultModel: 'm',
      defaultMode: 'bogus',
      effort: 'nope',
      extraArgs: ['a', 1],
      enabled: false,
    }),
    { defaultModel: 'm', defaultMode: '', effort: '', extraArgs: ['a'], enabled: false }
  );
  assert.ok(VALID_MODES.includes('readonly'));
  assert.ok(VALID_EFFORTS.includes('high'));
});

test('setConfig persists global defaults and per-agent settings', () => {
  const dataDir = makeTempDir();
  const result = setConfig(dataDir, {
    defaultAgent: 'claude',
    reconAgent: 'claude',
    reconModel: 'claude-haiku',
    timeoutSeconds: 120,
    agent: 'claude',
    defaultModel: 'claude-opus-4-6',
    defaultMode: 'readonly',
    effort: 'high',
    extraArgs: ['--foo', 'bar'],
    enabled: true,
  });
  assert.equal(result.scope, 'global');
  assert.equal(result.filePath, path.join(dataDir, 'config.json'));
  assert.ok(fs.existsSync(result.filePath));
  const onDisk = JSON.parse(fs.readFileSync(result.filePath, 'utf8'));
  assert.equal(onDisk.defaultAgent, 'claude');
  assert.equal(onDisk.reconAgent, 'claude');
  assert.equal(onDisk.reconModel, 'claude-haiku');
  assert.equal(onDisk.timeoutSeconds, 120);
  assert.deepEqual(onDisk.agents.claude, {
    defaultModel: 'claude-opus-4-6',
    defaultMode: 'readonly',
    effort: 'high',
    extraArgs: ['--foo', 'bar'],
    enabled: true,
  });

  const merged = mergeConfigs(readConfigs(dataDir).global, {});
  assert.equal(merged.defaultAgent, 'claude');
  assert.equal(merged.agents.claude.defaultModel, 'claude-opus-4-6');

  // Per-agent default models are independent.
  setConfig(dataDir, { agent: 'codex', defaultModel: 'gpt-5-codex', defaultMode: 'full' });
  const after = mergeConfigs(readConfigs(dataDir).global, {});
  assert.equal(after.agents.claude.defaultModel, 'claude-opus-4-6');
  assert.equal(after.agents.codex.defaultModel, 'gpt-5-codex');
  assert.equal(after.agents.codex.defaultMode, 'full');

  // Omitting agent targets the configured defaultAgent.
  setConfig(dataDir, { effort: 'low' });
  const after2 = mergeConfigs(readConfigs(dataDir).global, {});
  assert.equal(after2.agents.claude.effort, 'low');

  // Empty defaultAgent clears it so auto-detection takes over.
  setConfig(dataDir, { defaultAgent: '' });
  assert.equal(readConfigs(dataDir).global.defaultAgent, undefined);
});

test('setConfig applies agent fields to the newly set defaultAgent in a single call', () => {
  const dataDir = makeTempDir();
  setConfig(dataDir, { defaultAgent: 'claude', agent: 'claude', defaultModel: 'claude-model' });
  setConfig(dataDir, {
    defaultAgent: 'opencode',
    defaultModel: 'anthropic/claude-sonnet-4-5',
    defaultMode: 'full',
  });
  const globalCfg = readConfigs(dataDir).global;
  assert.equal(globalCfg.defaultAgent, 'opencode');
  assert.equal(globalCfg.agents.opencode.defaultModel, 'anthropic/claude-sonnet-4-5');
  assert.equal(globalCfg.agents.opencode.defaultMode, 'full');
  assert.equal(globalCfg.agents.claude.defaultModel, 'claude-model');

  // Empty defaultModel clears the model of the newly set defaultAgent.
  setConfig(dataDir, { defaultAgent: 'codex', defaultModel: '' });
  const cleared = readConfigs(dataDir).global;
  assert.equal(cleared.defaultAgent, 'codex');
  assert.equal(cleared.agents.codex.defaultModel, '');

  // Explicit agent still wins over defaultAgent.
  setConfig(dataDir, { defaultAgent: 'opencode', agent: 'claude', defaultModel: 'claude-other' });
  assert.equal(readConfigs(dataDir).global.agents.claude.defaultModel, 'claude-other');
});

test('setConfig validates inputs and rejects bad values', () => {
  const dataDir = makeTempDir();
  assert.throws(() => setConfig(dataDir, {}), /No configuration fields/);
  assert.throws(() => setConfig(dataDir, { defaultAgent: 'nope' }), /Unknown agent/);
  assert.throws(
    () => setConfig(dataDir, { defaultAgent: 'claude', agent: 'claude', defaultMode: 'invalid' }),
    /Invalid defaultMode/
  );
  assert.throws(
    () => setConfig(dataDir, { defaultAgent: 'claude', agent: 'claude', effort: 'ultra' }),
    /Invalid effort/
  );
  assert.throws(() => setConfig(dataDir, { timeoutSeconds: 0 }), /timeoutSeconds/);
  assert.throws(() => setConfig(dataDir, { timeoutSeconds: -5 }), /timeoutSeconds/);
  assert.throws(() => setConfig(dataDir, { agent: 'claude', extraArgs: 'not-array' }), /extraArgs/);
  assert.throws(() => setConfig(dataDir, { agent: 'claude', enabled: 'yes' }), /enabled/);
  assert.throws(
    () => setConfig(dataDir, { scope: 'project', agent: 'claude', defaultModel: 'x' }),
    /workDir is required/
  );
  assert.throws(() => setConfig(dataDir, { scope: 'bogus' }), /scope/);
  assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), false);
});

test('project scope writes <workDir>/.agents/agy-pilot.json and overrides global', () => {
  const dataDir = makeTempDir();
  const workDir = makeTempDir();
  setConfig(dataDir, {
    defaultAgent: 'claude',
    agent: 'claude',
    defaultModel: 'global-model',
    defaultMode: 'edit',
  });
  const res = setConfig(dataDir, {
    scope: 'project',
    workDir,
    defaultAgent: 'codex',
    agent: 'claude',
    defaultModel: 'project-model',
    defaultMode: 'readonly',
    timeoutSeconds: 45,
  });
  const projectFile = projectConfigPath(workDir);
  assert.equal(res.filePath, projectFile);
  assert.ok(fs.existsSync(projectFile));
  const onDisk = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
  assert.equal(onDisk.defaultAgent, 'codex');
  assert.equal(onDisk.agents.claude.defaultModel, 'project-model');

  const configs = readConfigs(dataDir, workDir);
  assert.equal(configs.globalExists, true);
  assert.equal(configs.projectExists, true);
  const merged = mergeConfigs(configs.global, configs.project);
  assert.equal(merged.defaultAgent, 'codex');
  assert.equal(merged.agents.claude.defaultModel, 'project-model');
  assert.equal(merged.agents.claude.defaultMode, 'readonly');
  assert.equal(merged.timeoutSeconds, 45);

  // Global view is untouched.
  const globalOnly = mergeConfigs(readConfigs(dataDir).global, {});
  assert.equal(globalOnly.defaultAgent, 'claude');
  assert.equal(globalOnly.agents.claude.defaultModel, 'global-model');

  assert.throws(
    () =>
      setConfig(dataDir, {
        scope: 'project',
        workDir: path.join(workDir, 'missing'),
        defaultAgent: 'claude',
      }),
    /workDir does not exist/
  );
});

test('registerCustomAgent validates, derives resume capability and supports updates', () => {
  const dataDir = makeTempDir();
  assert.throws(
    () => registerCustomAgent(dataDir, { id: 'Bad Id!', name: 'x', command: 'x' }),
    /Invalid custom agent id/
  );
  assert.throws(
    () => registerCustomAgent(dataDir, { id: 'claude', name: 'x', command: 'x' }),
    /built-in/
  );
  assert.throws(
    () => registerCustomAgent(dataDir, { id: 'mine', name: '', command: 'x' }),
    /name/
  );
  assert.throws(
    () => registerCustomAgent(dataDir, { id: 'mine', name: 'M', command: '' }),
    /command/
  );
  assert.throws(
    () => registerCustomAgent(dataDir, { id: 'mine', name: 'M', command: 'x', outputFormat: 'xml' }),
    /Invalid outputFormat/
  );
  assert.throws(
    () => registerCustomAgent(dataDir, { id: 'mine', name: 'M', command: 'x', inputMode: 'pipe' }),
    /Invalid inputMode/
  );

  const res = registerCustomAgent(dataDir, {
    id: 'my-cli',
    name: 'My CLI',
    command: 'my-cli',
    argsTemplate: '--json --model {{model}}',
    resumeArgsTemplate: ['--resume', '{{sessionId}}'],
    outputFormat: 'json',
    resultField: 'data.result',
    sessionIdField: 'data.sessionId',
    env: { MY_TOKEN: 'abc' },
    defaultModel: 'm1',
    setAsDefault: true,
  });
  assert.equal(res.agent.supportsSessionResume, true);
  assert.equal(res.config.defaultAgent, 'my-cli');
  assert.equal(res.agent.env.MY_TOKEN, 'abc');
  assert.equal(res.agent.argsTemplate, '--json --model {{model}}');

  // Update keeps omitted fields.
  const upd = registerCustomAgent(dataDir, { id: 'my-cli', name: 'Renamed', command: 'my-cli' });
  assert.equal(upd.agent.name, 'Renamed');
  assert.equal(upd.agent.defaultModel, 'm1');
  assert.deepEqual(upd.agent.resumeArgsTemplate, ['--resume', '{{sessionId}}']);
  assert.equal(upd.agent.supportsSessionResume, true);
  assert.equal(upd.config.defaultAgent, 'my-cli');

  const noResume = registerCustomAgent(dataDir, {
    id: 'simple',
    name: 'Simple',
    command: 'simple-cli',
  });
  assert.equal(noResume.agent.supportsSessionResume, false);
  assert.equal(noResume.agent.outputFormat, 'text');
  assert.equal(noResume.agent.argsTemplate, '');

  const cfg = setConfig(dataDir, { defaultAgent: 'simple' });
  assert.equal(cfg.config.defaultAgent, 'simple');
});

test('removeCustomAgent removes and clears defaultAgent pointing to it', () => {
  const dataDir = makeTempDir();
  registerCustomAgent(dataDir, {
    id: 'tempcli',
    name: 'Temp',
    command: 'temp-cli',
    setAsDefault: true,
  });
  let cfg = readConfigs(dataDir).global;
  assert.equal(cfg.defaultAgent, 'tempcli');
  const removed = removeCustomAgent(dataDir, { id: 'tempcli' });
  assert.equal(removed.removed, 'tempcli');
  cfg = readConfigs(dataDir).global;
  assert.equal(cfg.customAgents.tempcli, undefined);
  assert.equal(cfg.defaultAgent, undefined);
  assert.throws(() => removeCustomAgent(dataDir, { id: 'tempcli' }), /not found/);
});

test('project-scoped custom agent overrides global definition', () => {
  const dataDir = makeTempDir();
  const workDir = makeTempDir();
  registerCustomAgent(dataDir, {
    id: 'shared',
    name: 'Global Shared',
    command: 'shared-global',
    argsTemplate: '--g',
  });
  registerCustomAgent(dataDir, {
    scope: 'project',
    workDir,
    id: 'shared',
    name: 'Project Shared',
    command: 'shared-project',
    argsTemplate: '--p',
  });
  const globalMerged = mergeConfigs(readConfigs(dataDir).global, {});
  assert.equal(globalMerged.customAgents.shared.name, 'Global Shared');
  const projectConfigs = readConfigs(dataDir, workDir);
  const projectMerged = mergeConfigs(projectConfigs.global, projectConfigs.project);
  assert.equal(projectMerged.customAgents.shared.name, 'Project Shared');
  assert.equal(projectMerged.customAgents.shared.command, 'shared-project');
  removeCustomAgent(dataDir, { scope: 'project', workDir, id: 'shared' });
  const afterRemoval = mergeConfigs(
    readConfigs(dataDir, workDir).global,
    readConfigs(dataDir, workDir).project
  );
  assert.equal(afterRemoval.customAgents.shared.name, 'Global Shared');
});
