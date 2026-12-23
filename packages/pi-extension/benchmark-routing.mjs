import { createHash } from 'node:crypto';
import { clampThinkingLevel } from '@earendil-works/pi-ai';
import { eligibleCatalog } from './catalog.mjs';
import { ClassifierError } from './core.mjs';
import { validProfile } from './habits.mjs';
import { HARD, HardCapabilities, endpointId, hardFlags, enforceCapabilities, trustedLink } from './hard-capabilities.mjs';
import { sameModel } from './routing.mjs';

const fail = code => { throw new ClassifierError(code); };
const dimensions = ['frontend','coding','math','reasoning','knowledge','text','chinese'];
const safe = s => typeof s === 'string' && s.length > 0 && s.length <= 200 && !/[\x00-\x1f\x7f]/.test(s);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const thinkingLevels = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function validAliasBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

export function benchmarkEffort(model, { worker, thinking, currentModel, thinkingSettings } = {}) {
  if (model.reasoning === false) return { effort:'', effort_mode:'na' };
  if (model.reasoning !== true) return { effort:'', effort_mode:'unknown' };
  // Super workers omit the reasoning option in their embedded Pi loop.
  if (worker) return { effort:'', effort_mode:'default' };
  let requested = thinking;
  if (thinkingSettings && !sameModel(model, currentModel)) {
    // Pi's direct setModel applies the target's defaults before clamping its level.
    requested = thinkingSettings.modelThinkingLevels?.[`${model.provider}/${model.id}`]
      ?? thinkingSettings.defaultThinkingLevel ?? thinking ?? 'medium';
  }
  if (!thinkingLevels.has(requested)) return { effort:'', effort_mode:'unknown' };
  const level = clampThinkingLevel(model, requested);
  const mapped = model.thinkingLevelMap?.[level];
  if (mapped !== undefined && !safe(mapped)) return { effort:'', effort_mode:'unknown' };
  const effort = mapped ?? level;
  return { effort:effort === 'off' ? 'none' : effort, effort_mode:'explicit' };
}

function validateContainer(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('INVALID_BENCHMARK_CONFIG');
  if (config.models !== undefined && (!config.models || typeof config.models !== 'object' || Array.isArray(config.models))) fail('INVALID_BENCHMARK_CONFIG');
}

export function validateBoardConfig(config) {
  validateContainer(config);
  for (const [id, row] of Object.entries(config.models ?? {})) {
    if (row?.api_verified && !row.canonical && !row.hard && !row.environment && safe(id) && id.includes('/')) continue;
    let url;
    try { url = new URL(row.source_url); } catch { fail('INVALID_BENCHMARK_CONFIG'); }
    if (!safe(id) || !id.includes('/') || url.protocol !== 'https:' || url.username || url.password
      || /artificial[\W_]*analysis/i.test(row.source_url)
      || (row.canonical !== undefined && !safe(row.canonical))
      || (row.environment !== undefined && !safe(row.environment)))
      fail('INVALID_BENCHMARK_CONFIG');
    if (row.canonical) {
      if ((row.valid_until !== undefined && !date(row.valid_until))
        || (row.alias_api !== undefined && !safe(row.alias_api))
        || (row.alias_base_url !== undefined && !validAliasBaseUrl(row.alias_base_url))) {
        fail('INVALID_BENCHMARK_CONFIG');
      }
      const quoted = typeof row.identity_quote === 'string' && row.identity_quote.length <= 800
        ? row.identity_quote.toLowerCase() : '';
      const ids = [id.slice(id.indexOf('/') + 1).toLowerCase(), row.canonical.toLowerCase()];
      // An alias mentioned only inside a longer version suffix is insufficient.
      const [long, short] = ids.sort((a, b) => b.length - a.length);
      const mentions = (quote, name) => new RegExp('(?<![a-z0-9_.-])' + name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
        + '(?![a-z0-9_-]|\\.[a-z0-9])', 'i').test(quote);
      if (!mentions(quoted, long) || (short !== long && !mentions(quoted.replaceAll(long, ' '), short))
        || /artificial[\W_]*analysis/i.test(quoted))
        fail('INVALID_BENCHMARK_ALIAS_EVIDENCE');
    }
  }
}

