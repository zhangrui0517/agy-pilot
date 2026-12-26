import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTempDir, ROOT_DIR } from './helpers.mjs';
import {
  renderStatusLine,
  resolveStatusLineDataDir,
  toFileUrl,
  wrapOsc8,
  DEFAULT_RECENT_WINDOW_MS,
} from '../hooks/statusline.mjs';

const STATUSLINE_ENTRY = path.join(ROOT_DIR, 'hooks', 'statusline.mjs');
const NOW = '2026-12-24T01:00:30.000Z';
const NOW_MS = Date.parse(NOW);

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\x1b\[[0-9;]*m/g, '');
}

function stripAll(text) {
  return (
    String(text)
      // OSC 8 opens (with URL) and closes (empty URL).
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\]8;;[^\x07\x1b]*(?:\x1b\\|\x07)/g, '')
      // SGR color codes.
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*m/g, '')
  );
}

/** Assert every OSC 8 open with a URL is closed and no nesting/cut occurs. */
function assertOsc8Balanced(text) {
  const raw = String(text);
  // No partial/corrupted escape remnants may survive.
  assert.equal(stripAll(raw).includes('\x1b'), false, `stray ESC in: ${JSON.stringify(raw)}`);
  assert.equal(raw.includes('\x1b]8;'), raw.includes('\x1b]8;;'), 'malformed OSC 8 introducer');
  const tokens = [...raw.matchAll(/\x1b\]8;;([^\x1b\x07]*)(?:\x1b\\|\x07)/g)].map((m) => m[1]);
  let open = false;
  for (const url of tokens) {
    if (url) {
      assert.equal(open, false, 'nested OSC 8 open');
      open = true;
    } else {
      assert.equal(open, true, 'stray OSC 8 close');
      open = false;
    }
  }
  assert.equal(open, false, 'unclosed OSC 8 link');
  return tokens.filter(Boolean);
}

function makeTask(taskId, overrides = {}) {
  return {
    taskId,
    status: 'running',
    agent: 'claude',
    agentName: 'Claude Code',
    model: 'claude-sonnet-4-5',
    mode: 'edit',
    workDir: '/tmp/project',
    resumed: false,
    briefTitle: `任务 ${taskId}`,
    createdAt: '2026-12-24T01:00:10.000Z',
    startedAt: '2026-12-24T01:00:10.000Z',
    updatedAt: '2026-12-24T01:00:10.000Z',
    finishedAt: '',
    summary: null,
    ...overrides,
  };
}

function setupDataDir(tasks) {
  const dir = makeTempDir('agy-pilot-statusline-data-');
  fs.writeFileSync(
    path.join(dir, 'tasks.json'),
    `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`,
    'utf8'
  );
  return dir;
}

function render(payload, options) {
  return renderStatusLine(payload, { env: {}, now: NOW, ...options });
}

function runCli(input, env = {}) {
  return spawnSync(process.execPath, [STATUSLINE_ENTRY], {
    input,
    encoding: 'utf8',
    cwd: ROOT_DIR,
    env: { ...process.env, ...env },
    windowsHide: true,
    timeout: 10000,
  });
}

