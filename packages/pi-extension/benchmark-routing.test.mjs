import assert from 'node:assert/strict';
import test from 'node:test';
import { registerClassifier } from './index.ts';
import { formatResult } from './core.mjs';
import { ModelRotation, recommend } from './pricing.mjs';
import { switchRecommendedModel } from './routing.mjs';
import { TeamTurn } from './team-router.mjs';
import { benchmarkEffort, BoardRouting, formatMatchSummary, validateBoardConfig } from './benchmark-routing.mjs';

const models = ['a','b','c'].map(id => ({ provider:'demo', id, name:id, input:['text'],
  api:'example', baseUrl:'https://example.invalid', contextWindow:65536 }));
const status = {policy:'task-percentiles-v1', sources:[{source:'arena-webdev',enabled:true,version:'official-v1',count:20}]};
const profile = {input_status:'ready', primary:'frontend', secondary:'none', context_tokens:0,
  task_profile:{kind:'code_implement',difficulty:'routine',requirements:[],reusable:true}};
const book = {schema_version:'1',currency:'USD',models:Object.fromEntries(models.map(({id},i) => ['demo/'+id,
  {input_per_million:[0.1,0.5,4][i],output_per_million:[0.1,0.5,4][i],source:'user',note:'fixture',checked_at:'2025-01-01',valid_until:'9999-12-31'}]))};
function scores(catalog) {
  return {status:'ok',source:'gemma',score_scale:10,pipeline_version:status.policy,input_status:'ready',reason_codes:[],
    task_profile:profile.task_profile,boards:status.sources,candidates:catalog.map(m => ({candidate_id:m.candidate_id,
      provider:m.provider,model:m.model,hard_ok:true,basis:'measured',coverage:1,quality_level:({a:7.1,b:8.3,c:8.7})[m.model],
      evidence_ids:['arena-webdev:overall'],lookups:[],components:[],inferred:[]}))};
}

test('an alias needs independent exact mentions of both model versions', () => {
  const cfg = identity_quote => ({ models:{'demo/gpt-1':{
    canonical:'gpt-1.5', source_url:'https://example.org/models', identity_quote }} });
  assert.doesNotThrow(() => validateBoardConfig(cfg('The alias gpt-1 currently resolves to gpt-1.5.')));
  assert.throws(() => validateBoardConfig(cfg('The evaluated model is gpt-1.5 only')), /ALIAS_EVIDENCE/);
  assert.throws(() => validateBoardConfig(cfg('gpt-1 points to gpt-1.50')), /ALIAS_EVIDENCE/);
});

test('expired and rebound aliases preserve the original candidates and capability evidence', async () => {
  const mappings = Object.fromEntries(models.map(m => ['demo/' + m.id, {
    canonical:'model-' + m.id + '-1', identity_quote:`The alias ${m.id} resolves to model-${m.id}-1.`,
    source_url:'https://example.org/models', environment:'test environment',
    alias_api:m.api, alias_base_url:m.baseUrl, valid_until:'9999-12-31',
    api_verified:{ api:m.api, base_url:m.baseUrl, hard:{ tools:true } },
  }]));
  mappings['demo/b'].valid_until = '2000-01-01';
  mappings['demo/c'].alias_base_url = 'https://old.example.invalid';
  const requests = [];
  const backend = { async request(method, body) {
    if (method === 'benchmark_profile') return profile;
    requests.push(body.models);
    return scores(body.models);
  } };
  assert.doesNotThrow(() => validateBoardConfig({ models:mappings }));
  const boards = new BoardRouting({ models:mappings }, backend, backend);
  const route = roster => boards.score({ candidate_source:'pi' }, 'same task', {
    getModels:() => roster, activeTools:['read'], coordinator:true,
  });

  const scored = await route(models);
  assert.equal(scored.candidates.length, 3);
  for (const row of scored.candidates) {
    assert.equal(row.hard_ok, true);
    assert.equal(row.capabilities.tools.source, 'api');
    assert.deepEqual(row.alias, row.model === 'a' ? { model:'model-a-1', source_url:'https://example.org/models' } : undefined);
  }
  assert.deepEqual(requests[0].filter(row => row.canonical).map(row => row.model), ['a']);
  assert.deepEqual(requests[0].filter(row => row.environment).map(row => row.model), ['a']);
  assert(!JSON.stringify(requests[0]).includes('example.invalid'));

  const switchedApi = await route(models.map(m => m.id === 'a' ? { ...m, api:'other' } : m));
  const rebound = switchedApi.candidates.find(row => row.model === 'a');
  assert.equal(rebound.alias, undefined);
  assert.equal(rebound.hard_ok, false);
  assert.equal(rebound.capabilities.tools.state, 'unknown');
  assert(requests[1].every(row => !row.canonical));
});