export function formatMatchSummary(rows, role) {
  const eligible = rows.filter(row => row.hard_ok && !row.missing_requirements?.length);
  const count = (...bases) => eligible.filter(row => bases.includes(row.basis)).length;
  const direct = count('measured', 'partial'), reference = count('reference'), inferred = count('inferred');
  const unknown = eligible.length - direct - reference - inferred;
  const share = eligible.length ? Math.round((direct + reference) * 100 / eligible.length) + '%' : '无符合条件的候选';
  const reasons = { effort:'推理档位不同或未披露', task:'缺少目标分项', not_listed:'未收录该型号',
    no_panel:'参照组不足', ambiguous:'评测冲突', variant:'变体不符', read_failed:'读取失败', unavailable:'无对应成绩' };
  const details = Object.entries(reasons).map(([key, label]) => {
    const n = eligible.filter(row => row.match_reason === key).length;
    return n ? label + ' ' + n : '';
  }).filter(Boolean);
  return '最近一次评分（' + role + '）· 有分 ' + (direct + reference) + '/' + eligible.length + '（' + share + '）'
    + ' · 直接实测 ' + direct + ' · 条件参考 ' + reference + ' · 资料推定 ' + inferred
    + ' · 未知 ' + unknown + ' · 硬性筛选排除 ' + (rows.length - eligible.length)
    + (details.length ? '\n未直接匹配 · ' + details.join(' · ') : '');
}

export function formatBoards(s, running = false) {
  return ['榜单评分 ' + s.policy + (running ? ' · 后台同步中' : ''), ...s.sources.map(b => {
    const check = b.checked ? ' · 上次检查 ' + new Date(b.checked * 1000).toISOString() : '';
    return b.source + ' · ' + (b.enabled ? (b.version ?? '尚无有效快照') + ' · ' + b.count + ' 条' : '待导入官方快照')
      + (b.error ? ' · ' + b.error : '') + check;
  })].join('\n');
}

