import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, loopback, readConfig, requestJson, validateResult, summarize, formatResult } from './core.mjs';
import { buildPricingContext } from './pricing-context.mjs';

const candidates = [{ candidate_id: 'one', model: 'one', revision: 'test', capabilities: ['test'], evidence: [{ evidence_id: 'ev1', source: 'configured', summary: 'Test configuration.' }] }];
function result() { return { schema_version: '1', status: 'ok', source: 'gemma', prediction: { schema_version: '1', status: 'ok', candidates: [{ candidate_id: 'one', quality_level: 3, preference_fit_level: null, uncertainty: 'high', evidence_ids: ['ev1'], reason_codes: ['TASK_MATCH'] }] }, fallback_candidate_id: null, metadata: { latency_ms: 1, verified_runtime: { model: 'gemma' }, attempts: [] }, reason_codes: [] }; }
async function server(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
function config(t, url) {
  const dir = mkdtempSync(join(tmpdir(), 'cirno-pi-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'token'); writeFileSync(file, 'test-key-not-a-real-secret', { mode: 0o600 });
  return { classifier_url: url, gateway_url: url, classifier_token_file: file, gateway_token_file: file, candidates };
}

test('only literal loopback HTTP endpoints, without credentials/query', () => {
  assert.equal(loopback('http://127.0.0.1:1234').hostname, '127.0.0.1');
  for (const url of ['http://localhost:1234', 'https://example.com', 'http://127.0.0.1@evil.test', 'http://127.0.0.1/?secret=1', 'http://user:pass@127.0.0.1']) assert.throws(() => loopback(url));
});

test('Pi catalogs load without legacy cards or a gateway; configured mode still requires both', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cirno-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  const base = { schema_version: '1', candidate_source: 'pi', candidates: [],
    classifier_url: 'http://127.0.0.1:18081', classifier_token_file: 'api.token' };
  const read = value => { writeFileSync(file, JSON.stringify(value)); return readConfig(file); };
  const cfg = read(base);
  assert.deepEqual(cfg.candidates, []);
  assert.equal(cfg.gateway_url, undefined);
  assert.equal(cfg.gateway_token_file, undefined);
  assert.equal(cfg.classifier_token_file, join(dir, 'api.token'));
  const trials = trial_interval => read({ ...base,online_learning:{ file:'data/learn.sqlite',mode:'local',trial_interval } });
  for (const value of [undefined,0,2,10]) assert.equal(trials(value).online_learning.trial_interval,value);
  for (const value of [-1,1,2.5,'10',true]) assert.throws(() => trials(value), /INVALID_CONFIG/);
  assert.throws(() => read({ ...base, candidate_source: 'configured' }), /INVALID_CONFIG/);
  assert.throws(() => read({ ...base, candidate_source: 'configured', candidates }), /INVALID_LOCAL_URL/);
  assert.throws(() => read({ ...base, gateway_url: 'http://127.0.0.1:18099/v1' }), /INVALID_CONFIG/);
  assert.throws(() => read({ ...base, gateway_token_file: 'gateway.token' }), /INVALID_LOCAL_URL/);
  const v3 = extra => read({ ...base, online_learning:{ file:'data/learn.sqlite', mode:'local', ...extra } });
  for (const value of [0,2,5]) assert.equal(v3({ global_trial_interval:value }).online_learning.global_trial_interval,value);
  for (const value of [-1,1,2.5,'5',null]) assert.throws(() => v3({ global_trial_interval:value }),/INVALID_CONFIG/);
  for (const value of [0,0.01]) assert.equal(v3({ trial_max_extra_usd:value }).online_learning.trial_max_extra_usd,value);
  for (const value of [-1,'0.01',null]) {
    assert.throws(() => v3({ trial_max_extra_usd:value }),/INVALID_CONFIG/);
    assert.throws(() => v3({ trial_zero_max_usd:value }),/INVALID_CONFIG/);
  }
  const legacy = read({ ...base, candidate_source: 'configured', candidates,
    gateway_url: 'http://127.0.0.1:18099/v1', gateway_token_file: 'gateway.token' });
  assert.equal(legacy.gateway_token_file, join(dir, 'gateway.token'));
});
for (const [name, mutate] of Object.entries({
  'unknown candidate': r => { r.prediction.candidates[0].candidate_id = 'evil'; },
  'duplicate candidate': r => r.prediction.candidates.push(r.prediction.candidates[0]),
  'score out of range': r => { r.prediction.candidates[0].quality_level = 5; },
  'fractional score': r => { r.prediction.candidates[0].quality_level = 1.5; },
  'cross candidate evidence': r => { r.prediction.candidates[0].evidence_ids = ['other']; },
  'invented preferences': r => { r.prediction.candidates[0].preference_fit_level = 1; },
  'invented measurement': r => { r.prediction.candidates[0].reason_codes = ['OBSERVED_PERFORMANCE']; },
  'unknown fallback': r => { r.fallback_candidate_id = 'evil'; },
  'null successful score': r => { r.prediction.candidates[0].quality_level = null; },
  'contradictory status': r => { r.status = 'blocked'; },
})) test(`rejects ${name}`, () => { const r = result(); mutate(r); assert.throws(() => validateResult(r, candidates)); });

test('abstention has no made-up score or dispatch choice', () => {
  const r = result(); r.status = r.prediction.status = 'abstain'; r.source = 'rules';
  r.prediction.candidates[0].quality_level = null;
  const summary = summarize(validateResult(r, candidates));
  assert.equal(summary.candidates[0].quality_level, null);
  assert.equal('selected_model' in summary, false);
});

test('input-readiness diagnostics survive summary without storing untrusted extra fields', () => {
  const r = result(); r.status = r.prediction.status = 'abstain';
  r.prediction.candidates[0].quality_level = null;
  r.metadata.input_status = 'missing'; r.metadata.pipeline_version = 'v3';
  r.metadata.candidate_evidence_status = { one: 'insufficient', evil: 'private marker' };
  const summary = summarize(validateResult(r, candidates));
  assert.equal(summary.input_status, 'missing');
  assert.deepEqual(summary.candidate_evidence_status, { one: 'insufficient' });
  assert.match(formatResult(summary), /缺少完成任务所必需的输入/);
  assert.equal(JSON.stringify(summary).includes('private marker'), false);
  r.metadata.input_status = 'unclear'; r.metadata.pipeline_version = 'v2';
  const unclear = summarize(validateResult(r, candidates));
  assert.equal(unclear.input_status, 'unclear');
  assert.match(formatResult(unclear), /任务目标或所指材料不明确/);
});

test('ten-point display distinguishes direct scores, conditional evidence and missing matches', () => {
  const direct = { evaluation: 'EditBench', raw: 62, model: 'model', effort: 'high',
    environment: 'CLI', version: 'v2', url: 'https://example.com/bench' };
  const coding = { dimension: 'coding', weight: 0.7, score: 6, evidence: [direct] };
  const visual = { dimension: 'vision', weight: 0.3, score: null, evidence: [], missing_evaluations: ['VisionBench'] };
  const format = row => formatResult({ status: 'ok', source: 'gemma', score_scale: 10, boards: [], reason_codes: [],
    pipeline_version: 'task-percentiles-v1', candidates: [{ provider: 'vendor', model: 'model', ...row }] });

  const partial = format({ quality_level: 6, basis: 'partial', coverage: 0.7, components: [coding, visual] });
  assert.match(partial, /vendor\/model · 6\.0\/10 · 部分实测 · 加权覆盖 70%/);
  assert.match(partial, /EditBench 62 \[model, high, CLI, v2\]/);
  assert.match(partial, /视觉（30%） 未知\s+缺少可比成绩 VisionBench/);
  assert.doesNotMatch(partial, /条件参考|分项参考|跨推理档参考|备用参照/);

  const effort = format({ quality_level: 6, basis: 'reference', match_reason: 'effort', components: [{ ...coding,
    evidence: [{ ...direct, match: 'effort', requested_effort: 'none', requested_effort_mode: 'explicit' }] }] });
  assert.match(effort, /6\.0\/10 · 条件参考（降级） · 缺少请求档位成绩/);
  assert.match(effort, /high, CLI, v2, 跨推理档参考, 请求档位 none（显式）/);
  assert.doesNotMatch(effort, /实测/);

  const task = format({ quality_level: 5, basis: 'reference', match_reason: 'task', components: [{ ...visual, score: 5,
    missing_evaluations: [], evidence: [{ ...direct, evaluation: 'MixedVision', match: 'task', requested_effort: '',
      requested_effort_mode: 'default', reference_version: '2026-05/image-panel-v1' }] }] });
  assert.match(task, /条件参考（降级） · 缺少目标任务分项/);
  assert.match(task, /相关任务分项参考, 使用默认档位, 备用参照/);

  const unknown = format({ quality_level: null, basis: 'unknown', match_reason: 'ambiguous' });
  assert.match(unknown, /未知\/10 · 资料不足 · 型号匹配有歧义/);
});

test('HTTP redirect does not forward credentials', async t => {
  let calls = 0;
  const url = await server(t, (_req, res) => { calls++; res.writeHead(302, { Location: '/leak' }); res.end(); });
  await assert.rejects(requestJson(url, 'test-key'), /HTTP_302/);
  assert.equal(calls, 1);
});

test('HTTP errors do not echo response secrets', async t => {
  const url = await server(t, (_req, res) => { res.writeHead(401); res.end('sensitive-server-body'); });
  await assert.rejects(requestJson(url, 'test-key'), error => error.message === 'HTTP_401');
});

test('deadline and caller cancellation stop requests', async t => {
  const url = await server(t, () => {});
  await assert.rejects(requestJson(url, 'test-key', { timeoutMs: 20 }), /CLASSIFIER_TIMEOUT/);
  const c = new AbortController(); c.abort();
  await assert.rejects(requestJson(url, 'test-key', { signal: c.signal }), /CLASSIFIER_CANCELLED/);
});

test('bounded response rejects oversized body', async t => {
  const url = await server(t, (_req, res) => res.end('x'.repeat(300000)));
  await assert.rejects(requestJson(url, 'test-key'), /RESPONSE_TOO_LARGE|HTTP_RESPONSE_ERROR/);
});

test('classifies only live configured candidates, never sends preferences, records no raw task', async t => {
  let posted;
  const url = await server(t, (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-key-not-a-real-secret');
    if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'one' }, { id: 'unconfigured' }] })); return; }
    assert.equal(req.url, '/v1/classify');
    let data = ''; req.on('data', c => data += c); req.on('end', () => { posted = JSON.parse(data); res.end(JSON.stringify(result())); });
  });
  const cfg = config(t, url);
  cfg.candidates = [...candidates, { ...candidates[0], candidate_id: 'missing', model: 'missing' }];
  const summary = await classify(cfg, 'private task marker');
  assert.deepEqual(posted.relevant_preferences, []);
  assert.equal(Object.hasOwn(posted, 'pricing_context'), false);
  assert.deepEqual(posted.eligible_candidates, candidates);
  assert.deepEqual(summary.omitted_candidates, ['missing']);
  assert.equal(JSON.stringify(summary).includes('private task marker'), false);
  assert.equal(summary.classifier_model, 'gemma');
});

