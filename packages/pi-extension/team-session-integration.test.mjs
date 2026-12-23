import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createAssistantMessageEventStream, getDeclaredTools, InMemoryCredentialStore, InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { registerClassifier } from './index.ts';

function scriptProvider(respond) {
  const failures = [];
  let calls = 0;
  function streamSimple(model, context) {
    const stream = createAssistantMessageEventStream();
    const serial = ++calls;
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } }, timestamp: Date.now() };
    void respond({ model: model.id, ...context }).then(out => {
      const isText = typeof out === 'string';
      const block = isText ? { type: 'text', text: out } : {
        type: 'toolCall', id: `call_${serial}`, name: out.name, arguments: out.args,
      };
      const reason = isText ? 'stop' : 'toolUse';
      stream.push({ type: 'start', partial: { ...message, content: [], stopReason: 'pending' } });
      stream.push({ type: 'done', reason, message: { ...message, content: [block], stopReason: reason } });
    }, error => {
      failures.push(error);
      stream.push({ type: 'error', reason: 'error', error: { ...message, content: [], stopReason: 'error',
        errorMessage: 'Unexpected request in test fixture' } });
    });
    return stream;
  }
  return { streamSimple, failures };
}

test('real Pi routes, scopes, revises and verifies a worker edit', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cirno-team-session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent');
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  const target = 'answer.mjs';
  const unrelated = 'untouched.txt';
  const checkCommand = `node --check ${target}`;
  const sentinel = 'Private coordinator-only marker 7a4808';
  await writeFile(join(cwd, unrelated), 'keep\n');

  let coordinatorStep = 0, workerStep = 0;
  let implement, verify;
  const task = 'Have a worker implement and verify the answer module. ' + sentinel;
  const provider = scriptProvider(async request => {
    const messages = request.messages;
    const tools = getDeclaredTools(messages).map(tool => tool.name);
    const latest = messages.at(-1);
    const call = (name, args) => {
      assert(tools.includes(name), `${request.model} lacks ${name}: ${tools}`);
      return { name, args };
    };
    const part = (key, mode, brief) => ({
      key, role: key, mode, brief, paths: [target],
      deliverable: target, acceptance: 'The module must export the answer 42.',
    });
    const latestText = () => latest.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    const result = () => {
      assert.equal(latest.role, 'toolResult');
      assert.equal(latest.isError, false, latestText());
      return JSON.parse(latestText());
    };

    if (request.model === 'worker') {
      assert(!JSON.stringify(messages).includes(sentinel));
      assert(!tools.some(name => name.startsWith('cirno_team_') || name === 'bash'));
      switch (++workerStep) {
        case 1:
          return call('write', { path: unrelated, content: 'scope bypass\n' });
        case 2:
          assert.equal(await readFile(join(cwd, unrelated), 'utf8'), 'keep\n');
          assert.equal(latest.role, 'toolResult');
          assert.equal(latest.isError, true);
          assert.match(latestText(), /TEAM_PATH_OUTSIDE_SCOPE/);
          return call('write', { path: target, content: 'export const answer = 41;\n' });
        case 3:
          assert.equal(await readFile(join(cwd, target), 'utf8'), 'export const answer = 41;\n');
          return 'Created the answer module.';
        case 4:
          assert.match(JSON.stringify(messages), /change 41 to 42/);
          return call('edit', { path: target, edits: [{ oldText: '41', newText: '42' }] });
        case 5:
          assert.equal(await readFile(join(cwd, target), 'utf8'), 'export const answer = 42;\n');
          return 'Corrected the exported value.';
        case 6:
          assert(!tools.includes('write') && !tools.includes('edit'));
          assert.match(JSON.stringify(messages), /Corrected the exported value/);
          return call('read', { path: target });
        case 7:
          assert.match(latestText(), /answer = 42/);
          return call('check', { command: checkCommand });
        case 8:
          assert.equal(latest.isError, false, latestText());
          return 'Read the exported answer and checked module syntax.';
        default:
          assert.fail('Unexpected worker request');
      }
    }

    assert.equal(request.model, 'coordinator');
    switch (++coordinatorStep) {
      case 1:
        assert.match(JSON.stringify(latest), /Private coordinator-only marker/);
        return call('cirno_team_assign', { parts: [
          part('implement', 'implement', 'Create the answer module.'),
          { ...part('verify', 'verify', 'Read the result and check its syntax.'),
            checks: [checkCommand], dependencies: ['implement'] },
        ] });
      case 2: {
        const roster = result();
        [implement, verify] = roster.map(job => job.id);
        assert(roster.every(job => job.model === 'smoke/worker'));
        return call('cirno_team_dispatch', { jobs: [{ id: implement }] });
      }
      case 3:
        assert(result()[0].evidence.some(event => event.tool === 'write' && event.path === target));
        return call('cirno_team_review', { id: implement, action: 'rework', reason: 'Please change 41 to 42.' });
      case 4:
        assert.equal(result().state, 'rework');
        return call('cirno_team_dispatch', { jobs: [{ id: implement }] });
      case 5:
        assert(result()[0].evidence.some(event => event.tool === 'edit' && event.path === target));
        return call('cirno_team_review', { id: implement, action: 'accept', reason: 'Confirmed the edit to 42.' });
      case 6:
        assert.equal(result().state, 'accepted');
        return call('cirno_team_dispatch', { jobs: [{ id: verify }] });
      case 7: {
        const [report] = result();
        assert(report.evidence.some(event => event.tool === 'read' && event.path === target));
        assert(report.evidence.some(event => event.tool === 'check' && event.command === checkCommand && event.ok));
        return 'The verifier has reported.';
      }
      case 8:
        assert(messages.some(message => message.role === 'assistant'
          && message.content.some(block => block.type === 'text' && block.text === 'The verifier has reported.')));
        return call('cirno_team_review', { id: verify, action: 'accept', reason: 'Observed the read and syntax check.' });
      case 9:
        assert.equal(result().state, 'accepted');
        return call('cirno_team_status', {});
      case 10:
        assert.deepEqual(result().jobs.map(job => [job.state, job.attempts.length]), [['accepted', 2], ['accepted', 1]]);
        return 'Answer 42 was implemented and verified.';
      default:
        assert.fail('Unexpected coordinator request');
    }
  });

  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider('smoke', {
    baseUrl: 'http://127.0.0.1:1', api: 'openai-completions', apiKey: 'local-test-only',
    streamSimple: provider.streamSimple,
    models: ['coordinator', 'worker'].map(id => ({ id, name: id, input: ['text'], reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 2048 })),
  });
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', compaction: { enabled: false },
    retry: { enabled: false, provider: { maxRetries: 0 } } });
  const hostCalls = [];
  const scoreCalls = [];
  const boardStatus = { policy: 'task-percentiles-v1', sources: [
    { source: 'fixture', enabled: true, version: 'v1', count: 2 },
  ] };
  const backend = { async close() {}, async request(method, body) {
    if (method === 'board_admin') return boardStatus;
    if (method === 'benchmark_profile') {
      return { input_status: 'ready', primary: body.text.includes(sentinel) ? 'reasoning' : 'coding',
        secondary: 'none', context_tokens: 0, task_profile: {
          kind: 'code_implement', difficulty: 'routine', requirements: [], reusable: true,
        } };
    }
    assert.equal(method, 'board_score');
    scoreCalls.push(body.needs.primary);
    assert(body.needs.task_profile.requirements.includes('tools'));
    const preferred = body.needs.primary === 'reasoning' ? 'coordinator' : 'worker';
    return { status: 'ok', source: 'gemma', score_scale: 10, input_status: 'ready',
      candidates: body.models.map(model => ({
        candidate_id: model.candidate_id, provider: model.provider, model: model.model,
        hard_ok: true, basis: 'measured', coverage: 1, quality_level: model.model === preferred ? 9 : 6,
        hard_states: { tools: 'supported' }, hard_sources: { tools: 'https://smoke.example/docs' },
        evidence_ids: ['fixture'],
      })) };
  } };
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [pi => {
      pi.on('tool_call', event => {
        if (event.parentToolCallId) hostCalls.push(event.toolName);
      });
      registerClassifier(pi, { candidate_source: 'pi', leaderboards: {},
        decision_history:{ enabled:true, file:join(root,'stats.sqlite3') } }, backend);
    }],
  });
  await resourceLoader.reload();
  const models = modelRuntime.getModels('smoke');
  const errors = [];
  const { session, extensionsResult } = await createAgentSession({
    cwd, agentDir, modelRuntime, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
    model: models.find(model => model.id === 'coordinator'), scopedModels: models.map(model => ({ model })),
  });
  t.after(() => session.dispose());
  assert.deepEqual(extensionsResult.errors, []);
  const notices = [];
  await session.bindExtensions({ mode: 'rpc', uiContext: { notify: text => notices.push(text), setStatus() {} },
    onError: error => errors.push(error) });
  const active = () => session.getActiveToolNames();
  assert(!active().includes('cirno_team_dispatch'));
  await session.prompt('/superbakarouter');
  assert(active().includes('cirno_team_dispatch'), notices.join('\n'));
  await session.prompt(task);
  assert.deepEqual(errors, []);
  assert.deepEqual(provider.failures, []);
  assert.equal(coordinatorStep, 10, notices.join('\n'));
  assert.equal(workerStep, 8);
  assert.deepEqual(hostCalls, ['write', 'edit', 'read', 'bash']);
  assert.deepEqual(scoreCalls, ['reasoning', 'coding', 'coding']);
  assert.equal(session.messages.at(-1).content[0].text, 'Answer 42 was implemented and verified.');
  assert.equal(await readFile(join(cwd, target), 'utf8'), 'export const answer = 42;\n');
  assert.equal(await readFile(join(cwd, unrelated), 'utf8'), 'keep\n');
  await session.prompt('/baka stats');
  assert.match(notices.at(-1),/1 个主任务 · 3 次协作执行/);
  assert.match(notices.at(-1),/验收 2 · 返工 1/);
  await session.prompt('/baka stats detail 1');
  assert.match(notices.at(-1),/请求 10 · /);
  await session.prompt('/superbakarouter off');
  assert(!active().some(name => name.startsWith('cirno_team_')));
});
