import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  recordSession,
  findSession,
  loadSessions,
  listSessions,
  sessionsFilePath,
  MAX_SESSIONS,
} from '../server/session-store.mjs';
import { makeTempDir } from './helpers.mjs';

test('recordSession creates a new record with ISO timestamps', () => {
  const dataDir = makeTempDir();
  const rec = recordSession(dataDir, {
    sessionId: 's-1',
    nativeSession: true,
    agent: 'claude',
    model: 'm',
    workDir: '/tmp/p',
    mode: 'edit',
    turns: 1,
    logFile: 'C:/logs/a.json',
  });
  assert.equal(rec.sessionId, 's-1');
  assert.equal(rec.turns, 1);
  assert.equal(rec.nativeSession, true);
  assert.match(rec.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(!Number.isNaN(Date.parse(rec.createdAt)));
  assert.equal(rec.createdAt, rec.updatedAt);

  const onDisk = JSON.parse(fs.readFileSync(sessionsFilePath(dataDir), 'utf8'));
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.sessions.length, 1);
  assert.equal(onDisk.sessions[0].agent, 'claude');
  assert.equal(findSession(dataDir, 's-1').logFile, 'C:/logs/a.json');
  assert.equal(findSession(dataDir, 'missing'), null);
  assert.equal(findSession(dataDir, ''), null);
});

test('recordSession upserts by sessionId and increments turns', () => {
  const dataDir = makeTempDir();
  const first = recordSession(dataDir, {
    sessionId: 's-1',
    nativeSession: true,
    agent: 'claude',
    model: 'm1',
    workDir: '/tmp/p',
    mode: 'edit',
    logFile: 'C:/logs/a.json',
  });
  const second = recordSession(dataDir, {
    sessionId: 's-1',
    nativeSession: true,
    agent: 'claude',
    model: 'm2',
    workDir: '/tmp/p',
    mode: 'readonly',
    logFile: 'C:/logs/b.json',
  });
  assert.equal(second.turns, 2);
  assert.equal(second.createdAt, first.createdAt);
  assert.ok(Date.parse(second.updatedAt) >= Date.parse(first.updatedAt));
  assert.equal(second.model, 'm2');
  assert.equal(second.mode, 'readonly');
  assert.equal(second.logFile, 'C:/logs/b.json');
  assert.equal(listSessions(dataDir).length, 1);

  const explicitTurns = recordSession(dataDir, {
    sessionId: 's-1',
    agent: 'claude',
    turns: 7,
  });
  assert.equal(explicitTurns.turns, 7);
  assert.equal(explicitTurns.createdAt, first.createdAt);
  assert.equal(explicitTurns.mode, 'readonly');
});

test('recordSession keeps only the newest MAX_SESSIONS records', () => {
  const dataDir = makeTempDir();
  for (let i = 0; i < MAX_SESSIONS + 5; i++) {
    recordSession(dataDir, { sessionId: `s-${i}`, agent: 'claude', workDir: '/tmp/p', mode: 'edit' });
  }
  const { sessions } = loadSessions(dataDir);
  assert.equal(sessions.length, MAX_SESSIONS);
  assert.equal(sessions[0].sessionId, `s-${MAX_SESSIONS + 4}`);
  assert.equal(findSession(dataDir, 's-0'), null);
  assert.equal(findSession(dataDir, 's-4'), null);
  assert.ok(findSession(dataDir, 's-5'));
});

test('corrupt sessions.json is tolerated and repaired on next write', () => {
  const dataDir = makeTempDir();
  fs.writeFileSync(sessionsFilePath(dataDir), '{broken json', 'utf8');
  const loaded = loadSessions(dataDir);
  assert.equal(loaded.exists, true);
  assert.ok(loaded.error.length > 0);
  assert.deepEqual(loaded.sessions, []);
  const rec = recordSession(dataDir, {
    sessionId: 'fresh',
    nativeSession: false,
    agent: 'aider',
    workDir: '/tmp/p',
    mode: 'readonly',
  });
  assert.equal(rec.sessionId, 'fresh');
  assert.equal(rec.nativeSession, false);
  const onDisk = JSON.parse(fs.readFileSync(sessionsFilePath(dataDir), 'utf8'));
  assert.equal(onDisk.sessions.length, 1);
  assert.equal(onDisk.sessions[0].sessionId, 'fresh');
  assert.throws(() => recordSession(dataDir, { sessionId: '' }), /non-empty sessionId/);
});
