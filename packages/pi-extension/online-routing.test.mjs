import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerClassifier } from './index.ts';
import { formatResult } from './core.mjs';
import { endpointId } from './hard-capabilities.mjs';
import { OnlineRouting, jsonContract } from './online-routing.mjs';
import { recommend } from './pricing.mjs';

const task = 'Write a Python function to count vowels in a given string.';
const vector = [1, ...Array(383).fill(0)];
const profile = { kind:'code_implement', difficulty:'routine', requirements:[], reusable:true };
const makeModel = id => ({ provider:'demo', id, name:id, api:'openai-completions',
  baseUrl:'https://example.invalid', input:['text'], contextWindow:65536 });

async function setup(t, mode = 'local', rates) {
  const dir = mkdtempSync(join(tmpdir(), 'cirno-learning-'));
  const cfg = { mode, file:join(dir,'model.sqlite3'), alpha:0.15 };
  const models = [makeModel('a'),makeModel('b')];
  const events = new Map(), commands = new Map();
  const h = { models, cfg, calls:[], messages:[], previews:[], embeddings:0, aborted:0, profile, status:'ready' };
  const ctx = h.ctx = { mode:'tui', cwd:dir, model:models[0],
    modelRegistry:{ getAvailable:() => models }, sessionManager:{ getSessionId:() => 'demo' },
    ui:{ setStatus() {}, notify:message => h.messages.push(message) }, abort:() => h.aborted++ };
  const emit = (type, data = {}) => events.get(type)({ type, ...data },ctx);
  h.emit = emit;
  h.commands = commands;
  const pi = { on:(key, fn) => events.set(key,fn), registerCommand:(key,cmd) => commands.set(key,cmd),
    registerEntryRenderer() {}, appendEntry(type,data) { if (type === 'cirno-classification') h.previews.push(data); },
    getActiveTools:() => ['read'], getThinkingLevel:() => 'off',
    async setModel(model) {
      const previousModel = ctx.model;
      ctx.model = model;
      await emit('model_select', { model, previousModel, source:'set' });
      return true;
    } };
  const semantic = { async close() {}, async embed() {
    h.embeddings++;
    if (h.noVector) throw new Error('Unavailable');
    return { vector };
  } };
  const backend = { async close() {}, async request(method,body) {
    h.calls.push(method);
    if (method === 'benchmark_profile') return { input_status:h.status, primary:'coding',
      secondary:'none', context_tokens:0, task_profile:h.profile };
    if (method === 'board_admin') return { sources:[], policy:'task-percentiles-v2' };
    if (method === 'board_snapshot' && !h.brokenSnapshot) return { score_scale:10, boards:[],
      candidates:body.models.map(m => ({ ...m, quality_level:m.model === 'a' ? 10 : 0,
        hard_ok:true, coverage:1, evidence_ids:['fixture'], basis:'measured' })) };
    throw new Error('Unexpected call or unavailable snapshot');
  } };
  h.history = { enabled:true, file:join(dir,'decisions.db') };
  const pricing_file = rates && join(dir,'prices.json');
  if (rates) writeFileSync(pricing_file, JSON.stringify(rates));
  registerClassifier(pi, { candidate_source:'pi', pricing_file, online_learning:cfg, decision_history:h.history, leaderboards:{ models:{
    'demo/a':{ api_verified:{ api:models[0].api, base_url:models[0].baseUrl,
      hard:{ tools:true, structured_output:true, vision:false } } },
  } } }, backend, undefined, { semantic, store:{ enabled:() => false } });
  t.after(async () => {
    try { await emit('session_shutdown'); } finally { rmSync(dir,{ recursive:true, force:true }); }
  });
  h.command = (name, args='') => commands.get(name).handler(args,ctx);
  h.preview = async (text=task) => { await h.command('classify',text); return h.previews.at(-1); };
  h.learn = async args => { await h.command('baka','learn ' + args); return h.messages.at(-1); };
  h.stats = async (args='') => { await h.command('baka','stats ' + args); return h.messages.at(-1); };
  h.answer = async ({ prompt=task, text='Here is the function.', aborted=false, changed=false, toolError=false, stopReason='stop' }={}) => {
    await emit('before_agent_start', { messageType:'user', prompt });
    await emit('agent_start');
    const selected = ctx.model;
    if (changed) ctx.model = { ...selected, baseUrl:'https://changed.invalid' };
    await emit('agent_end', { messages:[
      { role:'user', content:[{ type:'text', text:prompt }] },
      ...(toolError ? [{ role:'toolResult', isError:true }] : []),
      { role:'assistant', provider:selected.provider, model:selected.id, api:selected.api,
        stopReason, usage:h.usage, content:[{ type:'text', text }] },
    ] });
    await emit('agent_before_settle', { outcome:aborted ? 'aborted' : 'completed',
      continue:false, entries:[], context:{ pendingMessages:[] } });
    await emit('agent_settled', { aborted });
    return selected;
  };
  await emit('session_start', { reason:'startup' });
  return h;
}

