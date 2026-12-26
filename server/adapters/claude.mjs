import {
  DEFAULT_WORKER_SYSTEM_PROMPT,
  parseJsonLoose,
  parseJsonLines,
  extractStringAtPaths,
  createLineBuffer,
  formatActionLabel,
} from './base.mjs';
import { stripAnsi, truncateText } from '../exec-utils.mjs';

const PERMISSION_MODE_MAP = {
  readonly: 'plan',
  edit: 'auto',
  full: 'bypassPermissions',
};

const RECENT_ACTIONS_LIMIT = 8;

function extractToolResultText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string' && block.trim()) parts.push(block.trim());
      else if (block && typeof block === 'object' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
    return parts.join(' ').trim();
  }
  return '';
}

function firstLineSummary(text, maxChars = 160) {
  const raw = String(text ?? '');
  const first = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  return truncateText(first, maxChars).text;
}

function hasStreamEvents(objects) {
  if (objects.filter((e) => e.type === 'result').length > 1) return true;
  return objects.some((e) => e.type === 'system' || e.type === 'assistant' || e.type === 'user');
}

function createClaudeStreamParser() {
  const state = {
    sessionId: '',
    model: '',
    stepCount: 0,
    currentAction: '',
    recentActions: [],
    textPreview: '',
    lastText: '',
    lastError: '',
    result: null,
    subtype: '',
    isError: false,
    numTurns: undefined,
    durationMs: undefined,
    usage: undefined,
    totalCostUsd: undefined,
    lastEventAt: null,
  };

  const snapshot = () => ({
    ...state,
    recentActions: state.recentActions.map((item) => ({ ...item })),
    result: state.result ? { ...state.result } : null,
  });

  const recordAction = (label, logLines) => {
    state.stepCount += 1;
    state.currentAction = label;
    state.recentActions.push({ at: Date.now(), action: label });
    if (state.recentActions.length > RECENT_ACTIONS_LIMIT) {
      state.recentActions.splice(0, state.recentActions.length - RECENT_ACTIONS_LIMIT);
    }
    logLines.push(`[step #${state.stepCount}] ${label}`);
  };

  const handleEvent = (ev, logLines) => {
    if (!ev || typeof ev !== 'object') return;
    state.lastEventAt = Date.now();
    const type = typeof ev.type === 'string' ? ev.type : '';

    if (type === 'system') {
      if (ev.subtype === 'init') {
        if (typeof ev.session_id === 'string' && ev.session_id) state.sessionId = ev.session_id;
        if (typeof ev.model === 'string' && ev.model) state.model = ev.model;
        state.currentAction = '会话已初始化';
      }
      return;
    }

    if (type === 'assistant') {
      const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use') {
          const label = formatActionLabel(block.name, block.input);
          recordAction(label, logLines);
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          const text = block.text.trim();
          state.lastText = text;
          state.textPreview = firstLineSummary(text);
          state.currentAction = '生成回复';
        }
      }
      return;
    }

    if (type === 'user') {
      const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
      for (const block of content) {
        if (block && block.type === 'tool_result' && block.is_error === true) {
          const raw = extractToolResultText(block.content);
          const summary = firstLineSummary(raw || '工具调用失败');
          state.lastError = summary;
          logLines.push(`[tool_error] ${summary}`);
        }
      }
      return;
    }

    if (type === 'result') {
      state.result = ev;
      state.subtype = typeof ev.subtype === 'string' ? ev.subtype : '';
      state.isError = ev.is_error === true;
      if (typeof ev.session_id === 'string' && ev.session_id) state.sessionId = ev.session_id;
      if (Number.isFinite(ev.num_turns)) state.numTurns = ev.num_turns;
      if (Number.isFinite(ev.duration_ms)) state.durationMs = ev.duration_ms;
      if (ev.usage && typeof ev.usage === 'object') state.usage = ev.usage;
      if (typeof ev.total_cost_usd === 'number') state.totalCostUsd = ev.total_cost_usd;
      if (typeof ev.result === 'string' && ev.result.trim()) state.lastText = ev.result.trim();
      state.currentAction = '已完成';
      if (state.isError) {
        const errText =
          (typeof ev.result === 'string' && ev.result.trim()) || state.subtype || 'Claude 返回错误';
        state.lastError = firstLineSummary(errText, 200);
      }
    }
  };

  let eventsInCall = 0;
  let logsInCall = [];
  const onLine = (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed || trimmed[0] !== '{') return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;
    eventsInCall += 1;
    handleEvent(ev, logsInCall);
  };
  const buffer = createLineBuffer(onLine);

  return {
    push(chunk, stream = 'stdout') {
      if (stream !== 'stdout') return { events: 0, logLines: [], state: snapshot() };
      eventsInCall = 0;
      logsInCall = [];
      buffer.push(chunk);
      return { events: eventsInCall, logLines: logsInCall, state: snapshot() };
    },
    getState: snapshot,
    finalize() {
      eventsInCall = 0;
      logsInCall = [];
      buffer.flush();
      return snapshot();
    },
  };
}

