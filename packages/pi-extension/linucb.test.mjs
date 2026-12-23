import assert from 'node:assert/strict';
import test from 'node:test';
import { DIM, FEATURE_VERSION, contextualPrediction, features, initialState, predict, update, updateContext } from './linucb.mjs';

const profile = { kind: 'code_implement', difficulty: 'routine', requirements: ['tools'], reusable: true };
const embedding = Array.from({ length: 384 }, (_, i) => Math.sin(i * 1.7));
const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const closeTo = (actual, expected, tolerance = 1e-10) => assert.ok(Math.abs(actual - expected) < tolerance,
  `${actual} is not within ${tolerance} of ${expected}`);

test('features have fixed dimensions, are deterministic, and are normalized', () => {
  assert.ok(DIM >= 24 && DIM <= 40);
  assert.equal(typeof FEATURE_VERSION, 'string');
  const x = features(profile, embedding);
  assert.ok(x instanceof Float64Array);
  assert.equal(x.length, DIM);
  closeTo(dot(x, x), 1);
  assert.deepEqual(x, features(profile, Float64Array.from(embedding)));
  const ordered = { ...profile, requirements: ['tools', 'web'] };
  const reordered = { ...ordered, requirements: ['web', 'tools'] };
  assert.deepEqual(features(ordered, embedding), features(reordered, embedding));
  assert.notDeepEqual(x, features({ ...profile, primary: 'coding', secondary: 'math', specialty: 'optimization' }, embedding));
  assert.notDeepEqual(x, features({ ...profile, difficulty: 'complex' }, embedding));
  assert.notDeepEqual(x, features({ ...profile, requirements: [] }, embedding));
  const amplified = features(profile, embedding.map(value => value * 9));
  closeTo(dot(x, amplified), 1);
  const axis = Array(384).fill(0);
  axis[0] = 1;
  const unit = features(profile, axis);
  assert.deepEqual(unit, features(profile, axis.map(value => value * Number.MAX_VALUE)));
  assert.deepEqual(unit, features(profile, axis.map(value => value * Number.MIN_VALUE)));
});

test('semantic neighbors remain close and task labels distinguish identical embeddings', () => {
  const x = features(profile, embedding);
  const neighbor = features(profile, embedding.map((value, i) => value + 0.002 * Math.cos(i * 3.1)));
  const opposite = features(profile, embedding.map(value => -value));
  const unrelatedTask = features({ ...profile, kind: 'translate' }, embedding);
  assert.ok(dot(x, neighbor) > 0.999);
  assert.ok(dot(x, opposite) < 0.6);
  assert.ok(dot(x, unrelatedTask) < 0.9);

  let state = initialState();
  for (let i = 0; i < 20; i++) {
    state = update(update(state, x, 1), unrelatedTask, 0);
  }
  assert.ok(predict(state, x).mean > 0.8);
  assert.ok(predict(state, neighbor).mean > 0.8);
  assert.ok(predict(state, unrelatedTask).mean < 0.2);
});

test('cold start and repeated rewards agree with the closed-form ridge solution', () => {
  const x = features(profile, embedding);
  const initial = initialState();
  assert.ok(initial instanceof Float64Array);
  assert.equal(initial.length, DIM * (DIM + 3) / 2);
  closeTo(predict(initial, x).mean, 0.5);
  closeTo(predict(initial, x).uncertainty, 1);
  closeTo(predict(initial, x).ucb, 0.65);
  const snapshot = initial.slice();

  let positive = initial, negative = initial, neutral = initial;
  for (let n = 1; n <= 50; n++) {
    positive = update(positive, x, 1);
    negative = update(negative, x, 0);
    neutral = update(neutral, x, 0.5);
    const uncertainty = 1 / Math.sqrt(1 + n);
    closeTo(predict(positive, x).mean, 0.5 + 0.5 * n / (n + 1));
    closeTo(predict(negative, x).mean, 0.5 - 0.5 * n / (n + 1));
    closeTo(predict(neutral, x).mean, 0.5);
    closeTo(predict(positive, x).uncertainty, uncertainty);
    closeTo(predict(negative, x).ucb, 0.5 - 0.5 * n / (n + 1) + 0.15 * uncertainty);
  }
  assert.deepEqual(initial, snapshot);
  closeTo(predict(positive, x, 0).ucb, predict(positive, x, 0).mean);
  assert.equal(predict(positive, x, 10).ucb, 1);
});

test('fractional feedback updates both ridge precision and reward by the same weight', () => {
  const x = features(profile, embedding);
  let state = initialState();
  for (const invalid of [null,0,-1,NaN,Infinity,1.1]) assert.throws(() => update(state,x,1,invalid),/WEIGHT_INVALID/);
  state = update(state,x,0.65,0.1);
  closeTo(predict(state,x).mean,0.5+0.015/1.1);
  closeTo(predict(state,x).uncertainty,1/Math.sqrt(1.1));
  for (let i=1; i<10; i++) state = update(state,x,0.65,0.1);
  const one = predict(update(initialState(),x,0.65),x);
  closeTo(predict(state,x).mean,one.mean);
  closeTo(predict(state,x).uncertainty,one.uncertainty);
});