test('the benchmark effort follows the active session and Pi model switch clamps', () => {
  const currentModel = { ...models[0], reasoning:true };
  const target = { ...models[1], reasoning:true, thinkingLevelMap:{ off:null, minimal:null, low:'medium', medium:null, high:'xhigh' } };
  const settings = { defaultThinkingLevel:'off', modelThinkingLevels:{ 'demo/a':'high', 'demo/b':'medium' } };
  const scoreEffort = (model, overrides) => benchmarkEffort(model, { currentModel, thinking:'off', thinkingSettings:settings, ...overrides });
  assert.deepEqual(scoreEffort(currentModel), { effort:'none', effort_mode:'explicit' });
  assert.deepEqual(scoreEffort(target), { effort:'xhigh', effort_mode:'explicit' });
  assert.deepEqual(scoreEffort(target, { thinkingSettings:{ defaultThinkingLevel:'off' } }), { effort:'medium', effort_mode:'explicit' });
  assert.deepEqual(scoreEffort(target, { thinkingSettings:{ defaultThinkingLevel:'max' } }), { effort:'xhigh', effort_mode:'explicit' });
  assert.deepEqual(scoreEffort(target, { worker:true }), { effort:'', effort_mode:'default' });
  assert.deepEqual(scoreEffort(currentModel, { thinking:undefined }), { effort:'', effort_mode:'unknown' });
  assert.deepEqual(scoreEffort({ ...currentModel, reasoning:false }, { worker:true }), { effort:'', effort_mode:'na' });
  assert.deepEqual(benchmarkEffort(models[0]), { effort:'', effort_mode:'unknown' });
});

test('shutting down cancels queued background work and a new session can synchronize', async () => {
  const calls = [];
  const admin = { async request(_method, body) { calls.push(body.action); return status; }, async close() {} };
  const boards = new BoardRouting({}, {}, admin);
  const closing = assert.rejects(boards.start(), { name:'AbortError' });
  await boards.close();
  await closing;
  assert.deepEqual(calls, []);
  assert.equal((await boards.start()).policy, status.policy);
  assert.deepEqual(calls, ['status','due']);
  await boards.close();
});

test('team roles score the actual child tool set and keep text reports tool-free', async () => {
  const calls = [];
  const backend = { async request(method, body) {
    if (method === 'benchmark_profile') return profile;
    calls.push(body);
    return scores(body.models);
  } };
  const boards = new BoardRouting({ models: { 'demo/a': {
    source_url: 'https://example.org/model/a', hard: { tools: true, web: true },
  } } }, backend, backend);
  const roster = models.map(m => ({ ...m, reasoning:m.id === 'a' }));
  for (const activeTools of [['read','edit'], []]) {
    await boards.score({ candidate_source: 'pi' }, 'same task', {
      worker: true, thinking:'high', activeTools, getModels: () => roster,
    });
  }
  await boards.score({ candidate_source: 'pi' }, 'same task', {
    coordinator:true, thinking:'off', currentModel:roster[0], activeTools:['read','edit'], getModels:() => roster,
  });
  const [worker, report, coordinator] = calls;
  assert.deepEqual(worker.needs.task_profile.requirements, ['tools']);
  assert.equal(worker.models.find(m => m.model === 'a').hard.tools, true);
  assert(worker.models.every(m => m.hard.web === false && m.hard.vision === false));
  assert.deepEqual(report.needs.task_profile.requirements, []);
  assert(report.models.every(m => m.hard.tools === false));
  assert.equal(worker.models.find(m => m.model === 'a').effort_mode, 'default');
  assert.equal(worker.models.find(m => m.model === 'a').effort, '');
  assert.equal(report.models.find(m => m.model === 'a').effort_mode, 'default');
  assert.equal(worker.models.find(m => m.model === 'b').effort_mode, 'na');
  assert.equal(coordinator.models.find(m => m.model === 'a').effort_mode, 'explicit');
  assert.equal(coordinator.models.find(m => m.model === 'a').effort, 'none');
});

