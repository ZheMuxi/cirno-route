import { createHash } from 'node:crypto';
import snapshot from '../../config/model-capabilities.json' with { type: 'json' };
import taxonomy from '../../src/cirno_route/resources/task-profile-v1.json' with { type: 'json' };

export const HARD = taxonomy.requirements;
export const checkedAt = snapshot.checked_at;
const labels = { tools:'工具调用', web:'联网', vision:'视觉', structured_output:'结构化输出', long_context:'长上下文' };
const origins = { api:'接口实测', provider:'服务商文档', vendor:'厂商文档', search:'DeepSeek 补查',
  registry:'Pi 接口限制', runtime:'本轮执行限制', configured:'配置资料', none:'无依据' };
const names = { supported:'支持', unsupported:'不支持', unknown:'未知' };
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const plain = x => x && typeof x === 'object' && !Array.isArray(x);
const stateOf = value => value === true || value === 'supported' ? 'supported'
  : value === false || value === 'unsupported' ? 'unsupported' : 'unknown';
export const endpointId = m => digest([m.provider, m.id, m.api, m.baseUrl]);
// A legacy hard flag with a cited URL has at most vendor-document priority.
const priority = { api:4, provider:3, vendor:2, configured:2, search:1, none:0 };
const webTool = name => /^(?:web|browse|browser)$|(?:^|[_-])(?:web[_-]?(?:search|fetch|browse)|search[_-]?(?:internet|web)|internet[_-]?search)(?:$|[_-])/i.test(name);

export function trustedLink(url) {
  if (typeof url !== 'string' || /[\s\\\x00-\x1f\x7f]/.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash
      && !/artificial[\W_]*analysis/i.test(url) && url.length <= 2048;
  } catch { return false; }
}

function add(table, source, data, url) {
  if (!plain(data)) return;
  for (const name of HARD) {
    const state = stateOf(data[name]);
    if (state === 'unknown') continue;
    const old = table[name];
    // Evidence order is independent of roster order. Explicit denial wins a tie.
    if (priority[source] < priority[old.source]
      || (priority[source] === priority[old.source] && old.state === 'unsupported')) continue;
    table[name] = { state, source, ...(url ? { url } : {}) };
  }
}

