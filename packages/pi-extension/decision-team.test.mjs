import assert from 'node:assert/strict';
import test from 'node:test';
import { PrivacyError } from './privacy-policy.mjs';
import { TeamError, TeamTurn } from './team-router.mjs';

function reply(model, stopReason = 'stop') {
  return { role: 'assistant', provider: model.provider, model: model.id, api: model.api,
    baseUrl: model.baseUrl, stopReason, content: [{ type: 'text', text: 'Private report' }],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } };
}

function setup(t, options = {}) {
  const models = ['first', 'second'].map(id => ({ provider: 'fixture', id, api: 'test', baseUrl: `https://${id}.invalid` }));
  const ctx = { model: { ...models[0], id: 'coordinator' }, abort() {} };
  const attempts = [], scores = [], outcomes = [];
  const team = new TeamTurn({ coordinator: ctx.model, preference: 'balanced', models: () => models,
    prices: () => ({ schema_version: '1', currency: 'USD', models: {} }),
    guard() {}, notify() {}, available: options.available ?? (async () => true),
    selectPreference: options.selectPreference && (input => options.selectPreference(input, models[0])),
    recordOutcome: outcome => outcomes.push(outcome),
    startAttempt: options.startAttempt ?? (input => {
      const attempt = { input, messages: [], statuses: [] };
      attempts.push(attempt);
      return { message: msg => attempt.messages.push(msg), end: status => attempt.statuses.push(status) };
    }),
    async score(_task, _ctx, _signal, getModels) {
      const result = { status: 'ok', source: 'gemma', candidates: getModels().map(({ provider, id }) => ({
        provider, model: id, candidate_id: id, quality_level: id === 'first' ? 4 : 3, evidence_ids: ['fixture'],
      })) };
      scores.push(result);
      return result;
    },
    runWorker: options.fallback ? undefined : options.runWorker ?? (async (model, _packet, _ctx, _signal, { observe }) => {
      observe(reply(model, 'toolUse'));
      observe(reply(model));
      return { report: 'Private report', evidence: [{ tool: 'read', path: 'README.md', ok: true }] };
    }),
  });
  t.after(() => team.close());
  return { team, ctx, attempts, scores, outcomes,
    assign: async (...parts) => team.assign(parts, ctx),
    dispatch: async (id, signal) => (await team.dispatch([{ id }], ctx, signal))[0],
    review: (id, action = 'accept', extra = {}) => team.review({ id, action, reason: 'Private review', ...extra }, ctx),
  };
}

const part = (role, options = {}) => ({ role, brief: `Private task for ${role}`, mode: 'read',
  deliverable: 'Private deliverable', acceptance: 'Private condition', ...options });
const duration = value => assert(Number.isFinite(value) && value >= 0);

test('worker attempts observe each response and share the existing review id across rework and revisions', async t => {
  const h = setup(t);
  const [{ id }] = await h.assign(part('private role'));
  assert.equal(h.attempts.length, 0);
  await h.dispatch(id);
  await h.review(id, 'rework', { reassign: true });
  await h.dispatch(id);
  await h.review(id);
  await h.review(id, 'rework');
  await h.dispatch(id);
  await h.review(id);
  assert.equal(h.attempts.length, 3);
  assert.equal(h.scores.length, 1);
  assert.deepEqual(h.attempts.map(a => a.input.id), h.outcomes.map(o => o.id));
  assert.equal(new Set(h.attempts.map(a => a.input.id)).size, 3);
  assert.deepEqual(h.attempts.map(a => a.input.model.id), ['first', 'second', 'second']);
  for (const attempt of h.attempts) {
    assert.deepEqual(Object.keys(attempt.input).sort(), ['classificationMs', 'id', 'mode', 'model', 'preferenceHit', 'result', 'routing']);
    assert.equal(attempt.input.routing.reason,'PRICE_UNKNOWN_QUALITY_ONLY');
    assert.equal(attempt.input.mode, 'read');
    assert.equal(attempt.input.result, h.scores[0]);
    assert.equal(attempt.input.preferenceHit, false);
    assert.doesNotMatch(JSON.stringify(attempt.input), /private/i);
    assert.deepEqual(attempt.messages.map(message => message.stopReason), ['toolUse', 'stop']);
    assert.deepEqual(attempt.statuses, ['reported']);
  }
  duration(h.attempts[0].input.classificationMs);
  assert.deepEqual(h.attempts.slice(1).map(a => a.input.classificationMs), [null, null]);
});

