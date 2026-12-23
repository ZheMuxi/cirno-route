import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { priceMode, formatPrice, formatRecommendation } from './pricing.mjs';
import { normalizePricingContext } from './pricing-context.mjs';
import { capabilitySummary } from './hard-capabilities.mjs';

export class ClassifierError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new ClassifierError(code); };
const idPattern = /^[a-zA-Z0-9_.:-]{1,100}$/;
const safeCodes = new Set(['TASK_MATCH', 'CAPABILITY_LIMIT', 'EVIDENCE_INSUFFICIENT', 'OBSERVED_PERFORMANCE']);

export function loopback(value) {
  let url;
  try { url = new URL(value); } catch { fail('INVALID_LOCAL_URL'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) fail('INVALID_LOCAL_URL');
  return url;
}

export function readConfig(file) {
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  if (cfg.schema_version !== '1' || !Array.isArray(cfg.candidates) || cfg.candidates.length > 8
    || (!cfg.candidates.length && cfg.candidate_source !== 'pi')) fail('INVALID_CONFIG');
  if (cfg.candidate_source !== undefined && !['configured', 'pi'].includes(cfg.candidate_source)) fail('INVALID_CONFIG');
  if (cfg.batch_size !== undefined && (!Number.isInteger(cfg.batch_size) || cfg.batch_size < 1 || cfg.batch_size > 8)) fail('INVALID_CONFIG');
  if (cfg.batch_max_bytes !== undefined && (!Number.isInteger(cfg.batch_max_bytes) ||
      cfg.batch_max_bytes < 1000 || cfg.batch_max_bytes > 58000)) fail('INVALID_CONFIG');
  if (cfg.price_preference !== undefined && !priceMode(cfg.price_preference)) fail('INVALID_CONFIG');
  if (cfg.model_health !== undefined) {
    const accounts = cfg.model_health?.accounts ?? {};
    if (!cfg.model_health || typeof cfg.model_health !== 'object' || Array.isArray(cfg.model_health)
      || typeof accounts !== 'object' || Array.isArray(accounts)
      || Object.entries(accounts).some(([id, alias]) => !id.includes('/') || !idPattern.test(alias)
        || typeof alias !== 'string' || /^(?:sk-|oc_sk_)/i.test(alias))) fail('INVALID_CONFIG');
  }
  if (cfg.habits !== undefined) {
    const h = cfg.habits;
    if (!h || typeof h.enabled !== 'boolean' || !Number.isInteger(h.threshold) || h.threshold < 1 || h.threshold > 1000
      || typeof h.min_similarity !== 'number' || h.min_similarity < 0.9 || h.min_similarity > 1
      || typeof h.min_margin !== 'number' || h.min_margin < 0.01 || h.min_margin > 0.2
      || (h.verify_uncertain !== undefined && typeof h.verify_uncertain !== 'boolean')
      || typeof h.file !== 'string' || !h.file || typeof h.cache !== 'string' || !h.cache) fail('INVALID_CONFIG');
    h.file = resolve(dirname(file), h.file); h.cache = resolve(dirname(file), h.cache);
  }
  if (cfg.preferences !== undefined) {
    const preferences = cfg.preferences;
    if (!preferences || typeof preferences.enabled !== 'boolean'
      || typeof preferences.file !== 'string' || !preferences.file.trim()) fail('INVALID_CONFIG');
    preferences.file = resolve(dirname(file), preferences.file);
  }
  for (const key of ['pricing_file', 'researched_pricing_file', 'price_preference_file', 'privacy_file']) {
    if (cfg[key] !== undefined) {
      if (typeof cfg[key] !== 'string' || !cfg[key].trim()) fail('INVALID_CONFIG');
      cfg[key] = resolve(dirname(file), cfg[key]);
    }
  }
  if (cfg.candidate_source === 'pi' && cfg.researched_pricing_file === undefined) {
    cfg.researched_pricing_file = resolve(dirname(file), '../.runtime/model-prices.researched.json');
  }
  if (cfg.local_price_models !== undefined) {
    if (!Array.isArray(cfg.local_price_models) || cfg.local_price_models.length > 128) fail('INVALID_CONFIG');
    const bindings = new Set();
    for (const model of cfg.local_price_models) {
      if (!model || [model.provider, model.model, model.base_url].some(value =>
        typeof value !== 'string' || !value || value.length > 200 || /[\x00-\x1f\x7f]/.test(value))) fail('INVALID_CONFIG');
      let url;
      try { url = new URL(model.base_url); } catch { fail('INVALID_CONFIG'); }
      if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        || url.username || url.password || url.search || url.hash) fail('INVALID_CONFIG');
      const key = `${model.provider}/${model.model}`;
      if (bindings.has(key)) fail('INVALID_CONFIG');
      bindings.add(key);
    }
  }
  if (cfg.research_names !== undefined && (!cfg.research_names || Array.isArray(cfg.research_names)
    || typeof cfg.research_names !== 'object' || Object.values(cfg.research_names).some(
      name => typeof name !== 'string' || !name || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)))) fail('INVALID_CONFIG');
  loopback(cfg.classifier_url);
  // A Pi registry without cirno-gateway needs neither legacy candidate cards nor gateway credentials.
  if (cfg.candidate_source !== 'pi' || cfg.gateway_url !== undefined || cfg.gateway_token_file !== undefined) {
    loopback(cfg.gateway_url);
    if (typeof cfg.gateway_token_file !== 'string' || !cfg.gateway_token_file.trim()) fail('INVALID_CONFIG');
    cfg.gateway_token_file = resolve(dirname(file), cfg.gateway_token_file);
  }
  const ids = new Set(), evidence = new Set();
  for (const c of cfg.candidates) {
    if (!idPattern.test(c.candidate_id) || ids.has(c.candidate_id) || typeof c.model !== 'string' || !c.model || typeof c.revision !== 'string') fail('INVALID_CONFIG');
    ids.add(c.candidate_id);
    if (!Array.isArray(c.capabilities) || !Array.isArray(c.evidence)) fail('INVALID_CONFIG');
    for (const e of c.evidence) {
      if (!idPattern.test(e.evidence_id) || evidence.has(e.evidence_id) || e.source !== 'configured' || typeof e.summary !== 'string' || !e.summary) fail('INVALID_CONFIG');
      evidence.add(e.evidence_id);
    }
  }
  cfg.classifier_token_file = resolve(dirname(file), cfg.classifier_token_file);
  if (cfg.preferences && [resolve(file), cfg.classifier_token_file, cfg.gateway_token_file,
    cfg.pricing_file, cfg.researched_pricing_file, cfg.price_preference_file, cfg.privacy_file,
    cfg.habits?.file, cfg.habits?.cache].includes(cfg.preferences.file)) fail('INVALID_CONFIG');
  if (cfg.online_learning !== undefined) {
    const l = cfg.online_learning;
    if (!['local','hybrid','off'].includes(l?.mode) || typeof l.file !== 'string' || !l.file.trim()
      || (l.trial_interval !== undefined && l.trial_interval !== 0
        && (!Number.isSafeInteger(l.trial_interval) || l.trial_interval < 2))
      || (l.global_trial_interval !== undefined && l.global_trial_interval !== 0
        && (!Number.isSafeInteger(l.global_trial_interval) || l.global_trial_interval < 2))
      || [l.trial_max_extra_usd,l.trial_zero_max_usd].some(limit =>
        limit !== undefined && (!Number.isFinite(limit) || limit < 0))
      || (l.alpha !== undefined && (!Number.isFinite(l.alpha) || l.alpha < 0 || l.alpha > 1))) fail('INVALID_CONFIG');
    l.file = resolve(dirname(file), l.file);
    if ([resolve(file), cfg.classifier_token_file, cfg.gateway_token_file, cfg.pricing_file,
      cfg.researched_pricing_file, cfg.price_preference_file, cfg.privacy_file,
      cfg.habits?.file, cfg.habits?.cache, cfg.preferences?.file].includes(l.file)) fail('INVALID_CONFIG');
  }
  if (cfg.decision_history !== undefined) {
    const h = cfg.decision_history;
    if (typeof h?.enabled !== 'boolean' || typeof h.file !== 'string' || !h.file.trim()
      || (h.limit !== undefined && (!Number.isSafeInteger(h.limit) || h.limit < 1 || h.limit > 5000))) fail('INVALID_CONFIG');
    h.file = resolve(dirname(file), h.file);
    if ([resolve(file), cfg.classifier_token_file, cfg.gateway_token_file, cfg.pricing_file,
      cfg.researched_pricing_file, cfg.price_preference_file, cfg.privacy_file, cfg.habits?.file,
      cfg.habits?.cache, cfg.preferences?.file, cfg.online_learning?.file].some(file => file &&
        ['', '-journal', '-shm', '-wal'].some(suffix => file + suffix === h.file || h.file + suffix === file))) fail('INVALID_CONFIG');
  }
  return cfg;
}

