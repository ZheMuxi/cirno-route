// This version fixes both the feature layout and the serialized state layout.
export const FEATURE_VERSION = 'linucb-e5-task-profile-v1';
export const DIM = 40;

// Fixed ordering from task-profile-v1. Changing this list requires a new feature version.
const kinds = ['code_implement', 'code_debug', 'code_explain', 'code_design', 'code_test',
  'write_create', 'write_edit', 'summarize', 'translate', 'extract', 'math_calculate',
  'math_prove', 'qa', 'plan', 'research', 'mixed', 'unknown'];
const difficulties = ['routine', 'complex', 'unknown'];
const requirements = ['tools', 'web', 'vision', 'long_context', 'structured_output'];
const dimensions = ['frontend', 'coding', 'math', 'reasoning', 'knowledge', 'text', 'chinese'];
const specialties = ['general', 'optimization', 'algorithm_contest', 'spatial', 'geometry',
  'game_development', 'physics', 'rendering', 'data_analysis', 'science'];
const optionalFields = [
  ['primary', dimensions, 0.3],
  ['secondary', ['none', ...dimensions], 0.18],
  ['specialty', specialties, 0.22],
];
const EMBEDDING_DIM = 384;
const PROJECTION_DIM = 12;
const DIFFICULTY_START = 1 + kinds.length;
const REQUIREMENTS_START = DIFFICULTY_START + 2;
const OPTIONAL_START = REQUIREMENTS_START + requirements.length;
const PROJECTION_START = OPTIONAL_START + 3;

// Fixed dense Rademacher projection. Each coordinate contributes to every projected
// coordinate, so small changes to similar E5 vectors produce small feature changes.
function nextRandom(seed) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed >>> 0;
}

const projection = (() => {
  let seed = 0x916774ab;
  return Array.from({ length: PROJECTION_DIM }, () => Int8Array.from({ length: EMBEDDING_DIM }, () => {
    seed = nextRandom(seed);
    return seed & 1 ? 1 : -1;
  }));
})();

function addCategory(x, field, value, weight) {
  // Auxiliary labels share three dimensions via a deterministic signed projection.
  let seed = 2166136261;
  for (const character of `${field}:${value}`) seed = Math.imul(seed ^ character.charCodeAt(0), 16777619);
  for (let i = 0; i < 3; i++) {
    seed = nextRandom(seed);
    x[OPTIONAL_START + i] += weight * (2 * seed / 0xffffffff - 1) / Math.sqrt(3);
  }
}

export function features(profile, embedding) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)
    || !kinds.includes(profile.kind) || !difficulties.includes(profile.difficulty)
    || !Array.isArray(profile.requirements)
    || profile.requirements.length > requirements.length
    || new Set(profile.requirements).size !== profile.requirements.length
    || [...profile.requirements].some(value => !requirements.includes(value))) {
    throw Error('LINUCB_PROFILE_INVALID');
  }
  if (!(Array.isArray(embedding) || embedding instanceof Float32Array || embedding instanceof Float64Array)
    || embedding.length !== EMBEDDING_DIM) throw Error('LINUCB_EMBEDDING_INVALID');

  // Scaling before squaring avoids overflow and underflow for finite nonzero inputs.
  let scale = 0;
  for (const value of embedding) {
    if (!Number.isFinite(value)) throw Error('LINUCB_EMBEDDING_INVALID');
    scale = Math.max(scale, Math.abs(value));
  }
  if (scale === 0) throw Error('LINUCB_EMBEDDING_INVALID');
  const normalized = Float64Array.from(embedding, value => value / scale);
  const norm = Math.sqrt(dot(normalized, normalized));

  const x = new Float64Array(DIM);
  x[0] = 0.65;
  x[1 + kinds.indexOf(profile.kind)] = 0.8;
  const difficulty = difficulties.indexOf(profile.difficulty);
  if (difficulty < 2) x[DIFFICULTY_START + difficulty] = 0.4;
  for (const requirement of profile.requirements) x[REQUIREMENTS_START + requirements.indexOf(requirement)] = 0.4;
  for (const [field, values, weight] of optionalFields) {
    const value = profile[field];
    if (value === undefined) continue;
    if (!values.includes(value)) throw Error('LINUCB_PROFILE_INVALID');
    if (value !== 'none' && value !== 'general') addCategory(x, field, value, weight);
  }
  // Scale by the expected norm of the projected unit embedding. Do not amplify
  // near-zero projections by normalizing them independently from the profile.
  for (let i = 0; i < PROJECTION_DIM; i++) {
    x[PROJECTION_START + i] = 1.2 * dot(normalized, projection[i]) / (norm * Math.sqrt(PROJECTION_DIM));
  }
  const length = Math.sqrt(dot(x, x));
  for (let i = 0; i < DIM; i++) x[i] /= length;
  return x;
}

