import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import extension, { registerClassifier } from './index.ts';
import { LocalBackend } from './local-backend.mjs';
import { HabitStore, manualTaskProfile } from './habits.mjs';

function habitHarness(t, { verification = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cirno-habit-extension-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new HabitStore({ file: join(dir, 'habits.json'), enabled: true, threshold: 5, min_similarity: 0.985, min_margin: 0.04 });
  const commands = new Map(), events = new Map();
  const h = { commands, events, store, calls: 0, embeds: 0, rules: 0, entries: [], notices: [], closes: 0, verifications: 0, aborts: 0 };
  const model = { provider: 'p', id: 'best' };
  const ctx = { mode: 'tui', model, modelRegistry: { getAvailable: () => [model] }, abort() { h.aborts++; },
    ui: { notify: message => h.notices.push(message), setStatus() {} } };
  h.ctx = ctx;
  const semantic = { async embed() { h.embeds++; return { vector: [1, ...Array(383).fill(0)] }; },
    async close() { h.closes++; }, async prepare() {} };
  h.semantic = semantic;
  h.cfg = { price_preference_file: join(dir, 'price.json'), habits: { verify_uncertain: verification } };
  h.analyze = async () => ({ schema_version: '1', input_status: 'ready', task_profile: {
    kind: 'code_implement', difficulty: 'routine', requirements: [], reusable: true } });
  const backend = { close: async () => {} };
  if (verification) backend.profile = async text => { h.verifications++; return h.analyze(text); };
  registerClassifier({ registerEntryRenderer() {},
    registerCommand: (name, command) => commands.set(name, command),
    on: (name, handler) => events.set(name, handler),
    appendEntry: (type, data) => h.entries.push({ type, data }),
    async setModel(m) { ctx.model = m; await events.get('model_select')({ model: m, source: 'set' }, ctx); return true; },
  }, h.cfg, backend, async (_cfg, _task, opts) => {
    h.calls++; h.lastOptions = opts;
    return { status: 'ok', source: 'gemma', candidates: [
      { candidate_id: 'one', provider: 'p', model: 'best', quality_level: 4, evidence_ids: ['ev'] },
    ], task_profile: { kind: 'code_implement', difficulty: 'routine', requirements: [], reusable: true } };
  }, { store, semantic, manualProfile: text => { h.rules++; return manualTaskProfile(text); } });
  h.start = (text = '写一个 Python 函数检查回文') => events.get('before_agent_start')({ messageType: 'user', prompt: text }, ctx);
  h.finish = (extra = {}) => events.get('agent_end')({ messages: [{ role: 'assistant', provider: 'p', model: ctx.model.id,
    content: [{ type: 'text', text: 'done' }], stopReason: 'stop', ...extra }] }, ctx);
  h.command = (name, args = '') => commands.get(name).handler(args, ctx);
  t.after(() => events.get('session_shutdown')());
  return h;
}

test('five successful Gemma routes enable exact-input bypass without E5; hits and /classify never reinforce', async t => {
  const h = habitHarness(t); await h.command('bakarouter');
  for (let i = 0; i < 5; i++) {
    await h.start(); assert.equal(h.lastOptions.includeTaskProfile, true); await h.finish();
  }
  assert.equal(h.calls, 5); assert.equal(h.rules, 0);
  assert.equal(h.store.read().groups[0].counts[0].count, 5);
  const learned = h.store.read(), embedsBeforeHit = h.embeds;
  await h.start(); await h.finish(); await h.finish();
  assert.equal(h.calls, 5); assert.equal(h.embeds, embedsBeforeHit);
  assert.deepEqual(h.store.read(), learned); // Exact hits add neither counts, samples nor receipts.
  assert(h.notices.some(s => s.includes('习惯命中'))); assert.equal(h.entries.length, 0);
  await h.command('classify', '写一个函数');
  assert.equal(h.calls, 6); assert.equal(h.lastOptions.includeTaskProfile, false);
  assert.equal(h.entries.at(-1).type, 'cirno-classification');
  await h.command('baka', 'habits off');
  await h.start(); await h.finish();
  assert.equal(h.calls, 7); assert.equal(h.lastOptions.includeTaskProfile, false);
  assert.equal(h.store.read().groups[0].counts[0].count, 5);
});

test('an uncertain first-language match needs Gemma confirmation; repeated verified input skips both encoders and never teaches itself', async t => {
  const h = habitHarness(t, { verification: true }); await h.command('bakarouter');
  for (let i = 0; i < 5; i++) { await h.start(); await h.finish(); }
  const learned = h.store.read();
  h.semantic.embed = async () => { h.embeds++; return { vector: [0.9, Math.sqrt(0.19), ...Array(382).fill(0)] }; };
  const query = 'Write a Python palindrome function.';
  const before = h.embeds;
  await h.start(query); await h.finish();
  assert.equal(h.verifications, 1); assert.equal(h.calls, 5); assert.equal(h.embeds, before + 1);
  assert.deepEqual(h.store.read(), learned);
  assert(h.notices.some(text => text.includes('Gemma 已核验')));
  await h.start(query); await h.finish();
  assert.equal(h.verifications, 1); assert.equal(h.embeds, before + 1); assert.equal(h.calls, 5);
  assert.deepEqual(h.store.read(), learned);
  await h.command('classify', query); assert.equal(h.calls, 6); assert.equal(h.verifications, 1);
  h.cfg.habits.verify_uncertain = false;
  await h.start(query); assert.equal(h.calls, 7); assert.equal(h.verifications, 1);
});

test('verification rejects changed requirements, propagates missing input, and stops reusing caches after group changes', async t => {
  const h = habitHarness(t, { verification: true }); await h.command('bakarouter');
  for (let i = 0; i < 5; i++) { await h.start(); await h.finish(); }
  const vector = [0.9, Math.sqrt(0.19), ...Array(382).fill(0)];
  h.semantic.embed = async () => ({ vector });
  h.analyze = async () => ({ schema_version: '1', input_status: 'ready', task_profile: {
    kind: 'code_implement', difficulty: 'routine', requirements: ['tools'], reusable: true } });
  await h.start('Run a palindrome function'); assert.equal(h.calls, 6); assert.equal(h.verifications, 1);
  h.analyze = async () => ({ schema_version: '1', input_status: 'missing', task_profile: {
    kind: 'translate', difficulty: 'routine', requirements: [], reusable: false } });
  await h.start('Translate the missing text'); assert.equal(h.calls, 6); assert.equal(h.aborts, 1);
  h.analyze = async () => ({ schema_version: '1', input_status: 'ready', task_profile: {
    kind: 'code_implement', difficulty: 'routine', requirements: [], reusable: true } });
  await h.start('Write code in English'); assert.equal(h.calls, 6);
  await h.command('baka', 'habits threshold 6');
  await h.start('Write code in English'); assert.equal(h.calls, 7); // Cached confirmation cannot bypass a new threshold.
  await h.command('baka', 'habits clear');
  await h.start('Write code in English'); assert.equal(h.calls, 8);
});

test('stale verification never routes after a settings change; invalid verification falls back to full classification', async t => {
  const h = habitHarness(t, { verification: true }); await h.command('bakarouter');
  for (let i = 0; i < 5; i++) { await h.start(); await h.finish(); }
  h.semantic.embed = async () => ({ vector: [0.9, Math.sqrt(0.19), ...Array(382).fill(0)] });
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  h.analyze = async () => { started(); await gate; return { schema_version: '1', input_status: 'ready', task_profile: {
    kind: 'code_implement', difficulty: 'routine', requirements: [], reusable: true } }; };
  const pending = h.start('Write palindrome code'); await waiting;
  await h.command('bakarouter', 'off'); release(); await pending;
  assert.equal(h.calls, 5); assert.equal(h.aborts, 0);
  await h.command('bakarouter'); h.analyze = async () => ({ private: 'not a profile' });
  await h.start('Write palindrome code'); assert.equal(h.calls, 6);
  assert(h.notices.every(text => !text.includes('not a profile')));
});

test('clearing and relearning the same group cannot revive a previous verification cache', async t => {
  const h = habitHarness(t, { verification: true }); await h.command('bakarouter');
  const source = '写一个 Python 函数检查回文', query = 'Write a palindrome function.';
  h.semantic.embed = async text => ({ vector: text === source
    ? [1, ...Array(383).fill(0)] : [0.9, Math.sqrt(0.19), ...Array(382).fill(0)] });
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 5; i++) { await h.start(source); await h.finish(); }
    await h.start(query); await h.finish();
    assert.equal(h.verifications, round + 1);
    assert.equal(h.store.read().groups[0].counts[0].count, 5);
    await h.command('baka', 'habits clear');
  }
});

