import { createHash } from 'node:crypto';
import { ClassifierError, requestJson, summarize, validateResult } from './core.mjs';
import { readFileSync } from 'node:fs';
import { normalizePricingContext, selectPricingContext } from './pricing-context.mjs';
import { PrivacyError } from './privacy-policy.mjs';
import { validProfile } from './habits.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = code => { throw new ClassifierError(code); };
const clean = value => typeof value === 'string' && value.length > 0 &&
  value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value);
const shortText = value => typeof value === 'string' && value.length > 0 && value.length <= 2000;
const idPattern = /^[a-zA-Z0-9_.:-]{1,100}$/;
const incompleteInput = state => state === 'missing' || state === 'unclear';
const checkCancelled = signal => { if (signal?.aborted) fail('CLASSIFIER_CANCELLED'); };
const taskWideFailures = new Set([
  'MODEL_UNAVAILABLE', 'MODEL_LOCK_MISSING_OR_INVALID', 'MODEL_VERSION_MISMATCH', 'MODEL_CHANGED_DURING_LOCK',
  'RUNTIME_CONFIGURATION_MISMATCH', 'CHAT_TEMPLATE_UNVERIFIED', 'STRUCTURED_OUTPUT_UNVERIFIED', 'RULES_ONLY',
]);

// An explicit projection keeps provider credentials, URLs and arbitrary registry fields private.
export function modelCatalog(models, researchNames = {}) {
  if (!Array.isArray(models) || models.length > 128) fail('CATALOG_TOO_LARGE');
  const rows = new Map();
  for (const m of models) {
    if (!clean(m?.provider) || !clean(m?.id)) continue;
    const name = researchNames[`${m.provider}/${m.id}`] ?? m.name ?? m.id;
    const identity = [m.provider, m.id];
    const key = JSON.stringify(identity);
    // A duplicate identity is ambiguous even if one entry has otherwise valid metadata.
    rows.set(key, !rows.has(key) && clean(name) ? {
      candidate_id: `m-${hash(identity).slice(0, 16)}`, provider: m.provider, model: m.id, name,
    } : null);
  }
  return [...rows.values()].filter(Boolean).sort((a, b) => a.candidate_id.localeCompare(b.candidate_id));
}

export async function eligibleCatalog(cfg, models, signal) {
  checkCancelled(signal);
  const catalog = modelCatalog(models, cfg.research_names);
  // Registry availability means credentials exist. Recheck the local gateway's actual list.
  if (!catalog.some(m => m.provider === 'cirno-gateway')) return catalog;
  let key;
  try { key = readFileSync(cfg.gateway_token_file, 'utf8').trim(); }
  catch { fail('TOKEN_UNAVAILABLE'); }
  const response = await requestJson(`${cfg.gateway_url}/models`, key, { signal, timeoutMs: 10000 });
  if (!Array.isArray(response?.data)) fail('INVALID_CATALOG');
  const available = new Set(response.data.map(m => m?.id).filter(clean));
  return catalog.filter(m => m.provider !== 'cirno-gateway' || available.has(m.model));
}

const researchEnvelope = result => result?.schema_version === '1' && Array.isArray(result.models)
  && typeof result.researcher === 'string';

function validResearchRow(row, expected) {
  const c = row?.candidate;
  return !!expected && c?.model === expected.model && row.provider === expected.provider && row.name === expected.name
    && ['documented', 'unverified', 'missing'].includes(row.status)
    && shortText(c.revision) && Array.isArray(c.capabilities) && c.capabilities.length <= 20
    && c.capabilities.every(shortText) && Array.isArray(c.evidence) && c.evidence.length <= 1
    && (c.evidence.length > 0) === (row.status === 'documented')
    && c.evidence.every(e => typeof e?.evidence_id === 'string' && idPattern.test(e.evidence_id)
      && e.source === 'configured' && shortText(e.summary) && e.sample_count == null);
}

export function validateResearch(result, catalog) {
  if (!researchEnvelope(result) || result.models.length !== catalog.length) fail('INVALID_RESEARCH_RESULT');
  const ids = new Set();
  const evidenceIds = new Set();
  for (const row of result.models) {
    const c = row?.candidate;
    const expected = catalog.find(m => m.candidate_id === c?.candidate_id);
    if (!validResearchRow(row, expected) || ids.has(c.candidate_id)) fail('INVALID_RESEARCH_RESULT');
    ids.add(c.candidate_id);
    for (const e of c.evidence) {
      if (evidenceIds.has(e.evidence_id)) fail('INVALID_RESEARCH_RESULT');
      evidenceIds.add(e.evidence_id);
    }
  }
  return result;
}

