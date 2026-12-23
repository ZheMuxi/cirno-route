import { randomUUID } from 'node:crypto';
import { DecisionStore } from './decision-store.mjs';
import { usageOf } from './decision-usage.mjs';
import { TAXONOMY } from './habits.mjs';
import { FEATURE_VERSION } from './linucb.mjs';
import { ONLINE_POLICY, routingExplanation, suitable } from './pricing.mjs';
import { endpointId } from './hard-capabilities.mjs';
import { COST_HISTORY_LIMIT, completeTokenUsage, costTaskKey, predictTokens } from './cost-prediction.mjs';

const pick = (value, allowed, fallback = null) => allowed.includes(value) ? value : fallback;
const numeric = (value, max = Infinity) => Number.isFinite(value) && value >= 0 && value <= max ? value : null;
const elapsed = since => since == null ? null : Math.max(0,Math.round(performance.now() - since));
const fields = ['input','output','cacheRead','cacheWrite','tokens','usd'];
const modes = ['report','read','implement','verify','research'];
const ratings = ['good','bad','partial','skip','json_pass','json_fail'];
const identity = /^[a-zA-Z0-9][a-zA-Z0-9._:@+-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:@+-]*)*$/;
const validId = id => typeof id === 'string' && id.length <= 200 && identity.test(id)
  && !/(?:sk[-_]|bearer|secret|api[_-]?key|\.token$)/i.test(id);
function nameOf(m) {
  const id = m?.model ?? m?.id;
  return validId(m?.provider) && validId(id) ? m.provider + '/' + id : null;
}

function knownEndpoint(model) {
  if (!validId(model?.provider) || !validId(model?.id)
    || typeof model.api !== 'string' || !model.api || typeof model.baseUrl !== 'string' || !model.baseUrl) return null;
  return endpointId(model);
}

// Explicit projection. Never spread a Pi reply, classifier row or user-defined
// role into the journal, even while collecting multiple attempts in memory.
function task(profile) {
  return {
    kind:typeof profile?.kind === 'string' && Object.hasOwn(TAXONOMY.kinds,profile.kind) ? profile.kind : 'unknown',
    difficulty:pick(profile?.difficulty,TAXONOMY.difficulties,'unknown'),
    requirements:TAXONOMY.requirements.filter(k => Array.isArray(profile?.requirements) && profile.requirements.includes(k)),
  };
}

function card(result) {
  const scale = result.score_scale === 10 ? 10 : 4;
  return {
    ...task(result.task_profile), scale,
    pipeline:pick(result.pipeline_version,[FEATURE_VERSION,'task-percentiles-v2','task-percentiles-v1','v2','v3'],'legacy'),
    policy:result.online ? ONLINE_POLICY : scale === 10 ? 'benchmark-price-v2' : 'quality-price-v1',
    alpha:numeric(result.online?.alpha,1),
    candidates:result.candidates.map(c => ({
      model:nameOf(c), score:numeric(c.quality_level,scale), eligible:suitable(result,c),
      uncertainty:numeric(c.online?.uncertainty) ?? pick(c.uncertainty,['low','medium','high']),
      samples:c.basis === 'neutral' ? null : numeric(c.online?.count), prior:numeric(c.online?.prior_weight,1),
      contextSamples:c.basis === 'neutral' ? null : numeric(c.online?.context_count),
      effectiveAlpha:numeric(c.online?.effective_alpha,1),
      explorationBonus:numeric(c.online?.bonus,10), upperBound:numeric(c.online?.ucb_score,10),
    })),
  };
}

function totals(calls) {
  const result = {};
  for (const field of fields) {
    const values = calls.map(c => c[field]).filter(v => v !== null);
    const sum = values.reduce((a,b) => a+b,0);
    result[field] = calls.length && calls.length === values.length ? sum : null;
    if (field === 'tokens') result.knownTokens = sum;
    if (field === 'usd') result.knownUsd = sum;
  }
  return result;
}

class Execution {
  constructor(role, preference, mode) {
    this.row = { createdAt:Date.now(), role, mode, preference, outcome:'incomplete', feedback:'none',
      ...task(), policy:null, pipeline:null, alpha:null, selected:null, model:null, classificationMs:null,
      answerMs:null, detail:{ candidates:[], calls:[], selections:[] } };
    this.seen = new WeakSet();
  }

