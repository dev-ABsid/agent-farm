import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyEffort, effortVariant } from '../../src/runs/effort.ts';

const AGY = ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high', 'gemini-pro-orchestrator'];
const CURSOR = ['deepseek-v41-flash-1017-none', 'deepseek-v41-flash-1017-low', 'deepseek-v41-flash-1017-medium', 'deepseek-v41-flash-1017-high', 'deepseek-v41-flash-1017-max', 'grok-4.7-high', 'grok-4.7-high-fast', 'grok-4.7-low-fast', 'gpt-5'];

describe('effort variants', () => {
  it('switches the model to its effort variant', () => {
    assert.equal(effortVariant('gemini-4-hydrogen-medium', 'xhigh', AGY), 'gemini-4-hydrogen-xhigh');
    assert.equal(effortVariant('deepseek-v41-flash-1017-low', 'max', CURSOR), 'deepseek-v41-flash-1017-max');
    assert.equal(effortVariant('grok-4.7-high-fast', 'low', CURSOR), 'grok-4.7-low-fast');
  });
  it('steps max down to xhigh then high when the variant is missing', () => {
    assert.equal(effortVariant('gemini-4-hydrogen-low', 'max', AGY), 'gemini-4-hydrogen-xhigh');
    assert.equal(effortVariant('gemini-3.8-flash-low', 'max', AGY), 'gemini-3.8-flash-high');
  });
  it('refuses a model without the variant, naming what it offers', () => {
    assert.deepEqual(applyEffort('deepseek-v41-flash-1017-low', 'high', CURSOR), { model: 'deepseek-v41-flash-1017-high' });
    assert.deepEqual(applyEffort('gemini-3.8-flash', 'high', AGY), { model: 'gemini-3.8-flash-high' });
    assert.match((applyEffort('gemini-pro-orchestrator', 'low', AGY) as { error: string }).error, /does not support an effort level/);
    assert.match((applyEffort('grok-4.7-high', 'medium', CURSOR) as { error: string }).error, /no "medium" variant \(offers: high, low\)/);
    assert.match((applyEffort('x', 'low', []) as { error: string }).error, /model list/);
  });
});