function token(file) {
  try {
    const value = readFileSync(file, 'utf8').trim();
    if (!/^[\x21-\x7e]{16,512}$/.test(value)) fail('TOKEN_INVALID');
    return value;
  } catch { fail('TOKEN_UNAVAILABLE'); }
}

// node:http makes a direct loopback request, independent of HTTP_PROXY/HTTPS_PROXY.
// Never follow redirects or surface server bodies/credentials in error messages.
export async function requestJson(value, key, { body, signal, timeoutMs = 95000 } = {}) {
  const url = loopback(value);
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolveResponse, reject) => {
    const req = http.request(url, {
      method: payload ? 'POST' : 'GET', signal: combined,
      headers: { Authorization: `Bearer ${key}`, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 262144) { req.destroy(new ClassifierError('RESPONSE_TOO_LARGE')); return; }
        chunks.push(chunk);
      });
      res.on('error', () => reject(new ClassifierError('HTTP_RESPONSE_ERROR')));
      res.on('end', () => {
        if (res.statusCode !== 200 && !(res.statusCode === 409 && payload)) {
          reject(new ClassifierError(`HTTP_${res.statusCode}`)); return;
        }
        try { resolveResponse(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new ClassifierError('INVALID_JSON')); }
      });
    });
    req.on('error', (error) => reject(new ClassifierError(
      combined.aborted ? (timeout.aborted ? 'CLASSIFIER_TIMEOUT' : 'CLASSIFIER_CANCELLED') :
        error instanceof ClassifierError ? error.code : 'SERVICE_UNAVAILABLE'
    )));
    req.end(payload);
  });
}

