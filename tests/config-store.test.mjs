import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveDataDir,
  readConfig,
  setConfig,
  registerCustomAgent,
  removeCustomAgent,
  normalizeConfig,
  normalizeAgentSettings,
  globalConfigPath,
  DEFAULT_TIMEOUT_SECONDS,
  VALID_MODES,
  VALID_EFFORTS,
} from '../server/config-store.mjs';
import { makeTempDir } from './helpers.mjs';

// Deprecated config keys kept only for backward-compatibility testing.
const RECON_AGENT_KEY = ['recon', 'Agent'].join('');
const RECON_MODEL_KEY = ['recon', 'Model'].join('');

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

test('normalizeConfig fills defaults and drops deprecated/unknown fields', () => {
  assert.deepEqual(normalizeConfig({}), {
    defaultAgent: '',
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    agents: {},
    customAgents: {},
  });
  assert.equal(DEFAULT_TIMEOUT_SECONDS, 0);
  assert.equal(normalizeConfig({}).timeoutSeconds, 0);

  const dataDir = makeTempDir();
  assert.equal(globalConfigPath(dataDir), path.join(path.resolve(dataDir), 'config.json'));

  const legacy = {
    version: 1,
    defaultAgent: 'claude',
    timeoutSeconds: 120,
    [RECON_AGENT_KEY]: 'gemini',
    [RECON_MODEL_KEY]: 'gemini-2.5-pro',
    maxResultChars: 5000,
    unknownTopLevel: true,
    agents: {
      claude: {
        defaultModel: 'claude-opus-4-6',
        defaultMode: 'readonly',
        effort: 'high',
        extraArgs: ['--foo'],
        enabled: false,
        legacyFlag: 1,
      },
      codex: { defaultModel: 'gpt-5' },
    },
    customAgents: {
      mine: {
        id: 'mine',
        name: 'Mine',
        command: 'mine-cli',
        argsTemplate: '--a',
        enabled: false,
        extraUnknown: 'x',
      },
    },
  };
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(legacy), 'utf8');

  const read = readConfig(dataDir);
  assert.equal(read.exists, true);
  assert.equal(read.filePath, path.join(path.resolve(dataDir), 'config.json'));
  assert.equal(read.error, '');
  assert.deepEqual(Object.keys(read.config).sort(), [
    'agents',
    'customAgents',
    'defaultAgent',
    'timeoutSeconds',
  ]);
  assert.equal(RECON_AGENT_KEY in read.config, false);
  assert.equal(RECON_MODEL_KEY in read.config, false);
  assert.equal('maxResultChars' in read.config, false);
  assert.equal('unknownTopLevel' in read.config, false);
  assert.equal('version' in read.config, false);
  assert.equal(read.config.defaultAgent, 'claude');
  assert.equal(read.config.timeoutSeconds, 120);
  assert.deepEqual(read.config.agents.claude, {
    defaultModel: 'claude-opus-4-6',
    defaultMode: 'readonly',
    effort: 'high',
    extraArgs: ['--foo'],
  });
  assert.equal('enabled' in read.config.agents.claude, false);
  assert.equal('legacyFlag' in read.config.agents.claude, false);
  assert.deepEqual(read.config.agents.codex, {
    defaultModel: 'gpt-5',
    defaultMode: '',
    effort: '',
    extraArgs: [],
  });
  assert.equal(read.config.customAgents.mine.name, 'Mine');
  assert.equal('enabled' in read.config.customAgents.mine, false);
  assert.equal('extraUnknown' in read.config.customAgents.mine, false);
});

test('project-level config files are ignored', () => {
  const dataDir = makeTempDir();
  const workDir = makeTempDir();
  setConfig(dataDir, { defaultAgent: 'claude' });
  const projectDir = path.join(workDir, '.agents');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, 'agy-pilot.json'),
    JSON.stringify({ defaultAgent: 'codex', timeoutSeconds: 10 }),
    'utf8'
  );
  const read = readConfig(dataDir);
  assert.equal(read.config.defaultAgent, 'claude');
  assert.equal(read.config.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS);
});

test('normalizeAgentSettings fills defaults and sanitizes invalid values', () => {
  assert.deepEqual(normalizeAgentSettings(undefined), {
    defaultModel: '',
    defaultMode: '',
    effort: '',
    extraArgs: [],
  });
  assert.deepEqual(
    normalizeAgentSettings({
      defaultModel: 'm',
      defaultMode: 'bogus',
      effort: 'nope',
      extraArgs: ['a', 1],
      enabled: false,
    }),
    { defaultModel: 'm', defaultMode: '', effort: '', extraArgs: ['a'] }
  );
  assert.ok(VALID_MODES.includes('readonly'));
  assert.ok(VALID_EFFORTS.includes('high'));
});