test('the coordinator continues once on an unchanged task list and respects blockers and cancellation', async () => {
  const events = new Map(), commands = new Map(), tools = new Map(), notices = [];
  let active = ['read'];
  const ctx = { mode: 'rpc', model: models[0], modelRegistry: { getAvailable: () => models },
    ui: { setStatus() {}, notify: message => notices.push(message) }, abort() {} };
  const pi = { registerEntryRenderer() {}, appendEntry() {}, on: (n, f) => events.set(n, f),
    registerCommand: (n, c) => commands.set(n, c), registerTool: t => tools.set(t.name, t),
    getActiveTools: () => active, setActiveTools: names => { active = names; },
    async setModel(m) { ctx.model = m; await events.get('model_select')({model:m,source:'set'},ctx); return true; } };
  const backend = { async close() {}, async request(method, body) {
    if (method === 'board_admin') return status;
    if (method === 'benchmark_profile') return profile;
    return scores(body.models);
  } };
  const verified = { api:models[0].api, base_url:models[0].baseUrl, hard:{ tools:true } };
  registerClassifier(pi, { candidate_source: 'pi', leaderboards: {
    models:Object.fromEntries(models.map(m => ['demo/' + m.id, { api_verified:verified }])),
  } }, backend);
  const settle = outcome => events.get('agent_before_settle')({ outcome, context: { pendingMessages: [] } }, ctx);
  const userTurn = () => events.get('before_agent_start')({ messageType: 'user', prompt: 'coordinate the project' }, ctx);
  const callTool = async (name, args) => {
    const response = await tools.get(name).execute('id', args, undefined, undefined, ctx);
    return JSON.parse(response.content[0].text);
  };
  try {
    await commands.get('superbakarouter').handler('', ctx);
    await userTurn();
    assert.equal(await settle('completed'), undefined);
    const [job] = await callTool('cirno_team_assign', { parts: [{ role: 'writer', brief: 'draft the report' }] });
    assert.equal(await settle('aborted'), undefined);
    assert.equal((await settle('completed')).continue, true);
    assert.equal(await settle('completed'), undefined);
    assert(notices.some(message => message.includes('未推进')));
    await callTool('cirno_team_review', { id: job.id, action: 'block', reason: 'The user must provide the original file.' });
    assert.equal(await settle('completed'), undefined);
    await commands.get('superbakarouter').handler('off', ctx);
    assert.equal(await settle('completed'), undefined);
  } finally { await events.get('session_shutdown')(); }
});

test('decimal abilities drive all price modes, the final switch and team selection',async () => {
  const rows=models.map(m => ({candidate_id:m.id,provider:m.provider,model:m.id}));
  for (const [mode,winner] of [['cheap','a'],['balanced','b'],['premium','c']]) {
    const result=recommend(scores(rows),book,mode);
    assert.equal(result.routing.model,winner);
    let selected=models[0];
    const outcome=await switchRecommendedModel(result,{getModels:()=>models,getModel:()=>selected,
      setModel:async m=>{selected=m;return true;},isActive:()=>true,isAvailable:async()=>true,state:{}});
    assert.equal(outcome.model,winner);
    const team=new TeamTurn({coordinator:models[0],preference:mode,score:async()=>scores(rows),
      models:()=>models,prices:()=>book,guard(){},notify(){}});
    try { assert.equal((await team.assign([{role:'前端',brief:'设计书架页面'}],{model:models[0]}))[0].model,'demo/'+winner); }
    finally { team.close(); }
  }
  const r=scores(rows);
  Object.assign(r.candidates[2],{hard_ok:false});
  Object.assign(r.candidates[0],{basis:'inferred',quality_level:null,coverage:0});
  assert.equal(recommend(r,book,'cheap').routing.model,'b');
  r.candidates[1].hard_ok=false;
  assert.equal(recommend(r,book,'balanced').routing.model,'a');
});

