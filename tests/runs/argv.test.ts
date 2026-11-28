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
            'Bash',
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
    const bin = '/home/ab/.nvm/versions/node/v22.23.5/bin';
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
