import fs from 'node:fs';
import path from 'node:path';
import { createTempDir, removeDirSafe, stripAnsi } from '../exec-utils.mjs';
import {
  withReadonlySuffix,
  parseJsonLoose,
  parseJsonLines,
  getByPath,
  deepFindValue,
  extractStringAtPaths,
  coerceToString,
} from './base.mjs';

export const PLACEHOLDER_PATTERN = /\{\{(prompt|promptFile|model|sessionId|workDir|mode)\}\}/g;
const SESSION_KEYS = ['sessionId', 'session_id', 'sessionID', 'thread_id', 'threadId', 'conversation_id'];
const RESULT_PATHS = ['result', 'response', 'text', 'content', 'message', 'output', 'final'];

/**
 * Split an argument template string into argv tokens. Quotes group tokens;
 * backslashes are kept literal (important for Windows paths).
 */
export function tokenizeArgs(template) {
  if (Array.isArray(template)) return template.filter((t) => typeof t === 'string');
  if (typeof template !== 'string' || !template.trim()) return [];
  const tokens = [];
  let current = '';
  let quote = '';
  let hasContent = false;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (quote) {
      if (ch === '\\' && i + 1 < template.length && template[i + 1] === quote) {
        current += quote;
        i++;
      } else if (ch === quote) {
        quote = '';
      } else {
        current += ch;
      }
      hasContent = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasContent = true;
    } else if (/\s/.test(ch)) {
      if (hasContent) {
        tokens.push(current);
        current = '';
        hasContent = false;
      }
    } else {
      current += ch;
      hasContent = true;
    }
  }
  if (hasContent) tokens.push(current);
  return tokens;
}

function templateToText(template) {
  if (Array.isArray(template)) return template.filter((t) => typeof t === 'string').join(' ');
  return typeof template === 'string' ? template : '';
}

export function normalizeCustomDefinition(def = {}) {
  const env = {};
  if (def.env && typeof def.env === 'object' && !Array.isArray(def.env)) {
    for (const [k, v] of Object.entries(def.env)) {
      if (typeof v === 'string') env[k] = v;
    }
  }
  return {
    id: String(def.id || '').trim(),
    name: String(def.name || def.id || '').trim(),
    command: String(def.command || '').trim(),
    argsTemplate: def.argsTemplate ?? '',
    resumeArgsTemplate: def.resumeArgsTemplate ?? '',
    inputMode: typeof def.inputMode === 'string' ? def.inputMode.trim() : '',
    modelFlag: typeof def.modelFlag === 'string' ? def.modelFlag.trim() : '',
    outputFormat: ['text', 'json', 'jsonl'].includes(def.outputFormat) ? def.outputFormat : 'text',
    resultField: typeof def.resultField === 'string' ? def.resultField.trim() : '',
    sessionIdField: typeof def.sessionIdField === 'string' ? def.sessionIdField.trim() : '',
    env,
    defaultModel: typeof def.defaultModel === 'string' ? def.defaultModel.trim() : '',
  };
}

function extractResultValue(obj, resultField) {
  if (resultField) {
    const v = getByPath(obj, resultField);
    if (v !== undefined && v !== null && v !== '') return coerceToString(v);
    return '';
  }
  const direct = extractStringAtPaths(obj, RESULT_PATHS);
  if (direct) return direct;
  const delta = getByPath(obj, 'delta.text') ?? getByPath(obj, 'delta');
  if (typeof delta === 'string') return delta;
  const nested = getByPath(obj, 'message.content') ?? getByPath(obj, 'data.text');
  if (typeof nested === 'string') return nested;
  return '';
}

function hasErrorValue(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.is_error === true || parsed.isError === true || parsed.success === false) return true;
  const err = parsed.error;
  if (err === undefined || err === null || err === '' || err === false) return false;
  if (typeof err === 'object' && Object.keys(err).length === 0) return false;
  return true;
}

function errorTextFrom(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const err = parsed.error ?? parsed.errors;
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err && typeof err === 'object') {
    const msg =
      (typeof err.message === 'string' && err.message) ||
      (typeof err.data?.message === 'string' && err.data.message) ||
      (Array.isArray(err) ? err.map((e) => coerceToString(e?.message ?? e)).filter(Boolean).join('; ') : '');
    if (msg) return msg;
    return coerceToString(err);
  }
  return '';
}

