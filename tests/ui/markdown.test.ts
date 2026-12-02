import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
await import('../../ui/markdown.js');
const { mdHTML } = (globalThis as any).AFMarkdown as { mdHTML: (t: string) => string };

describe('chat markdown', () => {
  it('formats inline styles and keeps snake_case words intact', () => {
    assert.equal(mdHTML('**Recommendation:** run *Refine* on `smartcad_refine_runs` and parser_queue_v2'),
      '<p><b>Recommendation:</b> run <i>Refine</i> on <code class="md-code">smartcad_refine_runs</code> and parser_queue_v2</p>');
    assert.equal(mdHTML('5 * 3 * 2'), '<p>5 * 3 * 2</p>');
  });

  it('escapes HTML everywhere, including links and code', () => {
    const h = mdHTML('<img src=x onerror=alert(1)> `<b>` [x](javascript:alert(1)) [ok](https://a.b/c?d=1&e=2)\n```\n<script>\n```');
    assert.ok(!/<img|<script|<b>&|href="javascript/.test(h), h);
    assert.ok(h.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(h.includes('<a href="https://a.b/c?d=1&amp;e=2" target="_blank" rel="noopener noreferrer">ok</a>'));
    assert.ok(h.includes('<pre class="md-pre"><code>&lt;script&gt;</code></pre>'));
  });

  it('builds headings, lists, quotes, rules and paragraphs', () => {
    const h = mdHTML('## B1. Run table\nline one\nline two\n\n- a\n- b\n  - nested\n\n3. three\n4. four\n\n> quoted\n\n---');
    assert.equal(h, '<div class="md-h md-h2">B1. Run table</div><p>line one<br>line two</p>'
      + '<ul class="md-l"><li>a</li><li>b</li><li class="sub">nested</li></ul>'
      + '<ol class="md-l" start="3"><li>three</li><li>four</li></ol><blockquote>quoted</blockquote><hr>');
  });

  it('renders pipe tables', () => {
    const h = mdHTML('| col | `x` |\n|---|:--:|\n| **1** | 2 |');
    assert.equal(h, '<div class="md-tw"><table class="md-t"><thead><tr><th>col</th><th><code class="md-code">x</code></th></tr></thead><tbody><tr><td><b>1</b></td><td>2</td></tr></tbody></table></div>');
  });

  it('keeps an unclosed code fence as code (cut-off messages)', () => {
    assert.equal(mdHTML('see:\n```ts\nconst a = 1;'), '<p>see:</p><pre class="md-pre"><code>const a = 1;</code></pre>');
  });
});