test('an unscored preference attempt retries with a new score and records both executions', async t => {
  const h = setup(t, { selectPreference: (_input, model) => ({ model }),
    async runWorker(model, _packet, _ctx, _signal, { observe }) {
      if (model.id === 'first') {
        observe(reply(model, 'error'));
        throw new TeamError('TEAM_PROVIDER_TEMPORARY');
      }
      observe(reply(model));
      return { report: 'Private report', evidence: [{ tool: 'read', path: 'README.md', ok: true }] };
    },
  });
  const [{ id }] = await h.assign(part('reviewer'));
  assert.equal(h.scores.length, 0);
  assert.equal((await h.dispatch(id)).state, 'reported');
  await h.review(id);
  const [first, second] = h.attempts;
  assert.equal(first.input.result, undefined);
  assert.equal(first.input.preferenceHit, true);
  assert.equal(first.input.classificationMs, null);
  assert.deepEqual(first.statuses, ['failed']);
  assert.equal(first.messages[0].stopReason, 'error');
  assert.equal(second.input.result, h.scores[0]);
  assert.equal(second.input.preferenceHit, false);
  duration(second.input.classificationMs);
  assert.deepEqual(second.statuses, ['reported']);
  assert.equal(h.outcomes[0].id, second.input.id);
});

test('scored preference validation attributes classification once and an unavailable preference does not count as execution', async t => {
  for (const preferredAvailable of [true, false]) {
    const h = setup(t, { available: async model => preferredAvailable || model.id === 'second',
      async selectPreference({ score }, model) { await score(); return { model }; } });
    const [{ id }] = await h.assign(part('reviewer'));
    assert.equal(h.scores.length, 1);
    await h.dispatch(id);
    const [attempt] = h.attempts;
    assert.equal(h.attempts.length, 1);
    assert.equal(attempt.input.model.id, preferredAvailable ? 'first' : 'second');
    assert.equal(attempt.input.preferenceHit, preferredAvailable);
    assert.equal(attempt.input.result, h.scores[0]);
    duration(attempt.input.classificationMs);
    assert.deepEqual(attempt.statuses, ['reported']);
  }
  const blocked = setup(t, { available: async () => false });
  const [{ id }] = await blocked.assign(part('unavailable'));
  assert.equal((await blocked.dispatch(id)).state, 'failed');
  assert.deepEqual(blocked.attempts, []);
});

test('failed and cancelled attempts end once, and late messages cannot change their data', async t => {
  const cancellation = new AbortController();
  const observers = [];
  const h = setup(t, { async runWorker(model, { role }, _ctx, _signal, { observe }) {
    observers.push(() => observe(reply(model)));
    observe(reply(model));
    if (role === 'failed') throw new TeamError('TEAM_PROVIDER_ERROR');
    if (role === 'cancelled') cancellation.abort();
    return { report: 'Private report' };
  } });
  const [failed, cancelled] = await h.assign(part('failed'), part('cancelled'));
  assert.equal((await h.dispatch(failed.id)).state, 'failed');
  await assert.rejects(h.dispatch(cancelled.id, cancellation.signal), { code: 'TEAM_CANCELLED' });
  observers.forEach(observe => observe());
  assert.deepEqual(h.attempts.map(a => a.messages.length), [1, 1]);
  assert.deepEqual(h.attempts.map(a => a.statuses), [['failed'], ['cancelled']]);
  assert.deepEqual(h.outcomes, []);
  const privateWorker = setup(t, { runWorker() { throw new PrivacyError('PRIVACY_MODEL_BLOCKED'); } });
  const [job] = await privateWorker.assign(part('private'));
  await assert.rejects(privateWorker.dispatch(job.id), PrivacyError);
  assert.deepEqual(privateWorker.attempts[0].statuses, ['cancelled']);
});

test('metrics callback failures cannot change the worker result or review outcome', async t => {
  let calls = 0;
  const h = setup(t, { startAttempt() {
    if (++calls === 1) throw new Error('unavailable');
    return { message() { throw new Error('unavailable'); }, end() { throw new Error('unavailable'); } };
  } });
  const [first, second] = await h.assign(part('one'), part('two'));
  for (const job of [first, second]) {
    assert.equal((await h.dispatch(job.id)).state, 'reported');
    assert.equal((await h.review(job.id)).state, 'accepted');
  }
  assert.equal(calls, 2);
  assert.equal(h.outcomes.length, 2);
});

test('the simple report fallback observes its actual reply', async t => {
  const h = setup(t, { fallback: true });
  let sent;
  h.ctx.modelRegistry = { streamSimple(model) { sent = reply(model); return { async result() { return sent; } }; } };
  const [{ id }] = await h.assign(part('report', { mode: 'report' }));
  assert.equal((await h.dispatch(id)).state, 'reported');
  assert.deepEqual(h.attempts[0].messages, [sent]);
  assert.deepEqual(h.attempts[0].statuses, ['reported']);
});
