export const DEFAULT_WORKER_SYSTEM_PROMPT =
  '你是被总控调度的执行工程师。请严格遵循任务简报的范围、约束与项目规范；不要修改范围外文件；完成后务必在回复末尾输出紧凑的结构化执行报告（状态、变更文件与意图、关键决策、实跑验证命令与结果、风险/未覆盖项），不要粘贴整文件源码。';

export const READONLY_PROMPT_SUFFIX =
  '\n\n【只读约束】当前任务为只读调研/审查模式：禁止创建、修改、删除任何文件，禁止执行会产生副作用的命令（如安装依赖、提交代码、启动常驻服务）；只允许读取、搜索与分析，并在回复末尾给出结构化结论。';

export function withReadonlySuffix(prompt, mode) {
  const text = typeof prompt === 'string' ? prompt : String(prompt ?? '');
  if (mode === 'readonly') return `${text}${READONLY_PROMPT_SUFFIX}`;
  return text;
}

/**
 * Parse the first JSON object/array from a text blob. Tolerates surrounding
 * log lines and ```json fenced blocks.
 */
export function parseJsonLoose(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ]) {
    const start = trimmed.indexOf(open);
    if (start < 0) continue;
    const end = trimmed.lastIndexOf(close);
    if (end <= start) continue;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      // try next delimiter
    }
  }
  return null;
}

/**
 * Parse newline-delimited JSON. Falls back to a single (possibly pretty-printed)
 * JSON object if no individual line parsed.
 */
export function parseJsonLines(text) {
  if (typeof text !== 'string') return [];
  const events = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || (line[0] !== '{' && line[0] !== '[')) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object') events.push(value);
    } catch {
      // ignore non-JSON log lines emitted alongside NDJSON
    }
  }
  if (events.length === 0) {
    const single = parseJsonLoose(text);
    if (single && typeof single === 'object') events.push(single);
  }
  return events;
}

export function getByPath(obj, dotPath) {
  if (!dotPath || typeof dotPath !== 'string') return undefined;
  let current = obj;
  for (const part of dotPath.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current) && /^\d+$/.test(part)) current = current[Number(part)];
    else if (typeof current === 'object') current = current[part];
    else return undefined;
  }
  return current;
}

export function extractStringAtPaths(obj, paths) {
  for (const p of paths) {
    const v = getByPath(obj, p);
    if (typeof v === 'string' && v.trim()) return v;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

/**
 * Breadth-first search for the first string/number value stored under one of
 * the given key names. Used to pull session ids out of heterogeneous CLI events.
 */
export function deepFindValue(obj, keys, { maxDepth = 5 } = {}) {
  const keySet = new Set(keys);
  const queue = [{ value: obj, depth: 0 }];
  let head = 0;
  while (head < queue.length) {
    const { value, depth } = queue[head++];
    if (!value || typeof value !== 'object' || depth > maxDepth) continue;
    const entries = Array.isArray(value)
      ? value.map((v, i) => [String(i), v])
      : Object.entries(value);
    for (const [k, v] of entries) {
      if (keySet.has(k) && (typeof v === 'string' || typeof v === 'number')) {
        const s = String(v).trim();
        if (s) return s;
      }
    }
    for (const [, v] of entries) {
      if (v && typeof v === 'object') queue.push({ value: v, depth: depth + 1 });
    }
  }
  return '';
}

export function coerceToString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return '';
}

export function firstNonEmptyString(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

export function firstNonEmptyLine(text) {
  if (typeof text !== 'string') return '';
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

export function toErrorMessage(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && typeof err.message === 'string') return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
