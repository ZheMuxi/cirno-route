import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { OnlineStore, openPrivateDatabase } from './online-store.mjs';

const exec = promisify(execFile);
const arm = value => createHash('sha256').update(value).digest('hex');
const a = arm('provider/model-a');
const b = arm('provider/model-b');
const c = arm('task-a');
const d = arm('task-b');
const increment = previous => new Float64Array([(previous?.[0] ?? 0) + 1, 0.25]);
const accumulate = previous => ({ mass: (previous?.mass ?? 0) + 0.5,
  centered: (previous?.centered ?? 0) + 0.125 });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cirno-online-'));
  const file = join(directory, 'online', 'state.sqlite');
  const stores = [];
  const open = (version = 'test-v1', path = file) => {
    const store = new OnlineStore(path, version);
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, file, open };
}

function record(store, id, armId = a, generation = store.status().generation, evolve = increment) {
  return store.record({ id, armId, generation, reward: 0.9 }, evolve);
}

function recordContext(store, id, { armId = a, contextId = c, generation = store.status().generation,
  reward = 0.9, source, evolve = increment, evolveContext = accumulate } = {}) {
  return store.record({ id, armId, generation, contextId, reward, source }, evolve, evolveContext);
}

function select(store, { armId = a, contextId = c, generation = store.status().generation, trial = false } = {}) {
  return store.recordSelection({ generation, contextId, armId, trial });
}

const untried = { selectionCount: 0, lastSelectedContextCount: null, lastTrialGlobalCount: null,
  lastTrialContextCount: null, lastNegativeContextCount: null, consecutiveHumanNegative: 0 };

test('construction, status and reads stay lazy until an update creates private storage', t => {
  const { file, open } = fixture(t);
  const store = open();
  const peer = open();
  const initial = store.status();
  assert.equal(initial.mode, null);
  assert.equal(initial.arms, 0);
  assert.equal(initial.updates, 0);
  assert.deepEqual(initial, peer.status());
  assert.deepEqual(store.read([a]), new Map());
  assert.deepEqual(store.read([a], c), new Map());
  assert.deepEqual(store.readExploration([a], c), {
    globalCount: 0, contextCount: 0, lastGlobalTrial: null, lastContextTrial: null, effectiveCount: 0,
    arms: new Map([[a, untried]]),
  });
  assert.equal(existsSync(dirname(file)), false);

  assert.equal(record(store, 'first', a, initial.generation, previous => {
    assert.equal(previous, null);
    return increment(previous);
  }), true);
  assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(peer.read([a, b, a]), new Map([[a, { state: increment(null), count: 1 }]]));
  assert.deepEqual(peer.status(), { ...initial, arms: 1, updates: 1 });
});

test('adding the context table to legacy storage preserves its state, settings and receipts', t => {
  const { file, open } = fixture(t);
  const store = open();
  assert.equal(record(store, 'legacy'), true);
  const previousStatus = store.configure({ mode: 'local' });
  store.close();
  const legacy = openPrivateDatabase(file, false);
  try { legacy.exec('DROP TABLE online_contexts'); }
  finally { legacy.close(); }

  const migrated = open();
  const previousArm = { state: increment(null), count: 1 };
  assert.deepEqual(migrated.read([a]), new Map([[a, previousArm]]));
  assert.deepEqual(migrated.read([a, b], c), new Map([[a, { ...previousArm, context: null }]]));
  assert.deepEqual(migrated.status(), previousStatus);
  assert.equal(recordContext(migrated, 'legacy'), false);
  assert.equal(recordContext(migrated, 'new'), true);
  assert.deepEqual(migrated.read([a], c).get(a), {
    state: increment(previousArm.state), count: 2, context: { count: 1, mass: 0.5, centered: 0.125 },
  });
});

