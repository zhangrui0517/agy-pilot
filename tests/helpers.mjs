import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const SERVER_ENTRY = path.join(ROOT_DIR, 'server', 'index.mjs');
export const MOCK_CLI = path.join(__dirname, 'helpers', 'mock-cli.mjs');

export function makeTempDir(prefix = 'agy-pilot-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractSummary(text) {
  const marker = '--- STRUCTURED JSON ---';
  const idx = text.lastIndexOf(marker);
  if (idx < 0) throw new Error(`No structured JSON block in output:\n${String(text).slice(0, 800)}`);
  return JSON.parse(text.slice(idx + marker.length).trim());
}

export function startMcpServer({ dataDir, env = {} } = {}) {
  const args = [SERVER_ENTRY];
  if (dataDir) args.push('--data-dir', dataDir);
  const explicitEnv = env && typeof env === 'object' ? env : {};
  const childEnv = { ...process.env };
  if (!Object.prototype.hasOwnProperty.call(explicitEnv, 'AGY_PILOT_WORKER')) {
    delete childEnv.AGY_PILOT_WORKER;
  }
  Object.assign(childEnv, explicitEnv);
  if (childEnv.AGY_PILOT_WORKER === undefined) delete childEnv.AGY_PILOT_WORKER;
  const child = spawn(process.execPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
    windowsHide: true,
  });

  const pending = new Map();
  const messages = []; // responses without a matching pending request id
  const rawStdoutLines = [];
  const stderrChunks = [];
  const parseErrors = [];

  child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    rawStdoutLines.push(line);
    if (!line.trim()) {
      parseErrors.push(line);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      parseErrors.push(line);
      return;
    }
    const hasId = msg && Object.prototype.hasOwnProperty.call(msg, 'id');
    if (hasId && msg.id !== null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    } else {
      messages.push(msg);
    }
  });

  let nextId = 1;
  const api = {
    child,
    messages,
    rawStdoutLines,
    parseErrors,
    get stderr() {
      return Buffer.concat(stderrChunks).toString('utf8');
    },
    request(method, params, { timeoutMs = 30000 } = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for response to ${method} (id ${id})`));
        }, timeoutMs);
        pending.set(id, { resolve, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params) {
      const payload = { jsonrpc: '2.0', method };
      if (params !== undefined) payload.params = params;
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    sendRaw(line) {
      child.stdin.write(`${line}\n`);
    },
    async callTool(name, args, opts) {
      const res = await api.request('tools/call', { name, arguments: args }, opts);
      const text = res.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(res.error);
      return { res, text, isError: Boolean(res.result?.isError) };
    },
    async close() {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (child.exitCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {
              // ignore
            }
            resolve();
          }, 5000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      await sleep(10);
      return {
        code: child.exitCode,
        stderr: api.stderr,
        rawStdoutLines,
        parseErrors,
        messages,
      };
    },
  };
  return api;
}