test('only explicit manual choice runs rules; manual selection overrides next automatic route and counts success', async t => {
  const h = habitHarness(t);
  await h.start(); await h.finish(); assert.equal(h.rules, 0); assert.equal(h.store.read().groups.length, 0);
  await h.command('bakarouter');
  await h.events.get('model_select')({ model: h.ctx.model, source: 'set' }, h.ctx);
  await h.start(); await h.finish();
  assert.equal(h.calls, 0); assert.equal(h.rules, 1); assert.equal(h.store.read().groups[0].counts[0].count, 1);
  await h.start(); await h.finish(); assert.equal(h.calls, 1); assert.equal(h.rules, 1);
  await h.events.get('model_select')({ model: h.ctx.model, source: 'restore' }, h.ctx);
  await h.start(); await h.finish(); assert.equal(h.calls, 2); assert.equal(h.rules, 1);
});

test('failed, truncated, cancelled and changed-model replies do not teach habits', async t => {
  const h = habitHarness(t); await h.command('bakarouter');
  for (const extra of [{ stopReason: 'error' }, { stopReason: 'aborted' }, { stopReason: 'length' }, { model: 'other' }, { content: [] }]) {
    await h.start(); await h.finish(extra);
  }
  assert.equal(h.store.read().groups.length, 0); assert.equal(h.embeds, 0);
  await h.start(); await h.command('baka', 'price cheap'); await h.finish();
  assert.equal(h.store.read().groups.length, 0);
  await h.start(); await h.events.get('session_shutdown')(); await h.finish();
  assert.equal(h.store.read().groups.length, 0);
});

