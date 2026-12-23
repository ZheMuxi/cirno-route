import { healthFailure } from './health-errors.mjs';
import { LocalInferenceHealth, isManagedLocal } from './local-health.mjs';
import { healthLabels } from './model-health.mjs';
import { endpointId } from './hard-capabilities.mjs';

function remote(model) {
  const base = model.baseUrl?.replace?.(/\/$/, '');
  if (model.provider === 'openai' && base === 'https://api.openai.com/v1')
    return { list:base + '/models' };
  if (model.provider === 'deepseek' && ['https://api.deepseek.com','https://api.deepseek.com/v1'].includes(base))
    return { list:base + '/models', balance:'https://api.deepseek.com/user/balance' };
  if (model.provider === 'opencode-go' && /^https:\/\/opencode\.ai\/inference\/go\/(?:openai\/v1|anthropic|v1)$/.test(base))
    return { list:'https://opencode.ai/inference/go/v1/models', public:true };
}

function requestHeaders(auth) {
  const headers = new Headers({ Accept:'application/json' });
  if (auth.apiKey) headers.set('authorization', 'Bearer ' + auth.apiKey);
  for (const [k,v] of Object.entries(auth.headers ?? {})) {
    if (typeof v === 'string' && /^(authorization|openai-organization|openai-project)$/i.test(k)) headers.set(k,v);
  }
  return headers;
}

// A failed management API does not prove that inference failed. Use only
// positive auth/billing evidence and complete, well-formed provider lists.
async function get(fetcher, url, headers, signal) {
  const response = await fetcher(url, { method:'GET', headers, signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),
    redirect:'error', credentials:'omit' });
  if (!response.ok) {
    await response.body?.cancel();
    return { failure:healthFailure({ status:response.status }) };
  }
  if (Number(response.headers.get('content-length')) > 4_000_000) {
    await response.body?.cancel();
    return {};
  }
  return { data:await response.json() };
}

