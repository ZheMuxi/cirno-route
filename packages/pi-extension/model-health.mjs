import { createHmac, randomBytes } from 'node:crypto';
import { healthFailure } from './health-errors.mjs';
import { endpointId } from './hard-capabilities.mjs';

const clean = (v, max = 500) => typeof v === 'string' && v.length > 0
  && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
const scopes = { balance:'account', credential:'credential', retired:'endpoint',
  unlisted:'endpoint', address:'endpoint', starting:'endpoint', local_offline:'endpoint' };
const delays = { timeout:20000, network:30000, rate:60000, transient:30000 };
export const healthLabels = {
  balance:'账号余额或额度耗尽', credential:'凭据不可用', plan:'套餐不支持', retired:'型号已下架',
  rate:'请求限流', timeout:'网络超时', network:'服务连接失败', transient:'服务暂时异常', unknown:'连续请求失败',
  address:'认证地址与注册地址不一致', starting:'本地服务启动检查中', local_offline:'本地服务不可用',
  unlisted:'当前接口未列出该型号', listed:'目录已列出', ready:'已验证可用', unchecked:'尚未验证',
};

function channel(model) {
  // Go exposes several protocols for the same account. Never merge arbitrary
  // proxy paths, or the old and new addresses of a reconfigured model.
  const url = model.baseUrl ?? '';
  if (model.provider === 'opencode-go' &&
      /^https:\/\/opencode\.ai\/inference\/go\/(?:openai\/v1|anthropic|v1)\/?$/.test(url))
    return 'https://opencode.ai/inference/go';
  return url;
}