test('context projection limits transfer, responds to drift and keeps automatic format evidence weak', () => {
  const x = features(profile,embedding);
  const y = features({ ...profile,kind:'translate' },embedding);
  let old = initialState(), current = initialState(), context;
  const observe = (reward,weight=1) => {
    old = update(old,x,reward);
    current = update(current,x,reward,weight);
    context = { ...updateContext(context,reward,weight), count:(context?.count ?? 0)+1 };
  };
  const estimate = () => contextualPrediction(current,x,context,0.15);
  for (let i=0;i<100;i++) observe(1);
  assert.ok(predict(old,y).mean > 0.8);
  const transfer = contextualPrediction(current,y,null,0.15);
  assert.ok(transfer.mean >= 0.5 && transfer.mean <= 0.6);
  closeTo(transfer.uncertainty,1);
  assert.ok(estimate().mean > 0.9 && estimate().alpha < 0.05);
  for (let i=0;i<10;i++) observe(0);
  assert.ok(estimate().mean < 0.5 && predict(old,x).mean > 0.9);
  old = initialState(); current = initialState(); context = undefined;
  for (let i=0;i<100;i++) observe(0.65,0.1);
  assert.ok(context.mass <= 1.000001);
  observe(0);
  assert.ok(estimate().mean < 0.5 && predict(old,x).mean > 0.6);
});

test('packed symmetric inverse handles nonorthogonal features', () => {
  const x = new Float64Array(DIM), y = new Float64Array(DIM), z = new Float64Array(DIM);
  x[0] = 1;
  y[0] = y[DIM - 1] = Math.SQRT1_2;
  z[DIM - 1] = 1;
  const state = update(update(initialState(), x, 1), y, 0);
  // On these two coordinates, A = [[2.5,0.5],[0.5,1.5]] and b = 0.5(x-y).
  const b0 = 0.5 * (1 - Math.SQRT1_2), b1 = -0.5 * Math.SQRT1_2;
  closeTo(predict(state, x).mean, 0.5 + (1.5 * b0 - 0.5 * b1) / 3.5);
  closeTo(predict(state, z).mean, 0.5 + (-0.5 * b0 + 2.5 * b1) / 3.5);
  closeTo(predict(state, z).uncertainty, Math.sqrt(2.5 / 3.5));
  closeTo(predict(state, y).uncertainty, Math.sqrt(1.5 / 3.5));
  assert.equal(predict(state, x.map(value => value * 100)).mean, 1);
  assert.equal(predict(state, z.map(value => value * 100)).mean, 0);
});

test('invalid inputs and corrupt state are rejected', () => {
  const x = features(profile, embedding), state = initialState();
  for (const invalid of [null, [], { ...profile, kind: 'new' }, { ...profile, difficulty: '' },
    { ...profile, requirements: ['tools', 'tools'] }, { ...profile, requirements: ['bad'] },
    { ...profile, requirements: Array(1) }, { ...profile, primary: 'bad' }]) {
    assert.throws(() => features(invalid, embedding), /LINUCB_PROFILE_INVALID/);
  }
  for (const invalid of [[], Array(384), Array(384).fill(0), [...embedding, 0],
    [...embedding.slice(0, -1), Infinity], [...embedding.slice(0, -1), NaN],
    [...embedding.slice(0, -1), '1']]) {
    assert.throws(() => features(profile, invalid), /LINUCB_EMBEDDING_INVALID/);
  }
  for (const invalid of [null, new Float64Array(DIM), state.subarray(1), [...state],
    state.map(() => NaN), state.map(() => Infinity), state.map(() => 0), state.map(value => value * 2)]) {
    assert.throws(() => predict(invalid, x), /LINUCB_STATE_INVALID/);
    assert.throws(() => update(invalid, x, 1), /LINUCB_STATE_INVALID/);
  }
  for (const invalid of [null, new Float64Array(DIM), new Float64Array(DIM - 1), x.map(() => NaN)]) {
    assert.throws(() => predict(state, invalid), /LINUCB_FEATURE_INVALID/);
  }
  for (const invalid of [-0.01, 1.01, NaN, Infinity, '1']) {
    assert.throws(() => update(state, x, invalid), /LINUCB_REWARD_INVALID/);
  }
  for (const invalid of [-1, NaN, Infinity, '0.1']) {
    assert.throws(() => predict(state, x, invalid), /LINUCB_ALPHA_INVALID/);
  }
});

test('small states and bounded updates remain stable under repeated mixed feedback', t => {
  const vectors = Array.from({ length: 24 }, (_, n) => features({ ...profile, difficulty: n % 2 ? 'complex' : 'routine' },
    embedding.map((value, i) => value * Math.cos(i * n + 0.2))));
  const started = performance.now();
  let state = initialState();
  for (let i = 0; i < 2000; i++) {
    const x = vectors[i % vectors.length];
    state = update(state, x, (i % 7) / 6);
    const { mean, uncertainty, ucb } = predict(state, x);
    assert.ok(mean >= 0 && mean <= 1 && ucb >= mean && ucb <= 1);
    assert.ok(uncertainty > 0 && uncertainty < 1);
  }
  t.diagnostic(`2000 updates and predictions: ${Math.round(performance.now() - started)} ms; ${state.byteLength} bytes per arm`);
  assert.ok(state.byteLength < 7000);
  assert.ok(state.every(Number.isFinite));
});
