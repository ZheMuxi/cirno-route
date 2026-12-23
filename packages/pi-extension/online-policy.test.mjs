import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { explorationAlpha, recentRejection, scheduledTrial } from './online-policy.mjs';
import { OnlineRouting } from './online-routing.mjs';
import { COST_ESTIMATES, ONLINE_SCORE, ModelRotation, recommend } from './pricing.mjs';
import { endpointId } from './hard-capabilities.mjs';

const now = new Date('2026-01-01T00:00:00Z');
const book = rates => ({ models:Object.fromEntries(rates.flatMap((rate,i) => rate == null ? [] : [
  ['p/'+i,{ input_per_million:rate,output_per_million:0,source:'user',
    checked_at:'2025-01-01',valid_until:'2027-01-01' }]])) });
const scores = levels => ({ source:'gemma', input_status:'ready', status:'ok', score_scale:10,
  online:{ alpha:0.4,trial_due:false,max_extra_usd:0.01 },
  candidates:levels.map((value,i)=>({ provider:'p', model:String(i), candidate_id:String(i),
    [ONLINE_SCORE]:true, hard_ok:true, quality_level:value,
    online:{ context_count:i ? 0 : 2, selections:i ? 0 : 2, mean:value/10,
      uncertainty:1, ucb_score:Math.min(value+4,10) } })) });
const pick = (result,rates,mode='balanced',options={}) =>
  recommend(result,book(rates),mode,now,{rotation:new ModelRotation('repeatable'),...options}).routing.model;

test('normal choices separate three modes and preserve precise thresholds', () => {
  const rows = scores([8,8.8,9]);
  assert.deepEqual(['cheap','balanced','premium'].map(mode=>pick(rows,[1,3,9],mode)), ['0','1','2']);
  assert.equal(pick(scores([7.5,9]),[1,2],'cheap'),'0');
  assert.equal(pick(scores([7.4,9]),[1,2],'cheap'),'1');
  assert.equal(pick(scores([4.9,5.5]),[1,2],'cheap'),'1');
  assert.equal(pick(scores([8.5,9]),[7,10]),'0');
  assert.equal(pick(scores([8.5,9]),[7.01,10]),'1');
  assert.equal(pick(scores([8.4,9]),[1,10]),'1');
  assert.equal(pick(scores([9,9]),[1,10],'premium'),'1');
  assert.equal(pick(scores([9,9]),[1,null],'premium'),'0');
  assert.equal(pick(scores([9,8.8]),[null,0]),'0');
  assert.equal(pick(scores([9,8.8]),[1,0]),'1');
});

test('balanced rotates similar-price equal predictions independently of list order', () => {
  const result = scores([5,5,5]);
  const rotation = new ModelRotation('repeatable');
  const choices = [];
  for (let i=0;i<4;i++) {
    const route = recommend(result,book([0.6,0.75,9]),'balanced',now,{rotation}).routing;
    result.candidates.reverse();
    assert.equal(pick(result,[0.6,0.75,9],'balanced',{rotation}),route.model);
    choices.push(route.model);
    rotation.record(route);
  }
  assert.equal(new Set(choices).size,2);
  assert.equal(choices.includes('2'),false);
  assert.equal(choices[0],choices[2]);
});

test('trial applies both price ceilings, ignores stale/unknown prices and cannot bypass eligibility', () => {
  const r = scores([8.4,5]);
  Object.assign(r.online,{trial_due:true,trial_trigger:'cold'});
  assert.equal(pick(r,[1,1.2],'cheap'),'1');
  assert.equal(pick(r,[1,1.21],'cheap'),'0');
  assert.equal(pick(r,[1,3]),'1');
  assert.equal(pick(r,[1,3.01]),'0');
  assert.equal(pick(r,[1,11],'premium'),'1');
  assert.equal(pick(r,[1,11.01],'premium'),'0');
  assert.equal(pick(r,[0,0.01],'premium'),'0');
  r.online.zero_max_usd=0.001;
  assert.equal(pick(r,[0,1],'premium'),'1');
  assert.equal(pick(r,[0,1.1],'premium'),'0');
  assert.equal(pick(r,[1,null],'premium'),'0');
  assert.equal(pick(r,[null,0]),'0');
  const stale = book([1,2]);
  stale.models['p/1'].valid_until = '2025-12-31';
  assert.equal(recommend(r,stale,'balanced',now).routing.model,'0');
  assert.equal(pick(r,[1,2],'balanced',{allowTrial:false}),'0');
  r.online.max_extra_usd = 0;
  assert.equal(pick(r,[1,2]),'0');
  assert.equal(pick(r,[1,1]),'1');
  r.candidates[1].hard_ok = false;
  assert.equal(pick(r,[1,0]),'0');
  r.candidates[1].hard_ok = true;
  r.candidates[1].required = ['vision'];
  r.candidates[1].capabilities = {vision:{state:'unknown'}};
  assert.equal(pick(r,[1,0]),'0');
  r.status = 'blocked';
  assert.equal(pick(r,[1,0]),null);
});

test('task cost affects choices only from internal usage estimates, without mutating the reference price', () => {
  const r = scores([9,8.8]), prices = book([5,6]);
  prices.models['p/1'].estimated_cost = 0;
  assert.equal(recommend(r,prices,'balanced',now).routing.model,'0');
  r[COST_ESTIMATES] = new Map([['1',{samples:15,input:400,output:800,cacheRead:0,cacheWrite:0}]]);
  const rec = recommend(r,prices,'balanced',now);
  assert.equal(rec.routing.model,'1');
  assert.equal(rec.routing.comparison.estimated_models,1);
  assert.equal(rec.candidates[0].pricing.comparison_cost,0.006);
  assert.equal(rec.candidates[0].pricing.estimated_cost,0.0024);
  assert.equal(prices.models['p/1'].estimated_cost,0);
});