// Each arm stores the lower triangular inverse of A and the centered reward vector b.
// Ridge regularization A = I provides a stable prior; b = 0 gives a cold mean of 0.5.
const MATRIX_SIZE = DIM * (DIM + 1) / 2;
const STATE_SIZE = MATRIX_SIZE + DIM;
const rowStart = i => i * (i + 1) / 2;

export function initialState() {
  const state = new Float64Array(STATE_SIZE);
  for (let i = 0; i < DIM; i++) state[rowStart(i) + i] = 1;
  return state;
}

function validateState(state) {
  if (!(state instanceof Float64Array) || state.length !== STATE_SIZE) throw Error('LINUCB_STATE_INVALID');
  for (const value of state) if (!Number.isFinite(value)) throw Error('LINUCB_STATE_INVALID');
  for (let i = 0; i < DIM; i++) {
    const diagonal = state[rowStart(i) + i];
    if (diagonal <= 0 || diagonal > 1) throw Error('LINUCB_STATE_INVALID');
  }
}

function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function covariance(state, x) {
  validateState(state);
  if (!(x instanceof Float64Array) || x.length !== DIM) throw Error('LINUCB_FEATURE_INVALID');
  for (const value of x) if (!Number.isFinite(value)) throw Error('LINUCB_FEATURE_INVALID');
  const squaredNorm = dot(x, x);
  if (!(squaredNorm > 0) || !Number.isFinite(squaredNorm)) throw Error('LINUCB_FEATURE_INVALID');

  // Multiplication by the symmetric inverse, without expanding the stored triangle.
  const inverseX = new Float64Array(DIM);
  for (let i = 0; i < DIM; i++) {
    const offset = rowStart(i);
    for (let j = 0; j < i; j++) {
      const element = state[offset + j];
      inverseX[i] += element * x[j];
      inverseX[j] += element * x[i];
    }
    inverseX[i] += state[offset + i] * x[i];
  }
  const variance = dot(x, inverseX);
  if (!(variance > 0) || !Number.isFinite(variance)) throw Error('LINUCB_STATE_INVALID');
  return { inverseX, variance };
}

const clamp = value => Math.min(1, Math.max(0, value));

export function predict(state, x, alpha = 0.15) {
  if (!Number.isFinite(alpha) || alpha < 0) throw Error('LINUCB_ALPHA_INVALID');
  const { inverseX, variance } = covariance(state, x);
  const rawMean = 0.5 + dot(inverseX, state.subarray(MATRIX_SIZE));
  if (!Number.isFinite(rawMean)) throw Error('LINUCB_STATE_INVALID');
  const uncertainty = Math.sqrt(variance);
  return { mean: clamp(rawMean), uncertainty, ucb: clamp(rawMean + alpha * uncertainty) };
}

export function update(state, x, reward, weight = 1) {
  if (!Number.isFinite(reward) || reward < 0 || reward > 1) throw Error('LINUCB_REWARD_INVALID');
  if (!Number.isFinite(weight) || weight <= 0 || weight > 1) throw Error('LINUCB_WEIGHT_INVALID');
  const { inverseX, variance } = covariance(state, x);
  // Weighted ridge regression. Apply the same evidence weight to A and b:
  // (A + wxxᵀ)⁻¹ = A⁻¹ − w(A⁻¹x)(A⁻¹x)ᵀ / (1 + wxᵀA⁻¹x).
  // Retain the original state until a caller commits the new state successfully.
  const next = state.slice();
  const denominator = 1 + weight * variance;
  for (let i = 0; i < DIM; i++) {
    const offset = rowStart(i);
    const gain = weight * inverseX[i] / denominator;
    for (let j = 0; j <= i; j++) next[offset + j] -= gain * inverseX[j];
    next[MATRIX_SIZE + i] += weight * (reward - 0.5) * x[i];
  }
  validateState(next);
  return next;
}

// The 40-D state is shared across tasks and remains readable by v1. A small
// scalar ridge estimate per context responds faster to a change in preference.
export function updateContext(previous, reward, weight) {
  return {
    mass:0.9 * (previous?.mass ?? 0) + weight,
    centered:0.9 * (previous?.centered ?? 0) + weight * (reward - 0.5),
  };
}

export function contextualPrediction(state, x, context, alpha) {
  const shared = predict(state,x,0);
  const { mass = 0, centered = 0, count = 0 } = context ?? {};
  const recent = 0.5 + centered / (1 + mass);
  // Let semantically related tasks transfer a small prior. Share more when
  // the evidence is fresh, less when it is stale or consists of weak labels.
  const share = count ? Math.max(0.2, Math.min(0.5, mass / count)) : 0.2;
  const mean = share * shared.mean + (1 - share) * recent;
  // Repeated feedback on another task cannot make this task look certain.
  const uncertainty = Math.max(Math.min(1,shared.uncertainty), 1 / Math.sqrt(1 + mass));
  const effectiveAlpha = alpha / Math.sqrt(Math.max(1,mass));
  return { mean, uncertainty, alpha:effectiveAlpha, ucb:clamp(mean + effectiveAlpha * uncertainty) };
}
