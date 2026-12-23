// Local execution feedback is independent of historical model choices.
// Keep feature vectors and feedback tickets off the serializable Pi result.
import { createHash, randomUUID } from 'node:crypto';
import { endpointId } from './hard-capabilities.mjs';
import { FEATURE_VERSION, contextualPrediction, features, initialState, update, updateContext } from './linucb.mjs';
import { OnlineStore, EVIDENCE as evidence } from './online-store.mjs';
import { explorationAlpha, recentRejection, scheduledTrial } from './online-policy.mjs';
import { ONLINE_SCORE } from './pricing.mjs';
import { SEMANTIC_MODEL } from './semantic-backend.mjs';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const version = digest([FEATURE_VERSION, SEMANTIC_MODEL.fingerprint]);
const neutral = initialState();
const arm = (row, role) => digest([row.endpoint, row.canonical ?? null, row.effort_mode, row.effort, role]);
const rounded = value => Math.round(value * 10000) / 10000;
// Context aggregates never include task text or embeddings. Keep v1's arm key,
// feature schema and config namespace so existing learning and opt-outs survive.
const contextKey = (profile, primary) => digest(['context-v1',profile.kind,primary ?? null,
  profile.difficulty,[...profile.requirements].sort()]);

export class OnlineRouting {
  constructor(config, semantic) {
    this.config = config;
    this.semantic = semantic;
    this.reset();
  }

  get store() {
    return this.database ??= new OnlineStore(this.config.file, version);
  }

  get trialInterval() {
    return this.config.alpha === 0 ? 0 : this.config.trial_interval ?? 10;
  }

  status() {
    try {
      const state = this.store.status();
      return { ...state, mode:state.mode ?? this.config.mode };
    } catch {
      // A local storage error must never enable remote research.
      return { mode:'local', unavailable:true, generation:null, arms:0, updates:0 };
    }
  }

  configure(change) {
    this.store.configure(change);
    this.reset();
  }

  reset() {
    this.frames = new WeakMap();
    this.lastVector = undefined;
    this.retryAfter = 0;
  }

  close() {
    this.reset();
    this.database?.close();
    this.database = undefined;
  }

  current(result) {
    const state = this.status();
    const frame = this.frames.get(result);
    return frame ? state.generation === frame.generation && state.mode === frame.mode
      : !result?.online && state.mode === 'off';
  }

  async vector(text, { signal, onProgress, embedding, restricted }) {
    if (embedding) return embedding;
    const key = digest(text);
    if (!restricted && this.lastVector?.key === key) return this.lastVector.vector;
    if (this.retryAfter > Date.now()) return null;
    try {
      const { vector } = await this.semantic.embed(text, { signal, onProgress });
      signal?.throwIfAborted();
      if (!restricted) this.lastVector = { key, vector };
      return vector;
    } catch (e) {
      signal?.throwIfAborted();
      // Avoid a failing download or runtime blocking every turn. Never truncate a task.
      if (e.code !== 'SEMANTIC_INPUT_TOO_LONG') this.retryAfter = Date.now() + 60000;
      return null;
    }
  }

  async score(result, text, state, options) {
    const { role, restricted, signal } = options;
    const start = performance.now();
    const eligible = result.candidates.filter(r => r.hard_ok && result.input_status === 'ready');
    const frame = { mode:state.mode, generation:state.generation, role, arms:new Map() };
    this.frames.set(result, frame);
    result.pipeline_version = FEATURE_VERSION;
    const profile = result.task_profile;
    const lowRisk = role === 'ordinary' && !restricted && profile.difficulty === 'routine'
      && !profile.requirements.length && !['unknown','mixed'].includes(profile.kind);
    const report = result.online = { mode:state.mode, alpha:0, trial_due:false,
      max_extra_usd:this.config.trial_max_extra_usd ?? 0.01, zero_max_usd:this.config.trial_zero_max_usd ?? 0 };
    if (!eligible.length) return result;
    const vector = state.unavailable ? null : await this.vector(text, options);
    signal?.throwIfAborted();
    const scoringStart = performance.now();
    let saved = new Map(), progress;
    if (vector) {
      try {
        frame.x = features({ ...profile, primary:result.primary, secondary:result.secondary,
          specialty:result.specialty }, vector);
        frame.contextId = contextKey(profile,result.primary);
        const ids = eligible.map(row => arm(row, role));
        saved = this.store.read(ids,frame.contextId);
        if (lowRisk && this.config.alpha !== 0) {
          progress = this.store.readExploration(ids,frame.contextId);
          // V2 contexts predate the persisted counter. Low-risk ordinary
          // contexts can only have explicit human labels, not JSON or reviews.
          const previous = [...saved.values()].reduce((n,v) => n + (v.context?.count ?? 0), 0);
          report.effective_count = Math.max(previous, progress.effectiveCount);
          report.alpha = explorationAlpha(report.effective_count, this.config.alpha);
        }
        frame.vector = vector;
      } catch {
        saved.clear();
        frame.x = undefined;
        report.warning = 'ONLINE_STATE_UNAVAILABLE';
      }
    } else report.warning = state.unavailable ? 'ONLINE_STORE_UNAVAILABLE' : 'ONLINE_E5_UNAVAILABLE';
    const alpha = report.alpha;
    for (const row of eligible) {
      const id = arm(row, role);
      const prior = state.mode === 'hybrid' ? row.prior : null;
      const data = saved.get(id);
      let value, count = 0, similar = 0;
      if (frame.x) {
        try {
          if (data?.invalid || data?.context?.invalid) throw new Error('ONLINE_ARM_INVALID');
          value = contextualPrediction(data?.state ?? neutral,frame.x,data?.context,alpha);
          count = data?.count ?? 0;
          similar = data?.context?.count ?? 0;
          if (!restricted) frame.arms.set(row.endpoint, id);
        } catch { report.warning = 'ONLINE_ARM_INVALID'; }
      }
      // Unrelated feedback must not erase the snapshot for a new task.
      const weight = prior ? 0.25 * prior.coverage * (value?.uncertainty ?? 1) ** 2 : 0;
      const armStats = progress?.arms.get(id);
      const score = (value?.mean ?? 0.5) * (1 - weight) + weight * (prior?.score ?? 0) / 10;
      const bonus = value ? (value.ucb - value.mean) * (1 - weight) : 0;
      row.quality_level = Math.round(score * 100) / 10;
      row.basis = similar ? 'learned' : count ? 'transfer' : weight ? 'prior' : value ? 'cold' : 'neutral';
      row.online = { count, context_count:similar, effective_alpha:rounded(value?.alpha ?? 0),
        mean:rounded(value?.mean ?? 0.5), bonus:rounded(10 * bonus), ucb_score:rounded(10 * (score + bonus)),
        selections:armStats?.selectionCount ?? 0,
        recent_trial:armStats?.lastTrialContextCount != null
          && progress.contextCount - armStats.lastTrialContextCount < this.trialInterval - 1,
        rejected:recentRejection(armStats, progress?.contextCount),
        uncertainty:value ? rounded(value.uncertainty) : null, prior_weight:rounded(weight) };
      row[ONLINE_SCORE] = true;
    }
    if (alpha > 0 && this.trialInterval && !report.warning && frame.arms.size > 1) {
      frame.countSelection = true;
      report.trial_trigger = scheduledTrial(progress, report.effective_count,
        this.trialInterval, this.config.global_trial_interval ?? 5);
      report.trial_due = !!report.trial_trigger || eligible.some(r => r.online.rejected);
    }
    report.compute_ms = rounded(performance.now() - scoringStart);
    report.embedding_ms = rounded(scoringStart - start);
    result.latency_ms += Math.round(performance.now() - start);
    return result;
  }