export function resilientResearch(result, catalog) {
  if (!researchEnvelope(result)) fail('INVALID_RESEARCH_RESULT');
  const byId = new Map();
  for (const row of result.models) {
    const id = row?.candidate?.candidate_id;
    if (typeof id === 'string') byId.set(id, byId.has(id) ? null : row);
  }
  const evidenceCounts = new Map();
  const valid = catalog.map(expected => {
    const row = byId.get(expected.candidate_id);
    if (!validResearchRow(row, expected)) return null;
    for (const { evidence_id } of row.candidate.evidence) {
      evidenceCounts.set(evidence_id, (evidenceCounts.get(evidence_id) ?? 0) + 1);
    }
    return row;
  });
  return { ...result, models: catalog.map(({ candidate_id, provider, model, name }, index) => {
    const row = valid[index];
    if (!row || row.candidate.evidence.some(e => evidenceCounts.get(e.evidence_id) !== 1)) {
      return { provider, name, status: 'missing', error: 'INVALID_RESEARCH_RESULT',
        candidate: { candidate_id, model, revision: 'research-unknown', capabilities: [], evidence: [] } };
    }
    const { revision, capabilities, evidence } = row.candidate;
    return { ...row, candidate: { candidate_id, model, revision, capabilities: [...capabilities],
      evidence: evidence.map(({ evidence_id, source, summary, sample_count }) => ({
        evidence_id, source, summary, ...(sample_count === null ? { sample_count } : {}),
      })) } };
  }) };
}

export function researchSummary(result) {
  return { researcher: result.researcher, cache_dir: result.cache_dir,
    total: result.models.length,
    documented: result.models.filter(m => m.status === 'documented').length,
    unknown: result.models.filter(m => m.status !== 'documented').length,
    cache_hits: result.models.filter(m => m.cache_hit).length,
    cooldown_hits: result.models.filter(m => m.cooldown_hit).length,
    errors: result.models.filter(m => m.error).map(m => ({
      candidate_id: m.candidate.candidate_id, error: m.error,
    })),
  };
}

export function formatResearch(result) {
  const s = researchSummary(result);
  return `模型资料：${s.documented}/${s.total} 有依据，${s.unknown} 未确认，${s.cache_hits} 命中缓存`
    + (s.cooldown_hits ? `，${s.cooldown_hits} 项等待重试` : '')
    + `\n研究模型：${s.researcher}\n缓存目录：${s.cache_dir}`
    + (s.errors.length ? '\n更新失败：' + result.models.filter(m => m.error)
      .map(m => `${m.provider}/${m.candidate.model} (${m.error})`).join('；') : '')
    + '\n资料来自联网研究，不代表这些 API 已逐一调用验证。';
}

function taskBody(text, cards, pricingContext) {
  const body = { schema_version: '1', task: { text }, eligible_candidates: cards, relevant_preferences: [] };
  if (pricingContext !== undefined) body.pricing_context = selectPricingContext(pricingContext, cards);
  return body;
}

export function candidateBatches(text, candidates, batchSize = 3, maxBytes = 9500, pricingContext) {
  return planBatches(text, candidates, batchSize, maxBytes, pricingContext);
}

