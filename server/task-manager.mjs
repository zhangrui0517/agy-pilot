import crypto from 'node:crypto';
import path from 'node:path';
import { DEFAULT_MAX_RESULT_CHARS, DEFAULT_WAIT_SECONDS } from './config-store.mjs';
import {
  atomicWriteJson,
  formatTimestamp,
  readJsonFile,
  startProcess,
  truncateText,
  writeLog,
} from './exec-utils.mjs';
import { recordSession } from './session-store.mjs';

export const MAX_TASKS = 100;
export const DEFAULT_PROGRESS_INTERVAL_MS = 15000;

export function tasksFilePath(dataDir) {
  return path.join(path.resolve(dataDir), 'tasks.json');
}

function loadPersistedTasks(dataDir) {
  const filePath = tasksFilePath(dataDir);
  const res = readJsonFile(filePath);
  if (!res.exists || res.error) return [];
  const raw = Array.isArray(res.data?.tasks)
    ? res.data.tasks
    : Array.isArray(res.data)
      ? res.data
      : [];
  return raw.filter((item) => item && typeof item === 'object' && typeof item.taskId === 'string');
}

function upsertPersistedTask(dataDir, record) {
  try {
    const tasks = loadPersistedTasks(dataDir);
    const idx = tasks.findIndex((t) => t.taskId === record.taskId);
    if (idx >= 0) tasks.splice(idx, 1);
    tasks.unshift(record);
    tasks.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    atomicWriteJson(tasksFilePath(dataDir), { version: 1, tasks: tasks.slice(0, MAX_TASKS) });
  } catch {
    // Task persistence failure must not break live task execution.
  }
}

function findPersistedTask(dataDir, taskId) {
  const tasks = loadPersistedTasks(dataDir);
  return tasks.find((t) => t.taskId === taskId) || null;
}

function applyTruncation(fullText, maxResultChars, logFile) {
  const max =
    Number.isFinite(maxResultChars) && maxResultChars > 0
      ? Math.floor(maxResultChars)
      : DEFAULT_MAX_RESULT_CHARS;
  const cut = truncateText(fullText, max);
  let resultText = cut.text;
  if (cut.truncated) {
    resultText += `\n\n...[TRUNCATED at ${max} chars; original ${fullText.length} chars${
      logFile ? `; full output saved to: ${logFile}` : ''
    }]`;
  }
  return { resultText, truncated: cut.truncated };
}

function reformatSummary(entry, maxResultChars) {
  if (!maxResultChars || typeof entry.fullText !== 'string') return entry.summary;
  const { resultText, truncated } = applyTruncation(
    entry.fullText,
    maxResultChars,
    entry.summary.logFile
  );
  return {
    ...entry.summary,
    result: resultText,
    resultTruncated: truncated,
  };
}

function buildRunningSnapshot(liveTask) {
  const stats = liveTask.handle.getStats();
  const timeoutMs = liveTask.timeoutSeconds * 1000;
  const remainingTimeoutMs = Math.max(0, timeoutMs - stats.elapsedMs);
  return {
    status: 'running',
    running: true,
    isError: false,
    timedOut: false,
    cancelled: false,
    taskId: liveTask.taskId,
    agent: liveTask.adapter.id,
    agentName: liveTask.adapter.name,
    agentSelection: liveTask.agentSelection,
    model: liveTask.model || '',
    mode: liveTask.mode,
    workDir: liveTask.workDir,
    resumed: liveTask.isResume,
    requestedSessionId: liveTask.requestedSessionId || '',
    pid: stats.pid,
    startedAt: liveTask.startedAt,
    elapsedMs: stats.elapsedMs,
    timeoutSeconds: liveTask.timeoutSeconds,
    remainingTimeoutMs,
    stdoutBytes: stats.stdoutBytes,
    stderrBytes: stats.stderrBytes,
    lastOutputAt: stats.lastOutputAt ? new Date(stats.lastOutputAt).toISOString() : '',
    lastOutputAgeMs: stats.lastOutputAt ? Math.max(0, Date.now() - stats.lastOutputAt) : null,
  };
}