export class HealthChecks {
  constructor(health, project, { fetcher = globalThis.fetch, local } = {}) {
    this.health = health;
    this.fetcher = fetcher;
    this.project = project;
    this.local = local;
    this.controller = new AbortController();
    this.pending = new Map();
  }
  checkLocal(model) {
    if (!this.project || !isManagedLocal(model)) return;
    const { signal } = this.controller;
    if (signal.aborted) return;
    const target = this.health.target(model);
    if (this.pending.has(target.endpoint)) return this.pending.get(target.endpoint);
    this.local ??= new LocalInferenceHealth(this.project);
    this.health.note(target,{ kind:'starting' });
    const check = Promise.resolve().then(() => this.local.check(model, { signal }))
      .catch(() => ({ status:'unavailable' })).then(result => {
        if (signal.aborted) return;
        this.health.clear(target,'starting');
        if (result.status === 'ready') {
          this.health.clear(target,'local_offline');
          this.health.note(target,{ kind:'listed' });
        } else this.health.note(target,{ kind:'local_offline' });
      }).finally(() => { if (this.pending.get(target.endpoint) === check) this.pending.delete(target.endpoint); });
    this.pending.set(target.endpoint,check);
    return check;
  }
  record(model, target, result) {
    if (!result) return;
    this.health.observe(target,result);
    if (result.kind === 'local_offline') void this.checkLocal(model);
  }
  async inspect(group, signal, current) {
    const { service, headers, members } = group;
    const active = () => members.filter(({ model, target, revision }) => !signal.aborted && current(model)
      && this.health.target(model).instance === target.instance && this.health.version(target) === revision);
    let reached = false;
    const check = async (url, balance) => {
      const { data, failure } = await get(this.fetcher, url, headers, signal);
      reached = true;
      const live = active();
      if (!live.length) return;
      if (failure) {
        if (!service.public && ['balance','credential'].includes(failure.kind))
          for (const { target } of live) this.health.note(target, failure);
        return;
      }
      if (balance) {
        if (typeof data?.is_available !== 'boolean') return;
        for (const { target } of live) {
          if (data.is_available) this.health.clear(target,'balance');
          else this.health.note(target,{ kind:'balance' });
        }
        return;
      }
      if (!Array.isArray(data?.data) || !data.data.length || data.has_more || data.next || data.next_page
        || data.data.some(m => typeof m?.id !== 'string' || !m.id.trim())) return;
      const listed = new Set(data.data.map(m => m.id));
      for (const { model, target } of live) {
        this.health.clear(target,'network');
        this.health.note(target, { kind:listed.has(model.id) ? 'listed' : 'unlisted' });
      }
    };
    const replies = await Promise.allSettled([check(service.list,false), ...(service.balance ? [check(service.balance,true)] : [])]);
    // Transport-level failure of every check for the origin warrants a brief
    // pause. An unsupported management API or a malformed listing does not.
    if (!reached && replies.every(r => r.status === 'rejected')) {
      const error = replies[0].reason;
      const code = error?.cause?.code ?? error?.code;
      if (error?.name === 'TimeoutError' || /^(?:E(?:CONNRESET|CONNREFUSED|TIMEDOUT|NOTFOUND|AI_AGAIN|HOSTUNREACH)|UND_ERR_CONNECT_TIMEOUT|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED)$/.test(code)) {
        for (const { target } of active()) this.health.note(target, { kind:'network' });
      }
    }
  }
  // Pi's launcher sets PI_OFFLINE to disable SDK catalog refresh. This check
  // uses the project's own switch, like the independent leaderboard sync.
  start(registry, { offline = process.env.CIRNO_HEALTH_OFFLINE === '1' } = {}) {
    if (this.running) return this.running;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    const { signal } = this.controller;
    const models = (registry?.getAvailable?.() ?? []).filter(m => m && (!m.type || m.type === 'chat')
      && m.api !== 'pi-virtual').map(m => ({ ...m }));
    const live = model => !signal.aborted && registry.getAvailable().some(m => endpointId(m) === endpointId(model));
    const groups = new Map();
    const locals = models.filter(isManagedLocal).map(m => this.checkLocal(m));
    const work = models.map(async model => {
      if (isManagedLocal(model) || offline || !registry?.getApiKeyAndHeaders || registry.isUsingOAuth?.(model)) return;
      const service = remote(model);
      // Resolve the local credential binding even for a custom provider. Do
      // not issue HTTP calls to unrecognized endpoints or refresh OAuth here.
      const auth = await registry.getApiKeyAndHeaders(model);
      if (!live(model)) return;
      if (!auth?.ok) {
        if (auth?.ok === false && /no api key|invalid api key|not configured/i.test(auth.error ?? ''))
          this.health.note(this.health.target(model),{ kind:'credential' });
        return;
      }
      const target = this.health.bind(model,auth);
      if (auth.baseUrl && auth.baseUrl !== model.baseUrl) {
        this.health.note(target,{ kind:'address' });
        return;
      }
      this.health.clear(target,'address');
      if (!service) return;
      const headers = service.public ? new Headers() : requestHeaders(auth);
      if (!service.public && !headers.has('authorization')) return;
      const key = service.public ? service.list : JSON.stringify([service.list,target.credential,
        target.account,headers.get('openai-project')]);
      if (!groups.has(key)) groups.set(key,{ service,headers,members:[] });
      groups.get(key).members.push({ model,target,revision:this.health.version(target) });
    });
    const network = Promise.allSettled(work).then(async () => {
      if (!signal.aborted) await Promise.allSettled([...groups.values()].map(g => this.inspect(g,signal,live)));
    });
    const running = Promise.allSettled([network, ...locals]).finally(() => {
      if (this.running === running) this.running = undefined;
    });
    this.running = running;
    return running;
  }
  summary(models, blockedOnly = false) {
    const lines = [];
    for (const model of models) {
      const status = this.health.describe(model);
      if (blockedOnly && status.available) continue;
      const delay = status.retryAfterMs > 0 ? '，约 ' + Math.ceil(status.retryAfterMs/1000) + ' 秒后可重试' : '';
      lines.push(model.provider + '/' + model.id + ' · ' + healthLabels[status.kind] + delay);
    }
    if (blockedOnly) return lines.length ? '暂时跳过\n' + lines.join('\n') : '没有处于冷却期的模型。';
    return '模型健康状态' + (this.running || this.pending.size ? ' · 后台检查中' : '') +
      '（目录列出不保证套餐有权使用）\n' + lines.join('\n');
  }
  async close() {
    this.controller.abort();
    this.running = undefined;
    this.pending.clear();
    await this.local?.close();
    this.local = undefined;
  }
}
