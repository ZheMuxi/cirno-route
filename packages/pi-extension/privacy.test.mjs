import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerClassifier } from './index.ts';
import { PrivacyPolicy } from './privacy-policy.mjs';

function harness(t, { protect = true, habits = false, habitPath = 'exact', online = false, history = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cirno-privacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const protectedDir = join(dir, 'private'); mkdirSync(protectedDir);
  const secret = join(protectedDir, 'document.txt'); writeFileSync(secret, 'synthetic private material');
  const file = join(dir, 'policy.json'), policy = new PrivacyPolicy(file);
  if (protect) policy.addPath(protectedDir, dir);
  const remote = { provider: 'cloud', id: 'model', api: 'openai-completions', baseUrl: 'http://127.0.0.1:18099/v1' };
  const trusted = { provider: 'approved', id: 'model', api: 'openai-completions', baseUrl: 'https://trusted.invalid/v1' };
  const local = { provider: 'local', id: 'model', api: 'openai-completions', baseUrl: 'http://127.0.0.1:19000/v1' };
  const models = [remote, trusted, local], commands = new Map(), events = new Map();
  const h = { dir, secret, protectedDir, file, policy, remote, trusted, local, models, commands, events,
    entries: [], notices: [], classifications: 0, requests: 0, aborts: 0, shutdowns: 0, switches: [], scores: [], id: 'session-1',
    exactLookups: 0, vectorLookups: 0, embeddings: 0,
    nearCandidates: 0, verifiedLookups: 0, profileVerifications: 0 };
  const provider = { streamSimple(model) { h.requests++; return model.id; } };
  const runtime = { async prepareRequest(model, options) { return { model: h.authEndpoint ? { ...model, baseUrl: h.authEndpoint } : model, provider, options }; },
    stream() {}, streamSimple() {} };
  const ctx = { cwd: dir, model: remote, mode: 'tui', abort() { h.aborts++; }, shutdown() { h.shutdowns++; },
    isIdle: () => h.idle !== false, getSystemPrompt: () => '',
    sessionManager: { getSessionId: () => h.id, getEntries: () => h.entries },
    modelRegistry: { runtime, getAll: () => models, getAvailable: () => models },
    ui: { notify: message => h.notices.push(message), setStatus() {} } };
  h.ctx = ctx;
  const pi = { registerEntryRenderer() {}, registerCommand: (name, command) => commands.set(name, command),
    getActiveTools: () => ['read'],
    getCommands: () => h.promptCommands ?? [],
    on: (name, handler) => events.set(name, handler),
    appendEntry: (customType, data) => h.entries.push({ type: 'custom', customType, data }),
    async setModel(model) { h.switches.push(model); ctx.model = model; await events.get('model_select')({ source: 'set', model }, ctx); return true; } };
  const profile = { kind: 'summarize', difficulty: 'routine', requirements: ['tools'], reusable: true };
  const habitHit = () => ({ provider: (h.habitTarget ?? remote).provider,
    model: (h.habitTarget ?? remote).id, count: 5, threshold: 5,
    group_key: 'synthetic-untrusted-group', profile });
  const habitServices = habits ? { store: { enabled: () => true, eligible: () => true,
    lookupExact: () => { h.exactLookups++; return habitPath === 'exact' ? habitHit() : null; },
    lookup: () => { h.vectorLookups++; return habitPath === 'semantic' ? habitHit() : null; },
    verificationCandidate: () => { h.nearCandidates++; return habitHit(); },
    lookupVerified: (_scope, _vector, checked) => {
      h.verifiedLookups++; assert.deepEqual(checked, profile); return habitHit();
    } },
  semantic: { embed: async () => { h.embeddings++; return { vector: [1] }; }, close: async () => {} } } : undefined;
  const backend = { close: async () => {} };
  if (habitPath === 'verified') backend.profile = async () => {
    h.profileVerifications++;
    return { schema_version: '1', input_status: 'ready', task_profile: profile };
  };
  registerClassifier(pi, { candidate_source: 'pi', privacy_file: file,
    ...(history ? { decision_history:{ enabled:true, file:join(dir,'decisions.db') } } : {}),
    ...(online ? { online_learning:{ mode:'local', file:join(dir,'online.sqlite3') } } : {}) },
  backend, async (_cfg, _text, opts) => {
    h.classifications++; h.scores = opts.getModels();
    return { status: 'ok', source: 'gemma', reason_codes: [], candidates: h.scores.map((m, i) => ({
      candidate_id: String(i), provider: m.provider, model: m.id, quality_level: 4, evidence_ids: ['e'] })) };
  }, habitServices);
  h.command = (name, args = '') => commands.get(name).handler(args, ctx);
  h.start = (prompt = `总结 ${secret}`) => events.get('before_agent_start')({ messageType: 'user', prompt }, ctx);
  h.dispatch = async (model = ctx.model, body = { messages: [{ role: 'user', content: 'continue' }] }) => {
    const prepared = await runtime.prepareRequest(model);
    return prepared.provider.streamSimple(prepared.model, body, prepared.options);
  };
  h.initialize = () => events.get('session_start')({}, ctx);
  t.after(() => events.get('session_shutdown')());
  return h;
}

test('a protected fixed-model answer and its follow-up never request ratings', async t => {
  const h = harness(t, { online:true, history:true });
  h.ctx.model = h.trusted;
  let prompts = 0;
  h.ctx.ui.select = async () => { prompts++; return '跳过评价'; };
  await h.initialize();
  await h.command('bakaprivacy','trust approved/model');
  for (const text of ['public task', 'read ' + h.secret, 'continue']) {
    await h.start(text);
    await h.events.get('agent_start')({},h.ctx);
    await h.events.get('agent_end')({ messages:[{ role:'assistant', provider:h.trusted.provider,
      model:h.trusted.id, api:h.trusted.api, stopReason:'stop', content:[{type:'text',text:'ok'}] }] },h.ctx);
    await h.events.get('agent_settled')({ aborted:false },h.ctx);
    assert.equal(prompts,1);
  }
  assert.equal(existsSync(join(h.dir,'online.sqlite3')),false);
  await h.command('baka','stats');
  assert.match(h.notices.at(-1),/1 个主任务 · 0 次协作执行/);
});

test('a protected tool read discards the entire in-flight decision and suppresses follow-up records', async t => {
  const h = harness(t,{ history:true });
  h.ctx.model = h.trusted;
  await h.initialize();
  await h.command('bakaprivacy','trust approved/model');
  for (const text of ['public task','continue']) {
    await h.start(text);
    await h.events.get('agent_start')({},h.ctx);
    if (text === 'public task')
      assert.equal(await h.events.get('tool_call')({ toolName:'read', input:{ path:h.secret } },h.ctx),undefined);
    await h.events.get('agent_end')({ messages:[{ role:'assistant', provider:h.trusted.provider,
      model:h.trusted.id, api:h.trusted.api, stopReason:'stop', content:[{type:'text',text:'ok'}] }] },h.ctx);
    await h.events.get('agent_settled')({ aborted:false },h.ctx);
  }
  await h.command('baka','stats');
  assert.match(h.notices.at(-1),/暂无记录/);
  assert.equal(existsSync(join(h.dir,'decisions.db')),false);
});

test('unconfigured policy leaves normal models usable and creates no settings file', async t => {
  const h = harness(t, { protect: false }); await h.initialize(); await h.start('hello');
  await h.dispatch(); assert.equal(h.requests, 1); assert.equal(h.aborts, 0); assert(!existsSync(h.file));
});

test('loopback cloud gateway is denied by default, with automatic routing both off and on', async t => {
  const h = harness(t); await h.initialize(); await h.start();
  assert(h.aborts > 0); await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/);
  await h.command('bakarouter'); await h.start();
  assert.equal(h.classifications, 0); assert.equal(h.switches.length, 0); assert.equal(h.requests, 0);
  assert(h.notices.some(n => n.includes('PRIVACY_NO_ALLOWED_MODEL')));
});