export function validateResult(result, candidates) {
  if (result?.schema_version !== '1' || !['ok', 'abstain', 'blocked'].includes(result.status) || !['gemma', 'rules'].includes(result.source)) fail('INVALID_RESULT');
  const prediction = result.prediction;
  if (prediction?.schema_version !== '1' || !['ok', 'abstain'].includes(prediction.status) || !Array.isArray(prediction.candidates)) fail('INVALID_RESULT');
  if ((result.status === 'ok') !== (prediction.status === 'ok') || (result.status === 'ok' && result.source !== 'gemma')) fail('INVALID_RESULT');
  const ids = new Set();
  if (prediction.candidates.length !== candidates.length) fail('CANDIDATE_MISMATCH');
  for (const row of prediction.candidates) {
    const card = candidates.find(c => c.candidate_id === row.candidate_id);
    if (!card || ids.has(row.candidate_id)) fail('CANDIDATE_MISMATCH');
    ids.add(row.candidate_id);
    if (row.quality_level !== null && (!Number.isInteger(row.quality_level) || row.quality_level < 0 || row.quality_level > 4)) fail('INVALID_SCORE');
    if (row.preference_fit_level !== null || !['low', 'medium', 'high'].includes(row.uncertainty)) fail('INVALID_RESULT');
    if (!Array.isArray(row.evidence_ids) || new Set(row.evidence_ids).size !== row.evidence_ids.length || row.evidence_ids.some(id => !card.evidence.some(e => e.evidence_id === id))) fail('INVALID_EVIDENCE');
    if (!Array.isArray(row.reason_codes) || !row.reason_codes.length || new Set(row.reason_codes).size !== row.reason_codes.length || row.reason_codes.some(r => !safeCodes.has(r))) fail('INVALID_REASON');
    if (row.reason_codes.includes('OBSERVED_PERFORMANCE') && !card.evidence.some(e => row.evidence_ids.includes(e.evidence_id) && e.source === 'measured')) fail('INVALID_EVIDENCE');
    if ((row.quality_level !== null && !row.evidence_ids.length) || (result.status === 'ok' && row.quality_level === null)) fail('INVALID_EVIDENCE');
  }
  if (result.fallback_candidate_id != null && !ids.has(result.fallback_candidate_id)) fail('INVALID_FALLBACK');
  return result;
}