test('semantic errors fall back to Gemma, changed price scope misses, and unavailable habit winners fall back', async t => {
  const h = habitHarness(t); await h.command('bakarouter');
  for (let i = 0; i < 5; i++) { await h.start(); await h.finish(); }
  h.semantic.embed = async () => { throw Error('private error'); };
  await h.start('写一个 Python 函数统计列表中偶数的数量');
  assert.equal(h.calls, 6); // An unlearned input must encode; failure falls back without leaking details.
  assert(h.notices.every(n => !n.includes('private error')));
  h.semantic.embed = async () => ({ vector: [1, ...Array(383).fill(0)] });
  h.store.lookup = () => ({ provider: 'p', model: 'removed', count: 5, threshold: 5 });
  await h.start('写一个 Python 函数反转列表'); assert.equal(h.calls, 7);
  await h.command('baka', 'price premium');
  await h.start(); assert.equal(h.calls, 8);
  await h.command('baka', 'habits clear'); assert.equal(h.store.read().groups.length, 0);
});

test('a price change during semantic matching falls back to classification', async t => {
  const h = habitHarness(t);
  h.cfg.pricing_file = `${h.cfg.price_preference_file}.rates`;
  const setPrice = rate => writeFileSync(h.cfg.pricing_file, JSON.stringify({
    schema_version: '1', currency: 'USD', models: { 'p/best': {
      input_per_million: rate, output_per_million: rate, source: 'user',
      checked_at: '2020-01-01', valid_until: '2099-01-01', note: 'Synthetic fixture.',
    } },
  }));
  setPrice(1);
  await h.command('bakarouter');
  for (let i = 0; i < 5; i++) { await h.start(); await h.finish(); }
  h.semantic.embed = async () => {
    setPrice(9);
    return { vector: [1, ...Array(383).fill(0)] };
  };
  await h.start('写一个 Python 函数统计列表中的偶数');
  assert.equal(h.calls, 6);
  assert(!h.notices.some(message => message.includes('习惯命中')));
});

test('CIRNO_HABITS=0 restores ordinary Gemma routing without learning or loading E5', async t => {
  const previous = process.env.CIRNO_HABITS;
  process.env.CIRNO_HABITS = '0';
  t.after(() => { if (previous === undefined) delete process.env.CIRNO_HABITS; else process.env.CIRNO_HABITS = previous; });
  const h = habitHarness(t); await h.command('bakarouter');
  await h.events.get('model_select')({ model: h.ctx.model, source: 'set' }, h.ctx);
  await h.start(); await h.finish();
  assert.equal(h.calls, 1); assert.equal(h.lastOptions.includeTaskProfile, false);
  assert.equal(h.embeds, 0); assert.equal(h.rules, 0); assert.equal(h.store.read().groups.length, 0);
  await h.command('baka', 'habits on'); assert(h.notices.at(-1).includes('CIRNO_HABITS=0'));
});