test('evidence schedule and rejection windows use completed choices, not previews', () => {
  assert.deepEqual([0,2,3,5,6,15,16,30,31].map(n=>explorationAlpha(n)),[0.4,0.4,0.3,0.3,0.2,0.2,0.1,0.1,0.05]);
  assert.equal(explorationAlpha(4,0),0);
  assert.equal(scheduledTrial({contextCount:2,globalCount:2},2,10,5),'cold');
  assert.equal(scheduledTrial({contextCount:2,globalCount:2},6,10,5),null);
  assert.equal(scheduledTrial({contextCount:9,globalCount:9},20,10,5),'periodic');
  assert.equal(scheduledTrial({contextCount:1,globalCount:4},1,10,5),'global');
  assert.equal(scheduledTrial({contextCount:1,globalCount:4},1,0,5),null);
  assert.equal(scheduledTrial({contextCount:1,globalCount:4,lastGlobalTrial:4},1,10,5),null);
  const signal={lastNegativeContextCount:8,consecutiveHumanNegative:1};
  assert.equal(recentRejection(signal,8),true);
  assert.equal(recentRejection(signal,9),false);
  signal.consecutiveHumanNegative++;
  assert.equal(recentRejection(signal,10),true);
  assert.equal(recentRejection(signal,11),false);
});

function fixture(t, config={}) {
  const dir = mkdtempSync(join(tmpdir(),'cirno-policy-v3-'));
  const models = ['0','1'].map(id=>({provider:'p',id,api:'demo',baseUrl:'https://example.invalid'}));
  const embedding = [1,...Array(383).fill(0)];
  const settings = {mode:'local',file:join(dir,'online.sqlite'),...config};
  let learner;
  const restart = () => { learner?.close(); learner = new OnlineRouting(settings,{}); };
  restart();
  t.after(()=>{learner.close();rmSync(dir,{recursive:true,force:true});});
  const score = async (kind='qa',options={}) => {
    const r = scores([5,5]);
    r.task_profile = {kind,difficulty:'routine',requirements:[]};
    r.latency_ms=0;
    r.candidates.forEach((c,i)=>{c.endpoint=endpointId(models[i]);});
    await learner.score(r,'task',learner.status(),{role:'ordinary',embedding,...options});
    const rec=recommend(r,book([1,2]),'balanced',now);
    return {r,route:rec.routing,model:models[rec.routing.model]};
  };
  const record = (x,reward) => {
    assert.equal(learner.selected(x.r,x.model,x.route),true);
    assert.equal(learner.selected(x.r,x.model,x.route),false);
    if (reward != null) assert.equal(learner.reward(learner.ticket(x.r,x.model),reward),true);
  };
  return {score,record,restart,status:()=>learner.status(),settings};
}

test('cold-start exploration survives reload and skipped feedback without double-counting or retraining',async t=>{
  const h=fixture(t);
  for (let i=0;i<2;i++) h.record(await h.score(),1);
  h.restart();
  for (let i=0;i<5;i++) assert.equal((await h.score()).route.trial_trigger,'cold');
  const trial=await h.score();
  assert.equal(trial.model.id,'1');
  h.record(trial,null);
  h.restart();
  assert.equal(h.status().updates,2);
  assert.equal((await h.score()).model.id,'0');
  for (let i=0;i<4;i++) assert.equal((await h.score()).r.candidates[1].online.selections,1);
});

test('mixed-task global chance survives reload, disabled under protection, with only one actual choice',async t=>{
  const h=fixture(t);
  for (const k of ['qa','code_implement','translate','write_create']) h.record(await h.score(k),1);
  h.restart();
  assert.equal((await h.score('qa',{restricted:true})).route.trial_trigger,undefined);
  assert.equal((await h.score('qa',{role:'worker:implement'})).route.trial_trigger,undefined);
  const fifth = await h.score('qa');
  assert.equal(fifth.route.trial_trigger,'global');
  assert.equal(fifth.model.id,'1');
  h.record(fifth,1);
  assert.equal((await h.score('translate')).route.trial_trigger,undefined);
});

test('negative feedback offers a scoped alternative even when a heavily trained incumbent still leads',async t=>{
  const h=fixture(t,{trial_interval:100,global_trial_interval:0});
  for (let i=0;i<10;i++) {
    const q=await h.score();
    // Log successful uses of model 0 independently of the preview policy.
    q.model={ ...q.model,id:'0' };
    h.record({...q,route:{known_prices:2}},1);
  }
  h.record(await h.score(),0);
  const q=await h.score();
  assert.equal(q.r.candidates[0].online.rejected,true);
  assert.equal(q.route.trial_trigger,'negative');
  assert.equal(q.model.id,'1');
  assert.equal((await h.score('translate')).r.candidates[0].online.rejected,false);
  h.record(q,null);
  assert.equal((await h.score()).r.candidates[0].online.rejected,false);
});

test('setting alpha or interval to zero suppresses every explicit challenge, including a rejected incumbent', async t => {
  for(const cfg of [{alpha:0},{trial_interval:0}]) {
    const h=fixture(t,cfg);
    for(let i=0;i<12;i++) {
      const entry=await h.score();
      assert.equal(entry.r.online.trial_due,false);
      assert.equal(entry.route.trial_trigger,undefined);
    }
  }
});