  select(model, result, source, ms, { knownProfile, routing } = {}) {
    const row = this.row;
    row.selected = nameOf(model);
    this.selectedEndpoint = knownEndpoint(model);
    row.detail.selections.push({ model:row.selected,
      reason:routing && routingExplanation(routing) ? routing.reason : null,
      trigger:pick(routing?.trial_trigger,['cold','global','periodic','negative']),
      ties:numeric(routing?.tie_count),
      source:pick(source,['fixed','preference','habit','retry','router'],'router') });
    if (!result) {
      row.policy ??= source === 'habit' ? 'habit-v1' : 'preference-v1';
      if (knownProfile) Object.assign(row,task(knownProfile));
      return;
    }
    if (this.seen.has(result)) return;
    this.seen.add(result);
    if (result.source === 'gemma' && result.status === 'ok' && result.input_status === 'ready')
      this.costContext = costTaskKey(result.task_profile);
    const { candidates, ...profile } = card(result);
    Object.assign(row,profile);
    row.detail.candidates = candidates;
    row.mode = pick(result.online?.mode,['local','hybrid'],'off');
    if (numeric(ms) !== null) row.classificationMs = Math.round(ms);
  }

  start() { this.started ??= performance.now(); }

  message(reply, book, endpoint) {
    if (reply?.role !== 'assistant' || this.seen.has(reply)) return;
    this.seen.add(reply);
    const model = nameOf(reply);
    this.row.model = model;
    const usage = usageOf(reply,book);
    const calls = this.row.detail.calls;
    const stop = pick(reply.stopReason,['stop','length','toolUse','error','aborted']);
    if (this.row.role === 'ordinary') {
      // The final completed row can only represent one normal execution, with
      // all intermediate calls attributable to the bound model and fully reported.
      if (!endpoint || endpoint !== this.selectedEndpoint || model !== this.row.selected
        || !['toolUse','stop'].includes(stop) || (calls.length && calls.at(-1).stop !== 'toolUse')
        || !completeTokenUsage(usage) || (reply.usage.totalTokens != null && reply.usage.totalTokens !== usage.tokens))
        this.invalidUsage = true;
      this.hasAnswer = stop === 'stop' && Array.isArray(reply.content) && reply.content.some(part => part?.type === 'text'
        && typeof part.text === 'string' && part.text.trim());
    }
    calls.push({ model, ...usage, stop });
  }

  end(status) {
    this.row.answerMs = elapsed(this.started);
    this.row.outcome = status;
  }

  snapshot() {
    const { calls } = this.row.detail;
    const groups = new Map();
    for (const reply of calls) {
      if (!groups.has(reply.model)) groups.set(reply.model,[]);
      groups.get(reply.model).push(reply);
    }
    const row = { ...this.row, ...totals(calls) };
    if (row.role === 'ordinary' && row.outcome === 'completed' && row.detail.selections.length === 1
      && this.selectedEndpoint && row.selected && row.model === row.selected && this.hasAnswer && !this.invalidUsage
      && this.costContext && this.costContext === costTaskKey(row) && completeTokenUsage(row))
      row.usageEndpoint = this.selectedEndpoint;
    if (row.detail.selections.at(-1)?.reason === 'BOUNDED_CONTEXT_TRIAL' && row.model && row.selected === row.model)
      row.trial = true;
    // A comparison needs a unique scored arm that actually answered. Exclude
    // fallback, mixed-model and neutral runs from the learning cohorts.
    if (row.role === 'ordinary' && row.model && row.model === row.selected && groups.size === 1
      && row.detail.selections.length === 1 && ['local','hybrid'].includes(row.mode)) {
      const choices = row.detail.candidates.filter(item => item.model === row.model && item.eligible);
      if (choices.length === 1 && typeof choices[0].uncertainty === 'number' && choices[0].samples != null) {
        row.samplesBefore = choices[0].samples;
        if (choices[0].contextSamples != null) row.contextSamplesBefore = choices[0].contextSamples;
      }
    }
    if (groups.size > 1) row.byModel = [...groups].map(([model,list]) => ({ model,...totals(list) }));
    return row;
  }
}