test('manual classification and unsupported images never switch models; default routing is off', async t => {
  t.mock.method(LocalBackend.prototype, 'request', async method => {
    assert.equal(method, 'board_admin');
    return { sources: [] };
  });
  const commands = new Map(), events = new Map(), entries = [];
  const pi = {
    registerEntryRenderer: () => {},
    registerCommand: (name, value) => commands.set(name, value),
    on: (name, value) => events.set(name, value),
    appendEntry: (type, data) => entries.push({ type, data }),
    // No dispatch API: manual commands and rejected images must not dispatch.
  };
  extension(pi);
  t.after(() => events.get('session_shutdown')());
  assert.deepEqual([...commands.keys()].sort(), ['baka','bakaprivacy','bakarouter','classify','superbakarouter']);
  assert(commands.has('classify'));
  assert(commands.has('bakarouter'));
  assert(!commands.has('classifier-auto'));
  const statuses = [], notices = [];
  const ctx = { mode: 'tui', ui: { notify(message) { notices.push(message); }, setStatus(_key, value) { statuses.push(value); } } };
  await events.get('session_start')({}, ctx);
  assert.equal(statuses.at(-1), '自动路由：关');
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'ordinary input' }, ctx);
  assert.equal(entries.length, 0);
  await commands.get('bakarouter').handler('', ctx);
  assert.equal(statuses.at(-1), '自动路由：开');
  await events.get('before_agent_start')({ messageType: 'custom', message: {} }, ctx);
  assert.equal(entries.length, 0);
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'classify this image', images: [{}] }, ctx);
  assert.equal(entries.length, 0);
  assert.match(notices.at(-1), /TEXT_ONLY_CLASSIFIER/);
  await commands.get('bakarouter').handler('invalid', ctx);
  assert.match(notices.at(-1), /用法/);
  assert.equal(statuses.at(-1), '自动路由：开');
  await commands.get('bakarouter').handler(' off ', ctx);
  assert.equal(statuses.at(-1), '自动路由：关');
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'ordinary input' }, ctx);
  assert.equal(entries.length, 0);
  await commands.get('bakarouter').handler(' ', ctx);
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'classify this image', images: [{}] }, ctx);
  assert.equal(entries.length, 0);
  await commands.get('bakarouter').handler('off', ctx);
  await commands.get('classify').handler(' ', ctx);
  assert.equal(entries[0].data.error, 'EMPTY_TASK');
});

test('only /classify displays scores; every reply identifies the actual execution model', async () => {
  const commands = new Map(), events = new Map(), entries = [], renderers = new Map();
  let classifications = 0;
  registerClassifier({
    registerEntryRenderer: (name, fn) => renderers.set(name, fn),
    registerCommand: (name, value) => commands.set(name, value),
    on: (name, value) => events.set(name, value),
    appendEntry: (type, data) => entries.push({ type, data }),
  }, {}, { close: async () => {} }, async () => {
    classifications++;
    return { status: 'ok', candidates: [{ candidate_id: 'candidate-secret-score', quality_level: 4 }] };
  });
  const ctx = { mode: 'tui', model: { provider: 'stale-provider', id: 'not-used' },
    ui: { notify() {}, setStatus() {} } };
  const start = () => events.get('agent_start')({}, ctx);
  const assistant = (model = 'actual-model') => ({ message: { role: 'assistant', provider: 'actual-provider', model } });
  await commands.get('bakarouter').handler('', ctx);
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'hello' }, ctx);
  assert.equal(classifications, 1);
  assert.equal(entries.length, 0);
  await start();
  await events.get('message_start')({ message: { role: 'user' } }, ctx);
  await events.get('message_start')(assistant(), ctx);
  await events.get('message_end')(assistant(), ctx);
  assert.deepEqual(entries, [{ type: 'cirno-execution-model', data: { model: 'actual-provider/actual-model' } }]);
  await events.get('message_start')(assistant('switched-model'), ctx);
  assert.equal(entries.length, 2);
  await commands.get('bakarouter').handler('off', ctx);
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'again' }, ctx);
  assert.equal(classifications, 1);
  await start();
  await events.get('message_start')({ message: { role: 'assistant' } }, ctx);
  await events.get('message_end')(assistant(), ctx);
  assert.equal(entries.length, 3);
  assert(entries.every(e => e.type === 'cirno-execution-model'));
  await commands.get('classify').handler('task', ctx);
  assert.equal(classifications, 2);
  assert.equal(entries.at(-1).type, 'cirno-classification');
  assert.equal(entries.length, 4);
  await events.get('session_shutdown')();
});