export class BoardRouting {
  constructor(config, backend, admin) {
    validateContainer(config);
    const models = {};
    this.invalid = new Set();
    for (const [id, mapping] of Object.entries(config.models ?? {})) {
      try {
        validateBoardConfig({ models:{ [id]:mapping } });
        models[id] = mapping;
      } catch { this.invalid.add(id); }
    }
    this.config = { ...config, models }; this.backend = backend; this.admin = admin;
    this.capabilities = new HardCapabilities(this.config);
    this.profiles = new Map();
    this.refreshing = null;
    this.adminQueue = Promise.resolve();
    this.shutdown = new AbortController();
    this.revision = 0;
  }
  adminRequest(body) {
    const { signal } = this.shutdown;
    const request = this.adminQueue.then(() => {
      signal.throwIfAborted();
      return this.admin.request('board_admin', body, { signal });
    });
    // A download, import and status check share one serial worker. Release its
    // native Parquet allocations as soon as the last queued request finishes.
    const drained = request.catch(() => {});
    this.adminQueue = drained;
    void drained.then(() => {
      if (this.admin !== this.backend && this.adminQueue === drained) return this.admin.close();
    }).catch(() => {});
    return request;
  }
  start({ sync = true } = {}) {
    if (this.shutdown.signal.aborted) this.shutdown = new AbortController();
    return sync ? this.refresh('due') : Promise.resolve();
  }
  async close() {
    this.shutdown.abort();
    await Promise.allSettled([this.admin !== this.backend && this.admin.close(), this.refreshing, this.adminQueue]);
  }
  refresh(action) {
    if (this.refreshing) {
      if (action === 'refresh' && this.refreshAction === 'due') return this.refreshing.then(() => this.refresh(action));
      return this.refreshing;
    }
    this.refreshAction = action;
    this.initialStatus = this.adminRequest({ action:'status' });
    this.refreshing = this.adminRequest({ action }).finally(() => { this.refreshing = null; this.revision++; });
    return this.refreshing;
  }
  async status() {
    if (this.refreshing) return this.initialStatus;
    return this.adminRequest({ action: 'status' });
  }
  async import(source, path) {
    if (this.refreshing) await this.refreshing;
    const result = await this.adminRequest({ action: 'import', source, path });
    this.revision++;
    return result;
  }
  modelIdentity(m, effortOptions, today = new Date().toISOString().slice(0, 10)) {
    const override = this.config.models?.[m.provider + '/' + m.id] ?? {};
    const alias = override.canonical && (override.valid_until === undefined || today <= override.valid_until)
      && (override.alias_api === undefined || override.alias_api === m.api)
      && (override.alias_base_url === undefined || override.alias_base_url === m.baseUrl);
    return { endpoint:endpointId(m), ...benchmarkEffort(m, effortOptions),
      ...(alias ? {canonical:override.canonical} : {}),
      ...(override.environment && (!override.canonical || alias) ? {environment:override.environment} : {}) };
  }
  async score(cfg, text, { signal, images, getModels, activeTools = [], thinking, currentModel, thinkingSettings,
    worker, coordinator, onProgress, learningMode = 'off' }) {
    if (!text?.trim() || Buffer.byteLength(text) > 10000) fail(text?.trim() ? 'CONTEXT_TOO_LARGE' : 'EMPTY_TASK');
    const started = performance.now();
    const live = getModels().filter(m => m && (!m.type || m.type === 'chat') && m.api !== 'pi-virtual'
      && !this.invalid.has(m.provider + '/' + m.id)
      && (cfg.candidate_source === 'pi' || cfg.candidates.some(c => (c.provider ?? 'cirno-gateway') === m.provider && c.model === m.id)))
      .map(m => ({ ...m }));
    if (images && !live.some(m => this.capabilities.effective(m, { worker, activeTools }).vision.state !== 'unsupported')) {
      fail('TEXT_ONLY_CLASSIFIER');
    }
    const catalog = await eligibleCatalog(cfg, live, signal);
    if (!catalog.length) fail('NO_ELIGIBLE_MODEL');
    const key = createHash('sha256').update(text).digest('hex');
    let needs = this.profiles.get(key);
    if (!needs) {
      onProgress?.('Gemma 分析任务能力与硬性要求…');
      needs = await this.backend.request('benchmark_profile', { text }, { signal, onProgress });
      if (!validProfile(needs?.task_profile) || !dimensions.includes(needs.primary)
        || ![...dimensions, 'none'].includes(needs.secondary) || !Number.isSafeInteger(needs.context_tokens)
        || needs.context_tokens < 0 || !['ready','missing','unclear'].includes(needs.input_status)) fail('TASK_PROFILE_INVALID');
      if (this.profiles.size >= 64) this.profiles.delete(this.profiles.keys().next().value);
      this.profiles.set(key, needs);
    }
    const required = new Set(needs.task_profile.requirements);
    // The caller supplies the tools this role can actually use. A workspace worker
    // needs a tool-capable model even if Gemma described the deliverable as plain text.
    if (coordinator || (worker && activeTools.length)) required.add('tools');
    if (images) required.add('vision');
    if (needs.context_tokens > 0) required.add('long_context');
    const task = { primary: needs.primary, secondary: needs.secondary, input_status: needs.input_status,
      context_tokens: needs.context_tokens,
      webdev_focus:needs.webdev_focus ?? 'overall', specialty:needs.specialty ?? 'general',
      task_profile: { ...needs.task_profile, requirements: [...required] } };
    const tables = new Map();
    const today = new Date().toISOString().slice(0, 10);
    const models = catalog.map(c => {
      const m = live.find(m => m.provider === c.provider && m.id === c.model);
      const table = this.capabilities.effective(m, { worker, activeTools, contextTokens:needs.context_tokens });
      tables.set(c.candidate_id, table);
      return { candidate_id:c.candidate_id, provider:c.provider, model:c.model,
        hard:hardFlags(table), ...this.modelIdentity(m, { worker, thinking, currentModel, thinkingSettings }, today),
        web_via_tools:required.has('web') && !this.capabilities.nativeWeb(m) };
    });
    // The profile and eligibility checks are common to all strategies. Local
    // learning must not wait for a refresh or launch a score/search worker.
    const learning = learningMode !== 'off';
    const firstSync = !learning && this.refreshing;
    if (!learning) onProgress?.('读取本地榜单并核对任务所需分项…');
    if (firstSync) {
      try {
        if (!(await this.initialStatus).sources.some(s => s.enabled && s.version)) {
          onProgress?.('首次使用，等待官方榜单同步结果…');
          await firstSync;
        }
      } catch {
        // The scoring worker handles local read errors and targeted fallback independently.
      }
    }
    signal?.throwIfAborted();
    if (learning) {
      const candidates = models.map(m => {
        const requirements = new Set(required);
        if (m.web_via_tools) requirements.add('tools');
        return enforceCapabilities({
          candidate_id:m.candidate_id, provider:m.provider, model:m.model, endpoint:m.endpoint,
          effort:m.effort, effort_mode:m.effort_mode, canonical:m.canonical,
          context_tokens:needs.context_tokens, evidence_ids:[], quality_level:null, coverage:0,
          hard_ok:task.input_status === 'ready', basis:'unknown',
        }, tables.get(m.candidate_id), [...requirements]);
      });
      const eligible = new Set(candidates.filter(c => c.hard_ok).map(c => c.candidate_id));
      const result = {
        source:'gemma', score_scale:10, status:eligible.size ? 'ok' : 'abstain',
        ...task, candidates, boards:[], task_sha256:key, reason_codes:[],
      };
      if (learningMode === 'hybrid' && eligible.size) {
        try {
          // Dedicated method: an older worker must not interpret this as online research.
          const cached = await this.backend.request('board_snapshot', {
            needs:task, models:models.filter(m => eligible.has(m.candidate_id)),
          }, { signal, onProgress });
          if (cached?.score_scale !== 10 || !Array.isArray(cached.candidates)) fail('INVALID_BENCHMARK_RESULT');
          result.boards = Array.isArray(cached.boards) ? cached.boards.filter(b => b && typeof b === 'object') : [];
          for (const c of candidates) {
            if (!c.hard_ok) continue;
            const matches = cached.candidates.filter(r => r?.candidate_id === c.candidate_id
              && r.provider === c.provider && r.model === c.model);
            const r = matches[0];
            if (matches.length !== 1 || r.hard_ok !== true || !Array.isArray(r.evidence_ids) || !r.evidence_ids.length
              || !r.evidence_ids.every(id => typeof id === 'string' && id.trim())
              || (r.basis === 'reference' && !['effort','task'].includes(r.match_reason))
              || !['measured','partial','reference'].includes(r.basis)
              || !Number.isFinite(r.quality_level) || r.quality_level < 0 || r.quality_level > 10
              || !Number.isFinite(r.coverage) || r.coverage <= 0 || r.coverage > 1) continue;
            c.prior = { score:r.quality_level, coverage:r.coverage, basis:r.basis, ids:r.evidence_ids };
          }
        } catch {
          signal?.throwIfAborted();
          result.reason_codes.push('LOCAL_SNAPSHOT_UNAVAILABLE');
        }
      }
      result.latency_ms = Math.round(performance.now() - started);
      return result;
    }
    const result = await this.backend.request('board_score', { needs:task, models }, { signal, onProgress });
    if (result?.score_scale !== 10 || !Array.isArray(result.candidates)) fail('INVALID_BENCHMARK_RESULT');
    const candidates = [];
    for (const expected of models) {
      const matches = result.candidates.filter(r => r?.candidate_id === expected.candidate_id);
      const row = matches[0];
      if (matches.length !== 1 || row.provider !== expected.provider || row.model !== expected.model
        || (row.quality_level !== null && (!Number.isFinite(row.quality_level) || row.quality_level < 0 || row.quality_level > 10))
        || !Array.isArray(row.evidence_ids) || typeof row.hard_ok !== 'boolean') continue;
      const table = tables.get(row.candidate_id);
      const requiredHere = new Set(required);
      if (expected.web_via_tools) requiredHere.add('tools');
      for (const name of HARD) {
        const state = row.hard_states?.[name];
        if (table[name].state === 'unknown' && requiredHere.has(name) && row.hard_states) {
          const url = row.hard_sources?.[name];
          if (['supported','unsupported'].includes(state) && trustedLink(url)) {
            table[name] = { state, source:'search', url };
          }
          this.capabilities.recordLookup(expected.endpoint, name, table[name].state, url);
        }
      }
      // An aggregate "ok" from an older worker cannot prove any unknown requirement.
      const checked = enforceCapabilities(row, table, [...requiredHere]);
      checked.endpoint = expected.endpoint;
      checked.context_tokens = needs.context_tokens;
      if (expected.canonical) {
        const mapping = this.config.models[row.provider + '/' + row.model];
        checked.alias = { model:expected.canonical, source_url:mapping.source_url };
      } else delete checked.alias;
      candidates.push(checked);
    }
    return { ...result, candidates, task_profile:task.task_profile, context_tokens:needs.context_tokens,
      latency_ms:Math.round(performance.now()-started), task_sha256:key };
  }
}