export function parseCustomOutput({ stdout, stderr, exitCode, ctx }, rawDef) {
  const def = normalizeCustomDefinition(rawDef);
  const format = def.outputFormat;
  const rawText = (stdout || '').trim();
  let text = '';
  let sessionId = ctx?.sessionId || '';
  let errorText = '';
  let errorFlag = false;

  if (format === 'json') {
    const parsed = parseJsonLoose(stdout);
    if (parsed && typeof parsed === 'object') {
      text = extractResultValue(parsed, def.resultField);
      const sid = def.sessionIdField
        ? coerceToString(getByPath(parsed, def.sessionIdField))
        : deepFindValue(parsed, SESSION_KEYS);
      if (sid) sessionId = sid;
      errorText = errorTextFrom(parsed);
      errorFlag = hasErrorValue(parsed) || Boolean(errorText);
    } else {
      text = rawText;
    }
  } else if (format === 'jsonl') {
    const events = parseJsonLines(stdout);
    if (events.length) {
      let sid = '';
      if (def.sessionIdField) {
        for (const ev of events) {
          const v = coerceToString(getByPath(ev, def.sessionIdField));
          if (v) {
            sid = v;
            break;
          }
        }
      }
      if (!sid) sid = deepFindValue(events, SESSION_KEYS);
      if (sid) sessionId = sid;

      const finals = [];
      const deltas = [];
      const plain = [];
      for (const ev of events) {
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
        const type = String(ev.type || ev.event || '').toLowerCase();
        if (type === 'error') {
          errorFlag = true;
          const msg = errorTextFrom({ error: ev.error ?? ev.message ?? 'error' });
          if (msg) errorText = msg;
          continue;
        }
        if (ev.error !== undefined && ev.error !== null && ev.error !== '' && ev.error !== false) {
          const msg = errorTextFrom({ error: ev.error });
          if (msg) errorText = msg;
          errorFlag = true;
        }
        let value = '';
        if (def.resultField) value = coerceToString(getByPath(ev, def.resultField));
        else {
          value = extractStringAtPaths(ev, RESULT_PATHS);
          if (!value) {
            const delta = getByPath(ev, 'delta.text') ?? getByPath(ev, 'delta');
            if (typeof delta === 'string') value = delta;
          }
        }
        if (!value) continue;
        const looksDelta = /delta|chunk|stream|partial|token/.test(type);
        const looksFinal =
          /result|final|done|complete|end/.test(type) || ev.result !== undefined || ev.response !== undefined;
        if (looksDelta) deltas.push(value);
        else if (looksFinal) finals.push(value);
        else plain.push(value);
      }
      if (finals.length) text = finals[finals.length - 1];
      else if (deltas.length) text = deltas.join('');
      else text = plain.join('\n');
    } else {
      text = rawText;
    }
  } else {
    text = rawText;
    if (def.sessionIdField) {
      const parsed = parseJsonLoose(stdout);
      if (parsed && typeof parsed === 'object') {
        const sid = coerceToString(getByPath(parsed, def.sessionIdField));
        if (sid) sessionId = sid;
      }
    }
  }

  const isError = exitCode !== 0 || errorFlag || Boolean(errorText);
  if (isError && !errorText) {
    errorText = stripAnsi(stderr || '').trim() || `agent "${def.id}" exited with code ${exitCode}`;
  }
  if (!text) {
    text = rawText || (stderr || '').trim();
  }
  if (!text && isError) text = errorText;
  if (!sessionId) sessionId = ctx?.sessionId || '';
  return { text, sessionId, isError, error: isError ? errorText : '' };
}

export function createCustomAdapter(rawDef) {
  const def = normalizeCustomDefinition(rawDef);
  const resumeText = templateToText(def.resumeArgsTemplate);
  const supportsSessionResume = resumeText.trim().length > 0 && tokenizeArgs(def.resumeArgsTemplate).length > 0;

  return {
    id: def.id,
    name: def.name || def.id,
    command: def.command,
    builtin: false,
    custom: true,
    definition: def,
    defaultMode: 'edit',
    defaultModel: def.defaultModel || '',
    supportsSessionResume,
    supportsWorktree: false,
    supportsReadonly: true,

    buildCommand(ctx) {
      const isResume = Boolean(ctx.isResume);
      if (isResume && !supportsSessionResume) {
        throw new Error(
          `Custom agent "${def.id}" does not define resumeArgsTemplate and cannot resume sessions.`
        );
      }
      const rawTemplate = isResume ? def.resumeArgsTemplate : def.argsTemplate;
      const templateText = templateToText(rawTemplate);
      const templateHas = (name) => templateText.includes(`{{${name}}}`);
      if (isResume && !templateHas('sessionId')) {
        throw new Error(
          `Custom agent "${def.id}" resumeArgsTemplate must include the {{sessionId}} placeholder.`
        );
      }

      const prompt = withReadonlySuffix(ctx.prompt, ctx.mode);
      const inputMode =
        def.inputMode || (templateHas('promptFile') ? 'file' : templateHas('prompt') ? 'arg' : 'stdin');
      const needsFile = templateHas('promptFile') || inputMode === 'file';

      let tmpDir = '';
      let promptFile = '';
      if (needsFile) {
        tmpDir = createTempDir('agy-pilot-custom-');
        promptFile = path.join(tmpDir, 'prompt.md');
        fs.writeFileSync(promptFile, prompt, 'utf8');
      }

      const values = {
        prompt,
        promptFile,
        model: ctx.model || '',
        sessionId: ctx.sessionId || '',
        workDir: ctx.workDir || '',
        mode: ctx.mode || '',
      };
      const tokens = tokenizeArgs(rawTemplate);
      const args = tokens.map((tok) => tok.replace(PLACEHOLDER_PATTERN, (_, key) => values[key] ?? ''));

      if (ctx.model && !templateHas('model')) {
        if (def.modelFlag) args.push(def.modelFlag, ctx.model);
        else {
          throw new Error(
            `Custom agent "${def.id}" does not support model override. Add a modelFlag or a {{model}} placeholder to its definition.`
          );
        }
      }
      if (Array.isArray(ctx.extraArgs)) args.push(...ctx.extraArgs);

      if (inputMode === 'arg' && !templateHas('prompt')) args.push(prompt);
      if (inputMode === 'file' && !templateHas('promptFile')) args.push(promptFile);

      const stdin = inputMode === 'stdin' && !templateHas('prompt') ? prompt : '';

      return {
        command: def.command,
        args,
        stdin,
        env: { ...def.env },
        meta: { tmpDir, promptFile, inputMode },
        cleanup: tmpDir ? () => removeDirSafe(tmpDir) : undefined,
      };
    },

    parseOutput(payload) {
      return parseCustomOutput(payload, def);
    },
  };
}
