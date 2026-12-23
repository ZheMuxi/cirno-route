import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DecisionHistory } from './decision-history.mjs';
import { formatDecision, showStatistics } from './decision-ui.mjs';
import { readConfig } from './core.mjs';
import { FEATURE_VERSION } from './linucb.mjs';
import { ONLINE_SCORE } from './pricing.mjs';
import { endpointId } from './hard-capabilities.mjs';

const privateData = 'private-instruction-49';
const models = ['a','b'].map(id => ({ provider:'demo', id, api:'completions', baseUrl:'https://private.invalid/api' }));
const usage = { input:10,output:20,cacheRead:5,cacheWrite:0,totalTokens:35 };
const book = { models:{ 'demo/a':{ source:'official', input_per_million:2,output_per_million:5,
  cache_read_per_million:1, checked_at:'2000-01-01',valid_until:'2099-01-01' } } };
const reply = (model='a',stopReason='stop') => ({ role:'assistant',provider:'demo',model,
  usage, stopReason,content:[{ type:'text',text:privateData }], errorMessage:privateData });
const result = { source:'gemma',status:'ok',input_status:'ready',score_scale:10,pipeline_version:FEATURE_VERSION,
  task_sha256:privateData,online:{ mode:'local',alpha:0.15 }, latency_ms:12,
  task_profile:{ kind:'code_implement',difficulty:'routine',requirements:[],original:privateData },
  candidates:['a','b','sk-fixture-hidden'].map(model => ({ model,provider:'demo',quality_level:6.5,
    [ONLINE_SCORE]:true,hard_ok:true,online:{ uncertainty:1,count:0 },evidence_ids:[privateData],
    note:privateData,endpoint:privateData })) };

function fixture(t,limit=5) {
  const root = mkdtempSync(join(tmpdir(),'cirno-decision-'));
  const file = join(root,'private','history.db');
  const config = { enabled:true,limit,file };
  const history = new DecisionHistory(config);
  t.after(() => { history.close(); rmSync(root,{ recursive:true,force:true }); });
  const start = () => {
    const trace = history.begin('ordinary','balanced','local');
    trace.select(models[0],result,'router');
    trace.start(book);
    return trace;
  };
  return { config, root, file, history, start, store:history.store };
}

test('only approved metadata persists, not prompts, errors, paths, credentials, or receipt IDs', t => {
  const { history,store,start,file } = fixture(t);
  assert.deepEqual(store.rows(),[]);
  assert.equal(existsSync(file),false);
  const trace = start();
  const first = reply('a','toolUse');
  trace.replies([first,first,reply()],models);
  trace.settle(false,true,true);
  assert.equal(existsSync(file),false);
  history.save(trace,'partial',{ id:privateData });
  history.save(trace,'bad');
  assert.equal(statSync(file).mode & 0o777,0o600);
  assert.equal(statSync(dirname(file)).mode & 0o777,0o700);
  const [r] = store.rows();
  assert.equal(store.rows().length,1);
  assert.equal(r.model,'demo/a');
  assert.equal(r.selected,'demo/a');
  assert.equal(r.samplesBefore,0);
  assert.equal(r.feedback,'partial');
  assert.equal(r.tokens,70);
  assert.equal(r.usd,0.00025);
  assert.equal(r.kind,'code_implement');
  assert.equal(r.classificationMs,12);
  assert.equal(r.pipeline,FEATURE_VERSION);
  assert.equal(r.alpha,0.15);
  assert.equal(r.detail,undefined);
  const [row] = store.detail(r.group);
  assert.equal(row.detail.candidates.length,3);
  assert.equal(row.detail.candidates[0].uncertainty,1);
  assert.match(formatDecision(row),/6\.5\/10/);
  for (const text of [privateData,'private.invalid','sk-fixture-hidden']) assert.equal(readFileSync(file).includes(text),false);
});