function prices(a=1,b=1) {
  const quote = amount => ({ input_per_million:amount, output_per_million:amount, source:'user',
    checked_at:'2020-01-01',valid_until:'2099-01-01',note:'test' });
  return { schema_version:'1',currency:'USD',models:{ 'demo/a':quote(a),'demo/b':quote(b) } };
}

test('only successful initial choices advance the trial, with no extra execution or reward on preview',async t => {
  const h = await setup(t,'local',prices());
  await h.command('bakarouter');
  const first = await h.answer();
  await h.learn('good');
  assert.equal((await h.answer()).id,first.id);
  const trial = await h.preview();
  assert.equal(trial.routing.reason,'BOUNDED_CONTEXT_TRIAL');
  assert.equal(trial.routing.policy_version,'linucb-price-v3');
  assert.equal(trial.routing.trial_trigger,'cold');
  assert.notEqual(trial.routing.model,first.id);
  assert.equal((await h.preview()).routing.model,trial.routing.model);
  assert.equal(recommend(trial,prices(),'premium').routing.model,trial.routing.model);
  assert.equal(recommend(trial,prices(),'cheap').routing.model,trial.routing.model);
  assert.equal(recommend(trial,prices(),'balanced',new Date(),{allowTrial:false}).routing.model,first.id);
  assert.equal(recommend(trial,{models:{}}).routing.model,first.id);
  const expensive = first.id==='a' ? prices(1,2) : prices(2,1);
  assert.equal(recommend(trial,expensive).routing.model,trial.routing.model);
  assert.equal(recommend(trial,expensive,'cheap').routing.model,first.id);
  const blocked = { ...trial,candidates:trial.candidates.map(c => c.model===first.id ? c : { ...c,hard_ok:false }) };
  assert.equal(recommend(blocked,prices()).routing.model,first.id);
  assert.equal((await h.answer()).id,trial.routing.model);
  assert.match(await h.stats('detail 1'),/常规任务探索/);
  assert.equal((await h.answer()).id,first.id);
  assert.match(await h.stats(),/低风险探索选模 1 次/);
  assert.match(await h.stats('trend'),/已有反馈 · 2 次/);
  assert.match(await h.learn('status'),/1 条反馈/);
  assert.equal(h.embeddings,1);
});