function buildInterruptedSummary(record) {
  return {
    ok: false,
    status: 'interrupted',
    running: false,
    cancelled: false,
    taskId: record.taskId,
    agent: record.agent || '',
    agentName: record.agentName || record.agent || '',
    agentSelection: record.agentSelection || '',
    model: record.model || '',
    mode: record.mode || '',
    workDir: record.workDir || '',
    sessionId: record.requestedSessionId || '',
    nativeSession: false,
    resumed: Boolean(record.resumed),
    turns: 0,
    exitCode: -1,
    timedOut: false,
    isError: true,
    error:
      'Task was started by a previous AGY Pilot server process that is no longer running. Inspect workspace state or dispatch a new task.',
    durationMs: 0,
    logFile: '',
    result: '',
    resultChars: 0,
    resultTruncated: false,
  };
}

export function createTaskManager({
  dataDir,
  progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const liveTasks = new Map();
  const completedCache = new Map();

  function rememberCompleted(taskId, entry) {
    completedCache.set(taskId, entry);
    if (completedCache.size > MAX_TASKS) {
      const oldestKey = completedCache.keys().next().value;
      if (oldestKey !== undefined) completedCache.delete(oldestKey);
    }
  }

  async function startTask({
    adapter,
    workDir,
    prompt,
    mode,
    model,
    effort,
    worktree,
    extraArgs,
    timeoutSeconds,
    maxResultChars,
    appendSystemPrompt,
    sessionId,
    isResume,
    previousSession,
    agentSelection,
  }) {
    const ctx = {
      prompt,
      workDir,
      mode,
      model: model || '',
      effort: effort || '',
      worktree: worktree || '',
      sessionId: sessionId || '',
      isResume: Boolean(isResume),
      appendSystemPrompt: appendSystemPrompt || '',
      extraArgs,
      dataDir: resolvedDataDir,
    };

    const built = await adapter.buildCommand(ctx);
    const taskId = `task-${formatTimestamp()}-${crypto.randomBytes(4).toString('hex')}`;
    const startedAt = new Date().toISOString();
    const label = isResume ? 'AGY_PILOT_RESUME' : 'AGY_PILOT_DISPATCH';

    let handle;
    try {
      handle = startProcess({
        command: built.command,
        args: built.args || [],
        cwd: built.cwd || workDir,
        env: built.env || {},
        stdin: typeof built.stdin === 'string' ? built.stdin : undefined,
        timeoutSeconds,
      });
    } catch (err) {
      if (built && typeof built.cleanup === 'function') {
        try {
          await built.cleanup();
        } catch {
          // ignore
        }
      }
      throw err;
    }

    const liveTask = {
      taskId,
      label,
      adapter,
      workDir,
      mode,
      model: model || '',
      isResume: Boolean(isResume),
      requestedSessionId: sessionId || '',
      previousSession: previousSession || null,
      agentSelection: agentSelection || '',
      timeoutSeconds,
      maxResultChars,
      startedAt,
      handle,
      settled: false,
      finished: null,
      donePromise: null,
    };

    liveTasks.set(taskId, liveTask);
    upsertPersistedTask(resolvedDataDir, {
      taskId,
      status: 'running',
      serverPid: process.pid,
      pid: handle.pid,
      agent: adapter.id,
      agentName: adapter.name,
      agentSelection: liveTask.agentSelection,
      model: liveTask.model,
      mode,
      workDir,
      resumed: liveTask.isResume,
      requestedSessionId: liveTask.requestedSessionId,
      timeoutSeconds,
      label,
      startedAt,
      updatedAt: startedAt,
      finishedAt: '',
      summary: null,
    });

    liveTask.donePromise = (async () => {
      let run;
      let parsed;
      try {
        run = await handle.promise;
        try {
          parsed = adapter.parseOutput({
            stdout: run.stdout,
            stderr: run.stderr,
            exitCode: run.exitCode,
            ctx,
            command: built,
            timedOut: run.timedOut,
            spawnError: run.spawnError,
          });
        } catch (parseErr) {
          parsed = {
            text: (run.stdout || '').trim() || (run.stderr || '').trim(),
            sessionId: ctx.sessionId || '',
            isError: true,
            error: `Failed to parse output from "${adapter.id}": ${parseErr?.message || parseErr}`,
          };
        }

        if (run.cancelled) {
          parsed.isError = true;
          parsed.error = 'Task was cancelled by caller.';
        } else if (run.timedOut) {
          parsed.isError = true;
          parsed.error = `Execution timed out after ${timeoutSeconds}s and the process tree was terminated.`;
        } else if (run.spawnError) {
          parsed.isError = true;
          parsed.error = `Failed to start "${built.command}": ${run.spawnError.message}`;
        }
      } finally {
        if (built && typeof built.cleanup === 'function') {
          try {
            await built.cleanup();
          } catch {
            // best-effort cleanup
          }
        }
      }

      const isCancelled = Boolean(run.cancelled);
      const isError =
        Boolean(parsed.isError) ||
        run.exitCode !== 0 ||
        Boolean(run.timedOut) ||
        isCancelled ||
        Boolean(run.spawnError);
      let error = parsed.error || '';
      if (isError && !error) {
        if (isCancelled) error = 'Task was cancelled by caller.';
        else if (run.spawnError) error = `Failed to start "${built.command}": ${run.spawnError.message}`;
        else if (run.timedOut) error = `Execution timed out after ${timeoutSeconds}s.`;
        else error = (run.stderr || '').trim().slice(0, 500) || `Agent exited with code ${run.exitCode}`;
      }

      const supportsResume = adapter.supportsSessionResume !== false;
      const parsedSid =
        parsed.sessionId && String(parsed.sessionId).trim() ? String(parsed.sessionId).trim() : '';
      const nativeSession = supportsResume && Boolean(parsedSid);
      const nativeId = nativeSession ? parsedSid : '';
      const previousKey = previousSession?.sessionId || '';
      const storedId = isResume
        ? previousKey || nativeId || `local-${crypto.randomBytes(6).toString('hex')}`
        : nativeId || `local-${crypto.randomBytes(6).toString('hex')}`;
      const turns = isResume ? (previousSession?.turns || 0) + 1 : 1;
      const status = isCancelled ? 'cancelled' : isError ? 'failed' : 'completed';

      let logFile = '';
      try {
        logFile = writeLog(resolvedDataDir, adapter.id, {
          timestamp: new Date().toISOString(),
          taskId,
          status,
          agent: adapter.id,
          agentName: adapter.name,
          model: model || '',
          mode,
          workDir,
          resumed: Boolean(isResume),
          requestedSessionId: sessionId || '',
          sessionId: storedId,
          nativeSession,
          command: built.command,
          args: built.args || [],
          exitCode: run.exitCode,
          timedOut: Boolean(run.timedOut),
          cancelled: isCancelled,
          durationMs: run.durationMs,
          isError,
          error,
          stdout: run.stdout,
          stderr: run.stderr,
        });
      } catch {
        logFile = '';
      }

      const fullText = typeof parsed.text === 'string' ? parsed.text : '';
      const { resultText, truncated } = applyTruncation(fullText, maxResultChars, logFile);

      const summary = {
        ok: !isError,
        status,
        running: false,
        cancelled: isCancelled,
        taskId,
        agent: adapter.id,
        agentName: adapter.name,
        model: model || '',
        mode,
        workDir,
        sessionId: storedId,
        nativeSession,
        resumed: Boolean(isResume),
        turns,
        exitCode: run.exitCode,
        timedOut: Boolean(run.timedOut),
        isError,
        error,
        durationMs: run.durationMs,
        logFile,
        result: resultText,
        resultChars: fullText.length,
        resultTruncated: truncated,
      };
      if (liveTask.agentSelection) summary.agentSelection = liveTask.agentSelection;
      if (parsed.usage !== undefined) summary.usage = parsed.usage;
      if (parsed.costUsd !== undefined) summary.costUsd = parsed.costUsd;
      if (parsed.subtype) summary.subtype = parsed.subtype;

      try {
        recordSession(resolvedDataDir, {
          sessionId: storedId,
          nativeSession,
          agent: adapter.id,
          model: model || '',
          workDir,
          mode,
          turns,
          logFile,
        });
      } catch {
        // session persistence failure must not discard the task result
      }

      const finishedAt = new Date().toISOString();
      const entry = { summary, fullText, label };
      liveTask.settled = true;
      liveTask.finished = entry;
      liveTasks.delete(taskId);
      rememberCompleted(taskId, entry);
      upsertPersistedTask(resolvedDataDir, {
        taskId,
        status,
        serverPid: process.pid,
        pid: handle.pid,
        agent: adapter.id,
        agentName: adapter.name,
        agentSelection: liveTask.agentSelection,
        model: liveTask.model,
        mode,
        workDir,
        resumed: liveTask.isResume,
        requestedSessionId: liveTask.requestedSessionId,
        timeoutSeconds,
        label,
        startedAt,
        updatedAt: finishedAt,
        finishedAt,
        summary,
      });
      return entry;
    })();

    return taskId;
  }

  async function waitForTask(
    taskId,
    {
      waitSeconds = DEFAULT_WAIT_SECONDS,
      maxResultChars,
      signal,
      onProgress,
      progressIntervalMs: callProgressIntervalMs,
    } = {}
  ) {
    const id = typeof taskId === 'string' ? taskId.trim() : '';
    if (!id) throw new Error('"taskId" is required and must be a non-empty string.');

    const liveTask = liveTasks.get(id);
    if (liveTask) {
      if (liveTask.settled && liveTask.finished) {
        return {
          running: false,
          aborted: false,
          summary: reformatSummary(liveTask.finished, maxResultChars),
          label: liveTask.finished.label,
        };
      }
      if (signal?.aborted) {
        return { running: true, aborted: true, snapshot: buildRunningSnapshot(liveTask) };
      }
      if (waitSeconds === 0) {
        return { running: true, aborted: false, snapshot: buildRunningSnapshot(liveTask) };
      }

      let waitTimer = null;
      let progressTimer = null;
      let abortCleanup = null;

      const intervalMs =
        Number.isFinite(callProgressIntervalMs) && callProgressIntervalMs > 0
          ? callProgressIntervalMs
          : progressIntervalMs;

      if (typeof onProgress === 'function' && intervalMs > 0) {
        progressTimer = setInterval(() => {
          if (liveTask.settled || signal?.aborted) return;
          const stats = liveTask.handle.getStats();
          try {
            onProgress({
              progress: Math.max(1, Math.round(stats.elapsedMs / 1000)),
              total: liveTask.timeoutSeconds,
              message: `Running ${liveTask.adapter.id} (${liveTask.taskId}): ${Math.round(
                stats.elapsedMs / 1000
              )}s elapsed, stdout=${stats.stdoutBytes}B, stderr=${stats.stderrBytes}B`,
            });
          } catch {
            // ignore progress notification errors
          }
        }, intervalMs);
        if (typeof progressTimer.unref === 'function') progressTimer.unref();
      }

      try {
        const racers = [
          liveTask.donePromise.then((finished) => ({ kind: 'done', finished })),
          new Promise((resolve) => {
            waitTimer = setTimeout(() => resolve({ kind: 'wait_elapsed' }), waitSeconds * 1000);
            if (typeof waitTimer.unref === 'function') waitTimer.unref();
          }),
        ];
        if (signal) {
          racers.push(
            new Promise((resolve) => {
              const onAbort = () => resolve({ kind: 'aborted' });
              if (signal.aborted) {
                resolve({ kind: 'aborted' });
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
              abortCleanup = () => signal.removeEventListener('abort', onAbort);
            })
          );
        }

        const winner = await Promise.race(racers);
        if (winner.kind === 'done') {
          return {
            running: false,
            aborted: false,
            summary: reformatSummary(winner.finished, maxResultChars),
            label: winner.finished.label,
          };
        }
        if (winner.kind === 'aborted') {
          return { running: true, aborted: true, snapshot: buildRunningSnapshot(liveTask) };
        }
        return { running: true, aborted: false, snapshot: buildRunningSnapshot(liveTask) };
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
        if (progressTimer) clearInterval(progressTimer);
        if (abortCleanup) abortCleanup();
      }
    }

    const cached = completedCache.get(id);
    if (cached) {
      return {
        running: false,
        aborted: false,
        summary: reformatSummary(cached, maxResultChars),
        label: cached.label,
      };
    }

    const persisted = findPersistedTask(resolvedDataDir, id);
    if (!persisted) {
      throw new Error(
        `Task "${id}" was not found in ${tasksFilePath(resolvedDataDir)}. Only tasks started by dispatch_task or resume_task in this data directory can be queried.`
      );
    }
    if (persisted.status !== 'running' && persisted.summary) {
      return {
        running: false,
        aborted: false,
        summary: persisted.summary,
        label: persisted.label || 'AGY_PILOT_DISPATCH',
      };
    }

    // The task was marked running in tasks.json, but is not in this server's liveTasks map:
    // its owning MCP server process exited before the task completed.
    const interruptedSummary = buildInterruptedSummary(persisted);
    const now = new Date().toISOString();
    upsertPersistedTask(resolvedDataDir, {
      ...persisted,
      status: 'interrupted',
      updatedAt: now,
      finishedAt: now,
      summary: interruptedSummary,
    });
    return {
      running: false,
      aborted: false,
      summary: interruptedSummary,
      label: persisted.label || 'AGY_PILOT_DISPATCH',
    };
  }

  async function cancelTask(taskId) {
    const id = typeof taskId === 'string' ? taskId.trim() : '';
    if (!id) throw new Error('"taskId" is required and must be a non-empty string.');

    const liveTask = liveTasks.get(id);
    if (liveTask) {
      liveTask.handle.cancel();
      let timer = null;
      try {
        const result = await Promise.race([
          liveTask.donePromise.then((finished) => ({ kind: 'done', finished })),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'timeout' }), 5000);
            if (typeof timer.unref === 'function') timer.unref();
          }),
        ]);
        if (result.kind === 'done') {
          return {
            running: false,
            alreadyFinished: false,
            summary: result.finished.summary,
            label: 'AGY_PILOT_CANCEL',
          };
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
      return {
        running: false,
        alreadyFinished: false,
        summary: {
          ok: false,
          status: 'cancelled',
          running: false,
          cancelled: true,
          taskId: id,
          agent: liveTask.adapter.id,
          agentName: liveTask.adapter.name,
          model: liveTask.model || '',
          mode: liveTask.mode,
          workDir: liveTask.workDir,
          sessionId: liveTask.requestedSessionId || '',
          nativeSession: false,
          resumed: liveTask.isResume,
          turns: 0,
          exitCode: -1,
          timedOut: false,
          isError: true,
          error: 'Cancellation signal sent; process termination is still finalizing.',
          durationMs: liveTask.handle.getStats().elapsedMs,
          logFile: '',
          result: '',
          resultChars: 0,
          resultTruncated: false,
        },
        label: 'AGY_PILOT_CANCEL',
      };
    }

    const cached = completedCache.get(id);
    if (cached) {
      return {
        running: false,
        alreadyFinished: true,
        summary: cached.summary,
        label: 'AGY_PILOT_CANCEL',
      };
    }

    const persisted = findPersistedTask(resolvedDataDir, id);
    if (!persisted) {
      throw new Error(
        `Task "${id}" was not found in ${tasksFilePath(resolvedDataDir)}. Only tasks started by dispatch_task or resume_task in this data directory can be cancelled.`
      );
    }
    if (persisted.status !== 'running' && persisted.summary) {
      return {
        running: false,
        alreadyFinished: true,
        summary: persisted.summary,
        label: 'AGY_PILOT_CANCEL',
      };
    }

    const interruptedSummary = buildInterruptedSummary(persisted);
    const now = new Date().toISOString();
    upsertPersistedTask(resolvedDataDir, {
      ...persisted,
      status: 'interrupted',
      updatedAt: now,
      finishedAt: now,
      summary: interruptedSummary,
    });
    return {
      running: false,
      alreadyFinished: false,
      summary: interruptedSummary,
      label: 'AGY_PILOT_CANCEL',
    };
  }

  function shutdown() {
    for (const liveTask of liveTasks.values()) {
      try {
        liveTask.handle.cancel();
      } catch {
        // ignore
      }
    }
  }

  return {
    startTask,
    waitForTask,
    cancelTask,
    shutdown,
    activeCount: () => liveTasks.size,
  };
}
