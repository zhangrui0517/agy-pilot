import { StringDecoder } from 'node:string_decoder';

export const SERVER_INSTRUCTIONS =
  'AGY Pilot MCP server: route coding tasks to external CLI agents (Claude Code, Codex, OpenCode, Gemini, Qwen, Aider or custom CLIs) via dispatch_task / resume_task / wait_task / cancel_task, query delegation history read-only via list_tasks / list_sessions, and manage configuration via get_config / set_config / register_custom_agent / remove_custom_agent. When a long task returns status="running" with a taskId, call wait_task({ taskId }) to continue waiting safely under the 3-minute MCP call timeout. Use the agy-pilot skill for the full orchestration workflow.';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toMcpToolDefinition(def) {
  const tool = {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
  };
  if (typeof def.title === 'string' && def.title.trim()) tool.title = def.title;
  if (isPlainObject(def.annotations)) tool.annotations = def.annotations;
  return tool;
}

/**
 * Create a newline-delimited JSON-RPC 2.0 MCP server over stdio.
 * Only JSON-RPC frames are ever written to `output`; diagnostics go to `logger` (stderr).
 */
export function createMcpServer({
  name = 'agy-pilot',
  version = '0.4.0',
  definitions = [],
  callTool,
  onClose,
  input = process.stdin,
  output = process.stdout,
  logger = (msg) => process.stderr.write(`${msg}\n`),
}) {
  const toolNames = new Set(definitions.map((d) => d.name));
  const inFlight = new Map();

  function send(message) {
    try {
      output.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      logger(`[agy-pilot] failed to write response: ${err?.message || err}`);
    }
  }

  function sendResult(id, result) {
    send({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    send({ jsonrpc: '2.0', id: id === undefined ? null : id, error });
  }

  async function handleMessage(msg) {
    if (Array.isArray(msg)) {
      if (msg.length === 0) {
        sendError(null, -32600, 'Invalid Request: empty batch');
        return;
      }
      for (const item of msg) await handleMessage(item);
      return;
    }
    if (!isPlainObject(msg)) {
      sendError(null, -32600, 'Invalid Request');
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const id = hasId ? msg.id : null;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (hasId) sendError(id, -32600, 'Invalid Request: expected JSON-RPC 2.0 with a method string');
      return;
    }
    const { method } = msg;
    const params = msg.params === undefined ? {} : msg.params;

    if (hasId && !['string', 'number', 'null'].includes(typeof id)) {
      sendError(null, -32600, 'Invalid Request: id must be a string, number, or null');
      return;
    }

    try {
      switch (method) {
        case 'initialize': {
          if (!hasId) return;
          const requested =
            isPlainObject(params) && typeof params.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : '2024-11-05';
          sendResult(id, {
            protocolVersion: requested,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name, version },
            instructions: SERVER_INSTRUCTIONS,
          });
          return;
        }
        case 'notifications/initialized':
          // Notifications never receive a response.
          return;
        case 'notifications/cancelled': {
          if (isPlainObject(params) && Object.prototype.hasOwnProperty.call(params, 'requestId')) {
            const controller = inFlight.get(params.requestId);
            if (controller) {
              inFlight.delete(params.requestId);
              try {
                controller.abort();
              } catch {
                // ignore abort errors
              }
            }
          }
          return;
        }
        case 'ping':
          if (hasId) sendResult(id, {});
          return;
        case 'tools/list':
          if (hasId) {
            sendResult(id, {
              tools: definitions.map((def) => toMcpToolDefinition(def)),
            });
          }
          return;
        case 'tools/call': {
          if (!hasId) return;
          if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
            sendError(id, -32602, 'Invalid params: "name" must be a non-empty string');
            return;
          }
          const toolName = params.name.trim();
          if (!toolNames.has(toolName)) {
            sendError(id, -32602, `Unknown tool: ${toolName}`);
            return;
          }
          const rawArgs = params.arguments;
          if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
            sendError(id, -32602, 'Invalid params: "arguments" must be an object');
            return;
          }
          if (typeof callTool !== 'function') {
            sendError(id, -32603, 'Internal error: tool executor is not configured');
            return;
          }
          const controller = new AbortController();
          inFlight.set(id, controller);
          const progressToken =
            isPlainObject(params._meta) &&
            (typeof params._meta.progressToken === 'string' ||
              typeof params._meta.progressToken === 'number')
              ? params._meta.progressToken
              : undefined;
          const sendProgress =
            progressToken === undefined
              ? undefined
              : ({ progress, total, message } = {}) => {
                  if (controller.signal.aborted) return;
                  const payload = { progressToken, progress: Number.isFinite(progress) ? progress : 0 };
                  if (Number.isFinite(total)) payload.total = total;
                  if (typeof message === 'string' && message) payload.message = message;
                  send({ jsonrpc: '2.0', method: 'notifications/progress', params: payload });
                };

          let result;
          try {
            result = await callTool(toolName, rawArgs || {}, {
              progressToken,
              sendProgress,
              signal: controller.signal,
            });
          } finally {
            inFlight.delete(id);
          }
          if (controller.signal.aborted) return;
          if (result && Array.isArray(result.content)) {
            const response = { content: result.content };
            if (result.isError) response.isError = true;
            sendResult(id, response);
          } else {
            sendResult(id, {
              content: [
                { type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result ?? '') },
              ],
            });
          }
          return;
        }
        default:
          if (hasId) sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      logger(`[agy-pilot] error handling ${method}: ${err?.stack || err?.message || err}`);
      if (hasId) {
        const code = typeof err?.code === 'number' && err.code <= -32000 ? err.code : -32603;
        sendError(id, code, err?.message || 'Internal error');
      }
    }
  }

  function handleLine(rawLine) {
    let line = rawLine;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) return Promise.resolve();
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error: invalid JSON');
      return Promise.resolve();
    }
    return handleMessage(msg).catch((err) => {
      logger(`[agy-pilot] unexpected error: ${err?.stack || err?.message || err}`);
    });
  }

  function start() {
    return new Promise((resolve) => {
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      let closed = false;
      const pending = new Set();

      const track = (line) => {
        const p = Promise.resolve(handleLine(line)).finally(() => pending.delete(p));
        pending.add(p);
      };

      const finish = () => {
        if (closed) return;
        closed = true;
        for (const controller of inFlight.values()) {
          try {
            controller.abort();
          } catch {
            // ignore
          }
        }
        inFlight.clear();
        if (typeof onClose === 'function') {
          try {
            onClose();
          } catch (err) {
            logger(`[agy-pilot] onClose error: ${err?.message || err}`);
          }
        }
        Promise.allSettled([...pending]).then(() => resolve());
      };

      const drain = (flushAll) => {
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          track(line);
        }
        if (flushAll && buffer.length > 0) {
          const tail = buffer;
          buffer = '';
          track(tail);
        }
      };

      input.on('data', (chunk) => {
        buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        drain(false);
      });
      input.on('end', () => {
        buffer += decoder.end();
        drain(true);
        finish();
      });
      input.on('close', () => {
        drain(true);
        finish();
      });
      input.on('error', (err) => {
        logger(`[agy-pilot] stdin error: ${err?.message || err}`);
        finish();
      });
    });
  }

  return { start, handleLine, handleMessage };
}
