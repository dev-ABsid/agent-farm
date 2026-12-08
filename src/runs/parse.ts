import type { ParseStreamLine, RunProvider, StreamUpdate } from '../core/contracts-s2.ts';
import type { TokenCounts } from '../core/types.ts';

const MAX_SUMMARY = 80;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function parseTokens(u: Record<string, unknown>): TokenCounts {
  return {
    in: num(u.input_tokens ?? u.inputTokens),
    out: num(u.output_tokens ?? u.outputTokens),
    cacheRead: num(
      u.cache_read_input_tokens ??
        u.cache_read_tokens ??
        u.cached_input_tokens ??
        u.cacheReadTokens,
    ),
    cacheWrite: num(
      u.cache_creation_input_tokens ??
        u.cache_write_tokens ??
        u.cache_write_input_tokens ??
        u.cacheWriteTokens,
    ),
  };
}

function summarizeTool(name: string, params: Record<string, unknown>): string {
  // farm browser calls: the board shows that the agent browsed and where, never the search words
  const web = `${name} ${str(params.ToolName) ?? ''} ${str(params.toolName) ?? ''} ${str(params.name) ?? ''}`.toLowerCase();
  if (web.includes('browser_search')) return '🌐 browser search';
  if (web.includes('browser_open')) {
    const args = isRecord(params.Arguments) ? params.Arguments : isRecord(params.args) ? params.args : isRecord(params.arguments) ? params.arguments : params;
    try { return `🌐 browser open ${new URL(String(args.url ?? '')).hostname}`.slice(0, MAX_SUMMARY); } catch { return '🌐 browser open'; }
  }
  const filePath =
    str(params.file_path) ??
    str(params.path) ??
    str(params.Path) ??
    str(params.TargetFile) ??
    str(params.AbsolutePath) ??
    str(params.DirectoryPath) ??
    str(params.notebook_path);
  const command = str(params.command) ?? str(params.CommandLine) ?? str(params.cmd);
  const query =
    str(params.query) ??
    str(params.Query) ??
    str(params.pattern) ??
    str(params.Pattern) ??
    str(params.url) ??
    str(params.Url);

  const lower = name.toLowerCase();
  let raw: string;
  if (command && (lower === 'bash' || lower === 'run_command' || lower === 'command_execution' || lower === 'shell')) {
    raw = `run: ${oneLine(command)}`;
  } else if (filePath && (lower === 'read' || lower === 'read_file' || lower === 'view_file')) {
    raw = `read ${oneLine(filePath)}`;
  } else if (
    filePath &&
    (lower === 'edit' || lower === 'replace_file_content' || lower === 'multi_replace_file_content')
  ) {
    raw = `edit ${oneLine(filePath)}`;
  } else if (filePath && (lower === 'write' || lower === 'write_to_file')) {
    raw = `write ${oneLine(filePath)}`;
  } else if (command) {
    raw = `${name}: ${oneLine(command)}`;
  } else if (filePath) {
    raw = `${name} ${oneLine(filePath)}`;
  } else if (query) {
    raw = `${name} ${oneLine(query)}`;
  } else {
    raw = name;
  }

  return raw.slice(0, MAX_SUMMARY);
}