test('Pi price menu persists choices; only automatic user turns switch models and never show scores', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cirno-price-extension-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const prices = join(dir, 'prices.json'), prefs = join(dir, 'prefs.json');
  const rate = n => ({ input_per_million: n, output_per_million: n, source: 'user',
    checked_at: '2020-01-01', valid_until: '2099-01-01', note: 'Synthetic test price.' });
  writeFileSync(prices, JSON.stringify({ schema_version: '1', currency: 'USD',
    models: { 'p/best': rate(3), 'p/cheap': rate(1) } }));
  const cfg = { pricing_file: prices, price_preference_file: prefs };
  const commands = new Map(), events = new Map(), entries = [], notices = [], switches = [];
  const pi = {
    registerEntryRenderer() {},
    registerCommand: (name, value) => commands.set(name, value),
    on: (name, value) => events.set(name, value),
    appendEntry: (type, data) => entries.push({ type, data }),
    async setModel(model) {
      switches.push(model); ctx.model = model;
      await events.get('model_select')({ model, source: 'set' }, ctx);
      return true;
    },
  };
  let calls = 0, choice = '希望便宜';
  const ctx = { mode: 'tui', model: { provider: 'p', id: 'manual' },
    modelRegistry: { getAvailable: () => [{ provider: 'p', id: 'best' }, { provider: 'p', id: 'cheap' }] },
    ui: {
    notify: message => notices.push(message), setStatus() {},
    async select(_title, options) { assert.deepEqual(options, ['希望便宜', '均衡', '接受昂贵']); return choice; },
  } };
  const classify = async (_cfg, task, opts) => {
    calls++;
    assert.equal(task, 'unchanged task');
    assert(!('prices' in opts));
    assert(!('price_preference' in opts));
    return { status: 'ok', source: 'gemma', reason_codes: [], candidates: [
      { candidate_id: 'best', provider: 'p', model: 'best', quality_level: 4, evidence_ids: ['ev'] },
      { candidate_id: 'cheap', provider: 'p', model: 'cheap', quality_level: 3, evidence_ids: ['ev'] },
    ] };
  };
  const install = () => registerClassifier(pi, cfg, { close: async () => {} }, classify);
  install();
  await commands.get('baka').handler('price', ctx);
  assert.match(notices.at(-1), /价格偏好：希望便宜/);
  assert.equal(calls, 0);
  await commands.get('classify').handler('unchanged task', ctx);
  assert.equal(entries.at(-1).data.routing.recommended_candidate_id, 'cheap');
  install(); // Reload preserves explicit preference but resets automatic classification.
  await commands.get('baka').handler('price status', ctx);
  assert.match(notices.at(-1), /希望便宜/);
  choice = undefined;
  await commands.get('baka').handler('price', ctx); // Esc does not overwrite preference.
  await commands.get('baka').handler('price invalid', ctx);
  assert.match(notices.at(-1), /用法/);
  await commands.get('baka').handler('price 接受昂贵', ctx);
  await commands.get('classify').handler('unchanged task', ctx);
  assert.equal(entries.at(-1).data.routing.recommended_candidate_id, 'best');
  assert.equal(calls, 2);
  assert.equal(switches.length, 0);
  await commands.get('bakarouter').handler('', ctx);
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'unchanged task' }, ctx);
  assert.equal(calls, 3);
  assert.equal(entries.length, 2);
  assert.deepEqual(switches, [{ provider: 'p', id: 'best' }]);
  await commands.get('baka').handler('price 希望便宜', ctx);
  await commands.get('classify').handler('unchanged task', ctx);
  assert.equal(ctx.model.id, 'best'); // /classify does not switch, even with automatic routing on.
  assert.equal(entries.at(-1).data.routing.model, 'cheap');
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'unchanged task' }, ctx);
  assert.equal(ctx.model.id, 'cheap');
  assert.equal(switches.length, 2);
  await events.get('before_agent_start')({ messageType: 'custom', prompt: 'unchanged task' }, ctx);
  assert.equal(calls, 5); // Tool continuations/custom messages do not route again.
  await commands.get('bakarouter').handler('off', ctx);
  await events.get('before_agent_start')({ messageType: 'user', prompt: 'unchanged task' }, ctx);
  assert.equal(calls, 5);
  assert.equal(ctx.model.id, 'cheap');
  writeFileSync(prices, 'private malformed contents');
  await commands.get('classify').handler('unchanged task', ctx);
  assert.deepEqual(entries.at(-1).data, { error: 'PRICING_FILE_UNAVAILABLE' });
  assert.equal(calls, 5);
  await commands.get('baka').handler('price 均衡', ctx);
  assert.match(notices.at(-1), /价格偏好：均衡/);
});

test('turn off/on, preference changes, manual model changes and shutdown invalidate in-flight classification', async () => {
  for (const change of ['off-on', 'preference', 'manual', 'shutdown', 'cancel']) {
    const commands = new Map(), events = new Map(), entries = [], switches = [];
    let release, started;
    const waiting = new Promise(resolve => { started = resolve; });
    const barrier = new Promise(resolve => { release = resolve; });
    const controller = new AbortController();
    const ctx = { mode: 'tui', signal: controller.signal, model: { provider: 'p', id: 'original' },
      modelRegistry: { getAvailable: () => [{ provider: 'p', id: 'target' }] },
      ui: { notify() {}, setStatus() {} } };
    registerClassifier({
      registerEntryRenderer() {},
      registerCommand: (name, value) => commands.set(name, value),
      on: (name, value) => events.set(name, value),
      appendEntry: (type, data) => entries.push({ type, data }),
      setModel: async model => { switches.push(model); ctx.model = model; return true; },
    }, {}, { close: async () => {} }, async () => {
      started(); await barrier;
      return { status: 'ok', source: 'gemma', reason_codes: [], candidates: [
        { candidate_id: 'one', provider: 'p', model: 'target', quality_level: 4, evidence_ids: ['ev'] },
      ] };
    });
    await commands.get('bakarouter').handler('', ctx);
    const pending = events.get('before_agent_start')({ messageType: 'user', prompt: 'test task' }, ctx);
    await waiting;
    if (change === 'off-on') {
      await commands.get('bakarouter').handler('off', ctx);
      await commands.get('bakarouter').handler('', ctx);
    } else if (change === 'preference') await commands.get('baka').handler('price premium', ctx);
    else if (change === 'manual') {
      ctx.model = { provider: 'p', id: 'manual-selection' };
      await events.get('model_select')({ model: ctx.model, source: 'set' }, ctx);
    } else if (change === 'shutdown') await events.get('session_shutdown')();
    else controller.abort();
    release(); await pending;
    assert.equal(switches.length, 0, change);
    assert.equal(entries.length, 0, change);
  }
});