export function summarize(result) {
  const rows = result.prediction.candidates.map(c => ({
    candidate_id: c.candidate_id, quality_level: c.quality_level,
    preference_fit_level: c.preference_fit_level, uncertainty: c.uncertainty,
    evidence_ids: c.evidence_ids, reason_codes: c.reason_codes,
  }));
  // Tied scores remain tied. This is a ranking display, never a dispatch decision.
  rows.sort((a, b) => (b.quality_level ?? -1) - (a.quality_level ?? -1));
  return {
    status: result.status, source: result.source, candidates: rows,
    reason_codes: Array.isArray(result.reason_codes) ? result.reason_codes.filter(r => /^[A-Z_]{1,80}$/.test(r)) : [],
    latency_ms: Number.isFinite(result.metadata?.latency_ms) ? result.metadata.latency_ms : null,
    request_id: typeof result.metadata?.request_id === 'string' ? result.metadata.request_id.slice(0, 80) : null,
    usage: (result.metadata?.attempts ?? []).map(a => a.usage),
    wire_format: result.metadata?.wire_format ?? null,
    wire_prompt_sha256: result.metadata?.wire_prompt_sha256 ?? null,
    candidate_cards_sha256: result.metadata?.candidate_cards_sha256,
    prompt_sha256: result.metadata?.router_prompt_sha256,
    input_check_prompt_sha256: result.metadata?.input_check_prompt_sha256 ?? null,
    evidence_check_prompt_sha256: result.metadata?.evidence_check_prompt_sha256 ?? null,
    limit_check_prompt_sha256: result.metadata?.limit_check_prompt_sha256 ?? null,
    pipeline_version: ['v2', 'v3'].includes(result.metadata?.pipeline_version) ? result.metadata.pipeline_version : null,
    input_status: ['ready', 'missing', 'unclear'].includes(result.metadata?.input_status) ? result.metadata.input_status : null,
    candidate_evidence_status: Object.fromEntries(rows.flatMap(c => {
      const state = result.metadata?.candidate_evidence_status?.[c.candidate_id];
      return ['supported', 'unsupported', 'insufficient'].includes(state) ? [[c.candidate_id, state]] : [];
    })),
    classifier_model: result.metadata?.verified_runtime?.model ?? null,
    runtime_version: result.metadata?.verified_runtime?.runtime_version ?? null,
    model_digest: result.metadata?.verified_runtime?.model_digest ?? null,
    local_backend: result.metadata?.local_backend ?? null,
    task_profile: result.metadata?.task_profile ?? null,
    task_profile_prompt_sha256: result.metadata?.task_profile_prompt_sha256 ?? null,
    generation_schema_sha256: result.metadata?.generation_schema_sha256 ?? null,
    pricing_context_sha256: result.metadata?.pricing_context_sha256 ?? null,
    pricing_context_prompt_sha256: result.metadata?.pricing_context_prompt_sha256 ?? null,
  };
}

export async function classify(cfg, text, { signal, images = false, localClassify, includeTaskProfile = false,
  getPricingContext } = {}) {
  if (images) fail('TEXT_ONLY_CLASSIFIER');
  if (typeof text !== 'string' || !text.trim()) fail('EMPTY_TASK');
  // Reject oversized inputs intact; do not silently drop the end of a task.
  if (Buffer.byteLength(text) > 10000) fail('CONTEXT_TOO_LARGE');
  const catalog = await requestJson(`${cfg.gateway_url}/models`, token(cfg.gateway_token_file), { signal, timeoutMs: 10000 });
  if (!Array.isArray(catalog.data) || catalog.data.some(m => typeof m.id !== 'string')) fail('INVALID_CATALOG');
  const available = new Set(catalog.data.map(m => m.id));
  const candidates = cfg.candidates.filter(c => available.has(c.model));
  if (!candidates.length) fail('NO_ELIGIBLE_MODEL');
  const body = { schema_version: '1', task: { text }, eligible_candidates: candidates, relevant_preferences: [] };
  if (getPricingContext) {
    const priceCatalog = candidates.map(c => ({ candidate_id: c.candidate_id,
      provider: c.provider ?? 'cirno-gateway', model: c.model }));
    body.pricing_context = normalizePricingContext(await getPricingContext(priceCatalog), candidates);
  }
  if (includeTaskProfile) body.include_task_profile = true;
  if (Buffer.byteLength(JSON.stringify(body)) > 10000) fail('CONTEXT_TOO_LARGE');
  const result = localClassify
    ? await localClassify(body, signal)
    : await requestJson(`${cfg.classifier_url}/v1/classify`, token(cfg.classifier_token_file), { body, signal });
  const summary = summarize(validateResult(result, candidates));
  summary.candidates = summary.candidates.map(row => {
    const card = candidates.find(c => c.candidate_id === row.candidate_id);
    return { ...row, provider: card.provider ?? 'cirno-gateway', model: card.model };
  });
  return { ...summary, task_sha256: createHash('sha256').update(text).digest('hex'),
    omitted_candidates: cfg.candidates.filter(c => !available.has(c.model)).map(c => c.candidate_id) };
}