// The only values retained across calls are scoped identifiers, timestamps and
// reason codes. In particular, no error bodies, authorization headers or URLs.
export class ModelHealth {
  #salt = randomBytes(32);
  constructor({ now = () => Date.now(), threshold = 2, cooldownMs = 120000, windowMs = 300000,
    accounts = {} } = {}) {
    if (typeof now !== 'function' || !Number.isInteger(threshold) || threshold < 2
      || !Number.isFinite(cooldownMs) || cooldownMs <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError('MODEL_HEALTH_CONFIG_INVALID');
    }
    this.now = now;
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.windowMs = windowMs;
    this.accounts = accounts;
    this.records = new Map();
    this.observed = new WeakSet();
    this.bindings = new Map();
    this.verified = new Map();
    this.observations = new Map();
  }
  time() {
    const now = this.now();
    if (!Number.isFinite(now)) throw new RangeError('MODEL_HEALTH_CLOCK_INVALID');
    return now;
  }
  #tag(...parts) {
    return createHmac('sha256', this.#salt).update(JSON.stringify(parts)).digest('hex');
  }
  bind(model, auth = {}) {
    const id = model?.id ?? model?.model;
    if (!clean(model?.provider, 200) || !clean(id)) return null;
    const endpoint = endpointId({ ...model, id });
    const headers = new Headers();
    for (const [k,v] of Object.entries(auth.headers ?? {})) {
      if (typeof v === 'string' && /^(authorization|x-api-key|api-key|openai-organization|x-account-id)$/i.test(k)) {
        try { headers.set(k, v); } catch { /* ignore malformed header */ }
      }
    }
    const key = headers.get('authorization')?.replace(/^Bearer\s+/i,'') || headers.get('x-api-key')
      || headers.get('api-key') || auth.apiKey;
    const account = this.accounts?.[model.provider + '/' + id] || auth.accountId
      || headers.get('openai-organization') || headers.get('x-account-id');
    const service = this.#tag(model.provider, channel(model));
    const credential = this.#tag(service, 'credential', key || null);
    const target = Object.freeze({ provider:model.provider, model:id, endpoint,
      account:account ? this.#tag(service, 'account', account) : credential,
      credential, instance:this.#tag(endpoint, credential, account || null) });
    this.bindings.set(endpoint, target);
    return target;
  }
  target(model) {
    if (!model) return null;
    const id = model.id ?? model.model;
    return this.bindings.get(endpointId({ ...model, id })) ?? this.bind(model);
  }
  key(target, kind) { return kind + '/' + target[scopes[kind] ?? 'instance']; }
  version(target) {
    return [target.instance, target.credential, target.account].map(key => this.observations.get(key) ?? 0).join('/');
  }
  observe(target, result) {
    if (!target || !result || result.kind === 'ignored') return;
    for (const key of [target.instance, target.credential, target.account])
      this.observations.set(key, (this.observations.get(key) ?? 0) + 1);
    this.note(target,result);
  }
  prune(now) {
    for (const [key, record] of this.records) {
      record.failures = record.failures.filter(at => at >= now - this.windowMs && at <= now);
      if (record.until <= now && (record.kind !== 'unknown' || !record.failures.length)) this.records.delete(key);
    }
  }
  clear(target, ...kinds) {
    if (target) for (const kind of kinds) this.records.delete(this.key(target,kind));
  }
  note(target, result) {
    if (!target || !result || result.kind === 'ignored') return;
    const { kind, retryAfterMs } = result;
    const now = this.time();
    this.prune(now);
    if (kind === 'ready') {
      for (const [key, record] of this.records) {
        if (key === this.key(target, record.kind) && record.kind !== 'address') this.records.delete(key);
      }
      this.verified.set(target.instance, 'ready');
      return;
    }
    if (kind === 'listed') {
      this.clear(target,'unlisted');
      if (!this.verified.has(target.instance)) this.verified.set(target.instance, 'listed');
      return;
    }
    if (!Object.hasOwn(healthLabels, kind)) return;
    const key = this.key(target,kind);
    const row = this.records.get(key) ?? { provider:target.provider, model:target.model, kind, until:0, failures:[] };
    row.failures.push(now);
    if (row.failures.length > this.threshold) row.failures.shift();
    if (kind === 'unknown') {
      if (row.failures.length >= this.threshold) row.until = now + this.cooldownMs;
    } else {
      const delay = Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : delays[kind];
      row.until = Math.max(row.until, delay === undefined ? Infinity : now + delay);
    }
    this.records.set(key,row);
    this.verified.delete(target.instance);
  }
  // Evaluate the outcome while the host message still exists. Only return a
  // redacted value so repeated Pi attempts need not retain the transcript.
  outcome(model, reply, response) {
    if (!model || !reply || reply.role !== 'assistant' || reply.model !== model.id || reply.provider !== model.provider
        || (reply.api && model.api && reply.api !== model.api) || (reply.baseUrl && reply.baseUrl !== model.baseUrl)) return;
    if (reply.stopReason === 'stop' && Array.isArray(reply.content)
        && reply.content.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim()))
      return { kind:'ready' };
    if (reply.stopReason !== 'error') return;
    return healthFailure({ ...reply, ...response, baseUrl:model.baseUrl }, this.time());
  }
  recordTurn(messages, { cancelled = false, models, response } = {}) {
    if (cancelled || !Array.isArray(messages)) return false;
    const final = messages.findLast(message => message?.role === 'assistant');
    if (!final || this.observed.has(final)) return false;
    const matches = models === undefined ? [{ ...final, id:final.model }]
      : Array.isArray(models) ? models.filter(m => m?.provider === final.provider && m.id === final.model) : [];
    if (matches.length !== 1) return false;
    const result = this.outcome(matches[0], final, response);
    if (!result || result.kind === 'ignored' ||
        (result.kind === 'unknown' && messages.some(m => m?.role === 'toolResult' && m.isError))) return false;
    const target = this.target(matches[0]);
    if (!target) return false;
    this.observed.add(final);
    this.observe(target,result);
    return true;
  }
  describe(model) {
    const target = this.target(model);
    const now = this.time();
    this.prune(now);
    if (target) for (const kind of Object.keys(healthLabels)) {
      const row = this.records.get(this.key(target,kind));
      if (row?.until > now) return { available:false, kind, retryAfterMs:row.until === Infinity ? null : row.until - now };
    }
    return { available:true, kind:this.verified.get(target?.instance) ?? 'unchecked' };
  }
  isAvailable(model) { return this.describe(model).available; }
  status() {
    const now = this.time();
    this.prune(now);
    return [...this.records.values()].map(record => ({
      provider: record.provider, model: record.model,
      retryAfterMs: record.until === Infinity ? null : Math.max(0, record.until - now), failures: record.failures.length,
    })).sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  }
}