test('decision menu excludes previews, associates later ratings and controls history independently', async t => {
  const h = await setup(t);
  await h.preview();
  assert.match(await h.stats(),/暂无记录/);
  assert.equal(existsSync(h.history.file),false);
  await h.command('bakarouter');
  const model = await h.answer();
  assert.match(await h.learn('good'),/正反馈/);
  assert.match(await h.stats(),/人工满意率 1\/1/);
  const details = await h.stats('detail 1');
  assert.ok(details.includes('实际 demo/'+model.id));
  assert.match(details,/候选模型 · 2 个/);
  assert.match(details,/缺少可比价格，退回能力优先 · 2 个同等候选轮换/);
  assert.match(details,/探索系数/);
  assert.match(await h.stats('models'),/1 个已知模型/);
  assert.match(await h.stats('tasks'),/满意 1\/1/);
  assert.match(await h.stats('off'),/已暂停/);
  await h.answer();
  assert.match(await h.stats(),/1 个主任务/);
  await h.stats('on');
  h.ctx.ui.select = async () => '跳过评价';
  await h.answer();
  assert.match(await h.stats(),/评价覆盖率 1\/2/);
  assert.match(await h.stats('trend'),/已有反馈 · 1 次 · 人工满意率 暂无样本/);
  const actions = ['学习统计','近期变化'];
  h.ctx.ui.select = async (_title,items) => {
    assert.ok(items.includes(actions[0]));
    return actions.shift();
  };
  await h.command('baka');
  assert.match(h.messages.at(-1),/每窗 1 个主任务/);
  h.ctx.ui.confirm = async () => true;
  await h.stats('clear');
  assert.match(await h.stats(),/暂无记录/);
  assert.match(await h.learn('status'),/1 条反馈/);
});

test('an unreadable statistics database cannot block real routing or learning', async t => {
  const h = await setup(t);
  writeFileSync(h.history.file,'broken',{ mode:0o600 });
  await h.command('bakarouter');
  await h.answer();
  assert.equal(h.aborted,0);
  assert.match(await h.learn('good'),/正反馈/);
  assert.match(await h.stats(),/无法读取/);
  assert.equal(readFileSync(h.history.file,'utf8'),'broken');
});

test('local starts offline and previews never train; settled feedback changes selection exactly once', async t => {
  const h = await setup(t);
  const preview = await h.preview();
  assert.deepEqual(h.calls,['benchmark_profile']);
  assert.ok(preview.candidates.every(r => r.quality_level === 5 && r.online.count === 0
    && r.online.ucb_score === 6.5 && r.online.bonus === 1.5));
  assert.match(formatResult(preview),/预测能力 5.0 · 探索奖励 \+1.50 · 探索上界 6.50/);
  assert.match(formatResult(preview),/冷启动/);
  assert.equal(JSON.stringify(preview).includes(task),false);
  assert.equal(recommend(JSON.parse(JSON.stringify(preview)),{ models:{} }).routing.model,null);
  assert.match(await h.learn('good'),/没有待评价/);
  assert.equal(existsSync(h.cfg.file), false);
  await h.command('bakarouter');
  const first = await h.answer();
  assert.equal(first.id,preview.routing.model);
  assert.match(await h.learn('status'),/0 条反馈/);
  assert.match(await h.learn('bad'),/负反馈/);
  assert.match(await h.learn('good'),/没有待评价/);
  const next = await h.preview();
  assert.notEqual(next.routing.model,first.id);
  assert.equal(next.candidates.find(r => r.model === first.id).quality_level,2.5);
  assert.equal((await h.answer()).id,next.routing.model);
  assert.match(await h.learn('good'),/正反馈/);
  assert.match(await h.learn('status'),/2 条反馈/);
  assert.equal(h.previews.length,2);
  assert.equal(h.embeddings,1);
  assert.deepEqual(h.calls,['benchmark_profile']);
  assert.equal(readFileSync(h.cfg.file).includes(task),false);
  h.models[0] = { ...h.models[0], baseUrl:'https://moved.invalid' };
  assert.equal((await h.preview()).candidates.find(r => r.model === 'a').online.count,0);
  assert.match(await h.learn('clear'),/0 条反馈/);
  assert.ok((await h.preview()).candidates.every(r => r.online.count === 0));
});

