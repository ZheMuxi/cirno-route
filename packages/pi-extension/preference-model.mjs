import { createHash } from 'node:crypto';

const VERSION = 1;
const FEATURE_COUNT = 8192;
const MAX_FEATURES = 640;
const MAX_TEXT_BYTES = 10000;
const MAX_EVENTS = 256;
const MAX_SCOPE_EVENTS = 64;
const MIN_SUPPORTS = 5;
const MIN_SIMILARITY = 0.72;
const MIN_LOCAL_SIMILARITY = 0.55;
const MIN_MARGIN = 0.15;
const WEIGHT_SCALE = 4096;
const SOURCE_WEIGHTS = new Map([['automatic', 1], ['manual', 3]]);
const DIGEST = /^[a-f0-9]{64}$/;
const EVENT_FIELDS = ['scope', 'model', 'exact', 'example', 'receipt', 'scripts', 'length', 'features', 'weight'];
const LETTER_SCRIPTS = [
  /\p{Script=Latin}/u, /\p{Script=Han}/u, /\p{Script=Hiragana}|\p{Script=Katakana}/u,
  /\p{Script=Hangul}/u, /\p{Script=Cyrillic}/u, /\p{Script=Arabic}/u, /\p{Script=Devanagari}/u,
];

export const PREFERENCE_STATE_MAX_BYTES = 2 * 1024 * 1024;

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bounded = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit
  && Buffer.byteLength(value) <= limit;
const validText = text => bounded(text, MAX_TEXT_BYTES) && !!text.trim();
const validDigest = value => typeof value === 'string' && DIGEST.test(value);

function scopeIdentity(scope) {
  if (!scope || !bounded(scope.role, 512) || !bounded(scope.priceMode, 128)
    || !bounded(scope.priceContext ?? '-', 512) || !bounded(scope.namespace ?? '-', 512)
    || !Array.isArray(scope.candidateIds) || !scope.candidateIds.length || scope.candidateIds.length > 128
    || [...scope.candidateIds].some(id => !bounded(id, 2048))) return null;
  const ids = [...new Set(scope.candidateIds)].sort();
  return digest([scope.namespace ?? '', scope.role, scope.priceMode, scope.priceContext ?? '', ids]);
}

function featureHashing(text) {
  const normalized = text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
  const codePoints = [];
  let scripts = 0;
  for (const character of normalized) {
    codePoints.push(character.codePointAt(0));
    if (/\p{Letter}/u.test(character)) {
      const script = LETTER_SCRIPTS.findIndex(pattern => pattern.test(character));
      scripts |= 1 << (script < 0 ? LETTER_SCRIPTS.length : script);
    }
  }
  const query = { example: digest(normalized), scripts, length: codePoints.length, features: [] };
  // Use binary features so repeated fragments cannot inflate their contribution.
  const occupied = new Uint8Array(FEATURE_COUNT);
  const features = [];
  for (let start = 0; start < codePoints.length; start++) {
    let hash = 2166136261;
    for (let offset = 0; offset < 4 && start + offset < codePoints.length; offset++) {
      hash = Math.imul(hash ^ codePoints[start + offset], 16777619);
      if (offset === 0) continue;
      const index = (hash ^ (hash >>> 16)) & (FEATURE_COUNT - 1);
      if (occupied[index]) continue;
      occupied[index] = 1;
      features.push(index);
      // Dense feature sets collide too often. Exact lookup remains available.
      if (features.length > MAX_FEATURES) return query;
    }
  }
  query.features = features.sort((a, b) => a - b);
  return query;
}

// Only a completed observation from a caller allowed to train reaches this boundary.
export function createPreferenceEvent(input) {
  const { text, scope, modelId, source, receipt } = input ?? {};
  const weight = SOURCE_WEIGHTS.get(source);
  const identity = scopeIdentity(scope);
  if (!weight || !identity || !validText(text) || !scope.candidateIds.includes(modelId)
    || (receipt !== undefined && !bounded(receipt, 512))) return null;
  const exact = digest(text);
  return { scope: identity, model: digest(modelId), exact,
    receipt: receipt === undefined ? digest(['text', exact]) : digest(['receipt', receipt]),
    ...featureHashing(text), weight };
}

