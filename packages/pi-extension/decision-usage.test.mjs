import test from 'node:test';
import assert from 'node:assert/strict';
import { usageOf } from './decision-usage.mjs';

const now = new Date('2026-10-21T08:00:00Z');
const price = {
  source: 'official', input_per_million: 2, output_per_million: 4, cache_read_per_million: 1,
  checked_at: '2026-10-20', valid_until: '2026-10-22',
};
const book = entry => ({ schema_version: '1', currency: 'USD', models: { 'p/m': entry } });
const message = (usage, stopReason = 'stop') => ({
  role: 'assistant', provider: 'p', model: 'm', stopReason, usage,
  content: [{ type: 'text', text: 'sensitive' }], responseId: 'sensitive',
});
const counts = { input: 100, output: 50, cacheRead: 300, cacheWrite: 0, totalTokens: 450 };
const unknown = { input: null, output: null, cacheRead: null, cacheWrite: null, tokens: null, usd: null };

test('disjoint Pi token buckets apply the current quote, ignoring Pi cost and reasoning breakdown', () => {
  const m = message({ ...counts, reasoning: 25, cost: { total: 0 } });
  assert.deepEqual(usageOf(m, book(price), now), {
    input: 100, output: 50, cacheRead: 300, cacheWrite: 0, tokens: 450, usd: 0.0007,
  });
  assert.equal(usageOf(message({ ...counts, cost: { total: 99999 } }), book(price), now).usd, 0.0007);
  assert.equal(usageOf(message({ ...counts, totalTokens: undefined }), book(price), now).tokens, 450);
});

test('current user and reference prices work; stale, missing and subscription quotes do not', () => {
  for (const source of ['user', 'reference']) {
    assert.equal(usageOf(message(counts), book({ ...price, source }), now).usd, 0.0007);
  }
  for (const entry of [undefined, { ...price, valid_until: '2026-10-20' },
    { ...price, billing_mode: 'subscription' }]) {
    const result = usageOf(message({ ...counts, cost: { total: 0 } }), book(entry), now);
    assert.equal(result.tokens, 450);
    assert.equal(result.usd, null);
  }
});

test('unknown rates for used cache buckets leave USD unknown without losing token counts', () => {
  const writing = usageOf(message({ ...counts, cacheWrite: 90, totalTokens: 540 }), book(price), now);
  assert.equal(writing.input, 100);
  assert.equal(writing.cacheWrite, 90);
  assert.equal(writing.tokens, 540);
  assert.equal(writing.usd, null);
  const noCacheRate = book({ ...price, cache_read_per_million: null });
  assert.equal(usageOf(message(counts), noCacheRate, now).usd, null);
  assert.equal(usageOf(message({ ...counts, cacheRead: 0, totalTokens: 150 }), noCacheRate, now).usd, 0.0004);
});

test('unreported or zero-only usage is unknown, including failed and aborted requests', () => {
  assert.deepEqual(usageOf(message(undefined), book(price), now), unknown);
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };
  for (const stopReason of ['stop', 'error', 'aborted']) {
    assert.deepEqual(usageOf(message(zero, stopReason), book(price), now), unknown);
  }
  const invalid = { input: -1, output: Infinity, cacheRead: '20', cacheWrite: 0.5, totalTokens: -1 };
  assert.deepEqual(usageOf(message(invalid), book(price), now), unknown);
});

test('partial and unallocated usage reports preserve only known metrics', () => {
  assert.deepEqual(usageOf(message({ input: 10, output: 4, cacheRead: null, totalTokens: 20 }), book(price), now), {
    input: 10, output: 4, cacheRead: null, cacheWrite: null, tokens: 20, usd: null,
  });
  assert.deepEqual(usageOf(message({ input: 10 }), book(price), now), {
    input: 10, output: null, cacheRead: null, cacheWrite: null, tokens: null, usd: null,
  });
  assert.deepEqual(usageOf(message({ totalTokens: 20 }), book(price), now), { ...unknown, tokens: 20 });
  assert.equal(usageOf(message({ ...counts, totalTokens: 460 }), book(price), now).usd, null);
});

test('verified local prices always have a known zero API fee, even without usage or cache-write rates', () => {
  const local = book({ ...price, source: 'local', input_per_million: 0, output_per_million: 0,
    cache_read_per_million: 0 });
  assert.deepEqual(usageOf(message(undefined), local, now), { ...unknown, usd: 0 });
  assert.equal(usageOf(message({ ...counts, cacheWrite: 90, totalTokens: 540 }), local, now).usd, 0);
  assert.deepEqual(usageOf(message(undefined), {}, now), unknown);
});