test('aborted, manual, failed-tool, wrong endpoint and silent turns cannot reward a model', async t => {
  const h = await setup(t);
  await h.answer();
  assert.match(await h.learn('good'),/没有待评价/);
  await h.command('bakarouter');
  await h.answer();
  assert.match(await h.learn('status'),/上轮可评价/);
  for (const options of [{ aborted:true }, { toolError:true }, { text:' ' }, { changed:true }]) {
    await h.answer(options);
    assert.match(await h.learn('good'),/没有待评价/);
  }
  assert.equal(existsSync(h.cfg.file),false);
});

test('only verified requirements are eligible, and an explicit JSON-only contract gives a weak signal', async t => {
  const h = await setup(t);
  h.profile = { ...profile, requirements:['structured_output'] };
  assert.equal(jsonContract('请只输出 JSON。',h.profile),true);
  assert.equal(jsonContract('Please return only valid JSON.',h.profile),true);
  assert.equal(jsonContract('Do not output only JSON.',h.profile),false);
  assert.equal(jsonContract('不要只输出 JSON。',h.profile),false);
  const prompt = '请处理该条记录，只输出 JSON。';
  const result = await h.preview(prompt);
  assert.equal(result.routing.model,'a');
  assert.equal(result.online.alpha,0);
  assert.equal(result.candidates[1].hard_ok,false);
  assert.equal(result.candidates[1].quality_level,null);
  await h.command('bakarouter');
  await h.answer({ prompt, text:'{"ok":true}' });
  assert.match(await h.learn('status'),/1 条反馈/);
  assert.match(await h.learn('bad'),/没有待评价/);
  const positive = (await h.preview(prompt)).candidates[0].online;
  assert.equal(positive.mean,0.5136);
  assert.equal(positive.uncertainty,0.9535);
  await h.answer({ prompt, text:'invalid' });
  assert.ok((await h.preview(prompt)).candidates[0].online.mean < 0.5);
  h.profile = { ...profile, requirements:['vision'] };
  const blocked = await h.preview('Inspect this image.');
  assert.equal(blocked.routing.model,null);
  assert.equal(blocked.status,'abstain');
  assert.ok(blocked.candidates.every(r => !r.hard_ok));
  h.status = 'missing';
  h.profile = profile;
  assert.equal((await h.preview('Please explain this.')).routing.model,null);
  assert.equal(h.embeddings,1);
});

test('one corrupt SQLite record cannot mask a different model or overwrite the damaged record', async t => {
  const h = await setup(t);
  await h.command('bakarouter');
  const first = await h.answer();
  await h.learn('bad');
  const second = await h.answer();
  assert.notEqual(first.id, second.id);
  await h.learn('good');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(h.cfg.file);
  try {
    db.exec("UPDATE online_arms SET state = X'01' WHERE arm_id = (SELECT min(arm_id) FROM online_arms)");
  } finally { db.close(); }
  const result = await h.preview();
  assert.equal(result.online.warning,'ONLINE_ARM_INVALID');
  assert.equal(result.candidates.filter(r => r.basis === 'learned').length,1);
  assert.equal(result.candidates.find(r => r.basis === 'neutral').quality_level,5);
  assert.match(await h.learn('status'),/2 条反馈/);
});

test('hybrid reads a bounded snapshot without search, decays it, and degrades to local on failure', async t => {
  const h = await setup(t,'hybrid');
  const result = await h.preview();
  assert.deepEqual(h.calls,['benchmark_profile','board_snapshot']);
  assert.equal(result.routing.model,'a');
  assert.equal(result.candidates[0].online.prior_weight,0.25);
  await h.command('bakarouter');
  await h.answer();
  await h.learn('good');
  assert.equal((await h.preview()).candidates[0].online.prior_weight,0.125);
  h.brokenSnapshot = true;
  const fallback = await h.preview();
  assert.ok(fallback.reason_codes.includes('LOCAL_SNAPSHOT_UNAVAILABLE'));
  assert.equal(fallback.candidates[0].online.prior_weight,0);
  await h.learn('local');
  const count = h.calls.length;
  assert.equal((await h.preview()).online.mode,'local');
  assert.equal(h.calls.length,count);
  assert.ok(!h.calls.includes('board_score') && !h.calls.includes('board_admin'));
  await h.learn('off');
  assert.ok(h.calls.includes('board_admin'));
});