test('a retry keeps a single root, per-model attempts, and partial cost without fabricated zeroes', t => {
  const { start,history,store } = fixture(t);
  const trace = start();
  trace.replies([reply('a','error')],models);
  trace.select(models[1],result,'retry');
  trace.start(book);
  trace.replies([reply('b')],models);
  trace.settle(false,true,true);
  history.save(trace,'skip');
  const [r] = store.detail(trace.group);
  assert.deepEqual(r.detail.selections.map(s => s.source),['router','retry']);
  assert.equal(r.model,'demo/b');
  assert.equal(r.tokens,70);
  assert.equal(r.usd,null);
  assert.equal(r.knownUsd,0.000125);
  assert.equal(r.byModel.length,2);
  assert.equal(r.samplesBefore,undefined);
  assert.equal(r.outcome,'completed');
  assert.equal(r.feedback,'skip');
});

test('worker attempts, reviews and manual feedback are joined only to the correct root', t => {
  const { start,history,store } = fixture(t);
  const trace = start();
  const worker = trace.startAttempt({ id:'secret-job-raw', model:models[0], result, mode:'implement',classificationMs:5.8 });
  worker.message(reply()); worker.end('reported');
  trace.review('secret-job-raw',0);
  const retry = trace.startAttempt({ id:'new-id',model:models[1],result,mode:'implement',classificationMs:null });
  retry.message(reply('b')); retry.end('reported'); trace.review('new-id',1);
  trace.replies([reply()],models);
  trace.settle(false,true,true);
  history.save(trace,undefined,{ id:'ticket' });
  history.rate({ id:'wrong' },'bad');
  assert.equal(store.rows()[0].feedback,'none');
  history.rate({ id:'ticket' },'good');
  history.rate({ id:'ticket' },'bad');
  assert.deepEqual(store.rows().map(r => r.feedback),['good','rework','accept']);
  assert.deepEqual(store.rows().map(r => r.classificationMs),[12,6,null]);
  assert.equal(new Set(store.rows().map(r => r.group)).size,1);
  assert.equal(readFileSync(store.file).includes('secret-job-raw'),false);
});

test('bounded group retention, reopening and cross-session pause and clear invalidate pending writes', t => {
  const { start,config,history,store } = fixture(t,2);
  const first = start();
  history.save(first,'good');
  history.save(start(),'partial');
  history.save(start(),'bad');
  assert.equal(store.rows().length,2);
  assert.deepEqual(store.detail(first.group),[]);
  const other = new DecisionHistory(config);
  t.after(() => other.close());
  assert.deepEqual(other.store.rows().map(r => r.feedback),['bad','partial']);
  const stale = start();
  other.store.configure('off');
  assert.equal(history.begin('fixed'),null);
  other.store.configure('on');
  history.save(stale,'good');
  assert.deepEqual(store.rows().map(r => r.feedback),['bad','partial']);
  const old = start();
  other.store.configure('clear');
  history.save(old,'good');
  assert.deepEqual(store.rows(),[]);
  history.save(start(),'bad');
  assert.equal(other.store.rows().length,1);
});

test('TUI statistics offer read-only selection and require confirmation to clear',async t => {
  const { store,start,history } = fixture(t);
  history.save(start(),'skip');
  const messages = [];
  const ctx = { mode:'tui', ui:{ notify:text => messages.push(text), confirm:async () => false,
    select:async (_title,choices) => choices.includes('最近决策') ? '最近决策' : choices[0] } };
  await showStatistics(store,'menu',ctx);
  assert.match(messages[0],/候选模型/);
  await showStatistics(store,'clear',ctx);
  assert.equal(store.rows().length,1);
  ctx.ui.confirm = async () => true;
  await showStatistics(store,'clear',ctx);
  assert.equal(store.rows().length,0);
});

test('history config excludes colliding settings and database sidecars', t => {
  const { root } = fixture(t);
  const example = JSON.parse(readFileSync(new URL('../../config/pi-classifier.json',import.meta.url),'utf8'));
  const file = join(root,'config.json');
  for (const history of [
    { limit:0 }, { limit:5001 }, { enabled:'yes' }, { file:example.online_learning.file },
    { file:example.online_learning.file+'-wal' }, { file:example.privacy_file },
  ]) {
    writeFileSync(file,JSON.stringify({ ...example,decision_history:{ ...example.decision_history,...history } }));
    assert.throws(() => readConfig(file),{ code:'INVALID_CONFIG' });
  }
});