test('setConfig persists global defaults and per-agent settings without deprecated fields', () => {
  const dataDir = makeTempDir();
  const result = setConfig(dataDir, {
    defaultAgent: 'claude',
    timeoutSeconds: 120,
    agent: 'claude',
    defaultModel: 'claude-opus-4-6',
    defaultMode: 'readonly',
    effort: 'high',
    extraArgs: ['--foo', 'bar'],
  });
  assert.equal(result.filePath, path.join(path.resolve(dataDir), 'config.json'));
  assert.ok(fs.existsSync(result.filePath));
  const onDisk = JSON.parse(fs.readFileSync(result.filePath, 'utf8'));
  assert.deepEqual(Object.keys(onDisk).sort(), [
    'agents',
    'customAgents',
    'defaultAgent',
    'timeoutSeconds',
  ]);
  assert.equal(onDisk.defaultAgent, 'claude');
  assert.equal(onDisk.timeoutSeconds, 120);
  assert.deepEqual(onDisk.agents.claude, {
    defaultModel: 'claude-opus-4-6',
    defaultMode: 'readonly',
    effort: 'high',
    extraArgs: ['--foo', 'bar'],
  });

  // Per-agent default models are independent.
  setConfig(dataDir, { agent: 'codex', defaultModel: 'gpt-5-codex', defaultMode: 'full' });
  const after = readConfig(dataDir).config;
  assert.equal(after.agents.claude.defaultModel, 'claude-opus-4-6');
  assert.equal(after.agents.codex.defaultModel, 'gpt-5-codex');
  assert.equal(after.agents.codex.defaultMode, 'full');

  // Empty defaultAgent clears it so zero-config auto-detection takes over.
  setConfig(dataDir, { defaultAgent: '' });
  assert.equal(readConfig(dataDir).config.defaultAgent, '');
});

test('setConfig applies agent fields to the newly set defaultAgent in a single call', () => {
  const dataDir = makeTempDir();
  setConfig(dataDir, { defaultAgent: 'claude', agent: 'claude', defaultModel: 'claude-model' });
  setConfig(dataDir, {
    defaultAgent: 'opencode',
    defaultModel: 'anthropic/claude-sonnet-4-5',
    defaultMode: 'full',
  });
  const cfg = readConfig(dataDir).config;
  assert.equal(cfg.defaultAgent, 'opencode');
  assert.equal(cfg.agents.opencode.defaultModel, 'anthropic/claude-sonnet-4-5');
  assert.equal(cfg.agents.opencode.defaultMode, 'full');
  assert.equal(cfg.agents.claude.defaultModel, 'claude-model');

  // Empty defaultModel clears the model of the newly set defaultAgent.
  setConfig(dataDir, { defaultAgent: 'codex', defaultModel: '' });
  const cleared = readConfig(dataDir).config;
  assert.equal(cleared.defaultAgent, 'codex');
  assert.equal(cleared.agents.codex.defaultModel, '');

  // Explicit agent still wins over defaultAgent.
  setConfig(dataDir, { defaultAgent: 'opencode', agent: 'claude', defaultModel: 'claude-other' });
  assert.equal(readConfig(dataDir).config.agents.claude.defaultModel, 'claude-other');
});

test('setConfig requires explicit agent or same-call defaultAgent for agent-level fields', () => {
  const dataDir = makeTempDir();
  setConfig(dataDir, { defaultAgent: 'claude' });

  // Saved defaultAgent must NOT be used implicitly.
  assert.throws(() => setConfig(dataDir, { effort: 'low' }), /agent/i);
  assert.throws(
    () => setConfig(dataDir, { defaultModel: 'm', defaultMode: 'readonly', extraArgs: [] }),
    /agent/i
  );
  // Agent-level fields with neither agent nor same-call defaultAgent are rejected even if default saved.
  assert.throws(() => setConfig(dataDir, { agent: 'claude' }), /No agent settings/);

  // Same-call defaultAgent targets that agent.
  const ok = setConfig(dataDir, { defaultAgent: 'codex', defaultModel: 'gpt-5' });
  assert.equal(ok.config.defaultAgent, 'codex');
  assert.equal(ok.config.agents.codex.defaultModel, 'gpt-5');
  assert.equal(ok.config.agents.claude, undefined);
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
  assert.throws(() => setConfig(dataDir, { timeoutSeconds: -5 }), /timeoutSeconds/);
  assert.throws(() => setConfig(dataDir, { timeoutSeconds: Number.NaN }), /timeoutSeconds/);
  assert.throws(() => setConfig(dataDir, { timeoutSeconds: Infinity }), /timeoutSeconds/);
  assert.throws(() => setConfig(dataDir, { timeoutSeconds: '30' }), /timeoutSeconds/);
  assert.throws(() => setConfig(dataDir, { agent: 'claude', extraArgs: 'not-array' }), /extraArgs/);
  assert.throws(() => setConfig(dataDir, { enabled: false }), /No configuration fields/);
  assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), false);

  // 0 / null mean unlimited; large positive values are allowed (no artificial cap).
  assert.equal(setConfig(dataDir, { timeoutSeconds: 0 }).config.timeoutSeconds, 0);
  assert.equal(setConfig(dataDir, { timeoutSeconds: null }).config.timeoutSeconds, 0);
  assert.equal(setConfig(dataDir, { timeoutSeconds: 90000 }).config.timeoutSeconds, 90000);
  assert.equal(setConfig(dataDir, { timeoutSeconds: 30 }).config.timeoutSeconds, 30);
  assert.equal(setConfig(dataDir, { timeoutSeconds: 0 }).config.timeoutSeconds, 0);
  assert.equal(readConfig(dataDir).config.timeoutSeconds, 0);
});

