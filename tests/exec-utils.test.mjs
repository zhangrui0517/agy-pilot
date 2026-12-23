import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  findExecutable,
  quoteWindowsArg,
  runProcess,
  runCapture,
  truncateText,
  stripAnsi,
  atomicWriteJson,
  readJsonFile,
  writeLog,
  formatTimestamp,
} from '../server/exec-utils.mjs';
import { makeTempDir } from './helpers.mjs';

test('findExecutable resolves node and rejects missing commands', () => {
  const byPath = findExecutable(process.execPath);
  assert.ok(byPath, 'expected process.execPath to resolve');
  assert.equal(path.resolve(byPath).toLowerCase(), path.resolve(process.execPath).toLowerCase());

  const byName = findExecutable('node');
  assert.ok(byName && fs.existsSync(byName), 'expected node to resolve from PATH');
  assert.equal(findExecutable('definitely-not-a-real-cli-xyz-123'), null);
  assert.equal(findExecutable(''), null);
  assert.equal(findExecutable(null), null);
});

test('findExecutable path lookup finds a file with separators', () => {
  const dir = makeTempDir();
  const file = path.join(dir, process.platform === 'win32' ? 'my-tool.cmd' : 'my-tool');
  fs.writeFileSync(file, 'echo hi', 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  const resolved = findExecutable(file);
  assert.ok(resolved);
  assert.equal(path.resolve(resolved).toLowerCase(), path.resolve(file).toLowerCase());
});

test('findExecutable prefers .exe over .cmd on Windows', { skip: process.platform !== 'win32' }, () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'fakecli.cmd'), '@echo off\r\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'fakecli.exe'), '', 'utf8');
  const resolved = findExecutable('fakecli', { pathEnv: dir });
  assert.ok(resolved);
  assert.ok(resolved.toLowerCase().endsWith('.exe'));
  fs.writeFileSync(path.join(dir, 'onlybat.bat'), '@echo off\r\n', 'utf8');
  const bat = findExecutable('onlybat', { pathEnv: dir });
  assert.ok(bat && bat.toLowerCase().endsWith('.bat'));
});

test(
  'runProcess safely passes multiline UTF-8 stdin and args through .cmd shims',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = makeTempDir();
    const script = path.join(dir, 'echo-args.mjs');
    fs.writeFileSync(
      script,
      "import fs from 'node:fs'; const input = fs.readFileSync(0,'utf8'); process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), input }));",
      'utf8'
    );
    const cmdFile = path.join(dir, 'mock shim.cmd');
    fs.writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
    const run = await runProcess({
      command: cmdFile,
      args: ['--prompt', '第一行：中文提示\n第二行 "带引号" 和 & | < > 符号', '--flag', 'a b'],
      stdin: '第一行：中文\n第二行',
      timeoutSeconds: 20,
    });
    assert.equal(run.spawnError, null);
    assert.equal(run.exitCode, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.deepEqual(out.argv, [
      '--prompt',
      '第一行：中文提示 第二行 "带引号" 和 & | < > 符号',
      '--flag',
      'a b',
    ]);
    assert.equal(out.input, '第一行：中文\n第二行');
  }
);

test('quoteWindowsArg quotes and escapes for CommandLineToArgvW', () => {
  assert.equal(quoteWindowsArg('hello world'), '"hello world"');
  assert.equal(quoteWindowsArg(''), '""');
  assert.equal(quoteWindowsArg('a"b'), '"a\\"b"');
  assert.equal(quoteWindowsArg('C:\\dir\\'), '"C:\\dir\\\\"');
  assert.equal(quoteWindowsArg('C:\\Program Files\\app\\'), '"C:\\Program Files\\app\\\\"');
});