test('automatic routing filters before scoring and /classify never executes an answer', async t => {
  const h = harness(t); await h.initialize();
  await h.command('bakaprivacy', 'trust approved/model'); await h.command('bakarouter'); await h.start();
  assert.deepEqual(h.scores, [h.trusted]); assert.equal(h.ctx.model, h.trusted);
  assert.equal(h.entries.filter(e => e.customType === 'cirno-classification').length, 0);
  await h.dispatch(); assert.equal(h.requests, 1);
  await h.command('classify', `分析 ${h.secret}`);
  assert.equal(h.requests, 1); assert.equal(h.switches.length, 1);
  const result = h.entries.find(e => e.customType === 'cirno-classification').data;
  assert.equal(result.candidates.length, 1); assert.equal(result.candidates[0].provider, 'approved');
});

for (const habitPath of ['exact', 'semantic']) test(`untrusted ${habitPath} habit hit cannot bypass the filtered catalog`, async t => {
  const h = harness(t, { habits: true, habitPath }); await h.initialize();
  await h.command('bakaprivacy', 'trust approved/model'); await h.command('bakarouter'); await h.start();
  assert.equal(h.exactLookups, 1);
  assert.equal(h.embeddings, habitPath === 'semantic' ? 1 : 0);
  assert.equal(h.vectorLookups, habitPath === 'semantic' ? 1 : 0);
  assert.equal(h.classifications, 1); assert.equal(h.ctx.model, h.trusted);
  assert.deepEqual(h.switches, [h.trusted]); await h.dispatch(); assert.equal(h.requests, 1);
});