// A task is held in memory until the last privacy check *after* execution.
// Late protection (including a worker tool call) drops the whole group.
export class DecisionTrace {
  constructor(generation, role, preference, mode) {
    this.generation = generation;
    this.group = randomUUID();
    this.root = new Execution(role,pick(preference,['cheap','balanced','premium']),
      role === 'fixed' ? 'fixed' : pick(mode,['local','hybrid'],'off'));
    this.workers = new Map();
  }
  fixed(model, profile) {
    this.root.select(model,null,'fixed');
    Object.assign(this.root.row,task(profile),{policy:'fixed-v1'});
  }
  select(model, result, source, options) {
    this.root.select(model,result,source,result?.latency_ms,options);
  }
  start(book) {
    this.root.start();
    this.book = book;
  }
  replies(messages, models) {
    if (messages.filter(message => message?.role === 'user').length > 1
      || messages.some(message => message?.role === 'toolResult' && message.isError)) this.root.invalidUsage = true;
    for (const reply of messages) {
      if (reply?.role !== 'assistant') continue;
      const matches = models.filter(m => m.provider === reply.provider && m.id === reply.model);
      const bound = matches.length === 1 && (!reply.api || reply.api === matches[0].api)
        && (!reply.baseUrl || reply.baseUrl === matches[0].baseUrl);
      this.root.message(reply,bound ? this.book : null,bound ? knownEndpoint(matches[0]) : null);
    }
    this.root.end('incomplete');
  }
  startAttempt({ id, model, mode, result, preferenceHit, classificationMs, routing }) {
    if (!modes.includes(mode)) return;
    const worker = new Execution('worker:'+mode,this.root.row.preference,this.root.row.mode);
    worker.select(model,result,preferenceHit ? 'preference' : 'router',classificationMs,{ routing });
    worker.start();
    this.workers.set(id,worker);
    return {
      message:reply => worker.message(reply,this.book),
      end:status => worker.end(pick(status,['reported','failed','cancelled'],'incomplete')),
    };
  }
  review(id, reward) {
    const worker = this.workers.get(id);
    if (worker?.row.outcome === 'reported' && worker.row.feedback === 'none' && [0,1].includes(reward))
      worker.row.feedback = reward === 1 ? 'accept' : 'rework';
  }
  settle(aborted, ready, complete) {
    const root = this.root;
    const stop = root.row.detail.calls.at(-1)?.stop;
    root.row.outcome = aborted || stop === 'aborted' ? 'cancelled' : stop === 'error' ? 'failed'
      : ready && complete && stop === 'stop' ? 'completed' : 'incomplete';
    if (root.row.answerMs === null) root.row.answerMs = elapsed(root.started);
  }
  rows(feedback) {
    this.root.row.feedback = pick(feedback,ratings,'none');
    return [this.root.snapshot(), ...Array.from(this.workers.values(),worker => worker.snapshot())];
  }
}

// Statistics are deliberately independent of learning. A failed read, a busy
// database or a malformed provider response must not prevent an answer.
export class DecisionHistory {
  constructor(config) { this.store = new DecisionStore(config); }
  costEstimates(profile, role, candidates) {
    if (role !== 'ordinary' || !costTaskKey(profile) || !candidates?.length) return new Map();
    try {
      const state = this.store.status();
      if (!state.enabled) return new Map();
      const rows = this.store.rows(Math.min(this.store.limit,COST_HISTORY_LIMIT));
      const current = this.store.status();
      return current.enabled && current.generation === state.generation ? predictTokens(rows,profile,candidates) : new Map();
    } catch { return new Map(); }
  }
  begin(role, preference, mode) {
    this.pending = null;
    const state = this.store.status();
    return state.enabled ? new DecisionTrace(state.generation,role,preference,mode) : null;
  }
  save(trace, feedback, ticket) {
    if (this.store.append(trace.generation,trace.group,trace.rows(feedback)) && ticket)
      this.pending = { group:trace.group, generation:trace.generation, id:ticket.id };
  }
  rate(ticket, rating) {
    if (this.pending?.id !== ticket.id) return;
    const { generation,group } = this.pending;
    this.pending = null;
    this.store.feedback(generation,group,rating);
  }
  close() {
    this.pending = null;
    this.store.close();
  }
}
