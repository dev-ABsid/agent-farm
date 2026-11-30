import path from 'node:path';
import type { BuildArgv } from '../core/contracts-s2.ts';

const MAX_PROMPT_BYTES = 100 * 1024;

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
        '--no-session-persistence',
      ];
      if (spec.mode === 'text') {
        args.push('--tools', '', '--strict-mcp-config');
      } else if (spec.mode === 'read') {
        args.push('--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'Edit,Write,NotebookEdit,Bash');
      } else if (spec.mode === 'research') {
        // the bwrap sandbox keeps everything but the research dir read-only
        args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Grep,Glob,WebSearch,WebFetch,Bash');
      } else {
        // builders/testers must be able to run commands (tests, screenshots), like agy/cursor/codex runs can
        args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Bash');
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
      ];
      if (spec.mode === 'text') {
        args.push('--mode', 'plan');
      }
      args.push('-p', spec.mode === 'read' ? `Read-only: you may read and search files; do not edit files or run commands that change anything.\n\n${spec.prompt}`
        : spec.mode === 'research' ? `Research mode: you may search the web and write only inside ${spec.sandbox?.writable?.[0] ?? 'the research dir'}; do not change any other file.\n\n${spec.prompt}` : spec.prompt);
      return { cmd, args, env };
    }

    case 'cursor': {
      const args = [
        '-p',
        '--trust',
        '--workspace',
        spec.cwd,
        '--model',
        spec.model,
        '--output-format',
        'stream-json',
        '--stream-partial-output',
      ];
      if (spec.mode === 'text' || spec.mode === 'read' || spec.mode === 'research') {
        args.push('--mode', 'ask');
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
        args: [
          'exec',
          '--json',
          ...(spec.effort ? ['-c', `model_reasoning_effort=${spec.effort === 'max' ? 'xhigh' : spec.effort}`] : []),
          '-m',
          spec.model,
          // research runs inside our bwrap (filesystem read-only except the research dir); codex's own sandbox can't nest there
          ...(spec.mode === 'research' && spec.sandbox
            ? ['--dangerously-bypass-approvals-and-sandbox', '-c', 'tools.web_search=true']
            : ['--sandbox', spec.mode === 'tools' || spec.mode === 'research' ? 'workspace-write' : 'read-only']),
          '--skip-git-repo-check',
          '-C',
          spec.cwd,
          spec.prompt,
        ],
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
        args: [
          'exec',
          '--json',
          '-c',
          'model_provider="openai"',
          ...(spec.effort ? ['-c', `model_reasoning_effort=${spec.effort === 'max' ? 'xhigh' : spec.effort}`] : []),
          '-m',
          spec.model,
          // research runs inside our bwrap (filesystem read-only except the research dir); codex's own sandbox can't nest there
          ...(spec.mode === 'research' && spec.sandbox
            ? ['--dangerously-bypass-approvals-and-sandbox', '-c', 'tools.web_search=true']
            : ['--sandbox', spec.mode === 'tools' || spec.mode === 'research' ? 'workspace-write' : 'read-only']),
          '--skip-git-repo-check',
          '-C',
          spec.cwd,
          spec.prompt,
        ],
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
        env: { ...env, MUSE_TITLE: spec.label || spec.requestId },
      };
    }

    default:
      throw new Error(`Unknown provider: ${String(spec.provider)}`);
  }
};
