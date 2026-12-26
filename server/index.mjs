#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from './config-store.mjs';
import { createToolExecutor } from './tools.mjs';
import { createMcpServer } from './mcp.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseCliArgs(argv) {
  const out = { dataDir: '', help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      const next = argv[i + 1];
      if (!next) throw new Error('Missing value for --data-dir');
      out.dataDir = next;
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      out.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return out;
}

function readPluginVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.4.0';
  } catch {
    return '0.4.0';
  }
}

let cli;
try {
  cli = parseCliArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`[agy-pilot] ${err.message}\n`);
  process.exit(2);
}

if (cli.help) {
  process.stderr.write(
    'Usage: node server/index.mjs [--data-dir <dir>]\n' +
      '  --data-dir <dir>   Directory for config.json, sessions.json and logs/ (falls back to PLUGIN_DATA, then ~/.gemini/config/agy-pilot-data)\n'
  );
  process.exit(0);
}

const dataDir = resolveDataDir(cli.dataDir);
const version = readPluginVersion();
const executor = createToolExecutor({ dataDir, version });

let shutdownPromise = null;
function shutdownAll() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    try {
      executor.shutdown();
    } catch {
      // ignore
    }
  })();
  return shutdownPromise;
}

const server = createMcpServer({
  name: 'agy-pilot',
  version,
  definitions: executor.definitions,
  callTool: executor.callTool,
  onClose: () => {
    shutdownAll();
  },
  logger: (message) => process.stderr.write(`${message}\n`),
});

process.on('SIGINT', () => {
  shutdownAll().then(() => process.exit(0));
});
process.on('SIGTERM', () => {
  shutdownAll().then(() => process.exit(0));
});

process.on('uncaughtException', (err) => {
  process.stderr.write(`[agy-pilot] uncaught exception: ${err?.stack || err}\n`);
});
process.on('unhandledRejection', (err) => {
  process.stderr.write(`[agy-pilot] unhandled rejection: ${err?.stack || err}\n`);
});
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
});

server
  .start()
  .then(async () => {
    await shutdownAll();
    process.exit(0);
  })
  .catch(async (err) => {
    process.stderr.write(`[agy-pilot] fatal: ${err?.stack || err}\n`);
    await shutdownAll();
    process.exit(1);
  });