test('missing E5 or damaged SQLite cannot cause cloud fallback or a training update', async t => {
  for (const failure of ['ONLINE_E5_UNAVAILABLE','ONLINE_STORE_UNAVAILABLE']) {
    const h = await setup(t);
    if (failure.includes('E5')) h.noVector = true;
    else writeFileSync(h.cfg.file,'not a database',{ mode:0o600 });
    const result = await h.preview();
    assert.equal(result.online.warning,failure);
    assert.ok(result.candidates.every(r => r.quality_level === 5));
    await h.command('bakarouter');
    await h.answer();
    assert.match(await h.learn('good'),/没有待评价/);
    assert.deepEqual(h.calls,['benchmark_profile']);
    assert.equal(h.embeddings,failure.includes('E5') ? 1 : 0);
  }
});

test('context evidence stays scoped, ordered by set of requirements, with local uncertainty and hybrid fallback', async t => {
  const { cfg } = await setup(t,'hybrid');
  const router = new OnlineRouting(cfg,{ async embed() { return { vector }; } });
  t.after(() => router.close());
  const model = makeModel('a');
  const score = async (patch={},primary='coding',role='ordinary',restricted=false) => router.score({
    task_profile:{ ...profile,...patch },primary,input_status:'ready',latency_ms:0,
    candidates:['a','b'].map(id=>({ hard_ok:true,endpoint:endpointId(makeModel(id)),prior:{coverage:1,score:8} })),
  },task,router.status(),{ role,restricted });
  for (let i=0;i<8;i++) assert.equal(router.reward(router.ticket(await score(),model),1),true);
  const known = (await score()).candidates[0].online;
  assert.equal(known.context_count,8);
  assert.ok(known.effective_alpha < 0.1 && known.prior_weight < 0.05);
  for (const other of [await score({kind:'translate'}),await score({},'frontend'),
    await score({difficulty:'complex'}),await score({requirements:['tools']})]) {
    const c = other.candidates[0];
    assert.equal(c.online.count,8);
    assert.equal(c.online.context_count,0);
    assert.equal(c.online.prior_weight,0.25);
    assert.ok(c.online.mean<=0.6);
    assert.equal(c.basis,'transfer');
  }
  const special = await score({requirements:['tools','web']});
  assert.equal(router.reward(router.ticket(special,model),0),true);
  assert.equal((await score({requirements:['web','tools']})).candidates[0].online.context_count,1);
  for (const args of [[{difficulty:'complex'}],[{kind:'unknown'}],[{kind:'mixed'}],[{requirements:['vision']}],
    [{},'coding','coordinator'],[{},'coding','worker:verify'],[{},'coding','ordinary',true]]) {
    for (let i=0;i<10;i++) {
      const r = await score(...args);
      assert.equal(r.online.alpha,0);
      assert.equal(r.online.trial_due,false);
      router.selected(r);
    }
  }
  const work = await score({},'coding','worker:read');
  assert.equal(router.reward(router.ticket(work,model),1,'review'),true);
  assert.equal((await score({},'coding','worker:read')).candidates[0].online.mean,0.6875);
  cfg.trial_interval = 0;
  for (let i=0;i<10;i++) {
    const quiet = await score();
    assert.equal(quiet.online.trial_due,false);
    assert.ok(quiet.candidates[0].online.effective_alpha > 0);
    router.selected(quiet);
  }
  cfg.trial_interval = 2;
  cfg.alpha = 0;
  for (let i=0;i<10;i++) {
    const quiet = await score();
    assert.equal(quiet.online.trial_due,false);
    assert.equal(quiet.candidates[0].online.effective_alpha,0);
    router.selected(quiet);
  }
});

