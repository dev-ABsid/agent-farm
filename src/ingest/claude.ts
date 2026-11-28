import crypto from 'node:crypto';
import path from 'node:path';
import type { MapClaudeHook } from '../core/contracts.ts';
import type { AgentEvent, EventKind } from '../core/types.ts';

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function collapseOneLine(s: string, maxLen: number): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function firstLine(s: string, maxLen: number): string {
  const idx = s.search(/\r?\n/);
  const line = idx === -1 ? s : s.slice(0, idx);
  return line.trim().slice(0, maxLen);
}

function relPath(filePath: string, cwd?: string): string {
  if (!cwd) return filePath;
  const rel = path.posix.relative(cwd, filePath);
  if (rel === '') return '.';
  if (!rel.startsWith('..') && !path.posix.isAbsolute(rel)) return rel;
  return filePath;
}

function extractFiles(toolInput: Record<string, unknown>, cwd?: string): string[] | undefined {
  const seen = new Set<string>();
  for (const key of ['file_path', 'path', 'notebook_path']) {
    const raw = str(toolInput[key]);
    if (raw) seen.add(relPath(raw, cwd));
  }
  return seen.size > 0 ? [...seen] : undefined;
}

function summarizeTool(toolName: string, toolInput: Record<string, unknown>, cwd?: string): string {
  let out: string;
  switch (toolName) {
    case 'Read':
    case 'Edit':
    case 'Write': {
      const p = str(toolInput.file_path) ?? str(toolInput.path) ?? str(toolInput.notebook_path);
      out = p ? `${toolName} ${relPath(p, cwd)}` : toolName;
      break;
    }
    case 'Bash': {
      const cmd = str(toolInput.command);
      out = cmd ? `Bash: ${firstLine(cmd, 74)}` : 'Bash';
      break;
    }
    case 'Grep': {
      const pat = str(toolInput.pattern);
      out = pat ? `Grep "${collapseOneLine(pat, 70)}"` : 'Grep';
      break;
    }
    case 'Glob': {
      const pat = str(toolInput.pattern);
      out = pat ? `Glob ${collapseOneLine(pat, 75)}` : 'Glob';
      break;
    }
    case 'Agent': {
      const label = str(toolInput.subagent_type) ?? str(toolInput.description);
      out = label ? `Agent: ${collapseOneLine(label, 73)}` : 'Agent';
      break;
    }
    case 'WebFetch': {
      const rawUrl = str(toolInput.url);
      if (rawUrl) {
        try {
          out = `WebFetch ${new URL(rawUrl).host}`;
        } catch {
          out = `WebFetch ${collapseOneLine(rawUrl, 71)}`;
        }
      } else {
        out = 'WebFetch';
      }
      break;
    }
    default:
      out = toolName;
      break;
  }
  return out.slice(0, 80);
}

const SIMPLE_EVENT_MAP: Record<string, EventKind> = {
  SessionStart: 'session.start',
  SubagentStart: 'subagent.start',
  SubagentStop: 'subagent.stop',
  Stop: 'turn.stop',
  PreCompact: 'compact',
  SessionEnd: 'session.end',
};

/** Pure: map a Claude Code hook payload to 0..n normalized AgentEvents. */
export const mapClaudeHook: MapClaudeHook = (payload, ctx) => {
  if (!isRecord(payload)) return [];

  const hookName = str(payload.hook_event_name);
  const sessionId = str(payload.session_id);
  if (!hookName || !sessionId) return [];

  const agentId = str(payload.agent_id);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || (payload.agent_id !== undefined && (!agentId || !/^[A-Za-z0-9_-]{1,128}$/.test(agentId)))) return [];
  const agentType = str(payload.agent_type);
  const cwd = str(payload.cwd);
  const model = str(payload.model);
  const promptId = str(payload.prompt_id) ?? '';
  const toolUseId = str(payload.tool_use_id);
  const toolName = str(payload.tool_name);
  const toolInput = isRecord(payload.tool_input) ? payload.tool_input : {};

  let kind: EventKind | undefined;
  let text: string | undefined;
  let error: string | undefined;
  let tool: AgentEvent['tool'];
  let isToolUseEvent = false;
  let notifType = '';

  if (hookName in SIMPLE_EVENT_MAP) {
    kind = SIMPLE_EVENT_MAP[hookName];
  } else if (hookName === 'UserPromptSubmit') {
    kind = 'prompt';
    if (typeof payload.prompt === 'string') {
      text = collapseOneLine(payload.prompt, 120);
    }
  } else if (hookName === 'PreToolUse' || hookName === 'PostToolUse' || hookName === 'PostToolUseFailure') {
    isToolUseEvent = true;
    if (hookName === 'PreToolUse') {
      kind = 'tool.pre';
    } else if (hookName === 'PostToolUse') {
      kind = 'tool.post';
    } else {
      kind = payload.is_interrupt === true ? 'tool.post' : 'tool.fail';
      if (kind === 'tool.fail' && typeof payload.error === 'string') {
        error = firstLine(payload.error, 80);
      }
    }
    if (toolName) {
      const files = extractFiles(toolInput, cwd);
      tool = {
        name: toolName,
        ...(toolUseId ? { useId: toolUseId } : {}),
        summary: summarizeTool(toolName, toolInput, cwd),
        ...(files ? { files } : {}),
      };
    }
  } else if (hookName === 'PermissionRequest') {
    kind = 'permission.wait';
    if (toolName) {
      const files = extractFiles(toolInput, cwd);
      tool = {
        name: toolName,
        useId: `perm:${toolName}`,
        summary: summarizeTool(toolName, toolInput, cwd),
        ...(files ? { files } : {}),
      };
    }
  } else if (hookName === 'PermissionDenied') {
    kind = 'permission.clear';
    error = 'denied';
  } else if (hookName === 'Notification') {
    notifType = str(payload.notification_type) ?? '';
    if (notifType === 'permission_prompt') {
      kind = 'permission.wait';
    } else if (notifType === 'idle_prompt') {
      kind = 'notify.idle';
    } else {
      return [];
    }
  } else if (hookName === 'StopFailure') {
    kind = 'turn.fail';
    if (typeof payload.error === 'string') {
      error = firstLine(payload.error, 80);
    }
  } else {
    return [];
  }

  let nativeId: string;
  if (isToolUseEvent) {
    if (toolUseId) {
      nativeId = toolUseId;
    } else {
      const hash = crypto
        .createHash('sha1')
        .update(JSON.stringify([toolName ?? '', toolInput, promptId, agentId ?? '']))
        .digest('hex')
        .slice(0, 12);
      nativeId = `noid:${hash}`;
    }
  } else {
    nativeId = `${promptId}:${agentId ?? 'main'}:${hookName}${hookName === 'Notification' ? `:${notifType}` : ''}`;
  }

  const ev: AgentEvent = {
    id: `claude:${ctx.accountId}:${sessionId}:${kind}:${nativeId}`,
    ts: ctx.now,
    source: 'hook',
    provider: 'claude',
    accountId: ctx.accountId,
    sessionId,
    kind,
  };

  if (agentId) ev.agentId = agentId;
  if (agentType) ev.agentType = agentType;
  if (cwd) ev.cwd = cwd;
  if (model) ev.model = model;
  if (tool) ev.tool = tool;
  if (text !== undefined) ev.text = text;
  if (error !== undefined) ev.error = error;

  return [ev];
};