test('renders a single running task as one compact line with live stats', () => {
  const dataDir = setupDataDir([
    makeTask('task-1', {
      briefTitle: '实现登录接口',
      pid: 4242,
      stdoutBytes: 120,
      lastOutputSnippet: '正在运行测试\n第二行输出',
    }),
  ]);
  const out = render(
    { cwd: '/tmp/project', terminal_width: 120 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  assert.equal(out.includes('\n'), false);
  assert.match(out, /^⚡ AGY Pilot · ● claude\(edit\) · 实现登录接口 · 20\.0s · 输出 120B · "正在运行测试 第二行输出"$/);
  assert.equal(out.includes('\x1b['), false);
});

test('renders multiple running tasks with title and caps at 4 rows plus +N', () => {
  const tasks = [];
  for (let i = 1; i <= 6; i += 1) {
    const ts = `2026-12-24T01:00:${String(10 + i).padStart(2, '0')}.000Z`;
    tasks.push(
      makeTask(`task-${i}`, {
        briefTitle: `并行任务 ${i}`,
        startedAt: ts,
        createdAt: ts,
        updatedAt: ts,
      })
    );
  }
  const dataDir = setupDataDir(tasks);
  const out = render(
    { cwd: '/tmp/project', terminal_width: 140 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  const lines = out.split('\n');
  assert.equal(lines[0], '⚡ AGY Pilot · 运行中 6 个');
  assert.equal(lines.length, 6); // title + 4 rows + "+2 个"
  assert.match(lines[1], /^  ● claude\(edit\) · 并行任务 1 · /);
  assert.match(lines[4], /并行任务 4/);
  assert.equal(lines[5], '  +2 个');
  assert.equal(out.includes('并行任务 5'), false);
});

test('filters out zombie running tasks via pid/serverPid liveness checks', () => {
  const dataDir = setupDataDir([
    makeTask('task-dead', { briefTitle: '僵尸任务', pid: 1111 }),
    makeTask('task-dead-server', {
      briefTitle: '死服务端任务',
      pid: 2222,
      serverPid: 3333,
    }),
    makeTask('task-alive', { briefTitle: '存活任务', pid: 2222, serverPid: 4444 }),
  ]);
  const out = render(
    { cwd: '/tmp/project', terminal_width: 120 },
    { dataDir, isAlive: (pid) => pid === 2222 || pid === 4444, noColor: true }
  );
  assert.match(out, /存活任务/);
  assert.equal(out.includes('僵尸任务'), false);
  assert.equal(out.includes('死服务端任务'), false);

  // All running candidates dead -> idle -> empty string.
  const deadDir = setupDataDir([
    makeTask('task-dead-only', { briefTitle: '全死任务', pid: 9999 }),
  ]);
  assert.equal(
    render(
      { cwd: '/tmp/project' },
      { dataDir: deadDir, isAlive: () => false, noColor: true }
    ),
    ''
  );
});

test('shows recent terminal task within window and stays silent after expiry', () => {
  const completed = makeTask('task-done', {
    status: 'completed',
    briefTitle: '完成登录接口',
    finishedAt: '2026-12-24T01:00:00.000Z',
    updatedAt: '2026-12-24T01:00:00.000Z',
    summary: { durationMs: 10000, turns: 2 },
  });
  const dataDir = setupDataDir([completed]);
  const fresh = render(
    { cwd: '/tmp/project', terminal_width: 120 },
    { dataDir, noColor: true }
  );
  assert.equal(
    fresh,
    '✓ AGY Pilot · claude(edit) · 完成登录接口 · 完成 10.0s · 2轮'
  );

  // Default window is 3 minutes: 120s old still shows, 181s old disappears.
  assert.equal(DEFAULT_RECENT_WINDOW_MS, 180000);
  const expired = render(
    { cwd: '/tmp/project' },
    { dataDir, noColor: true, now: NOW_MS + 181000 }
  );
  assert.equal(expired, '');

  const failedDir = setupDataDir([
    makeTask('task-fail', {
      status: 'failed',
      briefTitle: '失败任务',
      finishedAt: '2026-12-24T01:00:10.000Z',
      summary: { durationMs: 450, turns: 1, exitCode: 1 },
    }),
  ]);
  assert.match(
    render({ cwd: '/tmp/project' }, { dataDir: failedDir, noColor: true }),
    /^✗ AGY Pilot · claude\(edit\) · 失败任务 · 失败 450ms · 1轮$/
  );

  const cancelledDir = setupDataDir([
    makeTask('task-cancel', {
      status: 'cancelled',
      briefTitle: '取消任务',
      finishedAt: '2026-12-24T01:00:10.000Z',
      summary: { durationMs: 1000, turns: 0 },
    }),
  ]);
  assert.match(
    render({ cwd: '/tmp/project' }, { dataDir: cancelledDir, noColor: true }),
    /^⊘ AGY Pilot · claude\(edit\) · 取消任务 · 已取消 1\.0s · 0轮$/
  );
});

test('workspace filter matches bidirectionally and is skipped without cwd', () => {
  const dataDir = setupDataDir([
    makeTask('task-sub', {
      briefTitle: '子目录任务',
      workDir: '/tmp/project/sub/dir',
    }),
    makeTask('task-parent', {
      briefTitle: '父目录任务',
      workDir: '/tmp/project',
    }),
    makeTask('task-other', {
      briefTitle: '其它任务',
      workDir: '/tmp/project2',
    }),
    makeTask('task-unrelated', {
      briefTitle: '无关任务',
      workDir: '/opt/elsewhere',
    }),
  ]);
  const filtered = render(
    { cwd: '/tmp/project/sub', terminal_width: 120 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  assert.match(filtered, /运行中 2 个/);
  assert.match(filtered, /子目录任务/);
  assert.match(filtered, /父目录任务/);
  assert.equal(filtered.includes('其它任务'), false);
  assert.equal(filtered.includes('无关任务'), false);

  // No cwd in payload -> render all tasks.
  const all = render({}, { dataDir, isAlive: () => true, noColor: true });
  assert.match(all, /运行中 4 个/);

  // Windows-style case-insensitive containment.
  const winDir = setupDataDir([
    makeTask('task-win-parent', {
      briefTitle: 'Win 父任务',
      workDir: 'c:/Repo/Project',
    }),
    makeTask('task-win-sub', {
      briefTitle: 'Win 子任务',
      workDir: 'C:\\Repo\\Project\\Sub\\x',
    }),
  ]);
  const winOut = render(
    { cwd: 'C:\\Repo\\Project\\Sub' },
    { dataDir: winDir, isAlive: () => true, noColor: true }
  );
  assert.match(winOut, /Win 父任务/);
  assert.match(winOut, /Win 子任务/);
});

test('truncates every rendered line to terminal_width and respects NO_COLOR', () => {
  const dataDir = setupDataDir([
    makeTask('task-long', {
      briefTitle: '超长任务标题用于验证终端截断行为不会折行'.repeat(3),
      stdoutBytes: 2048,
      lastOutputSnippet: '这是一段很长的实时输出内容'.repeat(4),
    }),
  ]);

  const width = 40;
  const out = render(
    { cwd: '/tmp/project', terminal_width: width },
    { dataDir, isAlive: () => true, noColor: true }
  );
  for (const line of out.split('\n')) {
    assert.ok([...line].length <= width, `line exceeds width ${width}: ${line}`);
  }
  assert.ok(out.endsWith('…'), 'truncated line should end with ellipsis');

  // Colored default includes ANSI escapes; NO_COLOR strips them all.
  const colored = render(
    { cwd: '/tmp/project', terminal_width: width },
    { dataDir, isAlive: () => true }
  );
  assert.ok(colored.includes('\x1b['));
  for (const line of colored.split('\n')) {
    assert.ok([...stripAnsi(line)].length <= width);
  }
  const viaEnv = render(
    { cwd: '/tmp/project', terminal_width: 120 },
    { dataDir, isAlive: () => true, env: { NO_COLOR: '1' } }
  );
  assert.equal(viaEnv.includes('\x1b['), false);
  const viaOption = render(
    { cwd: '/tmp/project', terminal_width: 120 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  assert.equal(viaOption.includes('\x1b['), false);
});

test('data dir discovery checks explicit dataDir, env vars and home fallbacks in order', () => {
  const dirA = setupDataDir([makeTask('a')]);
  const dirB = setupDataDir([makeTask('b')]);
  const dirC = setupDataDir([makeTask('c')]);
  const emptyDir = makeTempDir('agy-pilot-statusline-empty-');
  const homeDir = makeTempDir('agy-pilot-statusline-home-');

  assert.equal(
    resolveStatusLineDataDir({
      dataDir: dirA,
      env: { PLUGIN_DATA: dirB, AGY_PILOT_DATA_DIR: dirC },
      homeDir,
    }),
    dirA
  );
  assert.equal(
    resolveStatusLineDataDir({
      dataDir: emptyDir,
      env: { PLUGIN_DATA: dirB, AGY_PILOT_DATA_DIR: dirC },
      homeDir,
    }),
    dirB
  );
  assert.equal(
    resolveStatusLineDataDir({
      dataDir: emptyDir,
      env: { PLUGIN_DATA: emptyDir, AGY_PILOT_DATA_DIR: dirC },
      homeDir,
    }),
    dirC
  );

  // Home fallbacks: antigravity-cli plugin_data first, then config data dir.
  assert.equal(
    resolveStatusLineDataDir({ env: {}, homeDir }),
    ''
  );
  const pluginDataHome = path.join(homeDir, '.gemini', 'antigravity-cli', 'plugin_data', 'agy-pilot');
  fs.mkdirSync(pluginDataHome, { recursive: true });
  fs.writeFileSync(path.join(pluginDataHome, 'tasks.json'), '{"tasks":[]}', 'utf8');
  assert.equal(resolveStatusLineDataDir({ env: {}, homeDir }), pluginDataHome);

  const home2 = makeTempDir('agy-pilot-statusline-home2-');
  const configDataHome = path.join(home2, '.gemini', 'config', 'agy-pilot-data');
  fs.mkdirSync(configDataHome, { recursive: true });
  fs.writeFileSync(path.join(configDataHome, 'tasks.json'), '{"tasks":[]}', 'utf8');
  assert.equal(resolveStatusLineDataDir({ env: {}, homeDir: home2 }), configDataHome);
});

test('CLI prints rendered status for valid stdin and tolerates invalid JSON with exit 0', () => {
  const dataDir = setupDataDir([
    makeTask('task-cli', { briefTitle: 'CLI 状态栏任务', stdoutBytes: 64 }),
  ]);
  const env = {
    PLUGIN_DATA: dataDir,
    AGY_PILOT_DATA_DIR: '',
    NO_COLOR: '',
  };

  const ok = runCli(
    JSON.stringify({ cwd: '/tmp/project', terminal_width: 120 }),
    env
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, '');
  const text = stripAnsi(ok.stdout.trim());
  assert.match(text, /AGY Pilot/);
  assert.match(text, /CLI 状态栏任务/);
  assert.match(text, /claude\(edit\)/);
  assert.ok(ok.stdout.endsWith('\n'));

  const bad = runCli('{not json', env);
  assert.equal(bad.status, 0, bad.stderr);
  assert.equal(bad.stderr, '');
  assert.equal(bad.stdout, '');

  // Empty stdin payload renders (no cwd filter) rather than crashing.
  const emptyInput = runCli('', env);
  assert.equal(emptyInput.status, 0, emptyInput.stderr);
  assert.equal(emptyInput.stderr, '');
  assert.match(stripAnsi(emptyInput.stdout), /CLI 状态栏任务/);
});

test('wraps the running task body in a complete OSC 8 hyperlink to liveLogFile', () => {
  const livePath = '/tmp/agy-pilot/live/task-1.log';
  const dataDir = setupDataDir([
    makeTask('task-1', { briefTitle: '实现登录接口', liveLogFile: livePath }),
  ]);
  const out = render(
    { cwd: '/tmp/project', terminal_width: 160 },
    { dataDir, isAlive: () => true, noColor: true, hyperlinks: true }
  );
  assert.equal(out.includes('\n'), false);
  assert.ok(out.includes('\x1b]8;;file:///tmp/agy-pilot/live/task-1.log\x1b\\'));
  assert.ok(out.includes('\x1b]8;;\x1b\\'));
  assert.equal(
    stripAll(out),
    '⚡ AGY Pilot · ● claude(edit) · 实现登录接口 · 20.0s'
  );
  const urls = assertOsc8Balanced(out);
  assert.ok(urls.length >= 1);
  assert.ok(urls.every((u) => u === 'file:///tmp/agy-pilot/live/task-1.log'));

  // Multiple running tasks: each row links to its own live log; header has no link.
  const multiDir = setupDataDir([
    makeTask('task-a', {
      briefTitle: '任务 A',
      startedAt: '2026-12-24T01:00:10.000Z',
      liveLogFile: '/tmp/live/task-a.log',
    }),
    makeTask('task-b', {
      briefTitle: '任务 B',
      startedAt: '2026-12-24T01:00:11.000Z',
      liveLogFile: '/tmp/live/task-b.log',
    }),
  ]);
  const multi = render(
    { cwd: '/tmp/project', terminal_width: 160 },
    { dataDir: multiDir, isAlive: () => true, noColor: true, hyperlinks: true }
  );
  const lines = multi.split('\n');
  assert.equal(lines[0].includes('\x1b]8;;'), false);
  assert.ok(lines[1].includes('\x1b]8;;file:///tmp/live/task-a.log\x1b\\'));
  assert.equal(lines[1].includes('task-b.log'), false);
  assert.ok(lines[2].includes('\x1b]8;;file:///tmp/live/task-b.log\x1b\\'));
  for (const line of lines) assertOsc8Balanced(line);
});

test('narrow terminal_width truncation keeps OSC 8 sequences paired and intact', () => {
  const dataDir = setupDataDir([
    makeTask('task-long', {
      briefTitle: '超长任务标题用于验证终端截断行为不会折行'.repeat(3),
      stdoutBytes: 2048,
      lastOutputSnippet: '这是一段很长的实时输出内容'.repeat(4),
      liveLogFile: '/tmp/agy-pilot/live/task-long.log',
    }),
  ]);
  const width = 40;
  const linked = render(
    { cwd: '/tmp/project', terminal_width: width },
    { dataDir, isAlive: () => true, noColor: true, hyperlinks: true }
  );
  const plain = render(
    { cwd: '/tmp/project', terminal_width: width },
    { dataDir, isAlive: () => true, noColor: true, hyperlinks: false }
  );
  const cols = linked.split('\n');
  assert.equal(cols.length, 1);
  // Truncation happens on plain text before wrapping: visible text is identical.
  assert.equal(stripAll(linked), plain);
  assert.equal(plain.includes('\x1b]8;;'), false);
  assert.equal(stripAll(linked).length <= width, true);
  assert.ok(stripAll(linked).endsWith('…'));
  // The link always closes after the truncated text, never mid-sequence.
  assert.ok(linked.endsWith('\x1b]8;;\x1b\\'));
  const urls = assertOsc8Balanced(linked);
  assert.ok(urls.length >= 1);
  assert.ok(urls.every((u) => u === 'file:///tmp/agy-pilot/live/task-long.log'));
  // Colored + hyperlink output is also balanced (no cut escape sequences).
  const colored = render(
    { cwd: '/tmp/project', terminal_width: width },
    { dataDir, isAlive: () => true, hyperlinks: true }
  );
  assertOsc8Balanced(colored);
  for (const line of colored.split('\n')) {
    assert.ok(stripAll(line).length <= width);
  }
});

test('OSC 8 hyperlinks are opt-in via option or AGY_PILOT_HYPERLINKS=1 and NO_COLOR stays independent', () => {
  const dataDir = setupDataDir([
    makeTask('task-toggle', {
      briefTitle: '开关任务',
      liveLogFile: '/tmp/live/task-toggle.log',
    }),
  ]);
  const base = { cwd: '/tmp/project', terminal_width: 140 };
  const opts = { dataDir, isAlive: () => true };

  // Default off: zero OSC 8 escapes, zero stray ESC control sequences.
  const defaultOut = render(base, { ...opts, noColor: true });
  assert.equal(defaultOut.includes('\x1b]8;;'), false);
  assert.equal(defaultOut.includes('\x1b'), false);
  assert.match(defaultOut, /开关任务/);
  assert.equal(
    render(base, { ...opts, noColor: true, hyperlinks: false }).includes('\x1b]8;;'),
    false
  );

  // Explicit opt-in via option.
  const optIn = render(base, { ...opts, noColor: true, hyperlinks: true });
  assert.ok(optIn.includes('\x1b]8;;file:///tmp/live/task-toggle.log\x1b\\'));
  assert.equal(stripAll(optIn), defaultOut);
  assert.deepEqual(assertOsc8Balanced(optIn), ['file:///tmp/live/task-toggle.log']);

  // Explicit opt-in via env.
  const envOn = render(base, {
    ...opts,
    noColor: true,
    env: { AGY_PILOT_HYPERLINKS: '1' },
  });
  assert.ok(envOn.includes('\x1b]8;;file:///tmp/live/task-toggle.log\x1b\\'));
  assert.deepEqual(assertOsc8Balanced(envOn), ['file:///tmp/live/task-toggle.log']);

  // Non-'1' env values keep hyperlinks off.
  for (const value of ['', '0', 'true']) {
    const envOff = render(base, {
      ...opts,
      noColor: true,
      env: { AGY_PILOT_HYPERLINKS: value },
    });
    assert.equal(envOff.includes('\x1b]8;;'), false, `value ${JSON.stringify(value)}`);
  }

  // NO_COLOR strips only SGR colors; opt-in hyperlinks remain enabled.
  const noColorEnv = render(base, { ...opts, env: { NO_COLOR: '1', AGY_PILOT_HYPERLINKS: '1' } });
  assert.ok(noColorEnv.includes('\x1b]8;;file:///tmp/live/task-toggle.log\x1b\\'));
  assert.equal(noColorEnv.includes('\x1b['), false);
});

test('toFileUrl encodes Windows drive and POSIX paths with spaces and CJK', () => {
  const winPath = 'C:\\Users\\demo\\日志 目录\\live\\task 1.log';
  const winUrl = toFileUrl(winPath);
  assert.equal(winUrl.includes(' '), false);
  assert.ok(winUrl.toLowerCase().startsWith('file:///c:/users/demo/'));
  assert.ok(
    winUrl.includes('/%E6%97%A5%E5%BF%97%20%E7%9B%AE%E5%BD%95/live/task%201.log'),
    winUrl
  );

  const posixUrl = toFileUrl('/tmp/日志 目录/run log.log');
  assert.equal(posixUrl.includes(' '), false);
  assert.ok(posixUrl.startsWith('file:///tmp/'));
  assert.ok(posixUrl.endsWith('/%E6%97%A5%E5%BF%97%20%E7%9B%AE%E5%BD%95/run%20log.log'));

  assert.equal(toFileUrl(''), '');
  assert.equal(toFileUrl('   '), '');
  assert.equal(
    wrapOsc8('文本', 'file:///tmp/a.log'),
    '\x1b]8;;file:///tmp/a.log\x1b\\文本\x1b]8;;\x1b\\'
  );
  assert.equal(wrapOsc8('文本', ''), '文本');

  // Renderer emits the encoded Windows URL in its OSC 8 sequence.
  const dataDir = setupDataDir([
    makeTask('task-win', { briefTitle: 'Windows 路径任务', liveLogFile: winPath }),
  ]);
  const out = render(
    { cwd: '/tmp/project', terminal_width: 200 },
    { dataDir, isAlive: () => true, noColor: true, hyperlinks: true }
  );
  assert.ok(out.includes(`\x1b]8;;${winUrl}\x1b\\`));
  assert.deepEqual(assertOsc8Balanced(out), Array(out.split('\x1b]8;;\x1b\\').length - 1).fill(winUrl));
});

test('terminal task hyperlink prefers liveLogFile and gracefully falls back to summary.logFile', () => {
  const summaryFallbackDir = setupDataDir([
    makeTask('task-done', {
      status: 'completed',
      briefTitle: '完成登录接口',
      finishedAt: '2026-12-24T01:00:00.000Z',
      updatedAt: '2026-12-24T01:00:00.000Z',
      summary: { durationMs: 10000, turns: 2, logFile: '/tmp/logs/run-1.json' },
    }),
  ]);
  const fallback = render(
    { cwd: '/tmp/project', terminal_width: 140 },
    { dataDir: summaryFallbackDir, noColor: true, hyperlinks: true }
  );
  assert.ok(fallback.includes('\x1b]8;;file:///tmp/logs/run-1.json\x1b\\'));
  assert.equal(stripAll(fallback), '✓ AGY Pilot · claude(edit) · 完成登录接口 · 完成 10.0s · 2轮');
  const fallbackUrls = assertOsc8Balanced(fallback);
  assert.ok(fallbackUrls.length >= 1);
  assert.ok(fallbackUrls.every((u) => u === 'file:///tmp/logs/run-1.json'));

  // Top-level task.logFile is the last fallback when summary.logFile is absent.
  const taskLogDir = setupDataDir([
    makeTask('task-done-2', {
      status: 'failed',
      briefTitle: '失败任务',
      finishedAt: '2026-12-24T01:00:10.000Z',
      logFile: '/tmp/logs/task-level.log',
      summary: { durationMs: 450, turns: 1, exitCode: 1 },
    }),
  ]);
  const taskLogOut = render(
    { cwd: '/tmp/project', terminal_width: 140 },
    { dataDir: taskLogDir, noColor: true, hyperlinks: true }
  );
  assert.ok(taskLogOut.includes('\x1b]8;;file:///tmp/logs/task-level.log\x1b\\'));

  // liveLogFile takes precedence when both live and JSON logs exist.
  const preferDir = setupDataDir([
    makeTask('task-done-3', {
      status: 'completed',
      briefTitle: '优先实时日志',
      finishedAt: '2026-12-24T01:00:00.000Z',
      updatedAt: '2026-12-24T01:00:00.000Z',
      liveLogFile: '/tmp/agy-pilot/live/task-done-3.log',
      summary: { durationMs: 10000, turns: 2, logFile: '/tmp/logs/run-3.json' },
    }),
  ]);
  const preferOut = render(
    { cwd: '/tmp/project', terminal_width: 140 },
    { dataDir: preferDir, noColor: true, hyperlinks: true }
  );
  assert.ok(preferOut.includes('\x1b]8;;file:///tmp/agy-pilot/live/task-done-3.log\x1b\\'));
  assert.equal(preferOut.includes('run-3.json'), false);
  const preferUrls = assertOsc8Balanced(preferOut);
  assert.ok(preferUrls.length >= 1);
  assert.ok(preferUrls.every((u) => u === 'file:///tmp/agy-pilot/live/task-done-3.log'));

  // Without any log target, no OSC 8 sequence is emitted.
  const noLogDir = setupDataDir([
    makeTask('task-no-log', {
      status: 'completed',
      finishedAt: '2026-12-24T01:00:00.000Z',
      summary: { durationMs: 1000, turns: 1 },
    }),
  ]);
  const noLog = render(
    { cwd: '/tmp/project', terminal_width: 140 },
    { dataDir: noLogDir, noColor: true }
  );
  assert.equal(noLog.includes('\x1b]8;;'), false);
});

test('CLI keeps OSC 8 off by default and honors AGY_PILOT_HYPERLINKS=1 end to end', () => {
  const dataDir = setupDataDir([
    makeTask('task-cli-live', {
      briefTitle: 'CLI 链接任务',
      liveLogFile: '/tmp/agy-pilot/live/task-cli-live.log',
    }),
  ]);
  const baseEnv = {
    PLUGIN_DATA: dataDir,
    AGY_PILOT_DATA_DIR: '',
    NO_COLOR: '1',
    AGY_PILOT_HYPERLINKS: '',
  };
  const off = runCli(JSON.stringify({ terminal_width: 160 }), baseEnv);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stderr, '');
  assert.equal(off.stdout.includes('\x1b]8;;'), false);
  assert.equal(off.stdout.includes('\x1b'), false);
  assert.match(off.stdout, /CLI 链接任务/);

  const on = runCli(JSON.stringify({ terminal_width: 160 }), {
    ...baseEnv,
    AGY_PILOT_HYPERLINKS: '1',
  });
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.stderr, '');
  assert.ok(on.stdout.includes('\x1b]8;;file:///tmp/agy-pilot/live/task-cli-live.log\x1b\\'));
  assertOsc8Balanced(on.stdout.trim());
});

test('prefers currentAction over raw snippet and filters unrecognized_model noise', () => {
  const dataDir = setupDataDir([
    makeTask('task-action', {
      briefTitle: '实时动作任务',
      stdoutBytes: 512,
      currentAction: 'Read server/tools.mjs',
      lastOutputSnippet: '[claude-code:unrecognized_model] warning\nread file done',
    }),
  ]);
  const out = render(
    { cwd: '/tmp/project', terminal_width: 160 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  assert.match(out, /\[Read server\/tools\.mjs\]/);
  assert.equal(out.includes('unrecognized_model'), false);
  assert.equal(out.includes('read file done'), false);
  // Green dot while running healthy.
  assert.ok(out.startsWith('⚡ AGY Pilot · ● '));

  // Without currentAction, the noise lines are dropped and real output remains.
  const noiseDir = setupDataDir([
    makeTask('task-noise', {
      briefTitle: '噪音过滤任务',
      outputMode: 'stream',
      stdoutBytes: 128,
      lastOutputSnippet:
        '[claude-code:unrecognized_model] unknown model\n正在修改 auth.mjs\n[claude-code:unrecognized_model] retry',
    }),
  ]);
  const noiseOut = render(
    { cwd: '/tmp/project', terminal_width: 160 },
    { dataDir: noiseDir, isAlive: () => true, noColor: true }
  );
  assert.equal(noiseOut.includes('unrecognized_model'), false);
  assert.match(noiseOut, /"正在修改 auth\.mjs"/);

  // A snippet consisting solely of noise renders no quoted snippet at all.
  const onlyNoiseDir = setupDataDir([
    makeTask('task-only-noise', {
      briefTitle: '纯噪音任务',
      outputMode: 'stream',
      stdoutBytes: 64,
      lastOutputSnippet: '[claude-code:unrecognized_model] model fallback',
    }),
  ]);
  const onlyNoiseOut = render(
    { cwd: '/tmp/project', terminal_width: 160 },
    { dataDir: onlyNoiseDir, isAlive: () => true, noColor: true }
  );
  assert.equal(onlyNoiseOut.includes('unrecognized_model'), false);
  assert.equal(onlyNoiseOut.includes('"'), false);
});

test('buffered zero-output running task shows 聚合输出中 with a green dot instead of a false alarm', () => {
  const dataDir = setupDataDir([
    makeTask('task-buffered', {
      briefTitle: '聚合任务',
      outputMode: 'buffered',
      stdoutBytes: 0,
      lastOutputSnippet: '[claude-code:unrecognized_model] noise only',
      liveness: {
        alive: true,
        state: 'active',
        childCount: 0,
        activeChildren: [],
        cpuDeltaMs: 120,
        sampledAt: '2026-12-24T01:00:29.000Z',
      },
    }),
  ]);
  const out = render(
    { cwd: '/tmp/project', terminal_width: 160 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  assert.match(out, /● /);
  assert.match(out, /聚合输出中/);
  assert.equal(out.includes('⚠'), false);
  assert.equal(out.includes('疑似卡死'), false);
  assert.equal(out.includes('unrecognized_model'), false);
  // buffered default (missing outputMode) behaves the same for 0 stdout bytes.
  const legacyDir = setupDataDir([
    makeTask('task-buffered-legacy', { briefTitle: '旧记录聚合任务', stdoutBytes: 0 }),
  ]);
  const legacyOut = render(
    { cwd: '/tmp/project', terminal_width: 160 },
    { dataDir: legacyDir, isAlive: () => true, noColor: true }
  );
  assert.match(legacyOut, /聚合输出中/);
  assert.match(legacyOut, /● /);
});

test('shows process-tree liveness child count, first active child and step count', () => {
  const dataDir = setupDataDir([
    makeTask('task-tree', {
      briefTitle: '子进程任务',
      outputMode: 'stream',
      currentAction: 'Bash node --test',
      stepCount: 7,
      liveness: {
        alive: true,
        state: 'active',
        childCount: 2,
        activeChildren: ['python.exe', 'docker.exe'],
        cpuDeltaMs: 40,
        sampledAt: '2026-12-24T01:00:29.000Z',
      },
    }),
  ]);
  const out = render(
    { cwd: '/tmp/project', terminal_width: 200 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  assert.match(out, /\[Bash node --test\]/);
  assert.match(out, /2子进程\(python\)/);
  assert.match(out, /7步/);
  assert.equal(out.includes('docker'), false);

  // No activeChildren -> plain child count; no stepCount -> no step badge.
  const plainDir = setupDataDir([
    makeTask('task-tree-plain', {
      briefTitle: '无活跃子名任务',
      liveness: { alive: true, state: 'idle', childCount: 3, activeChildren: [] },
    }),
  ]);
  const plainOut = render(
    { cwd: '/tmp/project', terminal_width: 200 },
    { dataDir: plainDir, isAlive: () => true, noColor: true }
  );
  assert.match(plainOut, /3子进程(?!\()/);
  assert.equal(plainOut.includes('步'), false);

  // Legacy records without liveness/stepCount render cleanly without badges.
  const legacyDir = setupDataDir([
    makeTask('task-legacy-plain', {
      briefTitle: '旧记录任务',
      outputMode: 'stream',
      stdoutBytes: 32,
      lastOutputSnippet: 'ok',
    }),
  ]);
  const legacyOut = render(
    { cwd: '/tmp/project', terminal_width: 200 },
    { dataDir: legacyDir, isAlive: () => true, noColor: true }
  );
  assert.equal(legacyOut.includes('子进程'), false);
  assert.equal(legacyOut.includes('步'), false);
});

test('stalled tasks show a yellow warning icon and inline stall duration', () => {
  const dataDir = setupDataDir([
    makeTask('task-stalled', {
      briefTitle: '卡死预警任务',
      outputMode: 'stream',
      currentAction: 'Read server/tools.mjs',
      stalled: true,
      stalledSeconds: 190,
      liveness: {
        alive: true,
        state: 'stalled',
        childCount: 0,
        activeChildren: [],
        cpuDeltaMs: 0,
        sampledAt: '2026-12-24T01:00:30.000Z',
      },
    }),
  ]);

  const colored = render(
    { cwd: '/tmp/project', terminal_width: 200 },
    { dataDir, isAlive: () => true }
  );
  // Warning segment uses the bold-yellow ANSI style (1;33).
  assert.ok(colored.includes('\x1b[1;33m⚠'));
  assert.ok(colored.includes('疑似卡死(190s)'));
  assert.equal(colored.includes('\x1b[1;32m●'), false);

  const plain = render(
    { cwd: '/tmp/project', terminal_width: 200 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  assert.match(plain, /^⚡ AGY Pilot · ⚠ claude\(edit\) · 卡死预警任务 · 20\.0s · 疑似卡死\(190s\) · \[Read server\/tools\.mjs\]$/);

  // liveness.state === 'stalled' alone also triggers the warning.
  const livenessOnlyDir = setupDataDir([
    makeTask('task-liveness-stalled', {
      briefTitle: '活性卡死任务',
      stalledSeconds: 42,
      liveness: { alive: true, state: 'stalled', childCount: 0, activeChildren: [] },
    }),
  ]);
  const livenessOnly = render(
    { cwd: '/tmp/project', terminal_width: 160 },
    { dataDir: livenessOnlyDir, isAlive: () => true, noColor: true }
  );
  assert.match(livenessOnly, /⚠ claude\(edit\)/);
  assert.match(livenessOnly, /疑似卡死\(42s\)/);

  // Stalled line is still width-truncated safely and colored output stays valid.
  const narrow = render(
    { cwd: '/tmp/project', terminal_width: 40 },
    { dataDir, isAlive: () => true, noColor: true }
  );
  assert.ok([...narrow].length <= 40, `line exceeds width 40: ${narrow}`);
  assert.ok(narrow.endsWith('…'));
});