function validEvent(row) {
  return row && typeof row === 'object' && Object.keys(row).length === EVENT_FIELDS.length
    && EVENT_FIELDS.every(field => Object.hasOwn(row, field))
    && [row.scope, row.model, row.exact, row.example, row.receipt].every(validDigest)
    && Number.isInteger(row.scripts) && row.scripts >= 0 && row.scripts < 256
    && Number.isInteger(row.length) && row.length > 0 && row.length <= MAX_TEXT_BYTES * 6
    && [1, 3].includes(row.weight) && Array.isArray(row.features) && row.features.length <= MAX_FEATURES
    && [...row.features].every((bin, index) => Number.isInteger(bin) && bin >= 0 && bin < FEATURE_COUNT
      && (index === 0 || bin > row.features[index - 1]));
}

const copyEvent = row => ({ ...row, features: [...row.features] });
const relativeMargin = (best, next) => (best - next) / best;
const lengthRatio = (a, b) => Math.min(a, b) / Math.max(a, b);
const scopeRows = () => ({ receipts: new Map(), exact: new Map(), scripts: new Map() });
const scriptRows = () => ({ classes: new Map(), samples: new Map() });

function changeWeights(rank, row, amount) {
  // Quantize each contribution before adding it to the FP32 vector. This keeps
  // bounded additions and evictions exact and makes a state reload deterministic.
  const delta = Math.round(WEIGHT_SCALE / Math.sqrt(row.features.length)) * amount;
  for (const bin of row.features) rank.weights[bin] += delta;
  rank.mass += amount;
}

function changeSample(group, row, direction) {
  const key = row.model + row.example;
  let sample = group.samples.get(key);
  if (!sample) {
    sample = { row, automatic: 0, manual: 0, strength: 0 };
    group.samples.set(key, sample);
  }
  if (row.weight === 3) sample.manual += direction;
  else sample.automatic += direction;
  const strength = sample.manual ? 3 : Number(sample.automatic > 0);
  const change = strength - sample.strength;
  sample.strength = strength;
  if (!strength) group.samples.delete(key);
  if (!change) return;
  let rank = group.classes.get(row.model);
  if (!rank) {
    rank = { weights: new Float32Array(FEATURE_COUNT), mass: 0 };
    group.classes.set(row.model, rank);
  }
  changeWeights(rank, sample.row, change);
  if (!rank.mass) group.classes.delete(row.model);
}

function exactMatch(rows, eligible) {
  const tally = new Map();
  for (const row of rows) {
    if (!eligible.has(row.model)) continue;
    const result = tally.get(row.model) ?? { model: row.model, supports: 0, score: 0 };
    result.supports++;
    result.score += row.weight;
    tally.set(row.model, result);
  }
  const [best, next] = [...tally.values()].sort((a, b) => b.score - a.score);
  if (!best || best.supports < MIN_SUPPORTS) return null;
  const margin = relativeMargin(best.score, next?.score ?? 0);
  return margin >= MIN_MARGIN
    ? { modelId: eligible.get(best.model), kind: 'exact', supports: best.supports, similarity: 1, margin }
    : null;
}