  embedding(result) { return this.frames.get(result)?.vector; }

  // Preview, failed switches, reranking and retries must not advance exploration.
  selected(result, model, routing) {
    const frame = this.frames.get(result);
    if (!frame?.countSelection || !model || !this.trialInterval) return false;
    frame.countSelection = false;
    // Unknown-price pairs cannot participate in paid exploration.
    if (routing && routing.known_prices < 2) return false;
    const armId = frame.arms.get(endpointId(model));
    if (!armId) return false;
    try {
      return this.store.recordSelection({ generation:frame.generation, contextId:frame.contextId,
        armId, trial:routing?.reason === 'BOUNDED_CONTEXT_TRIAL' });
    } catch {
      // This model has already been selected. Storage errors must not abort
      // the turn, issue another request, or fall back to cloud research.
      result.online.warning = 'ONLINE_STORE_UNAVAILABLE';
      return false;
    }
  }

  ticket(result, model, id = randomUUID()) {
    const frame = this.frames.get(result);
    const endpoint = model && endpointId(model);
    const armId = frame?.arms.get(endpoint);
    if (!armId || !frame.x || !this.current(result)) return null;
    return { id, armId, endpoint, generation:frame.generation, x:frame.x, contextId:frame.contextId,
      label:model.provider + '/' + model.id };
  }

  // Fixed-model chat never calls the classifier or triggers a leaderboard lookup.
  // Encode only on explicit feedback, using the same arm as an ordinary route.
  fixedTicket(model, identity) {
    const { mode, generation, unavailable } = this.status();
    if (mode === 'off' || unavailable || identity.endpoint !== endpointId(model)) return null;
    return { id:randomUUID(), armId:arm(identity, 'ordinary'), endpoint:identity.endpoint,
      generation, label:model.provider + '/' + model.id };
  }

  async completeFixed(ticket, { text, profile, embedding }, signal) {
    const vector = await this.vector(text, { signal, embedding });
    if (!vector || signal.aborted) return null;
    const task = profile ?? { kind:'unknown', difficulty:'unknown', requirements:[] };
    // Fixed chat has no Gemma primary dimension. Keep the feedback on the
    // shared arm without inventing a task-specific observation.
    return { ...ticket, x:features(task,vector) };
  }

  reward(ticket, reward, source = 'human') {
    if (!ticket || !Object.hasOwn(evidence,source)) return false;
    const { id, armId, generation, x, contextId } = ticket;
    const weight = evidence[source];
    return this.store.record({ id, armId, reward, generation, contextId, source },
      prev => update(prev ?? neutral,x,reward,weight),
      prev => updateContext(prev,reward,weight));
  }
}

// Only narrowly verifiable formatting contracts give an automatic signal.
// A valid container is weak evidence of compliance, not proof of correctness.
export function jsonContract(text, profile) {
  return profile?.requirements.includes('structured_output')
    && /(?:^|[，。,.！!\n])\s*(?:请|please\s+)?(?:仅(?:返回|输出)|只(?:返回|输出)|(?:return|output)\s+only)\s*(?:合法的?|有效的?|valid\s+)?json(?:[\s，。,.！!]|$)/iu.test(text);
}

export function jsonReward(content) {
  try { JSON.parse(content); return 0.65; } catch { return 0.15; }
}
