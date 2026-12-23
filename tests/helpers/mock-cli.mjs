#!/usr/bin/env node
// Deterministic mock CLI agent used by tests to exercise custom agents end-to-end.
import fs from 'node:fs';
import crypto from 'node:crypto';

function parseArgs(argv) {
  const opts = {
    model: '',
    sessionId: '',
    prompt: null,
    promptFile: '',
    format: 'text',
    error: false,
    sleepMs: 0,
    prefix: '',
    envKey: '',
    argv,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--model') opts.model = argv[++i] ?? '';
    else if (a === '--session' || a === '--resume') opts.sessionId = argv[++i] ?? '';
    else if (a === '--prompt') opts.prompt = argv[++i] ?? '';
    else if (a === '--prompt-file') opts.promptFile = argv[++i] ?? '';
    else if (a === '--format') opts.format = argv[++i] ?? 'text';
    else if (a === '--error') opts.error = true;
    else if (a === '--sleep') opts.sleepMs = Number(argv[++i] ?? 0);
    else if (a === '--prefix') opts.prefix = argv[++i] ?? '';
    else if (a === '--env-key') opts.envKey = argv[++i] ?? '';
  }
  return opts;
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, opts.sleepMs));

  let prompt = '';
  let promptSource = 'stdin';
  if (opts.promptFile) {
    prompt = fs.readFileSync(opts.promptFile, 'utf8');
    promptSource = 'file';
  } else if (opts.prompt !== null) {
    prompt = opts.prompt;
    promptSource = 'arg';
  } else {
    prompt = readStdin();
  }

  const sessionId = opts.sessionId || `mock-${crypto.randomBytes(4).toString('hex')}`;
  const model = opts.model || '(none)';
  const envValue = opts.envKey ? process.env[opts.envKey] ?? '' : '';
  const meta = JSON.stringify({
    model: opts.model,
    source: promptSource,
    env: envValue,
    session: sessionId,
  });
  const reply = `${opts.prefix}${prompt}`;

  if (opts.error) {
    if (opts.format === 'json') {
      process.stdout.write(
        `${JSON.stringify({ error: { message: 'mock failure' }, session_id: sessionId })}\n`
      );
    }
    process.stderr.write('mock failure stderr\n');
    process.exit(1);
  }

  if (opts.format === 'json') {
    const payload = {
      result: `${reply}||meta=${meta}`,
      meta: { sessionId },
      model,
      promptSource,
      envValue,
      argv: opts.argv,
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else if (opts.format === 'jsonl') {
    process.stdout.write(`${JSON.stringify({ type: 'session', sessionID: sessionId })}\n`);
    process.stdout.write(`${JSON.stringify({ type: 'delta', delta: 'DLT:' })}\n`);
    process.stdout.write(`${JSON.stringify({ type: 'delta', delta: reply })}\n`);
    process.stdout.write(
      `${JSON.stringify({
        type: 'result',
        result: `FINAL:${reply}||meta=${meta}`,
        session_id: sessionId,
        model,
        promptSource,
        envValue,
      })}\n`
    );
  } else if (opts.format === 'jsonl-plain') {
    process.stdout.write(`${JSON.stringify({ type: 'text', text: `line1:${promptSource}` })}\n`);
    process.stdout.write(`${JSON.stringify({ type: 'text', text: `line2:${model}` })}\n`);
  } else {
    process.stdout.write(`TEXT[${promptSource}|${model}|${sessionId}]${reply}`);
  }
}

main();
