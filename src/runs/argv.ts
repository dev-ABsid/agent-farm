import path from 'node:path';
import type { BuildArgv } from '../core/contracts-s2.ts';

const MAX_PROMPT_BYTES = 100 * 1024;
const MCP_SCRIPT = path.join(import.meta.dirname, '../web/mcp.ts');
const FARMWEB_TOOLS = 'mcp__farmweb__browser_search,mcp__farmweb__browser_open';
// the claude.ai Slack connector: Watchtower runs may only read; everything that writes or changes state is denied outright
export const SLACK_READ_TOOLS = new Set(['slack_search_public_and_private', 'slack_search_public', 'slack_read_thread', 'slack_read_channel', 'slack_read_user_profile', 'slack_search_users', 'slack_search_channels']
  .map((t) => `mcp__claude_ai_Slack__${t}`));
const SLACK_WRITE_TOOLS = ['slack_send_message', 'slack_send_message_draft', 'slack_schedule_message', 'slack_add_reaction', 'slack_create_canvas', 'slack_update_canvas',
  'slack_create_conversation', 'slack_create_list', 'slack_add_list_record', 'slack_update_list', 'slack_update_list_record', 'slack_add_list_comment', 'slack_update_list_comment',
  'slack_create_todo', 'slack_update_todo', 'slack_complete_file_upload', 'slack_get_file_upload_url'].map((t) => `mcp__claude_ai_Slack__${t}`).join(',');
const farmwebEnv = (token: string) => ({ FARM_WEB_TOKEN: token, ...(process.env.FARM_URL ? { FARM_URL: process.env.FARM_URL } : {}) });

// codex takes the farm browser as an MCP server through -c; "approve" because exec has no one to ask
function codexBrowser(spec: Parameters<BuildArgv>[0]): string[] {
  if (!spec.browser?.token) return [];
  const env = Object.entries(farmwebEnv(spec.browser.token)).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(',');
  return ['-c', `mcp_servers.farmweb.command=${JSON.stringify(process.execPath)}`, '-c', `mcp_servers.farmweb.args=["--no-warnings",${JSON.stringify(MCP_SCRIPT)}]`,
    '-c', `mcp_servers.farmweb.env={${env}}`, '-c', 'mcp_servers.farmweb.default_tools_approval_mode="approve"'];
}

// `codex exec resume` has no --sandbox or -C: the sandbox goes through -c and the runner spawns in spec.cwd.
function codexArgs(spec: Parameters<BuildArgv>[0], extra: string[]): string[] {
  const effort = spec.effort ? ['-c', `model_reasoning_effort=${spec.effort === 'max' ? 'xhigh' : spec.effort}`] : [];
  const writes = spec.mode === 'tools' || spec.mode === 'research';
  // research runs inside our bwrap (filesystem read-only except the research dir); codex's own sandbox can't nest there
  const bypass = spec.mode === 'research' && spec.sandbox ? ['--dangerously-bypass-approvals-and-sandbox', '-c', 'tools.web_search=true'] : null;
  if (spec.resumeSessionId) {
    return ['exec', 'resume', spec.resumeSessionId, '--json', ...extra, ...effort, ...codexBrowser(spec), '-m', spec.model,
      ...(bypass ?? ['-c', `sandbox_mode="${writes ? 'workspace-write' : 'read-only'}"`]), '--skip-git-repo-check', spec.prompt];
  }
  return ['exec', '--json', ...extra, ...effort, ...codexBrowser(spec), '-m', spec.model,
    ...(bypass ?? ['--sandbox', writes ? 'workspace-write' : 'read-only']), '--skip-git-repo-check', '-C', spec.cwd, spec.prompt];
}