test('a lone direct run cannot veto a stronger same-task result in either router', async () => {
  const result = scores(models.map(m => ({candidate_id:m.id, provider:m.provider, model:m.id})));
  const [a, b, c] = result.candidates;
  Object.assign(a, { basis:'reference', match_reason:'task', quality_level:10 });
  Object.assign(b, { basis:'reference', match_reason:'effort', quality_level:9.9 });
  Object.assign(c, { basis:'partial', coverage:0.5 });
  for (const mode of ['cheap', 'balanced', 'premium']) assert.equal(recommend(result,book,mode).routing.model, 'b');
  Object.assign(c, {basis:'measured', coverage:1});
  assert.equal(recommend(result,book,'premium').routing.model,'b');
  c.quality_level = b.quality_level;
  assert.equal(recommend(result,{...book,models:{}},'balanced').routing.model,'c');
  c.hard_ok = false;
  assert.match(formatMatchSummary(result.candidates, '测试'), /有分 2\/2.*条件参考 2.*硬性筛选排除 1/);
  assert.match(formatMatchSummary(result.candidates, '测试'), /推理档位不同或未披露 1.*缺少目标分项 1/);
  for (const mode of ['cheap', 'balanced', 'premium']) {
    const ranked = recommend(result,book,mode);
    assert.equal(ranked.routing.model, 'b');
    let current = models[0];
    const switched = await switchRecommendedModel(ranked, {getModels:()=>models, getModel:()=>current,
      setModel:async m=>{current=m;return true;}, isActive:()=>true, isAvailable:()=>true, state:{}});
    assert.equal(switched.model, 'b');
    const team = new TeamTurn({coordinator:models[0], preference:mode, score:async()=>result,
      models:()=>models, prices:()=>book, guard(){}, notify(){}});
    try { assert.equal((await team.assign([{role:'设计',brief:'设计书架页面'}],{model:models[0]}))[0].model, 'demo/b'); }
    finally { team.close(); }
  }
  Object.assign(b, {basis:'inferred', quality_level:null, coverage:0});
  assert.equal(recommend(result,book,'premium').routing.model, 'a');
  a.hard_ok = false;
  assert.equal(recommend(result,book,'balanced').routing.model, 'b');
});

test('price modes still distinguish comparable conditional runs', () => {
  const result = scores(models.map(m => ({candidate_id:m.id, provider:m.provider, model:m.id})));
  for (const row of result.candidates) Object.assign(row, {basis:'reference', match_reason:'effort'});
  for (const [mode, expected] of [['cheap','a'],['balanced','b'],['premium','c']]) {
    assert.equal(recommend(result,book,mode).routing.model, expected);
  }
});

test('same conditions rotate without bias from model IDs, list order or repeated previews', () => {
  const rotation = new ModelRotation('fixed-session');
  const result = scores(models.map(m => ({candidate_id:m.id, provider:m.provider, model:m.id})));
  for (const row of result.candidates) row.quality_level = 8.5;
  const ranks = () => recommend(result, {...book, models:{}}, 'balanced', new Date(), { rotation }).routing;
  const seen = [];
  for (let i = 0; i < 9; i++) {
    const preview = ranks();
    result.candidates.reverse();
    const choice = ranks();
    assert.equal(choice.model, preview.model);
    assert.equal(choice.tie_count, 3);
    rotation.record(choice);
    seen.push(choice.model);
  }
  assert.equal(new Set(seen.slice(0,3)).size,3);
  assert.deepEqual(seen.slice(3),seen.slice(0,6));
  assert.equal(recommend(result,book,'premium',new Date(),{rotation}).routing.model,'c');
  assert.equal(recommend(result,book,'cheap',new Date(),{rotation}).routing.model,'a');
});

