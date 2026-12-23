import assert from 'node:assert/strict';
import test from 'node:test';
import { TeamError, TeamTurn } from './team-router.mjs';

function setup(t, options = {}) {
  const models = ['first', 'second'].map(id => ({ provider: 'fixture', id, api: 'test', baseUrl: `https://${id}.invalid` }));
  const ctx = { model: { ...models[0], id: 'coordinator' } };
  const scores = [], executions = [], outcomes = [];
  const team = new TeamTurn({ coordinator: ctx.model, preference: 'balanced', models: () => models,
    prices: () => ({ schema_version: '1', currency: 'USD', models: {} }),
    guard() {}, notify() {}, available: options.available ?? (async () => true),
    selectPreference: options.selectPreference && (input => options.selectPreference(input, models[1])),
    isScoreCurrent: options.isScoreCurrent,
    recordOutcome(outcome) { outcomes.push(outcome); options.recordOutcome?.(outcome); },
    async score(task, _ctx, _signal, getModels) {
      const result = { status: 'ok', source: 'gemma', candidates: getModels().map(({ provider, id }) => ({
        provider, model: id, candidate_id: id, quality_level: id === 'first' ? 4 : 3, evidence_ids: ['fixture'],
      })) };
      scores.push(result);
      await options.onScore?.(result, task);
      return result;
    },
    async runWorker(model, packet, _ctx, signal) {
      executions.push({ model, packet });
      return options.runWorker?.(model, packet, signal) ?? { report: 'Completed work',
        evidence: [{ tool: 'read', path: 'README.md', ok: true }] };
    },
  });
  t.after(() => team.close());
  return { team, ctx, scores, executions, outcomes,
    assign: (...parts) => team.assign(parts, ctx),
    dispatch: async (id, signal) => (await team.dispatch([{ id }], ctx, signal))[0],
    review: (id, action = 'accept', extra = {}) => team.review({ id, action, reason: 'Checked the report.', ...extra }, ctx),
  };
}

function part(role, extra = {}) {
  return { role, mode: 'read', brief: `Task for ${role}`, deliverable: 'Findings', acceptance: 'Inspect the artifact', ...extra };
}

test('explicit rework and acceptance learn the actual execution exactly once per attempt and revision', async t => {
  const h = setup(t);
  const [{ id }] = await h.assign(part('reviewer'));
  await h.dispatch(id);
  assert.equal(h.outcomes.length, 0);
  await h.review(id, 'rework', { reassign: true });
  await assert.rejects(h.review(id, 'rework'), { code: 'TEAM_INVALID_REVIEW' });
  await h.dispatch(id);
  await h.review(id);
  await assert.rejects(h.review(id), { code: 'TEAM_NOT_REPORTED' });
  await h.review(id, 'rework');
  assert.equal(h.outcomes.length, 2);
  await h.dispatch(id);
  await h.review(id);
  assert.equal(h.scores.length, 1);
  assert.equal(h.outcomes.length, 3);
  assert.deepEqual(h.outcomes.map(r => r.reward), [0, 1, 1]);
  assert.deepEqual(h.outcomes.map(r => r.model), h.executions.map(e => e.model));
  assert.deepEqual(h.outcomes.slice(0, 2).map(r => r.model.id), ['first', 'second']);
  assert(h.outcomes.every(r => r.result === h.scores[0] && r.ctx === h.ctx && r.mode === 'read'));
  assert.equal(new Set(h.outcomes.map(r => r.id)).size, 3);
});

test('automatic retry records only the ultimately accepted alternate binding', async t => {
  const h = setup(t, { runWorker(model) {
    if (model.id === 'first') throw new TeamError('TEAM_PROVIDER_TEMPORARY');
    return { report: 'Reviewed', evidence: [{ tool: 'read', path: 'README.md' }] };
  } });
  const [{ id }] = await h.assign(part('reviewer'));
  await h.dispatch(id);
  await h.review(id);
  assert.deepEqual(h.executions.map(e => e.model.id), ['first', 'second']);
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].reward, 1);
  assert.deepEqual(h.outcomes[0].model, h.executions[1].model);
});

