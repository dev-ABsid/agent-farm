import path from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildArgv } from '../../src/runs/argv.ts';
import type { RunProvider, RunSpec } from '../../src/core/contracts-s2.ts';

const HOME = '/home/tester';

function makeSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    requestId: 'req-1',
    provider: 'claude',
    model: 'test-model',
    prompt: 'hello world',
    cwd: '/tmp/work',
    accountId: 'claude:default',
    mode: 'text',
    ...overrides,
  };
}

describe('buildArgv', () => {
  it('builds expected cmd, args, and env for every provider x mode', () => {
    const cases: Array<{
      provider: RunProvider;
      mode: 'text' | 'tools';
      expectedCmd: string;
      checkArgs: (args: string[]) => void;
    }> = [
      {
        provider: 'claude',
        mode: 'text',
        expectedCmd: `${HOME}/.local/bin/claude`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            '-p',
            'hello world',
            '--model',
            'test-model',
            '--output-format',
            'stream-json',
            '--verbose',
            '--include-partial-messages',
            '--no-session-persistence',
            '--tools',
            '',
            '--strict-mcp-config',
          ]);
          const idx = args.indexOf('--tools');
          assert.notEqual(idx, -1);
          assert.equal(args[idx + 1], '');
        },
      },
      {
        provider: 'claude',
        mode: 'tools',
        expectedCmd: `${HOME}/.local/bin/claude`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            '-p',
            'hello world',
            '--model',
            'test-model',
            '--output-format',
            'stream-json',
            '--verbose',
            '--include-partial-messages',
            '--no-session-persistence',
            '--permission-mode',
            'acceptEdits',
            '--allowedTools',
            'Bash,WebSearch,WebFetch',
          ]);
          assert.equal(args.includes('--tools'), false);
        },
      },
      {
        provider: 'agy',
        mode: 'text',
        expectedCmd: `${HOME}/.gemini/bin/agy`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            '--model',
            'test-model',
            '--output-format',
            'stream-json',
            '--print-timeout',
            '0',
            '--mode',
            'plan',
            '-p',
            'hello world',
          ]);
          assert.equal(args[args.length - 2], '-p');
          assert.equal(args[args.length - 1], 'hello world');
        },
      },
      {
        provider: 'agy',
        mode: 'tools',
        expectedCmd: `${HOME}/.gemini/bin/agy`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            '--model',
            'test-model',
            '--output-format',
            'stream-json',
            '--print-timeout',
            '0',
            '-p',
            'hello world',
          ]);
          assert.equal(args.includes('--mode'), false);
          assert.equal(args[args.length - 2], '-p');
          assert.equal(args[args.length - 1], 'hello world');
        },
      },
      {
        provider: 'agy2',
        mode: 'text',
        expectedCmd: `${HOME}/.local/bin/agy2`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            '--model',
            'test-model',
            '--output-format',
            'stream-json',
            '--print-timeout',
            '0',
            '--mode',
            'plan',
            '-p',
            'hello world',
          ]);
          assert.equal(args[args.length - 2], '-p');
        },
      },
      {
        provider: 'agy2',
        mode: 'tools',
        expectedCmd: `${HOME}/.local/bin/agy2`,
        checkArgs: (args) => {
          assert.equal(args.includes('--mode'), false);
          assert.equal(args[args.length - 2], '-p');
        },
      },
      {
        provider: 'cursor',
        mode: 'text',
        expectedCmd: `${HOME}/.local/bin/cursor-agent`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            '-p',
            '--trust',
            '--workspace',
            '/tmp/work',
            '--model',
            'test-model',
            '--output-format',
            'stream-json',
            '--stream-partial-output',
            '--mode',
            'ask',
            'hello world',
          ]);
          assert.equal(args.includes('--force'), false);
          assert.equal(args[args.length - 1], 'hello world');
        },
      },
      {
        provider: 'cursor',
        mode: 'tools',
        expectedCmd: `${HOME}/.local/bin/cursor-agent`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            '-p',
            '--trust',
            '--workspace',
            '/tmp/work',
            '--model',
            'test-model',
            '--output-format',
            'stream-json',
            '--stream-partial-output',
            '--force',
            'hello world',
          ]);
          assert.equal(args.includes('--mode'), false);
          assert.equal(args[args.length - 1], 'hello world');
        },
      },
      {
        provider: 'mirai',
        mode: 'text',
        expectedCmd: `${HOME}/.local/bin/codex-mirai`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            'exec',
            '--json',
            '-m',
            'test-model',
            '--sandbox',
            'read-only',
            '--skip-git-repo-check',
            '-C',
            '/tmp/work',
            'hello world',
          ]);
        },
      },
      {
        provider: 'mirai',
        mode: 'tools',
        expectedCmd: `${HOME}/.local/bin/codex-mirai`,
        checkArgs: (args) => {
          assert.deepEqual(args, [
            'exec',
            '--json',
            '-m',
            'test-model',
            '--sandbox',
            'workspace-write',
            '--skip-git-repo-check',
            '-C',
            '/tmp/work',
            'hello world',
          ]);
        },
      },
    ];

    for (const c of cases) {
      const res = buildArgv(makeSpec({ provider: c.provider, mode: c.mode }), { home: HOME });
      assert.equal(res.cmd, c.expectedCmd);
      assert.equal(res.env.NO_COLOR, '1');
      c.checkArgs(res.args);
    }
  });

  it('passes claude optional appendSystemFile and claudeConfigDir', () => {
    const res = buildArgv(
      makeSpec({
        provider: 'claude',
        mode: 'text',
        appendSystemFile: '/tmp/sys.md',
        claudeConfigDir: '/home/tester/.claude-ir',
      }),
      { home: HOME },
    );
    assert.ok(res.args.includes('--append-system-prompt-file'));
    assert.equal(res.args[res.args.indexOf('--append-system-prompt-file') + 1], '/tmp/sys.md');
    assert.equal(res.env.CLAUDE_CONFIG_DIR, '/home/tester/.claude-ir');
    assert.equal(res.env.NO_COLOR, '1');
  });

  it('rejects prompts > 100 KB, relative cwd, and unknown provider', () => {
    assert.doesNotThrow(() => buildArgv(makeSpec({ prompt: 'a'.repeat(100 * 1024) }), { home: HOME }));
    assert.throws(() => buildArgv(makeSpec({ prompt: 'a'.repeat(100 * 1024 + 1) }), { home: HOME }));
    assert.throws(() => buildArgv(makeSpec({ prompt: 'é'.repeat(50 * 1024 + 1) }), { home: HOME }));
    assert.throws(() => buildArgv(makeSpec({ cwd: 'relative/dir' }), { home: HOME }));
    assert.throws(() => buildArgv(makeSpec({ provider: 'bogus' as RunProvider }), { home: HOME }));
  });
});