test('adding exploration metadata preserves existing weights, context feedback and settings', t => {
  const { file, open } = fixture(t);
  const store = open();
  assert.equal(recordContext(store, 'legacy', { reward: 0 }), true);
  const previousStatus = store.configure({ mode: 'local' });
  const previousState = store.read([a], c);
  store.close();
  const legacy = openPrivateDatabase(file, false);
  try {
    legacy.exec('DROP TABLE online_exploration; DROP TABLE online_exploration_contexts; DROP TABLE online_exploration_arms');
  } finally { legacy.close(); }
  const migrated = open();
  assert.deepEqual(migrated.status(), previousStatus);
  assert.deepEqual(migrated.read([a], c), previousState);
  assert.deepEqual(migrated.readExploration([a], c), {
    globalCount: 0, contextCount: 0, lastGlobalTrial: null, lastContextTrial: null, effectiveCount: 0,
    arms: new Map([[a, untried]]),
  });
  assert.equal(recordContext(migrated, 'legacy'), false);
  assert.equal(select(migrated, { trial: true }), true);
  assert.deepEqual(migrated.status(), previousStatus);
  assert.deepEqual(migrated.read([a], c), previousState);
});

test('eligible selections persist across peers and restarts with independent context and global trial intervals', t => {
  const { file, open } = fixture(t);
  const store = open();
  const peer = open();
  const initial = store.status();
  assert.equal(select(store, { generation: 'stale' }), false);
  assert.equal(existsSync(file), false);
  assert.throws(() => select(store, { trial: 1 }), /SELECTION_INVALID/);
  assert.throws(() => select(store, { contextId: 'task' }), /CONTEXT_INVALID/);
  assert.throws(() => select(store, { armId: 'model' }), /ARM_INVALID/);
  assert.equal(existsSync(file), false);
  assert.equal(select(store), true);
  assert.equal(select(peer, { armId: b, trial: true }), true);
  assert.equal(select(store, { contextId: d, armId: b, trial: true }), true);
  assert.equal(select(peer, { armId: b }), true);
  const sameContext = {
    globalCount: 4, contextCount: 3, lastGlobalTrial: 3, lastContextTrial: 2, effectiveCount: 0,
    arms: new Map([[a, { ...untried, selectionCount: 1, lastSelectedContextCount: 1 }],
      [b, { ...untried, selectionCount: 2, lastSelectedContextCount: 3, lastTrialGlobalCount: 2,
        lastTrialContextCount: 2 }]]),
  };
  assert.deepEqual(peer.readExploration([a, b, a], c), sameContext);
  assert.deepEqual(store.readExploration([a, b], d), {
    globalCount: 4, contextCount: 1, lastGlobalTrial: 3, lastContextTrial: 1, effectiveCount: 0,
    arms: new Map([[a, untried], [b, { ...untried, selectionCount: 1, lastSelectedContextCount: 1,
      lastTrialGlobalCount: 3, lastTrialContextCount: 1 }]]),
  });
  assert.deepEqual(store.status(), initial);
  assert.deepEqual(peer.read([a, b], c), new Map());
  peer.close();
  store.close();
  const reopened = open();
  assert.deepEqual(reopened.readExploration([a, b], c), sameContext);
  assert.equal(select(reopened, { trial: true }), true);
  const next = reopened.readExploration([a, b], c);
  assert.equal(next.globalCount, 5);
  assert.equal(next.lastGlobalTrial, 5);
  assert.equal(next.contextCount, 4);
  assert.equal(next.lastContextTrial, 4);
  assert.deepEqual(next.arms.get(a), { ...untried, selectionCount: 2, lastSelectedContextCount: 4,
    lastTrialGlobalCount: 5, lastTrialContextCount: 4 });
});