test('runProcess pipes UTF-8 stdin/stdout and captures stderr', async () => {
  const script =
    "process.stdout.write(require('fs').readFileSync(0,'utf8').toUpperCase()); process.stderr.write('err-out');";
  const run = await runProcess({
    command: process.execPath,
    args: ['-e', script],
    stdin: 'héllo 中文\nline2',
    timeoutSeconds: 15,
  });
  assert.equal(run.exitCode, 0);
  assert.equal(run.spawnError, null);
  assert.equal(run.timedOut, false);
  assert.equal(run.stdout, 'HÉLLO 中文\nLINE2');
  assert.equal(run.stderr, 'err-out');
  assert.ok(run.durationMs >= 0);
});

test('runProcess reports missing executables without throwing', async () => {
  const run = await runProcess({ command: 'no-such-cli-xyz-999', args: [], timeoutSeconds: 5 });
  assert.equal(run.notFound, true);
  assert.equal(run.exitCode, -1);
  assert.ok(run.spawnError instanceof Error);
});

test('runProcess returns non-zero exit codes and partial output', async () => {
  const run = await runProcess({
    command: process.execPath,
    args: ['-e', "process.stdout.write('partial'); process.stderr.write('bad'); process.exit(3);"],
    timeoutSeconds: 15,
  });
  assert.equal(run.exitCode, 3);
  assert.equal(run.stdout, 'partial');
  assert.equal(run.stderr, 'bad');
  assert.equal(run.timedOut, false);
});

test('runProcess kills the process tree on timeout', async () => {
  const started = Date.now();
  const run = await runProcess({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 30000);'],
    timeoutSeconds: 0.5,
  });
  const elapsed = Date.now() - started;
  assert.equal(run.timedOut, true);
  assert.notEqual(run.exitCode, 0);
  assert.ok(elapsed < 10000, `timeout took too long: ${elapsed}ms`);
});

test('runCapture returns version output', async () => {
  const res = await runCapture(process.execPath, ['--version'], { timeoutSeconds: 10 });
  assert.equal(res.ok, true);
  assert.match(res.stdout.trim(), /^v\d+/);
});

test('truncateText truncates long text and keeps short text intact', () => {
  const short = truncateText('abc', 10);
  assert.deepEqual(short, { text: 'abc', truncated: false, originalLength: 3 });
  const long = truncateText('abcdefghij', 4);
  assert.equal(long.text, 'abcd');
  assert.equal(long.truncated, true);
  assert.equal(long.originalLength, 10);
  const zero = truncateText('abcdef', 0);
  assert.equal(zero.truncated, false);
});

test('stripAnsi removes colour codes', () => {
  assert.equal(stripAnsi('\u001b[31mred\u001b[0m plain'), 'red plain');
});

test('atomicWriteJson and readJsonFile roundtrip', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'nested', 'config.json');
  atomicWriteJson(file, { a: 1, nested: { b: '中文' } });
  const res = readJsonFile(file);
  assert.equal(res.exists, true);
  assert.equal(res.error, null);
  assert.deepEqual(res.data, { a: 1, nested: { b: '中文' } });
  const leftovers = fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('readJsonFile reports corrupt JSON gracefully', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'bad.json');
  fs.writeFileSync(file, '{not json', 'utf8');
  const res = readJsonFile(file);
  assert.equal(res.exists, true);
  assert.equal(res.data, null);
  assert.ok(res.error && res.error.includes('Invalid JSON'));
  assert.deepEqual(readJsonFile(path.join(dir, 'missing.json')), {
    exists: false,
    data: null,
    error: null,
  });
});

test('writeLog stores JSON payload under <dataDir>/logs', () => {
  const dataDir = makeTempDir();
  const logFile = writeLog(dataDir, 'my-agent', { hello: '世界', ts: new Date().toISOString() });
  assert.ok(logFile.startsWith(path.join(dataDir, 'logs')));
  assert.ok(fs.existsSync(logFile));
  const parsed = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.equal(parsed.hello, '世界');
  assert.match(path.basename(logFile), /^my-agent-\d{8}-\d{6}-[0-9a-f]{8}\.json$/);
  assert.match(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5)), /^20260102-030405$/);
});