const labels = { frontend: '前端', coding: '编程', math: '数学', reasoning: '推理', knowledge: '知识',
  text: '语言写作', chinese: '中文', tools: '工具', web: '联网', vision: '视觉',
  long_context: '长上下文', structured_output: '结构化输出' };

const basisLabels = { measured: '实测分项齐全', partial: '部分实测', reference: '条件参考（降级）',
  inferred: '资料推定（候补）', unknown: '资料不足' };

const matchReasons = { not_listed: '榜单未收录该型号', effort: '缺少请求档位成绩', task: '缺少目标任务分项',
  unavailable: '榜单暂无可用成绩', ambiguous: '型号匹配有歧义', no_panel: '无可比参考组',
  variant: '型号变体未匹配', hard: '硬性要求未满足或未证实', read_failed: '榜单读取失败' };

function formatBoardEvidence(e) {
  const match = { effort: e.effort && e.requested_effort ? '跨推理档参考' : '档位未核实',
    task: '相关任务分项参考' }[e.match];
  const requestedEffort = e.requested_effort || '未注明';
  const request = {
    explicit: '请求档位 ' + requestedEffort + '（显式）',
    default: e.requested_effort ? '请求档位 ' + requestedEffort + '（默认）' : '使用默认档位',
    unknown: '请求档位未知',
    na: '档位不适用',
  }[e.requested_effort_mode];
  const details = [e.original_model ?? e.model, e.effort || '未注明档位', e.environment, e.version];
  if (match) details.push(...[match, request].filter(Boolean));
  if (e.reference_version?.includes('/image-panel-')) details.push('备用参照');
  return e.evaluation + ' ' + e.raw + ' [' + details.join(', ') + '] ' + e.url;
}

function formatBoardRow(row) {
  const reason = row.match_reason === 'hard' && row.missing_requirements?.length ? null : matchReasons[row.match_reason];
  const lines = [(row.provider + '/' + row.model) + ' · '
    + (Number.isFinite(row.quality_level) ? row.quality_level.toFixed(1) + '/10' : '未知/10')
    + ' · ' + ({ learned:'本地反馈', transfer:'仅有其他任务或旧版反馈', cold:'冷启动，暂无反馈', prior:'本地快照先验', neutral:'学习数据不可用' }[row.basis] ?? basisLabels[row.basis])
    + (row.basis === 'partial' ? ' · 加权覆盖 ' + Math.round(row.coverage * 100) + '%' : '')
    + (reason ? ' · ' + reason : '')
    + (row.missing_requirements?.length ? ' · 硬性要求未满足或未证实 ' + row.missing_requirements.map(k => labels[k]).join('、') : '')];
  if (row.online) {
    const { count, context_count, mean, uncertainty, prior_weight, effective_alpha } = row.online;
    lines.push('  本地反馈 ' + count + ' 次' + (context_count == null ? '' : ' · 同类 ' + context_count + ' 次')
      + ' · 估计奖励 ' + mean.toFixed(3)
      + (uncertainty === null ? ' · 中性回退' : ' · 不确定性 ' + uncertainty.toFixed(3))
      + (effective_alpha > 0 ? ' · 探索系数 ' + effective_alpha : ''));
    if (Number.isFinite(row.online.ucb_score)) lines.push('  预测能力 ' + row.quality_level.toFixed(1)
      + ' · 探索奖励 +' + row.online.bonus.toFixed(2) + ' · 探索上界 ' + row.online.ucb_score.toFixed(2)
      + (row.online.rejected ? ' · 近期同类负反馈' : ''));
    if (row.prior) lines.push('  本地快照 ' + row.prior.score.toFixed(1) + '/10 · 权重 '
      + (prior_weight * 100).toFixed(1) + '% · ' + row.prior.ids.join(' / '));
  }
  if (row.capabilities && row.required?.length) {
    lines.push('  硬性能力 · ' + capabilitySummary(row.capabilities, row.required));
    const links = new Set(row.required.map(name => row.capabilities[name]?.url).filter(Boolean));
    for (const link of links) lines.push('  依据 ' + link);
  }
  for (const part of Array.isArray(row.components) ? row.components : []) {
    if (!part || !Number.isFinite(part.weight) || !Array.isArray(part.evidence)
      || (part.score !== null && !Number.isFinite(part.score))) continue;
    lines.push('  ' + labels[part.dimension] + '（' + Math.round(100 * part.weight) + '%） '
      + (part.score === null ? '未知' : part.score.toFixed(1)) + '  '
      + part.evidence.filter(Boolean).map(formatBoardEvidence).join(' / '));
    if (Array.isArray(part.missing_evaluations) && part.missing_evaluations.length) lines.push('    缺少可比成绩 ' + part.missing_evaluations.join('、'));
  }
  for (const f of Array.isArray(row.inferred) ? row.inferred.filter(Boolean) : []) lines.push('  资料推定 ' + labels[f.dimension] + ' ' + f.url);
  if (row.alias) lines.push('  型号映射 ' + row.alias.model + ' ' + row.alias.source_url);
  for (const q of Array.isArray(row.lookups) ? row.lookups.filter(Boolean) : []) lines.push('  补查 ' + labels[q.dimension] + ' · '
    + ({missing:'缺项', not_listed:'各榜查无型号', read_failed:'榜单读取失败'}[q.case])
    + (q.cache_hit ? ' · 缓存' : '') + (q.error ? ' · ' + q.error : ''));
  return lines.join('\n');
}