test('same-context human negative evidence uses selection counts and ignores reviews, format and skipped ratings', t => {
  const { open } = fixture(t);
  const store = open();
  const peer = open();
  // Explicit feedback can precede any eligible exploration selections.
  assert.equal(recordContext(store, 'negative', { reward: 0 }), true);
  let data = peer.readExploration([a,b], c);
  assert.deepEqual(data.arms.get(a), { ...untried, lastNegativeContextCount: 0, consecutiveHumanNegative: 1 });
  assert.equal(data.effectiveCount, 1);
  assert.equal(select(store), true);
  assert.equal(select(peer, { armId: b, trial: true }), true);
  assert.equal(select(store, { contextId: d }), true);
  assert.equal(recordContext(peer, 'review', { reward: 1, source: 'review' }), true);
  assert.equal(recordContext(peer, 'format', { reward: 0, source: 'format' }), true);
  assert.equal(recordContext(peer, 'different-task', { contextId: d, reward: 0 }), true);
  data = store.readExploration([a,b], c);
  assert.ok(Math.abs(data.effectiveCount - 1.7) < 1e-12);
  assert.deepEqual(data.arms.get(a), { ...untried, selectionCount: 1, lastSelectedContextCount: 1,
    lastNegativeContextCount: 0, consecutiveHumanNegative: 1 });
  assert.equal(recordContext(store, 'negative', { reward: 0 }), false);
  assert.throws(() => recordContext(store, 'retry', { reward: 0, evolveContext: () => null }), /CONTEXT_INVALID/);
  assert.deepEqual(store.readExploration([a,b], c), data);
  assert.equal(recordContext(store, 'retry', { reward: 0.4 }), true);
  assert.equal(recordContext(store, 'other-arm', { armId: b, reward: 0 }), true);
  data = peer.readExploration([a,b], c);
  assert.ok(Math.abs(data.effectiveCount - 3.7) < 1e-12);
  assert.deepEqual(data.arms.get(a), { ...untried, selectionCount: 1, lastSelectedContextCount: 1,
    lastNegativeContextCount: 2, consecutiveHumanNegative: 2 });
  assert.deepEqual(data.arms.get(b), { ...untried, selectionCount: 1, lastSelectedContextCount: 2,
    lastTrialGlobalCount: 2, lastTrialContextCount: 2, lastNegativeContextCount: 2, consecutiveHumanNegative: 1 });
  assert.equal(recordContext(peer, 'nonnegative', { reward: 0.5 }), true);
  assert.equal(recordContext(peer, 'review-negative', { reward: 0, source: 'review' }), true);
  data = store.readExploration([a,b], c);
  assert.deepEqual(data.arms.get(a), { ...untried, selectionCount: 1, lastSelectedContextCount: 1 });
  assert.equal(data.arms.get(b).consecutiveHumanNegative, 1);
  assert.equal(store.readExploration([a], d).arms.get(a).consecutiveHumanNegative, 1);
});

test('clearing exploration isolates versions and invalidates stale generations while modes retain metadata', t => {
  const { open } = fixture(t);
  const store = open();
  const peer = open();
  const other = open('test-v2');
  assert.equal(select(store, { trial: true }), true);
  assert.equal(recordContext(store, 'negative', { reward: 0 }), true);
  assert.equal(select(other, { trial: true }), true);
  assert.equal(recordContext(other, 'negative', { reward: 0 }), true);
  const oldGeneration = store.status().generation;
  const before = store.readExploration([a], c);
  const off = store.configure({ mode: 'off' });
  assert.equal(select(peer, { generation: off.generation }), false);
  const local = store.configure({ mode: 'local' });
  assert.equal(select(peer, { generation: oldGeneration }), false);
  assert.deepEqual(peer.readExploration([a], c), before);
  store.configure({ clear: true });
  assert.equal(select(peer, { generation: local.generation }), false);
  assert.deepEqual(peer.readExploration([a], c), {
    globalCount: 0, contextCount: 0, lastGlobalTrial: null, lastContextTrial: null, effectiveCount: 0,
    arms: new Map([[a, untried]]),
  });
  assert.deepEqual(other.readExploration([a], c), before);
  assert.equal(select(peer), true);
  assert.equal(recordContext(peer, 'negative', { reward: 0 }), true);
  assert.deepEqual(peer.readExploration([a], c).arms.get(a),
    { ...untried, selectionCount: 1, lastSelectedContextCount: 1, lastNegativeContextCount: 1,
      consecutiveHumanNegative: 1 });
});

test('contexts are independent by arm and task and share legacy receipt deduplication', t => {
  const { open } = fixture(t);
  const store = open();
  const peer = open();
  assert.equal(recordContext(store, 'first'), true);
  const unexpected = () => { assert.fail('duplicate must not run either update callback'); };
  assert.equal(recordContext(peer, 'first', { armId: b, contextId: d, evolve: unexpected,
    evolveContext: unexpected }), false);
  assert.equal(record(peer, 'legacy'), true);
  assert.equal(recordContext(store, 'legacy', { evolve: unexpected, evolveContext: unexpected }), false);
  assert.equal(recordContext(peer, 'second', { evolveContext(previous) {
    assert.deepEqual(previous, { count: 1, mass: 0.5, centered: 0.125 });
    return { ...accumulate(previous), count: 91 };
  } }), true);
  assert.equal(recordContext(peer, 'other-task', { contextId: d, evolveContext(previous) {
    assert.equal(previous, null);
    return { mass: 1, centered: -0.5 };
  } }), true);
  assert.equal(recordContext(peer, 'other-arm', { armId: b }), true);
  const aState = { state: new Float64Array([4, 0.25]), count: 4 };
  const bState = { state: increment(null), count: 1 };
  assert.deepEqual(store.read([a, b], c), new Map([
    [a, { ...aState, context: { count: 2, mass: 1, centered: 0.25 } }],
    [b, { ...bState, context: { count: 1, mass: 0.5, centered: 0.125 } }],
  ]));
  assert.deepEqual(store.read([a, b], d), new Map([
    [a, { ...aState, context: { count: 1, mass: 1, centered: -0.5 } }],
    [b, { ...bState, context: null }],
  ]));
  assert.deepEqual(store.read([a, b]), new Map([[a, aState], [b, bState]]));
  const saved = store.read([a], c).get(a).context;
  saved.mass = 99;
  assert.equal(store.read([a], c).get(a).context.mass, 1);
});