test('Super roles, endpoint versions, effort and ordinary scores are isolated; privacy and resets revoke tickets', async t => {
  const { cfg } = await setup(t);
  const router = new OnlineRouting(cfg,{ async embed() { return { vector }; } });
  t.after(() => router.close());
  const model = makeModel('a');
  const score = (role, restricted=false, effort='off') => router.score({
    task_profile:profile, input_status:'ready', latency_ms:0,
    candidates:[{ hard_ok:true, endpoint:endpointId(model), effort }],
  }, task, router.status(), { role, restricted });
  const first = await score('worker:implement');
  assert.equal(first.online.alpha,0);
  const ticket = router.ticket(first,model);
  assert.equal(router.reward(ticket,1),true);
  assert.equal(router.reward(ticket,1),false);
  assert.equal((await score('worker:implement')).candidates[0].online.count,1);
  for (const role of ['ordinary','coordinator','worker:report']) {
    assert.equal((await score(role)).candidates[0].online.count,0);
  }
  assert.equal((await score('worker:implement',false,'high')).candidates[0].online.count,0);
  const protectedResult = await score('ordinary',true);
  assert.equal(protectedResult.online.alpha,0);
  assert.equal(router.ticket(protectedResult,model),null);
  const oldTicket = router.ticket(await score('ordinary'),model);
  router.configure({ clear:true });
  assert.equal(router.reward(oldTicket,1),false);
});

test('native rating UI credits only the selected model, once at final settlement', async t => {
  for (const [rating, mean] of [['满意',0.75], ['基本满意',0.55], ['不满意',0.25]]) {
    const h = await setup(t);
    const prompts = [];
    h.ctx.ui.select = async (...args) => { prompts.push(args); return rating; };
    await h.command('bakarouter');
    await h.preview();
    assert.equal(prompts.length,0);
    const model = await h.answer();
    await h.emit('agent_settled',{ aborted:false });
    assert.equal(prompts.length,1);
    const [title, options, config] = prompts[0];
    assert.ok(title.includes(model.provider+'/'+model.id));
    assert.deepEqual(options,['跳过评价','满意','基本满意','不满意']);
    assert.ok(config.timeout > 0 && config.signal instanceof AbortSignal);
    assert.match(await h.learn('bad'),/没有待评价/);
    const rows = (await h.preview()).candidates;
    assert.equal(rows.find(row => row.model === model.id).online.mean,mean);
    assert.equal(rows.find(row => row.model !== model.id).online.count,0);
    assert.equal(h.embeddings,1);
  }
});

test('Escape, skip, draft, pending prompt and typing preserve a neutral reward even for JSON', async t => {
  const h = await setup(t);
  h.profile = { ...profile, requirements:['structured_output'] };
  const answer = () => h.answer({ prompt:'Return only JSON.', text:'{"valid":true}' });
  let listener, calls = 0;
  h.ctx.ui.onTerminalInput = fn => { listener = fn; return () => { listener = undefined; }; };
  h.ctx.ui.select = async (_,__,opts) => {
    calls++;
    if (calls === 1) return '跳过评价';
    if (calls === 2) return undefined;
    if (calls === 3) {
      assert.equal(listener('n'),undefined);
      assert.ok(opts.signal.aborted);
      return '满意';
    }
    return '不满意';
  };
  await h.command('bakarouter');
  await answer();
  await answer();
  await answer();
  h.ctx.ui.getEditorText = () => 'already typing';
  await answer();
  h.ctx.ui.getEditorText = () => '';
  h.ctx.hasPendingMessages = () => true;
  await answer();
  h.ctx.hasPendingMessages = () => false;
  await h.emit('ui_prompt_start');
  await answer();
  await h.emit('ui_prompt_end');
  assert.equal(calls,3);
  assert.equal(listener,undefined);
  assert.equal(existsSync(h.cfg.file),false);
  await answer();
  assert.equal(calls,4);
  const row = (await h.preview('Return only JSON.')).candidates[0];
  assert.equal(row.online.count,1);
  assert.equal(row.online.mean,0.25);
});

