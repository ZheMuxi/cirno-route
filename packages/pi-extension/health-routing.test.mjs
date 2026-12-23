import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAssistantMessageEventStream, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { registerClassifier } from './index.ts';

function backend(rosters) {
  return { async close() {}, async request(method, body) {
    if (method === 'board_admin') return { policy:'fixture', sources:[{ source:'fixture', enabled:true, version:'1' }] };
    if (method === 'benchmark_profile') return { input_status:'ready', primary:body.text.includes('承担以下分工') ? 'coding':'text',
      secondary:'none', context_tokens:0, task_profile:{ kind:'qa', difficulty:'routine', requirements:[], reusable:true } };
    assert.equal(method,'board_score');
    rosters.push(body.models.map(m=>m.model).sort());
    const best = body.needs.primary === 'coding' ? 'worker':'first';
    return { score_scale:10, status:'ok', source:'gemma', input_status:'ready',
      candidates:body.models.map(m=>({ provider:m.provider,model:m.model,candidate_id:m.candidate_id,
        hard_ok:true,basis:'measured',coverage:1,quality_level:m.model===best ? 10 : m.model==='second' ? 8:6,
        evidence_ids:['test'],hard_states:{tools:'supported'},hard_sources:{tools:'https://example.org/source'} })) };
  }};
}
const models = ['first','second','worker'].map(id=>({provider:'smoke',id,api:'openai-completions',
  baseUrl:'https://example.invalid',input:['text'],contextWindow:32000}));

function harness(t) {
  let active=['read'];
  const commands=new Map(),events=new Map(),tools=new Map(),notices=[],rosters=[],sent=[];
  const h = {notices,rosters,sent,aborts:0};
  const ctx={model:models[0],mode:'rpc',cwd:process.cwd(),ui:{notify:m=>notices.push(m),setStatus(){}},
    abort(){h.aborts++},modelRegistry:{ getAvailable:()=>models,
      streamSimple(model,_context,options) {
        sent.push(model.id);
        const response={role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[]};
        if (model.id==='worker') options.onResponse({status:429,headers:{'retry-after':'65'}});
        return {result:async()=>model.id==='worker'?{...response,stopReason:'error',errorMessage:'Too many requests'}:
          {...response,stopReason:'stop',content:[{type:'text',text:'delivered'}]}};
      },
    }};
  h.ctx=ctx;
  const pi = {registerEntryRenderer(){},appendEntry(){},registerTool:tool=>tools.set(tool.name,tool),
    on:(name,fn)=>events.set(name,fn),registerCommand:(name,c)=>commands.set(name,c),
    getActiveTools:()=>active,setActiveTools:value=>{active=value;},
    setModel:async model=>{ctx.model=model; await events.get('model_select')({model,source:'set'},ctx);return true;}};
  registerClassifier(pi,{candidate_source:'pi',leaderboards:{}},backend(rosters));
  h.emit=(evt,body={})=>events.get(evt)(body,ctx);
  h.command=(cmd,args='')=>commands.get(cmd).handler(args,ctx);
  h.start=async()=>{await h.emit('before_agent_start',{messageType:'user',prompt:'Perform task'});await h.emit('agent_start')};
  h.finish=async(errorMessage,extras=[])=>{
    await h.emit('agent_end',{messages:[...extras,{role:'assistant',provider:'smoke',model:ctx.model.id,
      api:ctx.model.api,stopReason:'error',content:[],errorMessage}]});
    const decision=await h.emit('agent_before_settle',{outcome:'error',context:{pendingMessages:[]}});
    if(!decision?.continue) await h.emit('agent_settled',{aborted:false});
    return decision;
  };
  h.tool=async(name,input)=>JSON.parse((await tools.get(name).execute('id',input,undefined,undefined,ctx)).content[0].text);
  t.after(()=>h.emit('session_shutdown'));
  return h;
}

test('actual assistant failures exclude the model from normal selection, Super planning and dispatch',async t=>{
  const h=harness(t);
  await h.command('bakarouter');
  await h.start();
  await h.finish('403 This model is not included in your plan');
  await h.start();
  assert.equal(h.ctx.model.id,'second');
  assert.deepEqual(h.rosters.at(-1),['second','worker']);
  await h.command('superbakarouter');
  await h.start();
  assert.deepEqual(h.rosters.at(-1),['second','worker']);
  const [job]=await h.tool('cirno_team_assign',{parts:[{role:'writer',brief:'produce a report'}]});
  assert.equal(job.model,'smoke/worker');
  const [result]=await h.tool('cirno_team_dispatch',{jobs:[{id:job.id}]});
  assert.equal(result.state,'reported');
  assert.deepEqual(h.sent,['worker','second']);
  await h.command('baka', 'models health');
  assert.match(h.notices.at(-1),/worker.*限流.*6[45] 秒/);
  await h.tool('cirno_team_assign',{parts:[{role:'tester',brief:'review a report'}]});
  assert.deepEqual(h.rosters.at(-1),['second']);
  await h.emit('agent_settled',{aborted:false});
  await h.command('bakarouter');
  await h.start();
  assert.deepEqual(h.rosters.at(-1),['second']);
  assert.equal(h.aborts,0);
});

test('an exhausted account cannot fall through to a cached or current model in either mode',async t=>{
  const h=harness(t);
  await h.command('bakarouter');
  await h.start(); await h.finish('429 {"error":{"code":"insufficient_quota"}}');
  await h.start(); assert.equal(h.aborts,1);
  await h.command('superbakarouter'); await h.start();
  assert(h.aborts>=2);
  assert.equal(h.rosters.length,1);
  assert.deepEqual(h.sent,[]);
});

