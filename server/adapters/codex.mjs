import fs from 'node:fs';
import path from 'node:path';
import { createTempDir, removeDirSafe, truncateText } from '../exec-utils.mjs';
import {
  parseJsonLines,
  deepFindValue,
  firstNonEmptyString,
  createLineBuffer,
  formatActionLabel,
} from './base.mjs';

const SANDBOX_BY_MODE = {
  readonly: 'read-only',
  edit: 'workspace-write',
  full: 'danger-full-access',
};

const SESSION_KEYS = ['thread_id', 'threadId', 'session_id', 'sessionId', 'conversation_id'];
const RECENT_ACTIONS_LIMIT = 8;
const CODEX_ACTION_ITEM_TYPES = new Set([
  'command_execution',
  'command',
  'shell_command',
  'file_change',
  'file_edit',
  'patch',
  'mcp_tool_call',
  'web_search',
]);

function sandboxForMode(mode) {
  return SANDBOX_BY_MODE[mode] || 'workspace-write';
}

function firstLineSummary(text, maxChars = 160) {
  const raw = String(text ?? '');
  const first = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  return truncateText(first, maxChars).text;
}

function codexItemLabel(item) {
  if (!item || typeof item !== 'object') return '';
  const type = String(item.type || item.item_type || '').trim();
  const lower = type.toLowerCase();
  if (lower === 'command_execution' || lower === 'command' || lower === 'shell_command') {
    const command =
      typeof item.command === 'string'
        ? item.command
        : Array.isArray(item.command)
          ? item.command.join(' ')
          : '';
    return formatActionLabel('Bash', { command });
  }
  if (lower === 'file_change' || lower === 'file_edit' || lower === 'patch') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const firstPath =
      changes.find((c) => c && typeof c.path === 'string' && c.path)?.path ||
      (typeof item.path === 'string' ? item.path : '');
    return formatActionLabel('Edit', { path: firstPath });
  }
  if (lower === 'mcp_tool_call') {
    const server = typeof item.server === 'string' ? item.server.trim() : '';
    const tool = typeof item.tool === 'string' ? item.tool.trim() : '';
    const name = [server, tool].filter(Boolean).join('.') || 'mcp_tool';
    return formatActionLabel(name, item.arguments && typeof item.arguments === 'object' ? item.arguments : {});
  }
  if (lower === 'web_search') {
    const query = typeof item.query === 'string' ? item.query : '';
    return formatActionLabel('Search', { query });
  }
  return '';
}