function safetyHarness(t) {
  const commands = new Map(), events = new Map();
  const models = [{ provider: 'p', id: 'best', api: 'test', baseUrl: 'http://localhost/first' },
    { provider: 'p', id: 'second', api: 'test', baseUrl: 'http://localhost/second' }];
  const h = { models, commands, events, aborts: 0, calls: 0, switches: [], notices: [], entries: [] };
  const ctx = { mode: 'tui', model: models[0], modelRegistry: { getAvailable: () => models },
    abort() { h.aborts++; }, ui: { notify: text => h.notices.push(text), setStatus() {} } };
  h.result = () => ({ status: 'ok', source: 'gemma', input_status: 'ready',
    candidates: models.map((model, i) => ({ candidate_id: model.id, provider: model.provider,
      model: model.id, quality_level: 4 - i, evidence_ids: ['e'] })) });
  registerClassifier({ registerEntryRenderer() {},
    registerCommand: (name, value) => commands.set(name, value),
    on: (name, value) => events.set(name, value), appendEntry: (type, data) => h.entries.push({ type, data }),
    async setModel(model) {
      h.switches.push(model.id);
      if (h.switchFails) return false;
      ctx.model = model;
      await events.get('model_select')({ model, source: 'set' }, ctx);
      return true;
    },
  }, {}, { close: async () => {} }, async (_cfg, _text, opts) => {
    h.calls++; h.roster = opts.getModels(); return h.result();
  });
  h.ctx = ctx;
  h.command = (name, arg = '') => commands.get(name).handler(arg, ctx);
  h.start = (event = {}) => events.get('before_agent_start')({ messageType: 'user', prompt: 'task', ...event }, ctx);
  h.finish = async (stopReason, settle = true) => {
    await events.get('agent_end')({ messages: [{ role: 'assistant', provider: ctx.model.provider,
      model: ctx.model.id, content: [{ type: 'text', text: 'answer' }], stopReason }] }, ctx);
    if (settle) await events.get('agent_settled')({ aborted: false }, ctx);
  };
  t.after(() => events.get('session_shutdown')());
  return h;
}

test('automatic missing/unclear input, weak scores and classifier errors stop execution; /classify remains read-only', async t => {
  const h = safetyHarness(t); await h.command('bakarouter');
  for (const inputStatus of ['missing', 'unclear']) {
    h.result = () => ({ status: 'ok', source: 'gemma', input_status: inputStatus,
      candidates: [{ candidate_id: 'best', provider: 'p', model: 'best', quality_level: 4, evidence_ids: ['e'] }] });
    const before = h.aborts;
    await h.start(); assert.equal(h.aborts, before + 1); assert.equal(h.switches.length, 0);
    await h.command('classify', 'task'); assert.equal(h.aborts, before + 1);
    assert.equal(h.entries.at(-1).data.routing.recommended_candidate_id, null);
  }
  h.result = () => ({ status: 'abstain', source: 'gemma', candidates: [] });
  await h.start(); assert.equal(h.aborts, 3);
  h.result = () => { throw new Error('secret error content'); };
  await h.start(); assert.equal(h.aborts, 4);
  assert(h.notices.some(text => text.includes('CLASSIFIER_INTERNAL_ERROR')));
  assert(h.notices.every(text => !text.includes('secret error content')));
});

test('failed model switches stop the turn instead of answering with the old model', async t => {
  const h = safetyHarness(t); h.ctx.model = h.models[1]; h.switchFails = true;
  await h.command('bakarouter'); await h.start();
  assert.equal(h.aborts, 1); assert.equal(h.ctx.model.id, 'second');
  assert(h.notices.some(text => text.includes('ROUTER_SWITCH_FAILED')));
});

