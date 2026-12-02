import { createHash } from 'node:crypto';
import { resolvePrice, suitable } from './pricing.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
export const preferenceId = model => JSON.stringify([model.provider, model.id]);

export function preferenceCandidates(cfg, ctx, models) {
  const scoped = ctx.scopedModels ?? [];
  return models.filter(m => (!m.type || m.type === 'chat') && m.api !== 'pi-virtual'
    && (!scoped.length || scoped.some(({ model }) => model.provider === m.provider && model.id === m.id
      && model.baseUrl === m.baseUrl && model.api === m.api))
    && (cfg.candidate_source === 'pi' || cfg.candidates?.some(c => (c.provider ?? 'cirno-gateway') === m.provider && c.model === m.id)));
}

export function buildPreferenceScope({ role, priceMode, models, prices, tools, thinking, restricted }) {
  const now = new Date();
  const roster = models.map(m => {
    const price = resolvePrice(prices, m.provider, m.id, now);
    return [preferenceId(m), m.api, m.baseUrl, m.input, m.contextWindow, m.reasoning, m.thinkingLevelMap,
      price.status, price.input_per_million, price.output_per_million];
  }).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return { role, priceMode, candidateIds: roster.map(row => row[0]),
    namespace: digest(JSON.stringify([role, priceMode, roster, [...tools].sort(), thinking, restricted])) };
}

// A preference is a choice label. Only a separate, successful eligibility check
// can authorize it. Cache by the entire original input, never a nearest neighbour.
export class PreferenceApprovals {
  constructor() { this.entries = new Map(); }
  clear() { this.entries.clear(); }
  key(text, scope) { return scope.namespace + '/' + digest(text); }
  qualified(result) {
    if (result?.score_scale !== 10 || result.source !== 'gemma' || result.status !== 'ok' ||
        result.input_status !== 'ready' || result.task_profile?.reusable !== true) return [];
    return result.candidates.filter(row => suitable(result, row) && row.hard_ok === true)
      .map(row => JSON.stringify([row.provider, row.model]));
  }
  remember(text, scope, result) {
    const key = this.key(text, scope);
    this.entries.delete(key);
    const eligible = this.qualified(result);
    if (!eligible.length) return;
    if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value);
    this.entries.set(key, { models: new Set(eligible), expires: Date.now() + 15 * 60_000 });
  }
  get(text, scope) {
    const key = this.key(text, scope);
    const entry = this.entries.get(key);
    if (!entry || entry.expires <= Date.now()) { this.entries.delete(key); return null; }
    return entry.models;
  }
}