test('no eligible models does not invoke classifier', async t => {
  const paths = [];
  const url = await server(t, (req, res) => { paths.push(req.url); res.end(JSON.stringify({ data: [] })); });
  await assert.rejects(classify(config(t, url), 'task'), /NO_ELIGIBLE_MODEL/);
  assert.deepEqual(paths, ['/models']);
});

test('empty, oversized and image tasks rejected before HTTP; no silent truncation', async t => {
  const cfg = config(t, 'http://127.0.0.1:1');
  await assert.rejects(classify(cfg, ' '), /EMPTY_TASK/);
  await assert.rejects(classify(cfg, '中'.repeat(4000)), /CONTEXT_TOO_LARGE/);
  await assert.rejects(classify(cfg, 'image question', { images: true }), /TEXT_ONLY_CLASSIFIER/);
});

test('fixed candidates attach prices only for available models and count their bytes', async t => {
  const url = await server(t, (req, res) => {
    assert.equal(req.url, '/models'); res.end(JSON.stringify({ data: [{ id: 'one' }] }));
  });
  const cfg = config(t, url);
  cfg.candidates = [...candidates, { ...candidates[0], candidate_id: 'missing', model: 'missing' }];
  let snapshots = 0, inferences = 0;
  const options = {
    getPricingContext: async catalog => {
      snapshots++;
      assert.deepEqual(catalog, [{ candidate_id: 'one', provider: 'cirno-gateway', model: 'one' }]);
      return buildPricingContext({ schema_version: '1', currency: 'USD', models: {} }, catalog);
    },
    localClassify: async body => {
      inferences++;
      assert.deepEqual(body.pricing_context.prices.map(row => row.candidate_id), ['one']);
      const r = result(); r.metadata.pricing_context_sha256 = 'b'.repeat(64);
      r.metadata.pricing_context_prompt_sha256 = 'd'.repeat(64); return r;
    },
  };
  const summary = await classify(cfg, 'task', options);
  assert.equal(summary.pricing_context_sha256, 'b'.repeat(64));
  assert.equal(summary.pricing_context_prompt_sha256, 'd'.repeat(64));
  assert.deepEqual(summary.omitted_candidates, ['missing']);
  const emptyBody = { schema_version: '1', task: { text: '' }, eligible_candidates: candidates, relevant_preferences: [] };
  const atByteLimit = 'x'.repeat(10000 - Buffer.byteLength(JSON.stringify(emptyBody)));
  await classify(cfg, atByteLimit, { localClassify: async () => result() });
  await assert.rejects(classify(cfg, atByteLimit, options), /CONTEXT_TOO_LARGE/);
  assert.equal(snapshots, 2); assert.equal(inferences, 1);
});