test('failed, unverified, blocked, cancelled and stale reports do not produce outcomes', async t => {
  const cancellation = new AbortController();
  const h = setup(t, { runWorker(_model, { role }) {
    if (role === 'failed') throw new TeamError('TEAM_UNAVAILABLE');
    if (role === 'cancelled') cancellation.abort();
    if (role === 'unverified') return { report: 'Claimed success', evidence: [] };
  } });
  const [failed, unverified, blocked, source, dependent, cancelled] = await h.assign(
    part('failed'), part('unverified'), part('blocked'), part('source', { key: 'source' }),
    part('dependent', { dependencies: ['source'] }), part('cancelled'));
  assert.equal((await h.dispatch(failed.id)).state, 'failed');
  await h.review(failed.id, 'rework');
  await h.dispatch(unverified.id);
  await assert.rejects(h.review(unverified.id), { code: 'TEAM_ACCEPTANCE_EVIDENCE_MISSING' });
  await h.dispatch(blocked.id);
  await h.review(blocked.id, 'block');
  await h.review(blocked.id, 'rework');
  assert.equal(h.outcomes.length, 0);
  await h.dispatch(source.id);
  await h.review(source.id);
  await h.dispatch(dependent.id);
  await h.review(source.id, 'rework');
  await assert.rejects(h.review(dependent.id), { code: 'TEAM_NOT_REPORTED' });
  await h.review(dependent.id, 'rework');
  await assert.rejects(h.dispatch(cancelled.id, cancellation.signal), { code: 'TEAM_CANCELLED' });
  await assert.rejects(h.review(cancelled.id), { code: 'TEAM_NOT_REPORTED' });
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].reward, 1);
});

test('unscored preference is skipped and learning failures cannot interrupt review', async t => {
  const h = setup(t, { selectPreference: (_input, model) => ({ model }),
    recordOutcome() { throw new Error('database unavailable'); } });
  const [{ id }] = await h.assign(part('reviewer'));
  assert.equal(h.scores.length, 0);
  await h.dispatch(id);
  await h.review(id, 'rework');
  assert.equal(h.outcomes.length, 0);
  await h.dispatch(id);
  assert.equal((await h.review(id)).state, 'accepted');
  assert.equal(h.scores.length, 1);
  assert.equal(h.outcomes.length, 1);
  await h.review(id, 'rework');
  await h.dispatch(id);
  assert.equal((await h.review(id, 'rework')).state, 'rework');
  assert.deepEqual(h.outcomes.map(r => r.reward), [1, 0]);
});

test('assignment rejects invalid scores and does not register partially prepared work', async t => {
  const current = new Set();
  const h = setup(t, { isScoreCurrent: result => current.has(result),
    onScore(result) { current.clear(); current.add(result); } });
  await assert.rejects(h.assign(part('left'), part('right')), { code: 'TEAM_SCORE_STALE' });
  assert.deepEqual(h.team.status().jobs, []);
  current.clear();
  const failing = setup(t, { isScoreCurrent() { throw new Error('generation unavailable'); } });
  await assert.rejects(failing.assign(part('worker')), { code: 'TEAM_SCORE_STALE' });
});

test('dispatch rejects stale scored assignments before workers run', async t => {
  let current = true;
  const h = setup(t, { isScoreCurrent: () => current });
  const [left, right] = await h.assign(part('left'), part('right'));
  current = false;
  await assert.rejects(h.team.dispatch([left, right].map(({ id }) => ({ id })), h.ctx), { code: 'TEAM_SCORE_STALE' });
  assert.deepEqual(h.executions, []);
});

test('score generation changes during health checks cannot dispatch a scored worker or fallback', async t => {
  for (const scoredPreference of [false, true]) {
    let current = true;
    const h = setup(t, { isScoreCurrent: () => current, available: async () => { current = false; return true; },
      selectPreference: scoredPreference ? async ({ score }, model) => { await score(); return { model }; } : undefined });
    const [{ id }] = await h.assign(part('worker'));
    const result = await h.dispatch(id);
    assert.equal(result.state, 'failed');
    assert.equal(result.error, 'TEAM_SCORE_STALE');
    assert.equal(result.revisionAttempts, 0);
    assert.deepEqual(h.executions, []);
    assert.deepEqual(h.outcomes, []);
  }
});

test('an execution reviewed after score invalidation can be accepted without learning stale evidence', async t => {
  let current = true;
  const h = setup(t, { isScoreCurrent: () => current });
  const [{ id }] = await h.assign(part('reviewer'));
  await h.dispatch(id);
  current = false;
  assert.equal((await h.review(id)).state, 'accepted');
  assert.deepEqual(h.outcomes, []);
});