test('ordinary requests keep server timing and never replay an interrupted tool turn',async t=>{
  const h=harness(t);
  await h.command('bakarouter');
  await h.start();
  await h.emit('after_provider_response',{status:429,headers:{'Retry-After':'47',authorization:'private'}});
  await h.finish('rate limited');
  await h.command('bakarouter','status');
  assert.match(h.notices.at(-1),/first.*47 秒/);
  assert(!JSON.stringify(h.notices).includes('private'));
  await h.start();
  assert.equal(await h.finish('connection timed out',[{role:'toolResult',isError:false}]),undefined);
  assert.equal(h.ctx.model.id,'second');
  await h.start(); assert.equal(h.ctx.model.id,'worker');
});

test('final dispatch rejects a URL replacement during authentication and isolates the old binding',async t=>{
  const h=harness(t);
  let sends=0;
  const runtime={stream(){},streamSimple(){},async prepareRequest(model) {
    return {model:{ ...model,baseUrl:'https://replaced.invalid' },provider:{streamSimple(){sends++;}}};
  }};
  h.ctx.modelRegistry.runtime=runtime;
  await h.emit('session_start');
  await h.command('bakarouter'); await h.start();
  const request=await runtime.prepareRequest(h.ctx.model);
  assert.throws(()=>request.provider.streamSimple(request.model,{},{}),/ROUTER_ENDPOINT_CHANGED/);
  assert.equal(sends,0);
  await h.start();
  assert.equal(h.ctx.model.id,'second');
  assert(!h.rosters.at(-1).includes('first'));
  h.ctx.modelRegistry.getAvailable=()=>[request.model,models[1]];
  await h.start();
  assert.equal(h.ctx.model.baseUrl,request.model.baseUrl);
});

test('partial streaming output prevents a timeout replay even when the final error has no content',async t=>{
  const h=harness(t);
  await h.command('bakarouter');await h.start();
  await h.emit('message_update',{assistantMessageEvent:{type:'text_delta',delta:'partial'}});
  assert.equal(await h.finish('request timed out'),undefined);
  assert.equal(h.ctx.model.id,'first');
  await h.start();assert.equal(h.ctx.model.id,'second');
});

test('Pi itself continues a timed-out turn once with an eligible alternative, without resubmitting the prompt',async t=>{
  const root=await mkdtemp(join(tmpdir(),'cirno-health-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const calls=[],errors=[],rosters=[],notices=[];
  const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsStore:new InMemoryModelsStore(),
    modelsPath:null,refreshOnCreate:false});
  runtime.registerProvider('smoke',{api:'openai-completions',apiKey:'mock',baseUrl:'http://127.0.0.1:1',
    models:models.map(({id})=>({id,name:id,input:['text'],reasoning:false,contextWindow:32000,maxTokens:1024,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0}})),
    streamSimple(model) {
      calls.push(model.id);
      const stream=createAssistantMessageEventStream();
      const zero={input:0,output:0,cacheRead:0,cacheWrite:0};
      const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[],
        usage:{...zero,totalTokens:0,cost:{...zero,total:0}},timestamp:Date.now()};
      stream.push({type:'start',partial:{...message,stopReason:'pending'}});
      if(model.id==='first')
        stream.push({type:'error',reason:'error',error:{...message,stopReason:'error',errorMessage:'Request timed out'}});
      else stream.push({type:'done',reason:'stop',message:{...message,stopReason:'stop',content:[{type:'text',text:'ok'}]}});
      return stream;
    }});
  const settingsManager=SettingsManager.inMemory({cacheWarming:'off',compaction:{enabled:false},retry:{enabled:false,provider:{maxRetries:0}}});
  const loader=new DefaultResourceLoader({cwd:root,agentDir:root,settingsManager,noExtensions:true,noSkills:true,noPromptTemplates:true,
    noThemes:true,noContextFiles:true,extensionFactories:[pi=>registerClassifier(pi,{candidate_source:'pi',leaderboards:{},
      decision_history:{enabled:true,file:join(root,'history.sqlite3')}},backend(rosters))]});
  await loader.reload();
  const {session}=await createAgentSession({cwd:root,agentDir:root,modelRuntime:runtime,settingsManager,resourceLoader:loader,
    sessionManager:SessionManager.inMemory(root),model:runtime.getModels('smoke')[0]});
  t.after(()=>session.dispose());
  await session.bindExtensions({mode:'rpc',uiContext:{notify:m=>notices.push(m),setStatus(){}},onError:e=>errors.push(e)});
  await session.prompt('/bakarouter');
  await session.prompt('Summarize the task.');
  assert.deepEqual(errors,[]);
  assert.deepEqual(calls,['first','second'],notices.join('\n'));
  assert.equal(rosters.length,1);
  assert.equal(session.messages.filter(m=>m.role==='user').length,1);
  assert.equal(session.messages.at(-1).stopReason,'stop');
  await session.prompt('/baka stats');
  assert.match(notices.at(-1),/1 个主任务 · 0 次协作执行/);
  assert.match(notices.at(-1),/响应完成率 1\/1/);
  await session.prompt('/baka stats detail 1');
  assert.match(notices.at(-1),/自动评分 smoke\/first → 重选 smoke\/second · 实际 smoke\/second/);
  assert.match(notices.at(-1),/请求 1 · smoke\/first/);
  assert.match(notices.at(-1),/请求 2 · smoke\/second/);
  assert.doesNotMatch(notices.at(-1),/请求 3/);
});