export const claudeAdapter = {
  id: 'claude',
  name: 'Claude Code',
  command: 'claude',
  builtin: true,
  defaultMode: 'edit',
  supportsSessionResume: true,
  supportsWorktree: true,
  supportsReadonly: true,
  supportsStreaming: true,
  capabilities: { supportsStreaming: true },

  buildCommand(ctx) {
    // Never pass --bare: keep the user's ~/.claude/settings.json intact.
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      PERMISSION_MODE_MAP[ctx.mode] || 'auto',
    ];
    if (ctx.mode === 'full') args.push('--dangerously-skip-permissions');
    if (ctx.isResume && ctx.sessionId) args.push('--resume', ctx.sessionId);
    if (ctx.model) args.push('--model', ctx.model);
    if (ctx.effort) args.push('--effort', ctx.effort);
    if (ctx.worktree) args.push(ctx.worktree === true ? '--worktree' : `--worktree=${ctx.worktree}`);

    // Always keep the worker system prompt unless the caller supplies its own,
    // on both first runs and session resumes.
    const appended = ctx.appendSystemPrompt || DEFAULT_WORKER_SYSTEM_PROMPT;
    if (appended) args.push('--append-system-prompt', appended);
    if (Array.isArray(ctx.extraArgs)) args.push(...ctx.extraArgs);

    return { command: 'claude', args, stdin: ctx.prompt, env: {} };
  },

  createStreamParser() {
    return createClaudeStreamParser();
  },

  parseOutput({ stdout, stderr, exitCode, ctx }) {
    const events = parseJsonLines(stdout || '');
    const objects = events.filter((e) => e && typeof e === 'object' && !Array.isArray(e));

    if (objects.length > 0 && hasStreamEvents(objects)) {
      let sessionId = '';
      let model = '';
      let lastResult = null;
      let lastToolError = '';
      const assistantTexts = [];
      for (const ev of objects) {
        if (ev.type === 'system' && ev.subtype === 'init') {
          if (typeof ev.session_id === 'string' && ev.session_id) sessionId = ev.session_id;
          if (typeof ev.model === 'string' && ev.model) model = ev.model;
        } else if (ev.type === 'assistant') {
          const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
          for (const block of content) {
            if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              assistantTexts.push(block.text.trim());
            }
          }
        } else if (ev.type === 'user') {
          const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
          for (const block of content) {
            if (block && block.type === 'tool_result' && block.is_error === true) {
              const msg = extractToolResultText(block.content);
              if (msg) lastToolError = msg;
            }
          }
        } else if (ev.type === 'result') {
          lastResult = ev;
        }
      }

      if (lastResult) {
        if (typeof lastResult.session_id === 'string' && lastResult.session_id) {
          sessionId = lastResult.session_id;
        }
        let text = extractStringAtPaths(lastResult, ['result', 'message', 'text', 'response']);
        if (!text) text = assistantTexts.join('\n');
        const isError =
          typeof lastResult.is_error === 'boolean' ? lastResult.is_error || exitCode !== 0 : exitCode !== 0;
        let error = '';
        if (isError) {
          error =
            extractStringAtPaths(lastResult, ['error.message', 'error', 'message']) ||
            (typeof lastResult.result === 'string' && lastResult.result.trim()) ||
            lastToolError ||
            (typeof lastResult.subtype === 'string' ? lastResult.subtype : '') ||
            stripAnsi(stderr || '').trim() ||
            `claude reported an error (exit code ${exitCode})`;
          if (!text) text = error;
        }
        return {
          text,
          sessionId: sessionId || ctx.sessionId || '',
          isError,
          error,
          turns: Number.isFinite(lastResult.num_turns) ? lastResult.num_turns : undefined,
          durationMs: Number.isFinite(lastResult.duration_ms) ? lastResult.duration_ms : undefined,
          usage: lastResult.usage,
          costUsd: lastResult.total_cost_usd,
          subtype: typeof lastResult.subtype === 'string' ? lastResult.subtype : '',
          model,
        };
      }

      // Stream ended without a terminal result event (interrupted / crashed).
      let text = assistantTexts.join('\n');
      const isError = exitCode !== 0;
      let error = '';
      if (isError) {
        error =
          stripAnsi(stderr || '').trim() || lastToolError || `claude exited with code ${exitCode}`;
        if (!text) text = error;
      } else if (!text) {
        text = lastToolError || stripAnsi(stderr || '').trim();
      }
      return { text, sessionId: sessionId || ctx.sessionId || '', isError, error, model };
    }

    const parsed = parseJsonLoose(stdout);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      let text = extractStringAtPaths(parsed, ['result', 'message', 'text', 'response']);
      const sessionId =
        extractStringAtPaths(parsed, ['session_id', 'sessionId', 'session.id']) || (ctx.sessionId || '');
      const isError =
        typeof parsed.is_error === 'boolean' ? parsed.is_error || exitCode !== 0 : exitCode !== 0;
      let error = '';
      if (isError) {
        error =
          extractStringAtPaths(parsed, ['error.message', 'error', 'message', 'subtype']) ||
          (stderr || '').trim() ||
          `claude reported an error (exit code ${exitCode})`;
        if (!text) text = error;
      }
      return {
        text,
        sessionId,
        isError,
        error,
        turns: Number.isFinite(parsed.num_turns) ? parsed.num_turns : undefined,
        durationMs: Number.isFinite(parsed.duration_ms) ? parsed.duration_ms : undefined,
        usage: parsed.usage,
        costUsd: parsed.total_cost_usd,
        subtype: typeof parsed.subtype === 'string' ? parsed.subtype : '',
      };
    }
    const rawText = (stdout || '').trim() || (stderr || '').trim();
    const isError = exitCode !== 0;
    let error = '';
    if (isError) error = (stderr || '').trim() || `claude exited with code ${exitCode}`;
    return { text: rawText, sessionId: ctx.sessionId || '', isError, error };
  },
};