describe('buildArgv gpt', () => {
  it('pins openai provider, CODEX_HOME and PATH', () => {
    const bin = path.dirname(process.execPath);
    const a = buildArgv(makeSpec({ provider: 'gpt', mode: 'tools', accountId: 'gpt:ir', codexHome: '/h/.codex-ir' }), { home: HOME });
    assert.equal(a.cmd, `${bin}/codex`);
    assert.deepEqual(a.args, ['exec', '--json', '-c', 'model_provider="openai"', '-m', 'test-model', '--sandbox', 'workspace-write', '--skip-git-repo-check', '-C', '/tmp/work', 'hello world']);
    assert.equal(a.env.CODEX_HOME, '/h/.codex-ir');
    assert.ok(a.env.PATH.startsWith(bin + ':'));
    const b = buildArgv(makeSpec({ provider: 'gpt', mode: 'text' }), { home: HOME });
    assert.equal(b.env.CODEX_HOME, `${HOME}/.codex`);
    assert.ok(b.args.includes('read-only'));
  });
});

describe('read mode', () => {
  it('configures every provider for read access', () => {
    for (const provider of ['claude', 'agy', 'agy2', 'cursor', 'mirai', 'gpt'] as RunProvider[]) {
      const { args } = buildArgv(makeSpec({ provider, mode: 'read' }), { home: HOME });
      if (provider === 'claude') {
        assert.equal(args[args.indexOf('--allowedTools') + 1], 'Read,Grep,Glob');
        assert.equal(args[args.indexOf('--disallowedTools') + 1], 'Edit,Write,NotebookEdit,Bash');
      } else if (provider === 'agy' || provider === 'agy2') {
        assert.equal(args.includes('--mode'), false);
        assert.match(args.at(-1)!, /^Read-only: you may read and search files; do not edit files or run commands that change anything\./);
      } else if (provider === 'cursor') {
        assert.equal(args[args.indexOf('--mode') + 1], 'ask');
        assert.equal(args.includes('--force'), false);
      } else assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    }
  });
});