test('real turn failures cool only automatic selection; manual success restores the same endpoint', async t => {
  const h = safetyHarness(t); await h.command('bakarouter');
  for (let i = 0; i < 2; i++) { await h.start(); await h.finish('error'); }
  await h.command('bakarouter', 'status'); assert(h.notices.at(-1).includes('p/best'));
  await h.start(); assert.equal(h.ctx.model.id, 'second');
  assert.deepEqual(h.roster.map(m => m.id), ['second']); assert.equal(h.aborts, 0);
  await h.command('classify', 'task');
  assert.equal(h.roster.length, 2); assert.equal(h.entries.at(-1).data.candidates.length, 2);
  assert.equal(h.ctx.model.id, 'second'); // The inspection command never executes or switches.
  await h.command('bakarouter', 'off'); h.ctx.model = h.models[0];
  await h.start(); await h.finish('stop');
  await h.command('bakarouter'); await h.start();
  assert.equal(h.ctx.model.id, 'best'); assert.equal(h.roster.length, 2);
});

test('automatic turns append one format guideline without replacing existing prompt sections', async t => {
  const h = safetyHarness(t), systemPromptOptions = { promptGuidelines: ['existing guideline'] };
  await h.command('bakarouter');
  await h.start({ systemPromptOptions }); await h.start({ systemPromptOptions });
  assert.equal(systemPromptOptions.promptGuidelines.length, 2);
  assert.equal(systemPromptOptions.promptGuidelines[0], 'existing guideline');
  assert.match(systemPromptOptions.promptGuidelines[1], /本轮用户明确要求/);
  const custom = { customPrompt: 'Custom system prompt', promptGuidelines: [], appendSystemPrompt: 'User addendum' };
  await h.start({ systemPromptOptions: custom }); await h.start({ systemPromptOptions: custom });
  assert.equal(custom.customPrompt, 'Custom system prompt');
  assert.equal(custom.appendSystemPrompt.match(/本轮用户明确要求/g).length, 1);
  assert(custom.appendSystemPrompt.startsWith('User addendum'));
});

test('automatic retries count once after settlement, and recovered or aborted runs do not cool a model', async t => {
  const h = safetyHarness(t); await h.command('bakarouter');
  await h.start();
  await h.finish('error', false); await h.finish('error', false); await h.finish('error');
  await h.command('bakarouter', 'status'); assert(h.notices.at(-1).includes('没有处于冷却'));
  await h.start(); await h.finish('error', false); await h.finish('stop');
  await h.start(); await h.finish('error', false);
  await h.events.get('agent_settled')({ aborted: true }, h.ctx);
  await h.start(); await h.finish('error');
  await h.command('bakarouter', 'status'); assert(h.notices.at(-1).includes('没有处于冷却'));
  await h.start(); await h.finish('error');
  await h.command('bakarouter', 'status'); assert(h.notices.at(-1).includes('p/best'));
});

test('team assignment and one alternate both honor the price mode; workers return reports without tools', async () => {
  const { TeamTurn } = await import('./team-router.mjs');
  const prices = [1, 1.2, 2, 2.2, 6, 5];
  const models = prices.map((_, n) => ({ provider: 'demo', id: 'm' + n, api: 'example', baseUrl: 'https://example.invalid' }));
  const coordinator = { ...models[0], id: 'coordinator' };
  const book = { schema_version: '1', currency: 'USD', models: Object.fromEntries(prices.map((price, i) =>
    ['demo/m' + i, { input_per_million: price, output_per_million: price, source: 'user',
      checked_at: '2026-01-01', valid_until: '9999-12-31', note: 'fixture' }])) };
  const score = async () => ({ source: 'gemma', status: 'ok', candidates: models.map((m,i) =>
    ({ provider: m.provider, model: m.id, candidate_id: m.id, quality_level: i < 2 ? 3 : 4, evidence_ids: ['e'] })) });
  for (const [preference, expected] of [['cheap', ['m0','m1']], ['balanced', ['m2','m3']], ['premium', ['m4','m5']]]) {
    const calls = [];
    const ctx = { model: coordinator, modelRegistry: { streamSimple(model, packet) {
      calls.push(model.id); assert.equal(packet.tools, undefined);
      assert.equal(packet.messages.length, 1);
      return { result: async () => ({ provider: model.provider, model: model.id,
        ...(calls.length === 1 ? { stopReason: 'error', errorMessage: '503: temporarily unavailable' }
          : { stopReason: 'stop', content: [{ type: 'text', text: 'worker report' }] }) }) };
    } } };
    const team = new TeamTurn({ coordinator, preference, score, models: () => models, prices: () => book,
      available: async () => true, guard() {}, notify() {} });
    try {
      const [job] = await team.assign([{ role: '后端', brief: '提供图书查询实现。' }], ctx);
      assert.equal(job.model, 'demo/' + expected[0]); assert.deepEqual(calls, []);
      const [report] = await team.dispatch([{ id: job.id }], ctx);
      assert.deepEqual(calls, expected); assert.equal(report.report, 'worker report');
      assert.equal(report.model, 'demo/' + expected[1]);
      await assert.rejects(team.dispatch([{ id: job.id, feedback: '再做一次', reassign: true }], ctx), /TEAM_ATTEMPT_LIMIT/);
      assert.deepEqual(calls, expected);
    } finally { team.close(); }
  }
});