test('cost prediction uses completed ordinary tasks from the same bound model and task profile', t => {
  const { start,history,store } = fixture(t,40);
  const candidate = { candidate_id:'a',provider:'demo',model:'a',endpoint:endpointId(models[0]) };
  const otherEndpoint = { ...candidate,candidate_id:'same-model',endpoint:endpointId({ ...models[0],baseUrl:'https://other.invalid' }) };
  const candidates = [candidate,otherEndpoint];
  const predictions = (profile = result.task_profile, role = 'ordinary') => history.costEstimates(profile,role,candidates);
  const save = (trace, messages, registry = models, status = [false,true,true]) => {
    trace.replies(messages,registry);
    trace.settle(...status);
    history.save(trace,'skip');
  };
  for (let i=0;i<4;i++) save(start(),[reply()]);
  assert.equal(predictions().size,0);

  // A complete-looking legacy row does not establish the endpoint identity.
  const legacy = start();
  legacy.replies([reply()],models);
  legacy.settle(false,true,true);
  const old = legacy.rows('skip')[0];
  delete old.usageEndpoint;
  store.append(legacy.generation,legacy.group,[old]);

  save(start(),[{ ...reply(), usage:{ ...usage,totalTokens:34 } }]);
  save(start(),[{ ...reply(), usage:{ ...usage,cacheRead:null } }]);
  save(start(),[{ ...reply(), api:'other-api' }]);
  save(start(),[reply()],[...models,models[0]]);
  save(start(),[reply('b')]);
  save(start(),[reply('a','length'),reply()]);
  save(start(),[reply(),{ role:'toolResult',isError:true }]);
  save(start(),[reply(),{ role:'user' },{ role:'user' }]);
  save(start(),[{ ...reply(),content:[] }]);
  save(start(),[reply()],models,[true,true,true]);
  save(start(),[reply()],models,[false,true,false]);
  const retry = start();
  retry.select(models[0],result,'retry');
  save(retry,[reply()]);
  const fixed = history.begin('fixed','balanced','local');
  fixed.fixed(models[0],result.task_profile);
  save(fixed,[reply()]);
  const unsaved = start();
  unsaved.replies([reply()],models);
  unsaved.settle(false,true,true);
  assert.equal(predictions().size,0);

  const trace = start();
  const first = reply('a','toolUse');
  save(trace,[first,first,reply()]);
  const prediction = predictions().get('a');
  assert.equal(prediction.samples,5);
  assert.equal(prediction.weight,1/9);
  assert.ok(Math.abs(prediction.input-(1000*8/9+12/9)) < 1e-8);
  assert.ok(Math.abs(prediction.output-(1000*8/9+24/9)) < 1e-8);
  assert.ok(Math.abs(prediction.cacheRead-6/9) < 1e-8);
  assert.equal(prediction.cacheWrite,0);
  assert.equal(predictions().has('same-model'),false);
  assert.equal(predictions({ ...result.task_profile,difficulty:'complex' }).size,0);
  assert.equal(predictions({ ...result.task_profile,kind:'qa' }).size,0);
  assert.equal(predictions({ ...result.task_profile,requirements:['tools'] }).size,0);
  assert.equal(predictions(result.task_profile,'coordinator').size,0);
  assert.equal(store.rows()[0].usageEndpoint,candidate.endpoint);
  assert.equal(readFileSync(store.file).includes('private.invalid'),false);

  const peer = new DecisionHistory({ file:store.file,enabled:true,limit:40 });
  t.after(() => peer.close());
  peer.store.configure('off');
  assert.equal(predictions().size,0);
  peer.store.configure('on');
  assert.equal(predictions().get('a').samples,5);
  peer.store.configure('clear');
  assert.equal(predictions().size,0);
  history.store.rows = () => { throw Error('unavailable'); };
  assert.equal(predictions().size,0);
});