test('fixed-model TUI encodes only when rated, without Gemma, ranking or extra provider calls', async t => {
  const h = await setup(t);
  h.ctx.ui.select = async () => '跳过评价';
  await h.answer();
  assert.equal(h.embeddings,0);
  assert.equal(existsSync(h.cfg.file),false);
  h.ctx.ui.select = async () => '基本满意';
  await h.answer();
  assert.equal(h.embeddings,1);
  assert.deepEqual(h.calls,[]);
  assert.match(await h.learn('status'),/1 条反馈/);
  await h.command('bakarouter');
  const row = (await h.preview()).candidates.find(r => r.model === h.ctx.model.id);
  assert.equal(row.online.count,1);
  assert.equal(row.online.context_count,0);
  assert.ok(row.online.mean > 0.5);
});

test('cancelled, incomplete, failed, wrong-model, disabled, and RPC turns never open a rating UI', async t => {
  const h = await setup(t);
  let prompts = 0;
  h.ctx.ui.select = async () => { prompts++; return '满意'; };
  await h.command('bakarouter');
  for (const options of [{ aborted:true }, { text:'' }, { toolError:true }, { stopReason:'length' },
    { stopReason:'error' }, { stopReason:'aborted' }, { changed:true }]) await h.answer(options);
  const disabled = await setup(t,'off');
  disabled.ctx.ui.select = h.ctx.ui.select;
  await disabled.answer();
  const rpc = await setup(t);
  rpc.ctx.mode = 'rpc';
  rpc.ctx.ui.select = h.ctx.ui.select;
  await rpc.command('bakarouter');
  await rpc.answer();
  assert.equal(prompts,0);
  assert.equal(existsSync(h.cfg.file),false);
  assert.match(await rpc.learn('good'),/正反馈/);
});

test('a stale dialog cannot attach its choice to another model or session', async t => {
  const h = await setup(t);
  await h.command('bakarouter');
  let signal;
  h.ctx.ui.select = async (_title,_options,opts) => {
    signal = opts.signal;
    await h.emit('model_select',{ model:h.models[1], source:'cycle' });
    return '满意';
  };
  await h.answer();
  assert.ok(signal.aborted);
  assert.equal(existsSync(h.cfg.file),false);
});

test('Pi prices an eligible arm from completed history only, and pausing statistics restores the baseline', async t => {
  const h = await setup(t,'local',prices(1,10));
  h.usage = {input:100,output:80,cacheRead:0,cacheWrite:0,totalTokens:180};
  await h.command('bakarouter');
  for (let n=0;n<5;n++) {
    const preview=await h.preview();
    assert.equal(preview.routing.comparison.estimated_models,undefined);
    assert.equal((await h.answer()).id,'a');
    await h.learn('good');
  }
  const rec=await h.preview();
  assert.equal(rec.routing.comparison.estimated_models,1);
  const chosen=rec.candidates.find(r=>r.model==='a');
  assert.equal(chosen.pricing.estimated_samples,5);
  assert.ok(chosen.pricing.estimated_cost < chosen.pricing.comparison_cost);
  assert.match(formatResult(rec),/同类 5 次估算/);
  await h.stats('off');
  assert.equal((await h.preview()).routing.comparison.estimated_models,undefined);
  await h.stats('on');
  h.models[0]={...h.models[0],baseUrl:'https://another.invalid'};
  assert.equal((await h.preview()).routing.comparison.estimated_models,undefined);
});