test('observations deduplicate across arms and peers and store only derived state', t => {
  const { file, open } = fixture(t);
  const store = open();
  const peer = open();
  const receipt = 'private-receipt-test-value';
  assert.equal(record(store, receipt), true);
  const unexpected = () => { assert.fail('duplicate must not run the update callback'); };
  assert.equal(record(peer, receipt, b, peer.status().generation, unexpected), false);
  assert.equal(record(peer, 'new-id'), true);
  assert.equal(record(peer, 'different-arm', b), true);
  assert.deepEqual(store.read([a, b]), new Map([
    [a, { state: new Float64Array([2, 0.25]), count: 2 }],
    [b, { state: new Float64Array([1, 0.25]), count: 1 }],
  ]));
  store.read([a]).get(a).state[0] = 12345;
  assert.equal(store.read([a]).get(a).state[0], 2);
  const raw = readFileSync(file);
  for (const value of [receipt, 'new-id', 'different-arm', 'provider/model-a', 'provider/model-b']) {
    assert.equal(raw.includes(value), false);
  }
  store.close();
  const reopened = open();
  assert.equal(record(reopened, receipt), false);
  assert.equal(reopened.status().updates, 3);
});

test('clear and mode changes invalidate in-flight feedback and isolate feature versions', t => {
  const { open } = fixture(t);
  const store = open();
  const peer = open();
  const nextVersion = open('test-v2');
  const original = store.status().generation;
  assert.equal(record(store, 'receipt'), true);
  const local = store.configure({ mode: 'local' });
  assert.notEqual(local.generation, original);
  assert.deepEqual(peer.status(), local);
  assert.equal(record(peer, 'stale', a, original), false);
  assert.deepEqual(store.configure({ mode: 'local' }), local);
  assert.equal(nextVersion.status().mode, null);
  assert.equal(nextVersion.status().updates, 0);
  assert.equal(record(nextVersion, 'receipt'), true);

  const disabled = peer.configure({ mode: 'off' });
  assert.equal(record(store, 'disabled'), false);
  assert.notEqual(disabled.generation, local.generation);
  const hybrid = store.configure({ mode: 'hybrid' });
  assert.notEqual(hybrid.generation, disabled.generation);
  assert.equal(record(peer, 'before-clear'), true);
  const cleared = store.configure({ clear: true });
  assert.deepEqual(cleared, { mode: 'hybrid', generation: cleared.generation, arms: 0, updates: 0 });
  assert.notEqual(cleared.generation, hybrid.generation);
  assert.equal(record(peer, 'stale-clear', a, hybrid.generation), false);
  assert.deepEqual(store.read([a, b]), new Map());
  assert.equal(record(peer, 'receipt'), true);
  assert.equal(nextVersion.status().updates, 1);
  assert.equal(nextVersion.read([a]).get(a).count, 1);
});