test('normalizeConfig keeps default unlimited timeout and handles explicit 0/null/positive values', () => {
  assert.equal(normalizeConfig({}).timeoutSeconds, 0);
  assert.equal(normalizeConfig({ timeoutSeconds: 0 }).timeoutSeconds, 0);
  assert.equal(normalizeConfig({ timeoutSeconds: null }).timeoutSeconds, 0);
  assert.equal(normalizeConfig({ timeoutSeconds: 30 }).timeoutSeconds, 30);
  assert.equal(normalizeConfig({ timeoutSeconds: 90000 }).timeoutSeconds, 90000);
  assert.equal(normalizeConfig({ timeoutSeconds: -1 }).timeoutSeconds, 0);
  assert.equal(normalizeConfig({ timeoutSeconds: '30' }).timeoutSeconds, 0);
  assert.equal(normalizeConfig({ timeoutSeconds: Infinity }).timeoutSeconds, 0);
});

test('registerCustomAgent validates, defaults name to id, derives resume capability and supports updates', () => {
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
    () => registerCustomAgent(dataDir, { id: 'mine', command: '' }),
    /command/
  );
  assert.throws(
    () => registerCustomAgent(dataDir, { id: 'mine', command: 'x', outputFormat: 'xml' }),
    /Invalid outputFormat/
  );
  assert.throws(
    () => registerCustomAgent(dataDir, { id: 'mine', command: 'x', inputMode: 'pipe' }),
    /Invalid inputMode/
  );

  const res = registerCustomAgent(dataDir, {
    id: 'my-cli',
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
  assert.equal(res.agent.name, 'my-cli');
  assert.equal(res.agent.supportsSessionResume, true);
  assert.equal(res.config.defaultAgent, 'my-cli');
  assert.equal(res.agent.env.MY_TOKEN, 'abc');
  assert.equal(res.agent.argsTemplate, '--json --model {{model}}');

  // Update keeps omitted fields; blank name falls back to id.
  const upd = registerCustomAgent(dataDir, { id: 'my-cli', name: 'Renamed', command: 'my-cli' });
  assert.equal(upd.agent.name, 'Renamed');
  assert.equal(upd.agent.defaultModel, 'm1');
  assert.deepEqual(upd.agent.resumeArgsTemplate, ['--resume', '{{sessionId}}']);
  assert.equal(upd.agent.supportsSessionResume, true);
  assert.equal(upd.config.defaultAgent, 'my-cli');

  const blankName = registerCustomAgent(dataDir, { id: 'renameless', name: '  ', command: 'simple-cli' });
  assert.equal(blankName.agent.name, 'renameless');
  assert.equal(blankName.agent.supportsSessionResume, false);
  assert.equal(blankName.agent.outputFormat, 'text');
  assert.equal(blankName.agent.argsTemplate, '');

  const cfg = setConfig(dataDir, { defaultAgent: 'renameless' });
  assert.equal(cfg.config.defaultAgent, 'renameless');
});

test('removeCustomAgent removes and clears defaultAgent pointing to it', () => {
  const dataDir = makeTempDir();
  registerCustomAgent(dataDir, {
    id: 'tempcli',
    command: 'temp-cli',
    setAsDefault: true,
  });
  let cfg = readConfig(dataDir).config;
  assert.equal(cfg.defaultAgent, 'tempcli');
  const removed = removeCustomAgent(dataDir, { id: 'tempcli' });
  assert.equal(removed.removed, 'tempcli');
  assert.equal(removed.config.defaultAgent, '');
  cfg = readConfig(dataDir).config;
  assert.equal(cfg.customAgents.tempcli, undefined);
  assert.equal(cfg.defaultAgent, '');
  assert.throws(() => removeCustomAgent(dataDir, { id: 'tempcli' }), /not found/);
});