function parseClaude(obj: Record<string, unknown>): StreamUpdate[] {
  const type = str(obj.type);
  if (type === 'system' && obj.subtype === 'init') {
    const sessionId = str(obj.session_id);
    const transcriptPath = str(obj.transcript_path);
    return [{
      kind: 'init',
      ...(sessionId ? { sessionId } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
    }];
  }

  if (type === 'stream_event' && isRecord(obj.event)) {
    const ev = obj.event;
    if (ev.type === 'content_block_start' && isRecord(ev.content_block) && ev.content_block.type === 'thinking') {
      return [{ kind: 'thinking' }];
    }
    if (ev.type === 'content_block_delta' && isRecord(ev.delta)) {
      if (ev.delta.type === 'thinking_delta') {
        return [{ kind: 'thinking' }];
      }
      if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string' && ev.delta.text.length > 0) {
        return [{ kind: 'text.delta', text: ev.delta.text }];
      }
    }
    return [];
  }

  if (type === 'assistant' && isRecord(obj.message) && Array.isArray(obj.message.content)) {
    const out: StreamUpdate[] = [];
    for (const block of obj.message.content) {
      if (isRecord(block) && block.type === 'tool_use') {
        const name = str(block.name) ?? 'tool';
        const input = isRecord(block.input) ? block.input : {};
        out.push({ kind: 'tool.start', tool: { name, summary: summarizeTool(name, input) } });
      }
    }
    return out;
  }

  if (type === 'user' && isRecord(obj.message) && Array.isArray(obj.message.content)) {
    const out: StreamUpdate[] = [];
    for (const block of obj.message.content) {
      if (isRecord(block) && block.type === 'tool_result') {
        out.push({ kind: 'tool.end' });
      }
    }
    return out;
  }

  if (type === 'result') {
    const sessionId = str(obj.session_id);
    const text = typeof obj.result === 'string' ? obj.result : undefined;
    const tokens = isRecord(obj.usage) ? parseTokens(obj.usage) : undefined;
    const out: StreamUpdate[] = [
      {
        kind: 'result',
        ...(text !== undefined ? { text } : {}),
        ...(tokens ? { tokens } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    ];
    if (obj.is_error === true || (typeof obj.subtype === 'string' && obj.subtype !== 'success')) {
      const errs = Array.isArray(obj.errors)
        ? str(obj.errors.filter((x): x is string => typeof x === 'string').join('; '))
        : undefined;
      const err = str(obj.error) ?? str(obj.result) ?? errs ?? str(obj.subtype) ?? 'error';
      out.push({ kind: 'error', error: err });
    }
    return out;
  }

  return [];
}

function parseAgy(obj: Record<string, unknown>): StreamUpdate[] {
  const event = str(obj.event);
  if (event === 'init') {
    const sessionId = str(obj.conversation_id);
    return [sessionId ? { kind: 'init', sessionId } : { kind: 'init' }];
  }

  if (event === 'step_update' && isRecord(obj.step_update)) {
    const su = obj.step_update;
    if (su.step_type === 'tool') {
      const info = isRecord(su.tool_info) ? su.tool_info : undefined;
      const name = str(su.tool_name) ?? (info ? str(info.name) : undefined) ?? 'tool';
      const params = info && isRecord(info.parameters) ? info.parameters : {};
      const tool = { name, summary: summarizeTool(name, params) };
      if (su.state === 'ACTIVE') return [{ kind: 'tool.start', tool }];
      if (su.state === 'DONE') return [{ kind: 'tool.end', tool }];
      return [];
    }
    if (su.step_type === 'agent_response') {
      const out: StreamUpdate[] = [];
      if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
        out.push({ kind: 'text.delta', text: su.text_delta });
      }
      if (isRecord(su.usage)) {
        out.push({ kind: 'usage', tokens: parseTokens(su.usage) });
      }
      return out;
    }
    if (su.step_type === 'thinking') {
      return [{ kind: 'thinking' }];
    }
    return [];
  }

  if (event === 'result' && isRecord(obj.result)) {
    const res = obj.result;
    const sessionId = str(res.conversation_id) ?? str(obj.conversation_id);
    const text = typeof res.response === 'string' ? res.response : undefined;
    const tokens = isRecord(res.usage) ? parseTokens(res.usage) : undefined;
    const out: StreamUpdate[] = [
      {
        kind: 'result',
        ...(text !== undefined ? { text } : {}),
        ...(tokens ? { tokens } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    ];
    if (typeof res.status === 'string' && res.status !== 'SUCCESS') {
      out.push({ kind: 'error', error: str(res.error) ?? str(res.message) ?? res.status });
    }
    return out;
  }

  if (event === 'error') {
    return [{ kind: 'error', error: str(obj.error) ?? str(obj.message) ?? 'error' }];
  }

  return [];
}

function parseCursor(obj: Record<string, unknown>): StreamUpdate[] {
  const type = str(obj.type);
  if (type === 'system' && obj.subtype === 'init') {
    const sessionId = str(obj.session_id);
    const transcriptPath = str(obj.transcript_path);
    return [{
      kind: 'init',
      ...(sessionId ? { sessionId } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
    }];
  }

  if (type === 'tool_call' && isRecord(obj.tool_call)) {
    const keys = Object.keys(obj.tool_call);
    const key = keys.find((k) => k.endsWith('ToolCall')) ?? keys[0];
    const name = key ? (key.endsWith('ToolCall') ? key.slice(0, -'ToolCall'.length) : key) : 'tool';
    const entry = key && isRecord(obj.tool_call[key]) ? obj.tool_call[key] : {};
    const args = isRecord(entry.args) ? entry.args : {};
    const tool = { name, summary: summarizeTool(name, args) };
    if (obj.subtype === 'started') return [{ kind: 'tool.start', tool }];
    if (obj.subtype === 'completed') return [{ kind: 'tool.end', tool }];
    return [];
  }

  if (type === 'assistant' && isRecord(obj.message) && Array.isArray(obj.message.content)) {
    const kind = typeof obj.timestamp_ms === 'number' ? 'text.delta' : 'text.full';
    const out: StreamUpdate[] = [];
    for (const block of obj.message.content) {
      if (!isRecord(block)) continue;
      if (block.type === 'thinking') {
        out.push({ kind: 'thinking' });
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        out.push({ kind, text: block.text });
      }
    }
    return out;
  }

  if (type === 'result') {
    const sessionId = str(obj.session_id);
    const text = typeof obj.result === 'string' ? obj.result : undefined;
    const tokens = isRecord(obj.usage) ? parseTokens(obj.usage) : undefined;
    const out: StreamUpdate[] = [
      {
        kind: 'result',
        ...(text !== undefined ? { text } : {}),
        ...(tokens ? { tokens } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    ];
    if (obj.is_error === true) {
      out.push({ kind: 'error', error: str(obj.error) ?? str(obj.result) ?? 'error' });
    }
    return out;
  }

  return [];
}

function parseMiraiToolItem(item: Record<string, unknown>): { name: string; summary: string } | undefined {
  const itemType = str(item.type);
  if (!itemType) return undefined;

  if (itemType === 'command_execution') {
    const cmd = str(item.command);
    return {
      name: 'command_execution',
      summary: summarizeTool('command_execution', cmd ? { command: cmd } : {}),
    };
  }

  if (itemType === 'file_change') {
    const first = Array.isArray(item.changes) && isRecord(item.changes[0]) ? item.changes[0] : undefined;
    const filePath = first ? str(first.path) : undefined;
    const changeKind = first ? str(first.kind) : undefined;
    const verb = changeKind === 'add' ? 'write' : 'edit';
    return {
      name: 'file_change',
      summary: summarizeTool(verb, filePath ? { path: filePath } : {}),
    };
  }

  if (
    itemType === 'custom_tool_call' ||
    itemType === 'function_call' ||
    itemType === 'mcp_tool_call' ||
    itemType === 'tool_call' ||
    itemType === 'web_search'
  ) {
    const toolName = str(item.name) ?? str(item.tool) ?? str(item.tool_name) ?? itemType;
    let params: Record<string, unknown> = {};
    if (isRecord(item.input)) params = item.input;
    else if (isRecord(item.arguments)) params = item.arguments;
    else if (isRecord(item.params)) params = item.params;
    else if (isRecord(item.args)) params = item.args;
    else if (typeof item.arguments === 'string' && item.arguments.trim()) {
      try {
        const parsed = JSON.parse(item.arguments);
        params = isRecord(parsed) ? parsed : { command: item.arguments };
      } catch {
        params = { command: item.arguments };
      }
    } else if (str(item.query)) {
      params = { query: item.query };
    } else if (str(item.command)) {
      params = { command: item.command };
    }
    return { name: toolName, summary: summarizeTool(toolName, params) };
  }

  return undefined;
}

function parseMirai(obj: Record<string, unknown>): StreamUpdate[] {
  const type = str(obj.type);
  if (type === 'thread.started') {
    const sessionId = str(obj.thread_id);
    return [sessionId ? { kind: 'init', sessionId } : { kind: 'init' }];
  }

  if (type === 'item.started' && isRecord(obj.item)) {
    if (obj.item.type === 'reasoning') return [{ kind: 'thinking' }];
    const tool = parseMiraiToolItem(obj.item);
    if (tool) return [{ kind: 'tool.start', tool }];
    return [];
  }

  if (type === 'item.completed' && isRecord(obj.item)) {
    const tool = parseMiraiToolItem(obj.item);
    if (tool) return [{ kind: 'tool.end', tool }];
    if (obj.item.type === 'agent_message' && typeof obj.item.text === 'string') {
      return [{ kind: 'text.full', text: obj.item.text }];
    }
    if (isRecord(obj.item.usage)) {
      return [{ kind: 'usage', tokens: parseTokens(obj.item.usage) }];
    }
    return [];
  }

  if (type === 'token_count' || type === 'usage') {
    const u = isRecord(obj.usage)
      ? obj.usage
      : isRecord(obj.info) && isRecord(obj.info.total_token_usage)
        ? obj.info.total_token_usage
        : obj;
    return [{ kind: 'usage', tokens: parseTokens(u) }];
  }

  if (type === 'turn.completed') {
    const tokens = isRecord(obj.usage) ? parseTokens(obj.usage) : undefined;
    return tokens
      ? [{ kind: 'usage', tokens }, { kind: 'result', tokens }]
      : [{ kind: 'result' }];
  }

  if (type === 'turn.failed') {
    const err =
      (isRecord(obj.error) ? str(obj.error.message) : str(obj.error)) ??
      str(obj.message) ??
      'turn.failed';
    return [{ kind: 'error', error: err }];
  }

  if (type === 'error') {
    const err =
      str(obj.message) ??
      (isRecord(obj.error) ? str(obj.error.message) : str(obj.error)) ??
      'error';
    return [{ kind: 'error', error: err }];
  }

  return [];
}

/** Lines printed by src/runs/muse-ask.ts. */
function parseMuse(obj: Record<string, unknown>): StreamUpdate[] {
  const type = str(obj.type);
  if (type === 'init') return [{ kind: 'init' }];
  if (type === 'text') return typeof obj.text === 'string' ? [{ kind: 'text.delta', text: obj.text }] : [];
  if (type === 'progress') return [{ kind: 'thinking', ...(typeof obj.text === 'string' ? { text: obj.text } : {}) }];
  if (type === 'result') return [{ kind: 'result', text: typeof obj.text === 'string' ? obj.text : '' }];
  if (type === 'error') return [{ kind: 'error', error: str(obj.error) ?? 'error' }];
  return [];
}

const PARSERS: Record<RunProvider, (obj: Record<string, unknown>) => StreamUpdate[]> = {
  muse: parseMuse,
  claude: parseClaude,
  agy: parseAgy,
  agy2: parseAgy,
  cursor: parseCursor,
  mirai: parseMirai,
  gpt: parseMirai,
};

/** Parse one stdout line of a provider's JSON stream into 0..n normalized updates without throwing. */
export const parseStreamLine: ParseStreamLine = (provider, line) => {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];

  const handler = PARSERS[provider];
  if (!handler) return [];
  try {
    return handler(parsed);
  } catch {
    return [];
  }
};