test('invalid rewards, state and interrupted callbacks cannot consume a receipt or corrupt an arm', t => {
  const { open, file } = fixture(t);
  const store = open();
  const generation = store.status().generation;
  for (const reward of [-0.01, 1.01, NaN, Infinity, '0.5']) {
    assert.throws(() => store.record({ id: 'invalid', armId: a, generation, reward }, increment), /RECORD_INVALID/);
  }
  for (const source of [null, 'unknown', 1]) {
    assert.throws(() => recordContext(store, 'invalid-source', { source }), /RECORD_INVALID/);
  }
  assert.throws(() => record(store, 'invalid-arm', 'provider/model'), /ARM_INVALID/);
  assert.equal(existsSync(file), false);
  assert.throws(() => record(store, 'interrupted', a, generation, () => { throw Error('interrupted'); }), /interrupted/);
  for (const badState of [[], new Float64Array(), new Float64Array([NaN]), new Float64Array(200000)]) {
    assert.throws(() => record(store, 'bad-state', a, generation, () => badState), /STATE_INVALID/);
  }
  assert.equal(store.status().updates, 0);
  assert.equal(record(store, 'interrupted'), true);
  assert.equal(record(store, 'bad-state'), true);
  assert.equal(store.read([a]).get(a).count, 2);
});

test('context validation and callback failures roll back the arm, receipt and context together', t => {
  const { open, file } = fixture(t);
  const store = open();
  for (const contextId of [null, 2, '', 'x'.repeat(64), 'A'.repeat(64), `${c}\n`, c.slice(1)]) {
    assert.throws(() => store.read([a], contextId), /CONTEXT_INVALID/);
    assert.throws(() => recordContext(store, 'invalid-context', { contextId }), /CONTEXT_INVALID/);
  }
  assert.throws(() => recordContext(store, 'invalid-callback', { evolveContext: null }), /CONTEXT_INVALID/);
  assert.equal(existsSync(file), false);
  assert.equal(recordContext(store, 'initial'), true);
  const before = store.read([a], c);
  const status = store.status();
  const invalid = [null, {}, { mass: 0, centered: 0 }, { mass: 2.1, centered: 0 },
    { mass: Infinity, centered: 0 }, { mass: '1', centered: 0 }, { mass: 1, centered: NaN },
    { mass: 1, centered: Infinity }, { mass: 1, centered: 0.51 }, { mass: 1, centered: -0.51 }];
  for (const next of invalid) {
    assert.throws(() => recordContext(store, 'retry', { evolveContext: () => next }), /CONTEXT_INVALID/);
  }
  assert.throws(() => recordContext(store, 'retry', { evolveContext: () => { throw Error('interrupted'); } }),
    /interrupted/);
  assert.throws(() => recordContext(store, 'retry', { evolve: () => { throw Error('interrupted'); },
    evolveContext: () => assert.fail('arm evolution failed') }), /interrupted/);
  assert.deepEqual(store.read([a], c), before);
  assert.deepEqual(store.status(), status);
  const rounded = 1 + Number.EPSILON;
  assert.equal(recordContext(store, 'retry', { evolveContext: () => ({ mass: 2, centered: rounded }) }), true);
  assert.deepEqual(store.read([a], c).get(a).context, { count: 2, mass: 2, centered: rounded });
});

test('corrupt contexts remain distinct and cannot poison other arm states or consume a receipt', t => {
  const { open, file } = fixture(t);
  const store = open();
  assert.equal(recordContext(store, 'initial'), true);
  assert.equal(recordContext(store, 'other-arm', { armId: b }), true);
  const db = openPrivateDatabase(file, false);
  try {
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.prepare('UPDATE online_contexts SET centered = 100 WHERE arm_id = ? AND context_id = ?').run(a, c);
  } finally { db.close(); }
  const good = { count: 1, mass: 0.5, centered: 0.125 };
  const global = { state: increment(null), count: 1 };
  assert.deepEqual(store.read([a, b], c), new Map([
    [a, { ...global, context: { invalid: true } }], [b, { ...global, context: good }],
  ]));
  assert.deepEqual(store.read([a], d).get(a), { ...global, context: null });
  assert.deepEqual(store.read([a]).get(a), global);
  const status = store.status();
  const unexpected = () => { assert.fail('corrupt context must not run either update callback'); };
  assert.throws(() => recordContext(store, 'retry', { evolve: unexpected, evolveContext: unexpected }),
    /CONTEXT_INVALID/);
  assert.deepEqual(store.status(), status);
  assert.deepEqual(store.read([a]).get(a), global);
  assert.equal(recordContext(store, 'retry', { contextId: d }), true);
  assert.deepEqual(store.read([a], c).get(a).context, { invalid: true });
  assert.deepEqual(store.read([a], d).get(a).context, good);
});