/** Build a shell-free command invocation (binary path, argument array, and env) for a provider run. */
export const buildArgv: BuildArgv = (spec, { home }) => {
  if (Buffer.byteLength(spec.prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error(`Prompt exceeds ${MAX_PROMPT_BYTES} bytes`);
  }
  if (!path.isAbsolute(spec.cwd)) {
    throw new Error(`cwd must be an absolute path: ${spec.cwd}`);
  }
  if (spec.mode !== 'text' && spec.mode !== 'read' && spec.mode !== 'research' && spec.mode !== 'tools') {
    throw new Error(`Invalid mode: ${String(spec.mode)}`);
  }

  const env: Record<string, string> = { NO_COLOR: '1' };

  switch (spec.provider) {
    case 'claude': {
      const args = [
        '-p',
        spec.prompt,
        '--model',
        spec.model,
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        // sessions are kept so `farm say` / `farm pause` can resume them; only chat-only runs (meetings, Moonshot, Watchtower) stay throwaway
        ...(spec.keepSession || spec.resumeSessionId || spec.mode !== 'text' ? [] : ['--no-session-persistence']),
        ...(spec.resumeSessionId ? ['--resume', spec.resumeSessionId] : []),
      ];
      const web = spec.browser?.token ? `,${FARMWEB_TOOLS}` : '';
      const slack = spec.mode === 'text' ? (spec.slackTools ?? []).filter((t) => SLACK_READ_TOOLS.has(t)) : [];
      if (slack.length) {
        // only ToolSearch (it waits for a connector that is still connecting); of the claude.ai connectors only these Slack reads are allowed (-p denies the rest)
        args.push('--tools', 'ToolSearch', '--allowedTools', ['ToolSearch', ...slack].join(','), '--disallowedTools', SLACK_WRITE_TOOLS);
      } else if (spec.mode === 'text') {
        args.push('--tools', '', '--strict-mcp-config', ...(web ? ['--allowedTools', FARMWEB_TOOLS] : []));
      } else if (spec.mode === 'read') {
        args.push('--allowedTools', `Read,Grep,Glob${web}`, '--disallowedTools', 'Edit,Write,NotebookEdit,Bash');
      } else if (spec.mode === 'research') {
        // the bwrap sandbox keeps everything but the research dir read-only
        args.push('--permission-mode', 'acceptEdits', '--allowedTools', `Read,Grep,Glob,WebSearch,WebFetch,Bash${web}`);
      } else {
        // builders/testers must be able to run commands and search the web, like agy/cursor/codex runs can
        args.push('--permission-mode', 'acceptEdits', '--allowedTools', `Bash,WebSearch,WebFetch${web}`);
      }
      if (spec.browser?.token) {
        args.push('--mcp-config', JSON.stringify({ mcpServers: { farmweb: { command: process.execPath, args: ['--no-warnings', MCP_SCRIPT], env: farmwebEnv(spec.browser.token) } } }));
      }
      if (spec.effort) args.push('--effort', spec.effort);
      if (spec.appendSystemFile) {
        args.push('--append-system-prompt-file', spec.appendSystemFile);
      }
      if (spec.claudeConfigDir) {
        env.CLAUDE_CONFIG_DIR = spec.claudeConfigDir;
      }
      return {
        cmd: path.join(home, '.local/bin/claude'),
        args,
        env,
      };
    }

    case 'agy':
    case 'agy2': {
      const cmd =
        spec.provider === 'agy'
          ? path.join(home, '.gemini/bin/agy')
          : path.join(home, '.local/bin/agy2');
      const args = [
        '--model',
        spec.model,
        '--output-format',
        'stream-json',
        '--print-timeout',
        '0',
        ...(spec.resumeSessionId ? ['--conversation', spec.resumeSessionId] : []),
      ];
      // plan mode cannot call tools, so chat-only runs that have the browser run normally with a chat-only instruction
      if (spec.mode === 'text' && !spec.browser?.token) {
        args.push('--mode', 'plan');
      } else if (spec.browser?.token) {
        // farmweb is registered in agy's own MCP config (see web/service.ts); it reads the token from this run's env
        args.push('--settings', JSON.stringify({ permissions: { allow: ['mcp(farmweb/*)'] } }));
        Object.assign(env, farmwebEnv(spec.browser.token));
      }
      args.push('-p', spec.mode === 'text' ? (spec.browser?.token ? `Chat only: do not create, edit or delete any file and do not run commands. You may use the browser_search and browser_open tools.\n\n${spec.prompt}` : spec.prompt)
        : spec.mode === 'read' ? `Read-only: you may read and search files; do not edit files or run commands that change anything.\n\n${spec.prompt}`
        : spec.mode === 'research' ? `Research mode: you may search the web and write only inside ${spec.sandbox?.writable?.[0] ?? spec.cwd}; do not change any other file.\n\n${spec.prompt}` : spec.prompt);
      return { cmd, args, env };
    }

    case 'cursor': {
      // with the browser, cursor works from a farm workspace holding the farmweb config, and reads the project via --add-dir
      const cursorDir = spec.browser?.token ? spec.browser.cursorDir : undefined;
      const args = [
        '-p',
        '--trust',
        '--workspace',
        cursorDir ?? spec.cwd,
        ...(cursorDir ? ['--add-dir', spec.cwd, '--approve-mcps'] : []),
        '--model',
        spec.model,
        '--output-format',
        'stream-json',
        '--stream-partial-output',
        ...(spec.resumeSessionId ? ['--resume', spec.resumeSessionId] : []),
      ];
      if (spec.mode === 'text' || spec.mode === 'read' || spec.mode === 'research') {
        // ask mode stays read-only; research also needs --force or cursor rejects its own web searches in -p
        args.push('--mode', 'ask', ...(spec.mode === 'research' || cursorDir ? ['--force'] : []));
      } else {
        args.push('--force');
      }
      args.push(spec.prompt);
      return {
        cmd: path.join(home, '.local/bin/cursor-agent'),
        args,
        env,
      };
    }

    case 'mirai': {
      return {
        cmd: path.join(home, '.local/bin/codex-mirai'),
        args: codexArgs(spec, []),
        env,
      };
    }

    case 'gpt': {
      // npm installs codex next to the node that runs farmd; CODEX_BIN overrides.
      const codexBin = process.env.CODEX_BIN || path.join(path.dirname(process.execPath), 'codex');
      const codexDir = path.dirname(codexBin);
      const curPath = process.env.PATH || '';
      env.PATH = curPath ? `${codexDir}${path.delimiter}${curPath}` : codexDir;
      env.CODEX_HOME = spec.codexHome || path.join(home, '.codex');
      return {
        cmd: codexBin,
        args: codexArgs(spec, ['-c', 'model_provider="openai"']),
        env,
      };
    }

    case 'muse': {
      // tools = coding agent inside Muse's own cloud VM (muse-code.ts); text/read = research chat (muse-ask.ts).
      if (spec.mode === 'tools') {
        return {
          cmd: process.execPath,
          args: ['--no-warnings', path.join(import.meta.dirname, 'muse-code.ts'), '--', spec.prompt],
          env: { ...env, MUSE_TITLE: spec.label || spec.requestId, MUSE_JOB: spec.requestId, MUSE_MAX_MS: String(spec.timeoutMs ?? 1_800_000) },
        };
      }
      // Muse is a remote web agent: in chat it never sees this machine's files.
      const note = spec.mode === 'read'
        ? 'Note: you are Meta Muse and cannot see the local repository or any files on this machine. Work from the text below and your own online research; say so when a claim needs the code checked.\n\n'
        : '';
      return {
        cmd: process.execPath,
        args: ['--no-warnings', path.join(import.meta.dirname, 'muse-ask.ts'), '--', note + spec.prompt],
        // stop waiting a little before the runner's own timeout so the answer so far is still returned
        env: { ...env, MUSE_TITLE: spec.label || spec.requestId, MUSE_MAX_MS: String(Math.max(60_000, (spec.timeoutMs ?? 600_000) - 30_000)) },
      };
    }

    default:
      throw new Error(`Unknown provider: ${String(spec.provider)}`);
  }
};
