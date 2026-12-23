import path from 'node:path';
import { atomicWriteJson, readJsonFile } from './exec-utils.mjs';

export const MAX_SESSIONS = 200;

export function sessionsFilePath(dataDir) {
  return path.join(path.resolve(dataDir), 'sessions.json');
}

function normalizeSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  if (!sessionId) return null;
  return {
    sessionId,
    nativeSession: raw.nativeSession !== false,
    agent: typeof raw.agent === 'string' ? raw.agent : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    workDir: typeof raw.workDir === 'string' ? raw.workDir : '',
    mode: typeof raw.mode === 'string' ? raw.mode : '',
    turns: Number.isFinite(raw.turns) ? raw.turns : 1,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    logFile: typeof raw.logFile === 'string' ? raw.logFile : '',
  };
}

export function loadSessions(dataDir) {
  const filePath = sessionsFilePath(dataDir);
  const res = readJsonFile(filePath);
  if (!res.exists) return { filePath, exists: false, error: '', sessions: [] };
  if (res.error) return { filePath, exists: true, error: res.error, sessions: [] };
  const rawList = Array.isArray(res.data)
    ? res.data
    : Array.isArray(res.data?.sessions)
      ? res.data.sessions
      : [];
  const sessions = rawList.map(normalizeSession).filter(Boolean);
  return { filePath, exists: true, error: '', sessions };
}

export function saveSessions(dataDir, sessions) {
  const list = (Array.isArray(sessions) ? sessions : []).map(normalizeSession).filter(Boolean);
  atomicWriteJson(sessionsFilePath(dataDir), { version: 1, sessions: list });
  return list;
}

export function findSession(dataDir, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  const { sessions } = loadSessions(dataDir);
  return sessions.find((s) => s.sessionId === sessionId.trim()) || null;
}

export function listSessions(dataDir) {
  return loadSessions(dataDir).sessions;
}

/**
 * Insert or update a session record. Dates are ISO 8601 UTC strings.
 * Keeps at most MAX_SESSIONS newest records.
 */
export function recordSession(dataDir, entry = {}) {
  const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : '';
  if (!sessionId) throw new Error('recordSession requires a non-empty sessionId.');
  const now = new Date().toISOString();
  const { sessions } = loadSessions(dataDir);
  const idx = sessions.findIndex((s) => s.sessionId === sessionId);
  let record;
  if (idx >= 0) {
    const prev = sessions[idx];
    record = {
      ...prev,
      nativeSession: entry.nativeSession !== false,
      agent: entry.agent ?? prev.agent,
      model: entry.model ?? prev.model,
      workDir: entry.workDir ?? prev.workDir,
      mode: entry.mode ?? prev.mode,
      turns: Number.isFinite(entry.turns) ? entry.turns : (prev.turns || 0) + 1,
      createdAt: prev.createdAt || now,
      updatedAt: now,
      logFile: entry.logFile ?? prev.logFile,
    };
    sessions.splice(idx, 1);
    sessions.unshift(record);
  } else {
    record = {
      sessionId,
      nativeSession: entry.nativeSession !== false,
      agent: entry.agent || '',
      model: entry.model || '',
      workDir: entry.workDir || '',
      mode: entry.mode || '',
      turns: Number.isFinite(entry.turns) ? entry.turns : 1,
      createdAt: now,
      updatedAt: now,
      logFile: entry.logFile || '',
    };
    sessions.unshift(record);
  }
  sessions.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const trimmed = sessions.slice(0, MAX_SESSIONS);
  saveSessions(dataDir, trimmed);
  return record;
}