test('Super uses worker load first, then rotates tied actual dispatches across turns', async () => {
  const rotation = new ModelRotation('workers');
  const result = scores(models.map(m => ({candidate_id:m.id, provider:m.provider, model:m.id})));
  for (const row of result.candidates) row.quality_level = 8;
  const ctx = {model:models[0]};
  const calls = [];
  for (let i=0; i<4; i++) {
    const team = new TeamTurn({coordinator:ctx.model,rotation,preference:'balanced',score:async()=>result,
      models:()=>models,prices:()=>({...book,models:{}}),guard(){},notify(){},available:async()=>true,
      runWorker:async m=>{calls.push(m.id);return {report:'ok'};}});
    try {
      const [job] = await team.assign([{role:'writer',brief:'draft'}],ctx);
      await team.dispatch([{id:job.id}],ctx);
    } finally {team.close();}
  }
  assert.deepEqual([...calls].sort(), ['b','b','c','c']);
  assert.notEqual(calls[0],calls[1]);
});

test('Pi commands use local benchmark scores, keep /classify read-only and show versions during background sync', async () => {
  const events=new Map(), commands=new Map(), entries=[], notices=[], adminCalls=[], scoreCalls=[];
  let release, tied = false;
  const syncGate=new Promise(ok=>{release=ok;});
  const admin={request:async(_,body)=>{adminCalls.push(body.action); if(body.action==='due') await syncGate; return status;},async close(){}};
  const backend={async request(method, body) {
    if(method==='benchmark_profile') return profile;
    assert.equal(method,'board_score'); scoreCalls.push(body);
    assert(!JSON.stringify(body).includes('private task')); assert(!JSON.stringify(body).includes('example.invalid'));
    const scored = scores(body.models);
    if (tied) for (const row of scored.candidates) row.quality_level = 8;
    return scored;
  },async close(){}};
  const ctx={mode:'rpc',cwd:process.cwd(),model:models[0],modelRegistry:{getAvailable:()=>models},
    ui:{setStatus(){},notify:m=>notices.push(m)},abort(){assert.fail('unexpected abort');}};
  const pi={registerEntryRenderer(){},registerCommand:(n,v)=>commands.set(n,v),on:(n,v)=>events.set(n,v),
    appendEntry:(k,v)=>entries.push(v),getActiveTools:()=>['read'],getThinkingLevel:()=>'off',
    async setModel(m){ctx.model=m; await events.get('model_select')({model:m,source:'set'},ctx);return true;}};
  registerClassifier(pi,{candidate_source:'pi',leaderboards:{},candidates:[]},backend,undefined,undefined,admin);
  const call=(n,arg='')=>commands.get(n).handler(arg,ctx);
  try {
    await events.get('session_start')({},ctx);
    await call('baka','models'); assert(notices.some(m=>m.includes('official-v1')&&m.includes('后台同步中')));
    release(); await new Promise(ok=>setImmediate(ok)); await call('baka', 'models refresh');
    assert(adminCalls.includes('due')&&adminCalls.includes('refresh'));
    await call('classify','private task'); assert.equal(ctx.model.id,'a');
    assert.match(formatResult(entries.at(-1)),/8\.7\/10/);
    await call('baka','models');
    assert.match(notices.at(-1), /最近一次评分（普通）.*有分 3\/3.*直接实测 3/);
    assert(!notices.at(-1).includes('private task'));
    await call('bakarouter'); await events.get('before_agent_start')({messageType:'user',prompt:'private task'},ctx);
    assert.equal(ctx.model.id,'c');
    assert.equal(scoreCalls.length,2); assert.equal(entries.filter(e=>e.score_scale===10).length,1);
    tied = true;
    const actual = [];
    for (let i = 0; i < 6; i++) {
      const previous = ctx.model;
      await call('classify','private task');
      const next = entries.at(-1).routing.model;
      await call('classify','private task');
      assert.equal(entries.at(-1).routing.model, next);
      assert.equal(ctx.model, previous);
      assert.match(formatResult(entries.at(-1)), /3 个同等候选，按会话轮换/);
      await events.get('before_agent_start')({messageType:'user',prompt:'private task'},ctx);
      assert.equal(ctx.model.id, next);
      actual.push(next);
    }
    assert.deepEqual([...actual].sort(), ['a','a','b','b','c','c']);
    assert.deepEqual(actual.slice(0,3),actual.slice(3));
  } finally { release(); await events.get('session_shutdown')(); }
});