function linearMatch(group, query, eligible) {
  if (!group || group.samples.size < MIN_SUPPORTS || query.features.length < 8) return null;
  const ranked = [];
  for (const [model, rank] of group.classes) {
    if (!eligible.has(model)) continue;
    let sum = 0;
    for (const bin of query.features) sum += rank.weights[bin];
    const score = sum / Math.sqrt(rank.mass);
    ranked.push({ model, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  const [best, next] = ranked;
  if (!best?.score) return null;
  const margin = relativeMargin(best.score, next?.score ?? 0);
  if (margin < MIN_MARGIN) return null;

  const bins = new Uint8Array(FEATURE_COUNT);
  for (const bin of query.features) bins[bin] = 1;
  let similarity = 0;
  let competing = 0;
  const nearby = [];
  for (const { row, strength } of group.samples.values()) {
    if (!eligible.has(row.model) || lengthRatio(row.length, query.length) < 0.65) continue;
    let overlap = 0;
    for (const bin of row.features) overlap += bins[bin];
    const closeness = overlap / Math.sqrt(row.features.length * query.features.length);
    if (row.model === best.model) similarity = Math.max(similarity, closeness);
    else competing = Math.max(competing, closeness);
    if (closeness >= MIN_LOCAL_SIMILARITY) nearby.push({ row, strength, closeness });
  }
  if (similarity < MIN_SIMILARITY || competing > similarity + 0.08) return null;

  const localMinimum = Math.max(MIN_LOCAL_SIMILARITY, similarity - 0.24);
  const supports = new Set();
  let selectedVote = 0;
  let allVotes = 0;
  let covered = 0;
  for (const { row, strength, closeness } of nearby) {
    if (closeness < localMinimum) continue;
    allVotes += strength * closeness;
    if (row.model !== best.model) continue;
    selectedVote += strength * closeness;
    supports.add(row.example);
    for (const bin of row.features) {
      if (bins[bin] !== 1) continue;
      bins[bin] = 2;
      covered++;
    }
  }
  if (supports.size < MIN_SUPPORTS || selectedVote / allVotes < 0.60 || covered / query.features.length < 0.77) return null;
  return { modelId: eligible.get(best.model), kind: 'learned', supports: supports.size, similarity, margin };
}

export class PreferenceModel {
  #events = new Map();
  #scopes = new Map();

  constructor(state) {
    if (state === undefined) return;
    if (!state || typeof state !== 'object' || Object.keys(state).length !== 2 || state.version !== VERSION
      || !Array.isArray(state.events) || state.events.length > MAX_EVENTS
      || ![...state.events].every(row => this.addEvent(row)) || this.#events.size !== state.events.length) {
      throw new TypeError('PREFERENCE_STATE_INVALID');
    }
  }

  observe(input) {
    return this.addEvent(createPreferenceEvent(input));
  }

  addEvent(event) {
    if (!validEvent(event)) return false;
    const { scope, receipt, exact, scripts } = event;
    const key = scope + receipt;
    if (this.#events.has(key)) return false;
    const row = copyEvent(event);
    const group = this.#scopes.get(scope) ?? scopeRows();
    this.#scopes.set(scope, group);
    this.#events.set(key, row);
    group.receipts.set(key, row);
    if (!group.exact.has(exact)) group.exact.set(exact, new Set());
    group.exact.get(exact).add(row);
    if (scripts && row.features.length >= 8) {
      if (!group.scripts.has(scripts)) group.scripts.set(scripts, scriptRows());
      changeSample(group.scripts.get(scripts), row, 1);
    }
    if (group.receipts.size > MAX_SCOPE_EVENTS) this.#evict(group.receipts.keys().next().value);
    if (this.#events.size > MAX_EVENTS) this.#evict(this.#events.keys().next().value);
    return true;
  }

  #evict(key) {
    const row = this.#events.get(key);
    const group = this.#scopes.get(row.scope);
    this.#events.delete(key);
    group.receipts.delete(key);
    const exact = group.exact.get(row.exact);
    exact.delete(row);
    if (!exact.size) group.exact.delete(row.exact);
    if (row.scripts && row.features.length >= 8) {
      const script = group.scripts.get(row.scripts);
      changeSample(script, row, -1);
      if (!script.samples.size) group.scripts.delete(row.scripts);
    }
    if (!group.receipts.size) this.#scopes.delete(row.scope);
  }

  predict(input) {
    const { text, scope } = input ?? {};
    const group = this.#scopes.get(scopeIdentity(scope));
    if (!group || !validText(text) || group.receipts.size < MIN_SUPPORTS) return null;
    const eligible = new Map(scope.candidateIds.map(id => [digest(id), id]));
    const exactRows = group.exact.get(digest(text));
    if (exactRows?.size >= MIN_SUPPORTS) return exactMatch(exactRows, eligible);
    const query = featureHashing(text);
    const match = linearMatch(group.scripts.get(query.scripts), query, eligible);
    // A conflicting result for this exact text vetoes a learned guess unless all
    // observed exact choices match the learned winner.
    if (match && exactRows) {
      const chosen = digest(match.modelId);
      if ([...exactRows].some(row => row.model !== chosen)) return null;
    }
    return match;
  }

  exportState() {
    return { version: VERSION, events: [...this.#events.values()].map(copyEvent) };
  }
}