function planBatches(text, candidates, batchSize, maxBytes, pricingContext, oversized) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 8) fail('INVALID_BATCH_SIZE');
  if (!Number.isInteger(maxBytes) || maxBytes < 1000 || maxBytes > 58000) fail('INVALID_BATCH_BUDGET');
  const batches = [];
  let batch = [];
  // Leave room for default fields added by the Python contract; never truncate the task or a card.
  const fits = cards => Buffer.byteLength(JSON.stringify(taskBody(text, cards, pricingContext))) <= maxBytes;
  if (oversized && !fits([])) fail('CONTEXT_TOO_LARGE');
  for (const candidate of [...candidates].sort((a, b) => a.candidate_id.localeCompare(b.candidate_id))) {
    if (!fits([candidate])) {
      if (!oversized) fail('CONTEXT_TOO_LARGE');
      oversized.add(candidate.candidate_id);
      continue;
    }
    if (batch.length && (batch.length >= batchSize || !fits([...batch, candidate]))) {
      batches.push(batch); batch = [];
    }
    batch.push(candidate);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export async function classifyCatalog(cfg, text, {
  signal, images = false, getModels, research, localClassify, onProgress = () => {},
  includeTaskProfile = false, getPricingContext,
} = {}) {
  if (images) fail('TEXT_ONLY_CLASSIFIER');
  if (typeof text !== 'string' || !text.trim()) fail('EMPTY_TASK');
  if (Buffer.byteLength(text) > 10000) fail('CONTEXT_TOO_LARGE');
  const started = performance.now();
  checkCancelled(signal);
  const catalog = await eligibleCatalog(cfg, await getModels(), signal);
  if (!catalog.length) fail('NO_ELIGIBLE_MODEL');
  const response = await research({ models: catalog, action: 'ensure' });
  checkCancelled(signal);
  const researched = resilientResearch(response, catalog);
  // Research can update prices. Freeze one snapshot after it completes and reuse it on splits.
  const pricingContext = getPricingContext
    ? normalizePricingContext(await getPricingContext(catalog), catalog) : undefined;
  checkCancelled(signal);
  const cards = researched.models.map(row => row.candidate);
  const known = cards.filter(c => c.evidence.length);
  const oversized = new Set();
  const batches = planBatches(text, known, cfg.batch_size ?? 3, cfg.batch_max_bytes ?? 9500, pricingContext, oversized);
  const failed = new Map([...oversized].map(id => [id, 'CONTEXT_TOO_LARGE']));
  const results = [];
  let inputStatus = null;
  let taskProfile = null;
  let contextSplits = 0;
  for (let index = 0; index < batches.length;) {
    const batch = batches[index];
    checkCancelled(signal);
    onProgress(`Gemma 分类 ${index + 1}/${batches.length} 批…`);
    let result;
    try {
      const body = taskBody(text, batch, pricingContext);
      if (includeTaskProfile && !taskProfile) body.include_task_profile = true;
      result = await localClassify(body, signal);
    } catch (error) {
      checkCancelled(signal);
      if (error?.code !== 'CONTEXT_TOO_LARGE') throw error;
      result = { status: 'blocked', reason_codes: ['CONTEXT_TOO_LARGE'] };
    }
    checkCancelled(signal);
    const split = () => {
      const middle = Math.ceil(batch.length / 2);
      batches.splice(index, 1, batch.slice(0, middle), batch.slice(middle));
    };
    const reasons = Array.isArray(result?.reason_codes) ? result.reason_codes : [];
    const privacyFailure = reasons.find(code => typeof code === 'string' && /^PRIVACY_[A-Z_]{1,64}$/.test(code));
    if (privacyFailure) throw new PrivacyError(privacyFailure);
    if (reasons.includes('CLASSIFIER_CANCELLED')) fail('CLASSIFIER_CANCELLED');
    const taskFailure = result?.source === 'rules' && reasons.find(code => taskWideFailures.has(code));
    if (taskFailure) fail(taskFailure);
    const state = result?.metadata?.input_status;
    // The runtime counts actual Gemma tokens. Isolate a single overflowing card without truncating it.
    if (result?.status === 'blocked' && reasons.length === 1 && reasons[0] === 'CONTEXT_TOO_LARGE'
        && !incompleteInput(state)) {
      if (batch.length > 1) {
        split();
        contextSplits++;
      } else {
        failed.set(batch[0].candidate_id, 'CONTEXT_TOO_LARGE');
        index++;
      }
      continue;
    }
    const recognized = result?.schema_version === '1' && ['gemma', 'rules'].includes(result.source)
      && ['ok', 'abstain', 'blocked'].includes(result.status);
    let summary;
    try {
      const rows = result?.prediction?.candidates;
      if (Array.isArray(rows) && rows.some(row => !row || typeof row !== 'object')) fail('INVALID_RESULT');
      const validated = validateResult(result, batch);
      const attempts = validated.metadata?.attempts;
      summary = summarize({ ...validated, metadata: { ...validated.metadata,
        attempts: Array.isArray(attempts) ? attempts.filter(attempt => attempt && typeof attempt === 'object') : [],
      } });
    } catch (error) {
      if (!(error instanceof ClassifierError) || result?.status === 'blocked') throw error;
      if (recognized && incompleteInput(state)) {
        inputStatus = state;
        const profile = result.metadata?.task_profile;
        if (!taskProfile && result.source === 'gemma' && validProfile(profile)) taskProfile = profile;
        break;
      }
      // A malformed candidate can spoil the prediction contract for its whole batch.
      // Retry its neighbors separately while keeping task-wide service failures fatal.
      if (recognized && batch.length > 1) {
        split();
      } else {
        for (const c of batch) failed.set(c.candidate_id, error.code);
        index++;
      }
      continue;
    }
    results.push(summary);
    if (!taskProfile && summary.source === 'gemma' && validProfile(summary.task_profile)) {
      taskProfile = summary.task_profile;
    }
    inputStatus = summary.input_status ?? inputStatus;
    if (incompleteInput(inputStatus)) break;
    index++;
  }
  checkCancelled(signal);
  const incomplete = incompleteInput(inputStatus);
  const scored = new Map(results.flatMap(r => r.candidates).map(row => [row.candidate_id, row]));
  const predictions = cards.map(c => (!incomplete && scored.get(c.candidate_id)) || ({
    candidate_id: c.candidate_id, quality_level: null, preference_fit_level: null,
    uncertainty: 'high', evidence_ids: [], reason_codes: ['EVIDENCE_INSUFFICIENT'],
  }));
  const rows = predictions.map(row => {
    const item = catalog.find(m => m.candidate_id === row.candidate_id);
    return { ...row, model: item.model, provider: item.provider, display_name: item.name };
  });
  rows.sort((a, b) => (b.quality_level ?? -1) - (a.quality_level ?? -1)
    || a.candidate_id.localeCompare(b.candidate_id));
  const source = results.some(r => r.source === 'gemma') ? 'gemma' : 'rules';
  return {
    status: results.some(r => r.status === 'blocked') ? 'blocked'
      : !results.length && failed.size && [...failed.values()].every(code => code === 'CONTEXT_TOO_LARGE') ? 'blocked'
      : incomplete || scored.size !== cards.length || results.some(r => r.status !== 'ok') ? 'abstain' : 'ok',
    source, candidates: rows, input_status: inputStatus,
    reason_codes: [...new Set([
      ...results.flatMap(r => r.reason_codes),
      ...failed.values(),
      ...(known.length !== cards.length ? ['CAPABILITY_RESEARCH_INCOMPLETE'] : []),
      ...(incomplete ? ['EVIDENCE_INSUFFICIENT'] : []),
    ])],
    latency_ms: Math.round(performance.now() - started),
    task_sha256: createHash('sha256').update(text).digest('hex'),
    candidate_cards_sha256: hash(cards), pipeline_version: 'v2',
    prompt_sha256: results[0]?.prompt_sha256 ?? null,
    input_check_prompt_sha256: results[0]?.input_check_prompt_sha256 ?? null,
    task_profile_prompt_sha256: results[0]?.task_profile_prompt_sha256 ?? null,
    classifier_model: results[0]?.classifier_model ?? null,
    runtime_version: results[0]?.runtime_version ?? null,
    local_backend: results[0]?.local_backend ?? null,
    task_profile: taskProfile ? { ...taskProfile, ...(incomplete ? { reusable: false } : {}) } : null,
    candidate_evidence_status: incomplete ? {} : Object.assign({}, ...results.map(r => r.candidate_evidence_status)),
    model_digest: results[0]?.model_digest ?? null,
    usage: results.flatMap(r => r.usage), batch_count: results.length,
    planned_batch_count: batches.length,
    context_splits: contextSplits, wire_format: results[0]?.wire_format ?? null,
    wire_prompt_sha256: results[0]?.wire_prompt_sha256 ?? null,
    pricing_context_prompt_sha256: results[0]?.pricing_context_prompt_sha256 ?? null,
    batches: results.map(r => ({ request_id: r.request_id, status: r.status,
      candidate_cards_sha256: r.candidate_cards_sha256, latency_ms: r.latency_ms,
      pricing_context_sha256: r.pricing_context_sha256,
      pricing_context_prompt_sha256: r.pricing_context_prompt_sha256,
      generation_schema_sha256: r.generation_schema_sha256 })),
    research: researchSummary(researched),
    capability_records: researched.models.map(row => ({
      candidate_id: row.candidate.candidate_id, cache_key: row.cache_key, status: row.status,
      record_sha256: row.record_sha256,
      retrieved_at: row.retrieved_at, expires_at: row.expires_at, source_urls: row.source_urls,
    })),
  };
}
