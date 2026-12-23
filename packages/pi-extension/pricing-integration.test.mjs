import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerClassifier } from './index.ts';
import { modelCatalog, classifyCatalog } from './catalog.mjs';
import { readConfig } from './core.mjs';

function setup(t, { useGo = false, realTransport = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cirno-price-flow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = { candidate_source: 'pi', batch_size: 2,
    pricing_file: join(dir, 'base.json'), researched_pricing_file: join(dir, 'researched.json'),
    local_price_models: [{ provider: 'cirno-local', model: 'gemma', base_url: 'http://127.0.0.1:18080/v1' }] };
  const price = n => ({ status: 'known', currency: 'USD', input_per_million: n, output_per_million: n,
    source: 'official', source_url: 'https://openai.com/api/pricing/',
    checked_at: '2020-01-01', valid_until: '2099-01-01', note: 'Synthetic fixture.' });
  writeFileSync(cfg.pricing_file, JSON.stringify({ schema_version: '1', currency: 'USD', models: {} }));
  const models = [{ provider: 'openai', id: 'a' },
    useGo ? { provider: 'opencode-go', id: 'qwen3.8-flash' } : { provider: 'openai', id: 'b' },
    { provider: 'cirno-local', id: 'gemma', baseUrl: 'http://127.0.0.1:18080/v1' }];
  const commands = new Map(), events = new Map(), entries = [], notices = [], actions = [], priceContexts = [], bodies = [];
  const pi = { registerEntryRenderer() {}, registerCommand: (name, value) => commands.set(name, value),
    on: (name, value) => events.set(name, value), appendEntry: (type, data) => entries.push({ type, data }) };
  const ctx = { mode: 'tui', model: models[1], modelRegistry: { getAvailable: () => models },
    ui: { notify: text => notices.push(text), setStatus() {} } };
  const result = catalog => ({ schema_version: '1', researcher: 'fixture', cache_dir: '/fixture',
    models: catalog.map(m => ({ provider: m.provider, name: m.name, status: 'documented',
      cache_hit: false, error: null, pricing: m.provider === 'openai' ? price(m.model === 'a' ? 1 : 9)
        : m.provider === 'opencode-go' ? { ...price(0.2), source: 'reference', pricing_basis: 'official_api',
          reference_provider: 'alibaba', reference_model: 'qwen3.8-flash',
          source_url: 'https://www.alibabacloud.com/help/en/model-studio/model-pricing' }
        : { status: 'unknown' },
      candidate: { candidate_id: m.candidate_id, model: m.model, revision: 'fixture', capabilities: ['test'],
        evidence: [{ evidence_id: `e-${m.candidate_id}`, source: 'configured', summary: 'Fixture evidence.' }] } })) });
  const backend = { research: async body => { actions.push(body.action); return result(body.models); },
    classify: async body => {
      bodies.push(body);
      return { schema_version: '1', status: 'ok', source: 'gemma', reason_codes: [],
        prediction: { schema_version: '1', status: 'ok', candidates: body.eligible_candidates.map(c => ({
          candidate_id: c.candidate_id, quality_level: 4, preference_fit_level: null, uncertainty: 'medium',
          evidence_ids: [c.evidence[0].evidence_id], reason_codes: ['TASK_MATCH'],
        })) }, metadata: { input_status: 'ready', attempts: [], verified_runtime: { model: 'cirno-gemma-e4b' } } };
    }, close: async () => {} };
  const classify = async (_cfg, _task, opts) => {
    const catalog = modelCatalog(models);
    await opts.research({ action: 'ensure', models: catalog });
    priceContexts.push(await opts.getPricingContext(catalog));
    return { status: 'ok', source: 'gemma', reason_codes: [], candidates: catalog.map(m => ({ ...m,
      quality_level: m.provider === 'cirno-local' ? null : 4, evidence_ids: ['fixture'] })) };
  };
  registerClassifier(pi, cfg, backend, realTransport ? classifyCatalog : classify);
  return { cfg, models, commands, entries, notices, actions, priceContexts, bodies, ctx };
}

test('Pi sends freshly researched prices and local zero through the real catalog batch transport', async t => {
  const h = setup(t, { useGo: true, realTransport: true });
  await h.commands.get('classify').handler('public fixture task', h.ctx);
  assert.equal(h.bodies.length, 2);
  assert.deepEqual(h.actions, ['ensure']);
  const ids = modelCatalog(h.models);
  const rows = h.bodies.flatMap(body => {
    assert.deepEqual(body.relevant_preferences, []);
    assert.deepEqual(body.pricing_context.prices.map(p => p.candidate_id), body.eligible_candidates.map(c => c.candidate_id));
    const raw = JSON.stringify(body.pricing_context);
    for (const forbidden of ['source_url', 'https:', 'note', 'checked_at', 'reference_provider']) {
      assert(!raw.includes(forbidden));
    }
    return body.pricing_context.prices;
  });
  assert.equal(new Set(rows.map(p => p.candidate_id)).size, 3);
  const row = model => rows.find(p => p.candidate_id === ids.find(c => c.model === model).candidate_id);
  assert.equal(row('a').input_per_million, 1);
  assert.equal(row('qwen3.8-flash').basis, 'official_api');
  assert.equal(row('qwen3.8-flash').input_per_million, 0.2);
  assert.equal(row('gemma').basis, 'local');
  assert.deepEqual(['input_per_million', 'output_per_million', 'cache_read_per_million'].map(k => row('gemma')[k]), [0, 0, 0]);
  assert.equal(h.entries.at(-1).data.routing.known_prices, 3);
});

test('automatic research prices are used in the same classification and local cost is zero', async t => {
  const h = setup(t);
  await h.commands.get('classify').handler('public fixture task', h.ctx);
  const data = h.entries.at(-1).data;
  assert.equal(data.routing.model, 'a');
  assert.equal(data.routing.known_prices, 3);
  assert.equal(data.candidates.find(m => m.provider === 'cirno-local').pricing.comparison_cost, 0);
  assert.deepEqual(h.actions, ['ensure']);
  const context = h.priceContexts.at(-1);
  const ids = modelCatalog(h.models);
  assert.equal(context.currency, 'USD');
  assert.equal(context.unit, 'per_million_tokens');
  assert.equal(context.prices.find(row => row.candidate_id === ids.find(m => m.model === 'a').candidate_id).input_per_million, 1);
  const local = context.prices.find(row => row.candidate_id === ids.find(m => m.model === 'gemma').candidate_id);
  assert.equal(local.basis, 'local');
  assert.equal(local.input_per_million, 0);
  assert.equal(local.output_per_million, 0);
  assert(!JSON.stringify(context).includes('source_url'));
  assert(existsSync(h.cfg.researched_pricing_file));
  assert.deepEqual(JSON.parse(readFileSync(h.cfg.pricing_file)).models, {});
});

test('bakamodels status never writes pricing; refresh persists results and next classification reuses them', async t => {
  const h = setup(t);
  await h.commands.get('baka').handler('models', h.ctx);
  assert(!existsSync(h.cfg.researched_pricing_file));
  assert.match(h.notices.at(-1), /只读查看/);
  await h.commands.get('baka').handler('models refresh', h.ctx);
  assert(existsSync(h.cfg.researched_pricing_file));
  const before = readFileSync(h.cfg.researched_pricing_file, 'utf8');
  await h.commands.get('baka').handler('models', h.ctx);
  assert.equal(readFileSync(h.cfg.researched_pricing_file, 'utf8'), before);
  assert.deepEqual(h.actions, ['status', 'refresh', 'status']);
  await h.commands.get('classify').handler('fixture', h.ctx);
  assert.equal(h.entries.at(-1).data.routing.model, 'a');
  h.models[2].baseUrl = 'https://paid.example/v1';
  await h.commands.get('classify').handler('fixture again', h.ctx);
  assert.equal(h.entries.at(-1).data.candidates.find(m => m.provider === 'cirno-local').pricing.status, 'unknown');
  const id = modelCatalog(h.models).find(m => m.model === 'gemma').candidate_id;
  const row = h.priceContexts.at(-1).prices.find(p => p.candidate_id === id);
  assert.equal(row.status, 'unknown');
  assert.equal(row.input_per_million, null);
});

test('Go official API reference prices affect all three price preferences in the same turn', async t => {
  const h = setup(t, { useGo: true });
  for (const [mode, provider] of [['cheap', 'opencode-go'], ['balanced', 'opencode-go'], ['premium', 'openai']]) {
    await h.commands.get('baka').handler('price ' + mode, h.ctx);
    await h.commands.get('classify').handler('fixture', h.ctx);
    const data = h.entries.at(-1).data;
    assert.equal(data.routing.provider, provider);
    assert.equal(data.routing.known_prices, 3);
    const go = data.candidates.find(row => row.provider === 'opencode-go').pricing;
    assert.equal(go.status, 'known');
    assert.equal(go.pricing_basis, 'official_api');
    assert.equal(go.comparison_cost, 0.0004);
  }
  await h.commands.get('baka').handler('models', h.ctx);
  assert(!h.notices.at(-1).includes('套餐计费'));
});

test('config resolves research price cache and rejects non-local or credential-bearing zero-price bindings', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cirno-price-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  const base = { schema_version: '1', candidate_source: 'pi', candidates: [],
    classifier_url: 'http://127.0.0.1:18081', classifier_token_file: 'api.token', researched_pricing_file: '../prices.json' };
  const read = value => { writeFileSync(file, JSON.stringify(value)); return readConfig(file); };
  assert.equal(read(base).researched_pricing_file, join(dir, '../prices.json'));
  const { researched_pricing_file: _path, ...legacy } = base;
  assert.equal(read(legacy).researched_pricing_file, join(dir, '../.runtime/model-prices.researched.json'));
  for (const base_url of ['https://paid.example/v1', 'http://user:pass@localhost/v1', 'http://localhost/v1?key=x']) {
    assert.throws(() => read({ ...base, local_price_models: [{ provider: 'p', model: 'm', base_url }] }), /INVALID_CONFIG/);
  }
});