test('a team never sends previously scored data to a model rebound during the final availability check', async () => {
  const { TeamTurn } = await import('./team-router.mjs');
  const coordinator = { provider: 'demo', id: 'lead', api: 'example', baseUrl: 'https://one.invalid' };
  const model = { ...coordinator, id: 'worker' }; let sends = 0;
  const ctx = { model: coordinator, modelRegistry: { streamSimple() { sends++; } } };
  const team = new TeamTurn({ coordinator, preference: 'balanced', models: () => [model],
    score: async () => ({ status: 'ok', source: 'gemma', candidates: [
      { provider: 'demo', model: 'worker', candidate_id: 'w', quality_level: 4, evidence_ids: ['e'] }] }),
    prices: () => ({ schema_version: '1', currency: 'USD', models: {} }), guard() {}, notify() {},
    available: async m => { m.baseUrl = 'https://changed.invalid'; return true; } });
  try {
    const [job] = await team.assign([{ role: '审阅', brief: '核对接口契约。' }], ctx);
    const [result] = await team.dispatch([{ id: job.id }], ctx);
    assert.equal(result.error, 'TEAM_MODEL_UNAVAILABLE'); assert.equal(sends, 0);
  } finally { team.close(); }
});

test('Pi can assign and dispatch a task-sized batch, collect every report, and add more work later', async () => {
  const { TeamTurn } = await import('./team-router.mjs');
  const { registerTeamTools } = await import('./team-tools.mjs');
  const { validateToolArguments } = await import('@earendil-works/pi-ai');
  const model = { provider: 'demo', id: 'worker', api: 'example', baseUrl: 'https://example.invalid' };
  const score = async () => ({ status: 'ok', source: 'gemma', candidates: [
    { provider: model.provider, model: model.id, candidate_id: model.id, quality_level: 4, evidence_ids: ['e'] }] });
  const team = new TeamTurn({ coordinator: model, preference: 'balanced', score, models: () => [model],
    prices: () => ({ schema_version: '1', currency: 'USD', models: {} }), available: async () => true, guard() {}, notify() {} });
  let active = 0, peak = 0;
  const calls = [];
  const ctx = { model, modelRegistry: { streamSimple(_model, packet) {
    const { role } = JSON.parse(packet.messages[0].content);
    return { result: async () => {
      calls.push(role); peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { provider: model.provider, model: model.id, stopReason: 'stop', content: [{ type: 'text', text: role }] };
    } };
  } } };
  const tools = new Map();
  registerTeamTools({ registerTool: tool => tools.set(tool.name, tool) }, () => team);
  async function call(name, args) {
    const tool = tools.get(name);
    const validated = validateToolArguments(tool, { type: 'toolCall', id: 'call', name, arguments: args });
    const result = await tool.execute('call', validated, undefined, undefined, ctx);
    return JSON.parse(result.content[0].text);
  }
  const roles = ['规划', '前端', '后端', '数据迁移', '文档', '无障碍', '搜索', '同步', '本地化'];
  const parts = roles.map(role => ({ role, brief: '提交' + role + '部分。' }));
  try {
    assert.equal(tools.get('cirno_team_assign').parameters.properties.parts.maxItems, undefined);
    assert.equal(tools.get('cirno_team_dispatch').parameters.properties.jobs.maxItems, undefined);
    const roster = await call('cirno_team_assign', { parts });
    assert.equal(new Set(roster.map(job => job.id)).size, roles.length);
    assert.deepEqual(calls, []);
    const reports = await call('cirno_team_dispatch', { jobs: roster.map(({ id }) => ({ id })) });
    assert.deepEqual(reports.map(job => job.report), roles);
    assert.deepEqual(reports.map(job => job.id), roster.map(job => job.id));
    assert.deepEqual([...calls].sort(), [...roles].sort());
    assert.equal(peak, 2);
    const [extra] = await call('cirno_team_assign', { parts: [{ role: '验收', brief: '汇总验收清单。' }] });
    assert.deepEqual(team.status().jobs.map(job => job.id), [...roster, extra].map(job => job.id));
  } finally { team.close(); }
});