function createCodexStreamParser() {
  const state = {
    sessionId: '',
    stepCount: 0,
    currentAction: '',
    recentActions: [],
    textPreview: '',
    lastText: '',
    lastError: '',
    turns: 0,
    usage: undefined,
    lastEventAt: null,
  };
  const seenSteps = new Set();

  const snapshot = () => ({
    ...state,
    recentActions: state.recentActions.map((item) => ({ ...item })),
  });

  const itemKey = (item, label) => {
    if (item && typeof item.id === 'string' && item.id) return `id:${item.id}`;
    return label ? `label:${label}` : '';
  };

  const recordStep = (label, key, logLines) => {
    if (!label) return;
    if (key && seenSteps.has(key)) return;
    if (key) seenSteps.add(key);
    state.stepCount += 1;
    state.currentAction = label;
    state.recentActions.push({ at: Date.now(), action: label });
    if (state.recentActions.length > RECENT_ACTIONS_LIMIT) {
      state.recentActions.splice(0, state.recentActions.length - RECENT_ACTIONS_LIMIT);
    }
    logLines.push(`[step #${state.stepCount}] ${label}`);
  };

  const recordError = (msg, logLines) => {
    const summary = firstLineSummary(msg || 'Codex 返回错误', 200);
    state.lastError = summary;
    logLines.push(`[tool_error] ${summary}`);
  };

  const handleEvent = (ev, logLines) => {
    if (!ev || typeof ev !== 'object') return;
    state.lastEventAt = Date.now();
    const type = typeof ev.type === 'string' ? ev.type : '';

    if (type === 'thread.started') {
      const sid =
        typeof ev.thread_id === 'string'
          ? ev.thread_id
          : typeof ev.threadId === 'string'
            ? ev.threadId
            : '';
      if (sid) state.sessionId = sid;
      state.currentAction = '会话已初始化';
      return;
    }

    if (type === 'turn.started') {
      state.currentAction = '思考中';
      return;
    }

    if (type === 'turn.completed' || type === 'turn.complete') {
      state.turns += 1;
      if (ev.usage && typeof ev.usage === 'object') state.usage = ev.usage;
      state.currentAction = '已完成';
      return;
    }

    if (type === 'turn.failed' || type === 'error') {
      const msg = firstNonEmptyString(
        ev.message,
        ev.error?.message,
        typeof ev.error === 'string' ? ev.error : '',
        ev.error?.data?.message
      );
      recordError(msg || 'Codex 执行失败', logLines);
      state.currentAction = '出错';
      return;
    }

    if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
      const item = ev.item;
      if (!item || typeof item !== 'object') return;
      const itemType = String(item.type || item.item_type || '').trim().toLowerCase();

      if (type === 'item.started') {
        if (CODEX_ACTION_ITEM_TYPES.has(itemType)) {
          const label = codexItemLabel(item);
          recordStep(label, itemKey(item, label), logLines);
        } else if (itemType === 'reasoning') {
          state.currentAction = '思考中';
        } else if (itemType === 'agent_message' || itemType === 'message') {
          state.currentAction = '生成回复';
        }
        return;
      }

      if (type === 'item.updated') return;

      // item.completed
      if (CODEX_ACTION_ITEM_TYPES.has(itemType)) {
        const label = codexItemLabel(item);
        recordStep(label, itemKey(item, label), logLines);
        if (itemType === 'mcp_tool_call' && item.status === 'failed') {
          const msg = firstNonEmptyString(item.error?.message, item.error, 'MCP 工具调用失败');
          recordError(msg, logLines);
        } else if (itemType === 'file_change' && item.status === 'failed') {
          recordError('文件修改失败', logLines);
        } else if (
          itemType === 'command_execution' ||
          itemType === 'command' ||
          itemType === 'shell_command'
        ) {
          const exitCode = Number(item.exit_code);
          if (Number.isFinite(exitCode) && exitCode !== 0) {
            recordError(`command exited with code ${exitCode}`, logLines);
          }
        }
        return;
      }

      if (itemType === 'agent_message' || itemType === 'message') {
        const text = typeof item.text === 'string' ? item.text.trim() : '';
        if (text) {
          state.lastText = text;
          state.textPreview = firstLineSummary(text);
          state.currentAction = '生成回复';
        }
        return;
      }

      if (itemType === 'reasoning') {
        const text = typeof item.text === 'string' ? item.text.trim() : '';
        if (text) state.textPreview = firstLineSummary(text);
        return;
      }

      if (itemType === 'error') {
        const msg = firstNonEmptyString(item.message, item.text, 'Codex 工具报错');
        recordError(msg, logLines);
        state.currentAction = '工具报错';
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

export const codexAdapter = {
  id: 'codex',
  name: 'OpenAI Codex',
  command: 'codex',
  builtin: true,
  defaultMode: 'edit',
  supportsSessionResume: true,
  supportsWorktree: true,
  supportsReadonly: true,
  supportsStreaming: true,
  capabilities: { supportsStreaming: true },

  buildCommand(ctx) {
    if (ctx.isResume && !ctx.sessionId) {
      throw new Error('codex resume requires a sessionId.');
    }
    const tmpDir = createTempDir('agy-pilot-codex-');
    const outFile = path.join(tmpDir, 'last-message.txt');
    const args = [];
    const extraArgs = Array.isArray(ctx.extraArgs) ? ctx.extraArgs : [];

    if (ctx.isResume && ctx.sessionId) {
      args.push('exec', 'resume', '--json', '-o', outFile);
      if (ctx.workDir) args.push('-C', ctx.workDir);
      args.push('-s', sandboxForMode(ctx.mode));
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.mode === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
      if (ctx.worktree) args.push('--worktree');
      args.push(...extraArgs);
      args.push('--skip-git-repo-check', ctx.sessionId, '-');
    } else {
      args.push(
        'exec',
        '--json',
        '-o',
        outFile,
        '-C',
        ctx.workDir,
        '-s',
        sandboxForMode(ctx.mode)
      );
      if (ctx.mode === 'edit') args.push('--full-auto');
      if (ctx.mode === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.worktree) args.push('--worktree');
      args.push(...extraArgs);
      args.push('--skip-git-repo-check', '-');
    }

    return {
      command: 'codex',
      args,
      stdin: ctx.prompt,
      env: {},
      meta: { tmpDir, outFile },
      cleanup: () => removeDirSafe(tmpDir),
    };
  },

  createStreamParser() {
    return createCodexStreamParser();
  },

  parseOutput({ stdout, stderr, exitCode, ctx, command }) {
    const events = parseJsonLines(stdout);
    let sessionId = deepFindValue(events, SESSION_KEYS) || (ctx.sessionId || '');
    let errorText = '';
    const messages = [];
    let turns = 0;
    let usage;

    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      const type = typeof ev.type === 'string' ? ev.type : '';
      if (type === 'turn.completed' || type === 'turn.complete') turns += 1;
      if (ev.usage && typeof ev.usage === 'object') usage = ev.usage;
      if (type === 'error' || type === 'turn.failed') {
        const msg = firstNonEmptyString(
          ev.message,
          ev.error?.message,
          typeof ev.error === 'string' ? ev.error : '',
          ev.error?.data?.message
        );
        if (msg) errorText = msg;
      }
      if (type === 'item.completed' && ev.item && typeof ev.item === 'object') {
        const itemType = String(ev.item.type || ev.item.item_type || '');
        if (typeof ev.item.text === 'string' && /message/i.test(itemType)) {
          messages.push(ev.item.text);
        }
        if (itemType === 'error' && typeof ev.item.message === 'string') {
          errorText = ev.item.message;
        }
      }
    }

    let text = '';
    const outFile = command?.meta?.outFile;
    if (outFile) {
      try {
        if (fs.existsSync(outFile)) text = fs.readFileSync(outFile, 'utf8').trim();
      } catch {
        // fall through to event extraction
      }
    }
    if (!text && messages.length) text = messages.join('\n');
    if (!text) text = (stdout || '').trim();
    if (!text && errorText) text = errorText;
    if (!text && stderr) text = stderr.trim();

    const isError = exitCode !== 0 || Boolean(errorText);
    let error = errorText;
    if (isError && !error) {
      error = (stderr || '').trim() || `codex exited with code ${exitCode}`;
    }
    if (isError && !text) text = error;
    return { text, sessionId, isError, error, turns: turns || undefined, usage };
  },
};