describe('cursor research mode', () => {
  it('stays in ask mode but forces approval so web searches are not rejected', () => {
    const { args } = buildArgv(makeSpec({ provider: 'cursor', mode: 'research' }), { home: HOME });
    assert.equal(args[args.indexOf('--mode') + 1], 'ask');
    assert.ok(args.includes('--force'));
  });
});

describe('buildArgv muse', () => {
  const spec = (mode: RunSpec['mode']): RunSpec => ({ requestId: 'r', provider: 'muse', model: 'muse', prompt: 'find X', cwd: '/tmp', accountId: 'muse', mode });

  it('runs the muse-ask wrapper under the daemon node, prompt after --', () => {
    const { cmd, args } = buildArgv(spec('text'), { home: '/home/u' });
    assert.equal(cmd, process.execPath);
    assert.match(args[1], /src\/runs\/muse-ask\.ts$/);
    assert.equal(args[2], '--');
    assert.equal(args[3], 'find X');
  });

  it('stops the Muse chat wait 30s before the run timeout', () => {
    assert.equal(buildArgv({ ...spec('text'), timeoutMs: 1_800_000 }, { home: '/home/u' }).env.MUSE_MAX_MS, '1770000');
    assert.equal(buildArgv(spec('research'), { home: '/home/u' }).env.MUSE_MAX_MS, '570000');
  });

  it('tells Muse in read mode that it cannot see local files; tools mode runs the VM coder', () => {
    assert.match(buildArgv(spec('read'), { home: '/home/u' }).args[3], /cannot see the local repository[\s\S]*find X$/);
    const tools = buildArgv({ ...spec('tools'), timeoutMs: 900_000 }, { home: '/home/u' });
    assert.match(tools.args[1], /src\/runs\/muse-code\.ts$/);
    assert.equal(tools.args[3], 'find X');
    assert.equal(tools.env.MUSE_JOB, 'r');
    assert.equal(tools.env.MUSE_MAX_MS, '900000');
  });
});

describe('buildArgv effort', () => {
  const base = { requestId: 'r', prompt: 'p', cwd: '/tmp', mode: 'text' } as const;
  it('passes --effort to claude and model_reasoning_effort to gpt; omits it when unset', () => {
    const c = buildArgv({ ...base, provider: 'claude', model: 'claude-haiku-5-5', accountId: 'claude:default', effort: 'low' }, { home: '/home/u' });
    assert.equal(c.args[c.args.indexOf('--effort') + 1], 'low');
    const g = buildArgv({ ...base, provider: 'gpt', model: 'gpt-6.1-terra', accountId: 'gpt:default', effort: 'medium' }, { home: '/home/u' });
    assert.ok(g.args.includes('model_reasoning_effort=medium'));
    const mi = buildArgv({ ...base, provider: 'mirai', model: 'gpt-5.6-luna', accountId: 'mirai', effort: 'max' }, { home: '/home/u' });
    assert.ok(mi.args.includes('model_reasoning_effort=xhigh'));
    const none = buildArgv({ ...base, provider: 'claude', model: 'claude-haiku-5-5', accountId: 'claude:default' }, { home: '/home/u' });
    assert.equal(none.args.includes('--effort'), false);
  });
});