const errorTerms = {
  tools: 'tools?|tool[ _-]?call(?:ing|s)?|function[ _-]?call(?:ing|s)?|工具调用|函数调用',
  web: 'web[ _-]?(?:search|browsing)|联网(?:搜索)?',
  vision: 'image[ _-]?(?:url|inputs?|s)?|vision|图片输入|图像输入|视觉',
  structured_output: 'response_format|structured[ _-]?outputs?|json[ _-]?(?:mode|schema)|结构化输出',
};
function rejectedFeature(message) {
  // Only capability-specific client errors qualify. Quotas, malformed arguments,
  // transport errors and ordinary model prose provide no capability evidence.
  if (typeof message !== 'string' || !/^(?:HTTP\s+|[^\n]{0,50}\()?(400|422)\b/i.test(message)) return;
  const text = message.slice(0, 2000).replace(/["'’\x60]/g, '');
  for (const [name, terms] of Object.entries(errorTerms)) {
    const feature = '(?:' + terms + ')';
    // Do not confuse image generation, limits on particular arguments or
    // unsupported feature combinations with a blanket endpoint rejection.
    const rejection = new RegExp('(?:(?:does not support|doesnt support|(?<!并非|不是)不支持|unsupported parameter:)\\s*'
      + feature + '(?![a-z0-9_-]|\\.[a-z])|(?:^|[^a-z0-9_-])' + feature
      + '\\s*(?:(?:is|are)\\s+)?(?:not supported|unsupported|不支持))'
      + '(?!\\s*(?:generation|output|size|type|when|while|with\\b|in combination|of type|生成|大小|格式|同时))', 'i');
    if (rejection.test(text)) return name;
  }
}

// One table per concrete API binding. Do not persist responses, credentials or request URLs.
export class HardCapabilities {
  constructor(config = {}, documents = snapshot.sources) {
    this.config = config;
    this.documents = documents;
    this.observed = new Map();
    this.latest = new Map();
    this.revision = 0;
  }
  observe(model, message) {
    if (!model || message?.role !== 'assistant' || message.provider !== model.provider || message.model !== model.id
      || (message.api && message.api !== model.api)) return;
    const key = endpointId(model);
    const data = { ...this.observed.get(key) };
    if (message.stopReason === 'toolUse' && Array.isArray(message.content)
        && message.content.some(c => c?.type === 'toolCall' && c.name && plain(c.arguments))) data.tools = true;
    else if (message.stopReason === 'error') {
      const name = rejectedFeature(message.errorMessage);
      if (name) data[name] = false;
    }
    if (Object.keys(data).some(name => data[name] !== this.observed.get(key)?.[name])) {
      this.observed.set(key, data);
      this.revision++;
    }
  }
  recordLookup(endpoint, name, state, url) {
    const key = endpoint + '/' + name;
    const previous = this.latest.get(key);
    if (previous && previous.state !== state) this.revision++;
    if (state === 'unknown') this.latest.delete(key);
    else if (trustedLink(url)) this.latest.set(key, { state, url, source:'search' });
  }
  table(m, includeLastLookup = true) {
    const values = Object.fromEntries(HARD.map(k => [k, { state:'unknown', source:'none' }]));
    const row = this.config.models?.[m.provider + '/' + m.id];
    for (const doc of this.documents) {
      if (doc?.provider !== m.provider || doc.api !== m.api || doc.base_url !== m.baseUrl
        || !Array.isArray(doc.models) || !doc.models.includes(m.id)
        || !['provider','vendor'].includes(doc.source) || !trustedLink(doc.url)) continue;
      add(values, doc.source, doc.hard, doc.url.replace('{model}', m.id));
    }
    if (trustedLink(row?.source_url) && (!row.api || row.api === m.api)
        && (!row.base_url || row.base_url === m.baseUrl)) {
      add(values, ['provider','vendor'].includes(row.source) ? row.source : 'configured', row.hard, row.source_url);
    }
    const tested = row?.api_verified;
    if (tested?.api && tested.api === m.api && tested.base_url && tested.base_url === m.baseUrl) {
      add(values, 'api', tested.hard);
    }
    const endpoint = endpointId(m);
    for (const [name, value] of Object.entries(this.observed.get(endpoint) ?? {})) {
      values[name] = { state:stateOf(value), source:'api' };
    }
    if (includeLastLookup) for (const name of HARD) {
      const last = this.latest.get(endpoint + '/' + name);
      if (values[name].state === 'unknown' && last) values[name] = last;
    }
    return values;
  }
  effective(m, { activeTools = [], worker = false, contextTokens = 0 } = {}) {
    // Search expiry is owned by the Python cache. Never authorize from a UI snapshot.
    const table = this.table(m, false);
    const block = (name, source) => {
      if (table[name].state !== 'unsupported') table[name] = { state:'unsupported', source };
    };
    // Execution limits can restrict a capable model, never grant a model a feature.
    if (Array.isArray(m.input) && !m.input.includes('image')) block('vision', 'registry');
    if (Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0) {
      if (m.contextWindow < (contextTokens || 32768)) block('long_context', 'registry');
    } else if (contextTokens && table.long_context.state !== 'unsupported') {
      table.long_context = { state:'unknown', source:'none' };
    }
    if (!activeTools.length) block('tools', 'runtime');
    if (worker) block('vision', 'runtime');
    const native = this.nativeWeb(m);
    if (worker || (!native && (!activeTools.some(webTool) || table.tools.state === 'unsupported'))) block('web', 'runtime');
    return table;
  }
  nativeWeb(m) {
    const policy = this.config.models?.[m.provider + '/' + m.id];
    return policy?.native_web === true && policy.api === m.api && policy.base_url === m.baseUrl
      && !!policy.api && !!policy.base_url;
  }
  stillEligible(model, row, options) {
    if (!row || row.hard_ok === false || (row.endpoint && row.endpoint !== endpointId(model))) return false;
    if (!row.required?.length) return true;
    const live = this.effective(model, { ...options, contextTokens:row.context_tokens });
    return row.required.every(name => {
      const state = live[name]?.state;
      if (state === 'unsupported') return false;
      if (state === 'supported') return true;
      const last = this.latest.get(endpointId(model) + '/' + name);
      return last?.state === 'supported' && row.capabilities?.[name]?.source === 'search'
        && row.capabilities[name].state === 'supported';
    });
  }
}

export function hardFlags(table) {
  return Object.fromEntries(HARD.map(name => [name, table[name].state === 'unknown' ? null : table[name].state === 'supported']));
}

export function capabilitySummary(table, required = HARD) {
  return required.map(name => {
    const fact = table[name];
    return labels[name] + ' ' + names[fact.state] + '（' + origins[fact.source] + '）';
  }).join(' · ');
}

export function enforceCapabilities(row, table, requirements) {
  const missing = requirements.filter(name => table[name]?.state !== 'supported');
  return { ...row, capabilities:table, required:[...requirements], missing_requirements:missing,
    hard_ok:row.hard_ok !== false && missing.length === 0 };
}