export function formatResult(result) {
  if (result.error) return `本地分类不可用：${result.error}`;
  const lines = [`本地分类：${result.status} · ${result.source} · ${result.latency_ms ?? '?'} ms`];
  if (result.local_backend?.mode === 'node-llama-cpp') lines.push('分类后端：node-llama-cpp（插件内置原生库）');
  if (result.input_status === 'missing') lines.push('资料检查：缺少完成任务所必需的输入。');
  if (result.input_status === 'unclear') lines.push('资料检查：任务目标或所指材料不明确，需要补充说明。');
  else if (Object.values(result.candidate_evidence_status ?? {}).includes('insufficient')) lines.push('资料检查：部分候选的能力证据不足，保留其他有依据的评分。');
  if (result.research) lines.push(`联网能力资料：${result.research.documented}/${result.research.total} 有依据 · ${result.research.cache_hits} 命中缓存 · ${result.batch_count} 批分类`);
  if (result.routing) {
    lines.push(formatRecommendation(result.routing));
    lines.push(`价格：${result.routing.known_prices} 可比 · ${result.routing.unknown_prices} 未知/过期`
      + (result.routing.comparison?.estimated_models ? ' · 按同类用量估算，样本不足沿用 1k 输入 + 1k 输出。'
        : ' · 按官方 API 参考价及本地零价比较 1k 输入 + 1k 输出，不是本次账单。'));
  }
  for (const row of result.candidates) {
    if (result.score_scale === 10) lines.push(formatBoardRow(row));
    else lines.push(`${row.provider && row.model ? `${row.provider}/${row.model}` : row.candidate_id}: ${row.quality_level ?? '弃权'}/4 · 不确定性 ${row.uncertainty}`);
    if (row.pricing) lines.push(`  ${formatPrice(row.pricing)}`);
  }
  if (result.reason_codes.length) lines.push(result.reason_codes.join(', '));
  if (result.score_scale === 10) {
    const failed = result.boards.filter(b => b.enabled && b.error);
    if (failed.length) lines.push('榜单读取异常 ' + failed.map(b => b.source + ' ' + b.error).join('、'));
    if (result.online) {
      lines.push('LinUCB V3 · ' + (result.online.mode === 'local' ? '仅本地反馈' : '本地反馈与缓存快照')
        + ' · 探索系数上限 ' + result.online.alpha + ' · 探索上界仅用于受控试用，预测分不代表成功率。');
      if (result.online.warning) lines.push('部分学习数据不可用，使用中性分或已有快照 · ' + result.online.warning);
    } else lines.push('评分口径 ' + result.pipeline_version + ' · 固定参考组百分位');
  } else lines.push(result.research
    ? '仅评分建议；联网资料不代表本地实测，跨批评分尚未校准。'
    : '仅评分建议；能力资料为配置依据，尚无本地成功率校准。');
  return lines.join('\n');
}