test('a newly verified near habit and its cached profile cannot bypass trusted-model filtering', async t => {
  const h = harness(t, { habits: true, habitPath: 'verified' }); await h.initialize();
  await h.command('bakaprivacy', 'trust approved/model'); await h.command('bakarouter');
  await h.start();
  assert.equal(h.exactLookups, 1); assert.equal(h.embeddings, 1); assert.equal(h.vectorLookups, 1);
  assert.equal(h.nearCandidates, 1); assert.equal(h.profileVerifications, 1);
  assert.equal(h.verifiedLookups, 1);
  assert.equal(h.classifications, 1); assert.equal(h.ctx.model, h.trusted);
  assert.deepEqual(h.scores, [h.trusted]); assert.deepEqual(h.switches, [h.trusted]);
  await assert.rejects(h.dispatch(h.remote), /PRIVACY_MODEL_BLOCKED/);
  assert.equal(h.requests, 0);
  await h.dispatch(); assert.equal(h.requests, 1);

  // A legitimate verified hit may be cached, but the same group's current winner
  // can change later. A cached task profile must never cache permission or model choice.
  const cached = harness(t, { habits: true, habitPath: 'verified' }); await cached.initialize();
  await cached.command('bakaprivacy', 'trust approved/model'); await cached.command('bakarouter');
  // This fixture tests a legitimate tool-dependent hit. Trust alone supplies no capability evidence.
  await cached.events.get('agent_start')({}, cached.ctx);
  await cached.events.get('agent_end')({ messages: [{ role:'assistant', provider:cached.trusted.provider,
    model:cached.trusted.id, stopReason:'toolUse', content:[{type:'toolCall', name:'read', arguments:{}}] }] }, cached.ctx);
  cached.habitTarget = cached.trusted;
  await cached.start();
  assert.equal(cached.profileVerifications, 1); assert.equal(cached.classifications, 0);
  assert.equal(cached.ctx.model, cached.trusted);
  cached.habitTarget = cached.remote;
  await cached.start();
  assert.equal(cached.exactLookups, 2); assert.equal(cached.verifiedLookups, 2);
  assert.equal(cached.embeddings, 1); assert.equal(cached.nearCandidates, 1);
  assert.equal(cached.profileVerifications, 1); assert.equal(cached.classifications, 1);
  assert.equal(cached.ctx.model, cached.trusted); assert.deepEqual(cached.switches, [cached.trusted]);
  await assert.rejects(cached.dispatch(cached.remote), /PRIVACY_MODEL_BLOCKED/);
  assert.equal(cached.requests, 0);
  await cached.dispatch(); assert.equal(cached.requests, 1);
});

test('manual selection, price changes and pathless follow-ups cannot escape a protected session', async t => {
  const h = harness(t); await h.initialize(); await h.command('bakaprivacy', 'trust approved/model');
  h.ctx.model = h.trusted; await h.start(); await h.dispatch();
  h.ctx.model = h.remote; await h.events.get('model_select')({ model: h.remote, source: 'set' }, h.ctx);
  await h.command('baka', 'price cheap'); await h.start('继续');
  await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/); assert.equal(h.requests, 1);
  await h.command('bakaprivacy', `remove ${h.protectedDir}`);
  assert.equal(h.policy.hasRules(), false); await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/);
  assert.equal(h.policy.isMarked(h.id), true);
});

test('tool access marks the whole session and blocks shell or unknown file access before execution', async t => {
  const h = harness(t); await h.initialize();
  for (const toolName of ['bash', 'grep', 'find', 'ls', 'custom-reader']) {
    const result = await h.events.get('tool_call')({ toolName, input: { command: 'arbitrary dynamic access' } }, h.ctx);
    assert.equal(result.block, true);
  }
  const denied = await h.events.get('tool_call')({ toolName: 'read', input: { path: h.secret } }, h.ctx);
  assert.equal(denied.block, true); assert.equal(h.requests, 0);
  const shell = await h.events.get('user_bash')({ command: 'cat "$FILE"', excludeFromContext: true }, h.ctx);
  assert.equal(shell.result.exitCode, 1);
  await h.command('bakaprivacy', 'trust approved/model'); h.ctx.model = h.trusted;
  assert.equal(await h.events.get('tool_call')({ toolName: 'read', input: { path: h.secret } }, h.ctx), undefined);
  h.ctx.model = h.remote;
  const redacted = await h.events.get('tool_result')({ content: [{ type: 'text', text: 'synthetic private material' }] }, h.ctx);
  assert.equal(redacted.isError, true); assert(!JSON.stringify(redacted).includes('synthetic private'));
  await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/);
});

