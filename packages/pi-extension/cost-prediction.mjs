import taxonomy from '../../src/cirno_route/resources/task-profile-v1.json' with { type:'json' };

export const COST_HISTORY_LIMIT = 256;
const MIN_SAMPLES = 5;
const buckets = ['input','output','cacheRead','cacheWrite'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const amount = value => Number.isFinite(value) && value >= 0;
const rate = value => amount(value) && value <= 100000;

export function costTaskKey(profile) {
  if (!profile || !['routine','complex'].includes(profile.difficulty)
    || typeof profile.kind !== 'string' || !Object.hasOwn(taxonomy.kinds,profile.kind) || ['mixed','unknown'].includes(profile.kind)
    || !Array.isArray(profile.requirements)
    || new Set(profile.requirements).size !== profile.requirements.length
    || profile.requirements.some(value => !taxonomy.requirements.includes(value))) return null;
  return JSON.stringify([profile.kind,profile.difficulty,[...profile.requirements].sort()]);
}

export function completeTokenUsage(usage) {
  const values = buckets.map(key => usage[key]);
  if (!values.every(value => Number.isSafeInteger(value) && value >= 0)) return false;
  const total = values.reduce((sum,value) => sum + value,0);
  return Number.isSafeInteger(total) && total > 0 && total === usage.tokens;
}

// Each settled task contributes once, even if it made multiple model calls.
// The same successful, bound endpoint must have answered every call. Old rows
// lack that proof and cannot be joined to a current endpoint by name alone.
export function predictTokens(rows, profile, candidates) {
  const context = costTaskKey(profile);
  const result = new Map();
  if (!context) return result;
  const arms = new Map();
  for (const row of candidates) {
    if (typeof row?.candidate_id !== 'string' || typeof row.provider !== 'string'
      || typeof row.model !== 'string' || !digest(row.endpoint)) continue;
    const model = `${row.provider}/${row.model}`;
    if (!arms.has(row.endpoint)) arms.set(row.endpoint,{ model, ids:[], samples:0, tokens:[0,0,0,0] });
    const arm = arms.get(row.endpoint);
    if (arm.model === model) arm.ids.push(row.candidate_id);
  }
  for (const row of rows) {
    if (row?.role !== 'ordinary' || row.outcome !== 'completed' || row.model !== row.selected
      || !digest(row.usageEndpoint) || costTaskKey(row) !== context || !completeTokenUsage(row)) continue;
    const arm = arms.get(row.usageEndpoint);
    if (arm?.model !== row.model) continue;
    arm.samples++;
    buckets.forEach((key,i) => { arm.tokens[i] += row[key]; });
  }
  for (const { ids, samples, tokens } of arms.values()) {
    if (samples < MIN_SAMPLES) continue;
    // At the fifth sample historical usage contributes 1/9; at twelve, 1/2.
    // Uncached 1k input + 1k output supplies the remaining weight.
    const weight = (samples - MIN_SAMPLES + 1) / (samples + MIN_SAMPLES - 1);
    const predicted = tokens.map((total,i) => weight * total / samples + (i < 2 ? 1000 * (1 - weight) : 0));
    for (const id of ids) result.set(id,{ ...Object.fromEntries(buckets.map((key,i) => [key,predicted[i]])), samples, weight });
  }
  return result;
}

// Historical token consumption is priced at today's rates, including cached
// input. Pi's output already includes reasoning tokens. The price book has no
// cache-write quote, so a prediction using that bucket is not fully priceable.
export function estimateCost(price, prediction) {
  if (price?.status !== 'known' || !prediction || !buckets.every(key => amount(prediction[key]))
    || !rate(price.input_per_million) || !rate(price.output_per_million)) return null;
  if (price.source === 'local' && price.input_per_million === 0 && price.output_per_million === 0
    && price.cache_read_per_million === 0) return 0;
  if (prediction.cacheWrite > 0 || (prediction.cacheRead > 0 && !rate(price.cache_read_per_million))) return null;
  const cost = (prediction.input * price.input_per_million + prediction.output * price.output_per_million
    + prediction.cacheRead * (prediction.cacheRead > 0 ? price.cache_read_per_million : 0)) / 1e6;
  return amount(cost) ? cost : null;
}