test('clearing contexts affects only the active feature version, while mode changes retain them', t => {
  const { open } = fixture(t);
  const store = open();
  const peer = open();
  const nextVersion = open('test-v2');
  assert.equal(recordContext(store, 'initial'), true);
  assert.equal(recordContext(nextVersion, 'initial'), true);
  const before = store.read([a], c);
  const original = store.status().generation;
  store.configure({ mode: 'off' });
  assert.equal(recordContext(peer, 'disabled'), false);
  store.configure({ mode: 'local' });
  assert.equal(recordContext(peer, 'stale', { generation: original }), false);
  assert.deepEqual(store.read([a], c), before);
  const local = store.status().generation;
  store.configure({ clear: true });
  assert.equal(recordContext(peer, 'stale-clear', { generation: local }), false);
  assert.deepEqual(store.read([a], c), new Map());
  assert.deepEqual(nextVersion.read([a], c), before);
  assert.equal(record(peer, 'initial'), true);
  assert.deepEqual(store.read([a], c).get(a).context, null);
  assert.equal(nextVersion.status().updates, 1);
});

test('symlinked directories, files and SQLite sidecars are rejected', t => {
  const { directory, file, open } = fixture(t);
  const actual = join(directory, 'actual');
  mkdirSync(actual, { mode: 0o700 });
  symlinkSync(actual, dirname(file));
  assert.throws(() => record(open(), 'linked-directory'), /PATH_INVALID/);
  assert.equal(existsSync(join(actual, 'state.sqlite')), false);
  rmSync(dirname(file));
  mkdirSync(dirname(file), { mode: 0o700 });
  const target = join(actual, 'target');
  writeFileSync(target, 'untouched', { mode: 0o600 });
  symlinkSync(target, file);
  assert.throws(() => open().status(), /FILE_INVALID/);
  rmSync(file);
  symlinkSync(target, `${file}-journal`);
  assert.throws(() => record(open(), 'linked-journal'), /FILE_INVALID/);
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});

test('existing insecure directories and storage files are rejected', t => {
  const { file, open } = fixture(t);
  mkdirSync(dirname(file), { mode: 0o755 });
  chmodSync(dirname(file), 0o755);
  assert.throws(() => record(open(), 'insecure-directory'), /DIRECTORY_INVALID/);
  chmodSync(dirname(file), 0o700);
  writeFileSync(file, 'private', { mode: 0o600 });
  chmodSync(file, 0o644);
  assert.throws(() => open().status(), /FILE_INVALID/);
  assert.equal(readFileSync(file, 'utf8'), 'private');
});

test('independent processes merge state and commit a shared receipt once', async t => {
  const { file, open } = fixture(t);
  const parent = open();
  const url = new URL('./online-store.mjs', import.meta.url).href;
  const program = `
    import { OnlineStore } from ${JSON.stringify(url)};
    const store = new OnlineStore(${JSON.stringify(file)}, 'test-v1');
    const generation = store.status().generation;
    const record = id => store.record({ id, generation, armId: ${JSON.stringify(a)},
      contextId: ${JSON.stringify(c)}, reward: 1 },
      previous => new Float64Array([(previous?.[0] ?? 0) + 1, 0.25]),
      previous => ({ mass: (previous?.mass ?? 0) + 0.5, centered: (previous?.centered ?? 0) + 0.125 }));
    if (!record(process.argv[1])) process.exitCode = 1;
    record('shared');
    if (!store.recordSelection({ generation, contextId: ${JSON.stringify(c)}, armId: ${JSON.stringify(a)},
      trial: true })) process.exitCode = 1;
    store.close();
  `;
  await Promise.all(Array.from({ length: 5 }, (_, i) =>
    exec(process.execPath, ['--input-type=module', '-e', program, `child-${i}`])));
  assert.deepEqual(parent.read([a]).get(a), { state: new Float64Array([6, 0.25]), count: 6 });
  assert.deepEqual(parent.read([a], c).get(a).context, { count: 6, mass: 3, centered: 0.75 });
  assert.equal(parent.status().updates, 6);
  assert.deepEqual(parent.readExploration([a], c), {
    globalCount: 5, contextCount: 5, lastGlobalTrial: 5, lastContextTrial: 5, effectiveCount: 6,
    arms: new Map([[a, { ...untried, selectionCount: 5, lastSelectedContextCount: 5,
      lastTrialGlobalCount: 5, lastTrialContextCount: 5 }]]),
  });
});