test('trusted opaque tools conservatively mark their session even without named paths', async t => {
  const h = harness(t); await h.initialize(); await h.command('bakaprivacy', 'trust approved/model');
  h.ctx.model = h.trusted;
  assert.equal(await h.events.get('tool_call')({ toolName: 'bash', input: { command: 'some-program' } }, h.ctx), undefined);
  h.ctx.model = h.remote; await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/);
});

test('resolved endpoint changes and trust revocation are checked at the final send', async t => {
  const h = harness(t); await h.initialize(); await h.command('bakaprivacy', 'trust approved/model');
  h.ctx.model = h.trusted; await h.start(); h.authEndpoint = 'https://changed.invalid/v1';
  await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/); assert.equal(h.requests, 0);
  h.authEndpoint = undefined; await h.dispatch();
  await h.command('bakaprivacy', 'revoke approved/model');
  await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/); assert.equal(h.requests, 1);
});

test('local registration is explicit and persisted markers survive summaries and session forks', async t => {
  const h = harness(t); await h.initialize(); await h.command('bakaprivacy', 'local local/model');
  h.ctx.model = h.local; await h.start(); await h.dispatch();
  assert.equal(h.policy.isMarked('session-1'), true);
  h.id = 'forked-session'; h.ctx.model = h.remote; await h.initialize();
  assert.equal(h.policy.isMarked(h.id), true);
  await assert.rejects(h.dispatch(h.remote, { messages: [{ role: 'user', content: 'summary without original paths' }] }), /PRIVACY_MODEL_BLOCKED/);
  assert.equal((await h.events.get('session_before_compact')({}, h.ctx)).cancel, true);
  assert.equal((await h.events.get('session_before_tree')({}, h.ctx)).cancel, true);
  assert.equal((await h.events.get('cache_warming_decision')({}, h.ctx)).action, 'stop');
});

test('steered private input interrupts an active untrusted answer and corrupt policy fails closed', async t => {
  const h = harness(t); await h.initialize(); h.idle = false;
  const result = await h.events.get('input')({ text: `阅读 ${h.secret}` }, h.ctx);
  assert.equal(result.action, 'handled'); assert(h.aborts > 0);
  writeFileSync(h.file, '{broken');
  await assert.rejects(h.dispatch(), /PRIVACY_GUARD_UNAVAILABLE/); assert.equal(h.requests, 0);
});

test('models cannot directly overwrite their own privacy policy and unsupported hosts stop', async t => {
  const h = harness(t); await h.initialize();
  for (const path of [h.file, '@' + h.file, 'file://' + h.file]) {
    const result = await h.events.get('tool_call')({ toolName: 'write', input: { path, content: '{}' } }, h.ctx);
    assert.equal(result.block, true); assert.equal(h.policy.read().paths.length, 1);
  }
  h.ctx.modelRegistry = { getAll: () => h.models, getAvailable: () => h.models };
  await h.initialize(); assert(h.shutdowns > 0);
  await h.command('bakaprivacy', 'trust approved/model');
  assert.equal(h.policy.read().models.length, 0);
});

test('Pi screenshot and Unicode read fallbacks cannot hide a protected file', async t => {
  const h = harness(t, { protect: false });
  const file = join(h.dir, 'Capture 1\u202fPM.txt'); writeFileSync(file, 'synthetic protected image notes');
  h.policy.addPath(file, h.dir); await h.initialize();
  const input = { path: join(h.dir, 'Capture 1 PM.txt') };
  assert.equal((await h.events.get('tool_call')({ toolName: 'read', input }, h.ctx)).block, true);
  assert.equal(h.policy.isMarked(h.id), true);
  await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/); assert.equal(h.requests, 0);
});

test('prompt template sources remain protected after expansion removes their filenames', async t => {
  const h = harness(t); await h.initialize();
  h.promptCommands = [{ name: 'private-template', source: 'prompt', sourceInfo: { path: h.secret } }];
  await h.events.get('input')({ text: '/private-template' }, h.ctx);
  await h.start('expanded synthetic private template with no path');
  await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/); assert.equal(h.requests, 0);
});

test('standard custom system prompt files are protected even when their text has no source label', async t => {
  const h = harness(t, { protect: false });
  mkdirSync(join(h.dir, '.pi'));
  const source = join(h.dir, '.pi', 'SYSTEM.md'); writeFileSync(source, 'synthetic private system text');
  h.policy.addPath(source, h.dir); await h.initialize(); await h.start('hello');
  await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/); assert.equal(h.requests, 0);
});

test('opaque system overrides are conservatively restricted when file rules exist', async t => {
  const h = harness(t); await h.initialize();
  await h.events.get('before_agent_start')({ messageType: 'user', prompt: 'hello',
    systemPromptOptions: { customPrompt: 'plain system content without source metadata' } }, h.ctx);
  await assert.rejects(h.dispatch(), /PRIVACY_MODEL_BLOCKED/); assert.equal(h.requests, 0);
});
