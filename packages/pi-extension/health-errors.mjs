const CANCELLED = /\b(?:aborterror|apiuseraborterror|abort_err|err_canceled|user_cancelled|user_canceled)\b|\buser (?:cancelled|canceled|aborted)\b|\b(?:cancelled|canceled|aborted) by (?:the )?user\b|用户(?:主动)?(?:取消|中止)/i;
const ABORTED = /^(?:cancelled|canceled|aborted)\.?$|\b(?:request|operation) (?:was )?(?:cancelled|canceled|aborted)\b|请求已(?:取消|中止)/i;
const IGNORED = /\b(?:context_length_exceeded|model_context_window_exceeded|request_too_large|content_filter(?:ed)?|content_policy_violation|invalid_(?:parameter|argument|tool_arguments)(?:_error)?|unsupported_(?:parameter|value)|validation_error|PRIVACY_[A-Z_]+)\b|\b(?:context (?:window|length|size) (?:exceeded|exceeds|limit)|exceeds? (?:the )?(?:(?:model'?s|available) )?(?:maximum )?context (?:window|length|size)|(?:input|prompt) (?:is )?too long|prompt exceeds max length|range of input length|(?:unsupported|unknown|unrecognized|invalid|missing required) (?:request )?(?:parameter|argument|field)|does not support (?:tools?|tool calling|function calling|vision|images?|response_format|structured outputs?)|(?:safety|content) (?:filter|policy))\b|(?:上下文|输入|提示词).{0,12}(?:过长|超长|超出.{0,5}限制|长度超限)|(?:参数|字段)(?:无效|错误|不受支持)|不支持(?:该)?(?:参数|字段|工具调用)|内容安全(?:拦截|审核)/i;
const BALANCE = /\b(?:insufficient_(?:quota|credits?|balance|funds)|billing_(?:hard_limit(?:_reached)?|not_active)|(?:credit|balance|budget)_exhausted|out_of_credits)\b|\b(?:insufficient|out of) (?:available )?(?:account |credit |prepaid )?(?:balance|credits?|funds|budget)\b|\b(?:(?:credit|account|prepaid) balance|credits?|billing limit|spending limit|budget) (?:has been |is )?(?:too low|exhausted|depleted|used up|reached|insufficient)\b|\b(?:check|upgrade) your plan and billing details\b|(?:余额|资金|点数|积分|账户额度|账单额度)(?:已)?(?:不足|为零|耗尽|用完)|欠费|(?:消费|账单|充值)额度已达上限/i;
const CREDENTIAL = /\b(?:invalid_api_key|invalid_token|invalid_credentials|expired_token|token_expired|authentication_error|unauthenticated|api_key_(?:invalid|expired|revoked|not_found))\b|\b(?:invalid|expired|revoked|incorrect|missing|unrecognized|inactive) (?:api[ -]?key|auth(?:entication)? token|(?:access |bearer )?token|credentials?)\b|\b(?:api[ -]?key|auth(?:entication)? token|(?:access |bearer )?token|credentials?) (?:has been |is |has )?(?:invalid|expired|revoked|incorrect|not valid)\b|(?:API\s*(?:密钥|Key)|访问令牌|认证令牌|凭据)(?:已)?(?:无效|失效|过期|撤销|错误)|(?:无效|失效|过期|已撤销)的?(?:API\s*(?:密钥|Key)|访问令牌|认证令牌|凭据)|身份验证失败/i;
const PLAN = /\b(?:usage_not_included|model_not_in_plan|plan_not_supported|unsupported_plan|upgrade_required|subscription_required|subscription_sharing_usage_limit_exceeded|usage_limit_reached|gousagelimiterror|freeusagelimiterror)\b|\b(?:chatgpt|subscription|monthly) usage limit\b|\b(?:current |your |free |paid |pro |plus )?(?:plan|subscription|tier) (?:does not|doesn't) (?:support|include|allow)\b|\b(?:not (?:included|available|supported)|unavailable) (?:on|in|for|with|under) (?:your |the |this )?(?:current |free |paid |pro |plus )?(?:plan|subscription|tier)\b|\b(?:requires? (?:an? |the )?(?:paid |pro |plus |higher )?(?:plan|subscription)|upgrade your (?:plan|subscription) to (?:access|use|enable))\b|(?:当前|您的|该)?(?:套餐|订阅|会员等级)(?:暂)?(?:不支持|不包含|无法使用|无权访问|不可用)|(?:不在|未包含在).{0,8}(?:套餐|订阅)|(?:需(?:要)?|必须)(?:开通|升级)(?:至|到)?(?:更高|付费)?(?:套餐|订阅|会员)/i;
const RETIRED = /\b(?:model_(?:not_found|retired|deprecated|decommissioned|deleted|disabled)|deploymentnotfound|deployment_not_found)\b|\b(?:model|deployment)\s+(?:["'`][^"'`\r\n]{1,100}["'`]\s+|[\w./:-]+\s+)?(?:(?:is|was|has been)\s+)?(?:retired|deprecated|decommissioned|discontinued|deleted|removed|no longer (?:available|supported)|not found|does not exist)\b|\bno such model\b|(?:模型|部署).{0,24}(?:已(?:下架|退役|停用|删除)|不存在|未找到)|(?:未找到|不存在的)(?:该|指定)?模型/i;
const AMBIGUOUS_MODEL = /\b(?:does not exist|not found)\s+or\s+(?:you )?(?:do not have|don['’]t have|lack) (?:permission|access)\b|(?:模型.{0,24})?不存在或(?:者)?(?:您|你)?(?:无权|没有权限|无权限)/i;
const RATE = /\b(?:rate_limit(?:_error|_exceeded)?|too_many_requests|resource_exhausted|throttling(?:exception|_error)?)\b|\b(?:too many requests|rate[ -]limit(?:ed|s| exceeded| reached)?|requests? per (?:minute|second) limit)\b|请求(?:过于|太|过)?频繁|请求(?:速率|频率).{0,8}(?:上限|限制|过高)|(?:触发|超过|达到)(?:了)?(?:限流|速率限制)|(?:服务端|接口|请求|模型)?限流/i;
const TIMEOUT = /^time[ -]?out\.?$|\b(?:etimedout|esockettimedout|und_err_(?:connect|headers|body)_timeout|api(?:connection)?timeouterror|timeouterror|deadline_exceeded|request_timeout|gateway_timeout)\b|\b(?:timed out|(?:request|connection|connect|read|upstream|gateway|network|operation|due to) time[ -]?out|deadline exceeded)\b|(?:请求|连接|读取|响应|网关|上游)(?:已)?超时/i;
const REFUSED = /\b(?:econnrefused|connection refused)\b|拒绝连接|连接被拒绝/i;
const TRANSIENT = /\b(?:overloaded_error|server_busy|service_unavailable|internal_server_error|internal_error|econnreset|eai_again|und_err_socket)\b|\b(?:overloaded|service unavailable|internal server error|bad gateway|temporarily unavailable|server(?:s are)? (?:currently )?busy|socket hang up|connection reset)\b|(?:服务|服务器|系统)(?:暂时不可用|繁忙|过载)|上游服务异常/i;

const STATUS_PREFIX = /^(?:(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+error)?\s+|request failed with status code\s+)?([45]\d\d)\b|[\w][\w .:/-]{0,70}\(([45]\d\d)\):)\s*:?\s*/i;
const LOOPBACK = /^(?:127(?:\.(?:\d{1,2}|1\d\d|2[0-4]\d|25[0-5])){3}|localhost\.?|\[?::1\]?)$/i;
const REFUSED_HOST = /\b(?:ECONNREFUSED|connection refused(?: for)?)\s+(\[[\da-f:]+\]|[\w.-]+|::1)(?=:\d|\s|$)/i;
const HTTP_ERROR = /^[45]\d\d$/;
const nonErrorHttp = value => (typeof value === 'number' || typeof value === 'string') && /^[23]\d\d$/.test(value);

function errorObject(value) {
  // Pi adapters can preserve failed HTTP bodies inside a formatted error string.
  if (typeof value !== 'string' || value.length > 8192) return undefined;
  const body = value.trim().replace(STATUS_PREFIX, '');
  const start = body.indexOf('{');
  if (start < 0 || start > 120 || !/^(?:[\w .-]+:\s*)?\{/.test(body)) return undefined;
  try { return JSON.parse(body.slice(start)); } catch { return undefined; }
}

function failureEvidence(error) {
  const response = error?.response ?? error?.$response;
  const diagnostic = Array.isArray(error?.diagnostics)
    ? error.diagnostics.findLast(entry => entry?.type === 'pi_messages_response_failure')
    : undefined;
  const sources = new Set();
  const messages = [];
  const signals = [];
  const structuredStatus = [error?.status, error?.statusCode, response?.status, response?.statusCode,
    error?.$metadata?.httpStatusCode, diagnostic?.details?.status];
  const bodies = structuredStatus.some(nonErrorHttp) ? [] : [response?.data, response?.body, error?.body];
  for (const source of [error, error?.cause, error?.cause?.cause, diagnostic?.error, diagnostic?.details,
    ...bodies]) {
    const parsed = errorObject(source) ?? source;
    if (parsed !== source) messages.push(source);
    for (const item of [parsed, parsed?.error, parsed?.error?.error]) {
      if (item == null || sources.has(item)) continue;
      sources.add(item);
      for (const value of [typeof item === 'string' ? item : undefined, item.message, item.errorMessage]) {
        if (typeof value !== 'string') continue;
        const message = value.slice(0, 8192);
        const body = errorObject(value);
        messages.push(message);
        if (!body) signals.push(message);
        if (body) {
          for (const part of [body, body.error, body.error?.error]) {
            if (part == null) continue;
            sources.add(part);
            structuredStatus.push(part.status, part.statusCode);
            signals.push(part.code, part.type, part.status, part.message);
          }
        }
      }
      if (typeof item === 'object') {
        structuredStatus.push(item.status, item.statusCode);
        signals.push(item.name, item.code, item.type, item.status);
      }
    }
  }
  const status = [...structuredStatus, ...messages.map(message => STATUS_PREFIX.exec(message)?.slice(1).find(Boolean))]
    .find(value => (typeof value === 'number' || typeof value === 'string') && HTTP_ERROR.test(value));
  return { status: Number(status), sources: [...sources], signals: signals.filter(value => typeof value === 'string') };
}

function urlHost(value) {
  if (typeof value !== 'string') return undefined;
  try { return new URL(value).hostname; } catch { return undefined; }
}

function localRefusal(sources, signals) {
  const address = sources.find(item => typeof item?.address === 'string')?.address
    ?? signals.map(text => REFUSED_HOST.exec(text)?.[1]).find(Boolean);
  if (address) return LOOPBACK.test(address);
  for (const text of signals) {
    if (!REFUSED.test(text)) continue;
    const url = /\bhttps?:\/\/[^\s"'<>]+/i.exec(text)?.[0];
    const host = urlHost(url);
    if (host) return LOOPBACK.test(host);
  }
  for (const item of sources) {
    if (typeof item?.hostname === 'string') return LOOPBACK.test(item.hostname);
    for (const value of [item?.url, item?.baseUrl]) {
      const host = urlHost(value);
      if (host) return LOOPBACK.test(host);
    }
  }
  return signals.some(text => REFUSED.test(text)
    && /(?:^|\s|[(["'])(?:localhost\.?|127(?:\.\d{1,3}){3}|\[::1\])(?=:\d|[\s/\])"']|$)/i.test(text));
}

const QUANTITY = '(?:\\d+(?:\\.\\d+)?|\\.\\d+)';
const UNIT = '(?:毫秒|秒钟?|分钟|分(?!钟)|小时|时(?!间)|天|milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)';
const PART = `${QUANTITY}\\s*${UNIT}(?![a-z])`;
const DURATION = `(?:${PART})(?:(?:\\s*(?:,|、|and|又)?\\s*)${PART}){0,3}`;
const COMPLETE_DURATION = new RegExp(`^${DURATION}$`, 'i');
const DURATION_PART = new RegExp(`(${QUANTITY})\\s*(${UNIT})(?![a-z])`, 'gi');
const NUMBER = new RegExp(`^${QUANTITY}$`);
const RETRY_TEXT = [
  new RegExp(`\\b(?:retry|try again)\\s+(?:in|after)\\s+~?\\s*(${DURATION})`, 'i'),
  new RegExp(`\\bserver requested\\s+(${DURATION})\\s+retry delay\\b`, 'i'),
  new RegExp(`(?:在|等待)\\s*(${DURATION})\\s*(?:以后|后)?\\s*(?:再试|再重试|重试|再尝试)`, 'i'),
  new RegExp(`(?:^|[^\\d.+-])(${DURATION})\\s*(?:以后|后)\\s*(?:再试|再重试|重试|再尝试)`, 'i'),
  new RegExp(`(?:重试间隔|重试延迟|重试需等待)\\s*[：:]?\\s*(${DURATION})`, 'i'),
];

function durationMs(value) {
  if (typeof value !== 'string' || !COMPLETE_DURATION.test(value.trim())) return undefined;
  let result = 0;
  for (const [, amount, unit] of value.matchAll(DURATION_PART)) {
    const factor = /^(毫秒|ms|msec|millisecond)/i.test(unit) ? 1 : /^(秒|s)/i.test(unit) ? 1000
      : /^(分|m)/i.test(unit) ? 60000 : /^(小?时|h)/i.test(unit) ? 3600000 : 86400000;
    result += Number(amount) * factor;
  }
  return validDelay(result);
}

function validDelay(value) {
  return Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? Math.ceil(value) : undefined;
}

function numeric(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && NUMBER.test(value.trim())) return Number(value);
  return NaN;
}

function dateDelay(value, now) {
  if (typeof value !== 'string') return undefined;
  const date = value.trim();
  if (/^[A-Za-z]{3,9}, ?\d{1,2}[ -][A-Za-z]{3}[ -]\d{2,4} \d\d:\d\d:\d\d GMT$/i.test(date)
    || /^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(date)) {
    return validDelay(Date.parse(date) - now);
  }
  if (/^[A-Za-z]{3} [A-Za-z]{3} {1,2}\d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(date)) {
    return validDelay(Date.parse(`${date} GMT`) - now);
  }
}

function resetDelay(value, now, absolute = false) {
  const number = numeric(value);
  if (!Number.isFinite(number)) return durationMs(value) ?? dateDelay(value, now);
  if (number >= 1e12) return validDelay(number - now);
  if (absolute || number >= 1e9) return validDelay(number * 1000 - now);
  return validDelay(number * 1000);
}

const RESET_HEADERS = ['x-ratelimit-reset', 'ratelimit-reset', 'x-rate-limit-reset', 'x-ratelimit-reset-after', 'x-ratelimit-reset-requests',
  'x-ratelimit-reset-tokens', 'anthropic-ratelimit-requests-reset', 'anthropic-ratelimit-tokens-reset'];

function retryDelay(error, sources, signals, now) {
  for (const item of sources) {
    const delay = validDelay(numeric(item?.retryAfterMs ?? item?.retry_after_ms));
    if (delay !== undefined) return delay;
  }
  for (const headers of [error?.headers, error?.response?.headers, error?.$response?.headers,
    ...sources.map(item => item?.headers)]) {
    if (!headers || typeof headers !== 'object') continue;
    const get = typeof headers.get === 'function' ? name => headers.get(name)
      : name => Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
    const after = get('retry-after');
    const resetMs = numeric(get('x-ratelimit-reset-ms'));
    const delay = validDelay(numeric(get('retry-after-ms'))) ?? validDelay(numeric(get('x-ms-retry-after-ms')))
      ?? validDelay(numeric(after) * 1000) ?? dateDelay(after, now)
      ?? validDelay(resetMs >= 1e12 ? resetMs - now : resetMs)
      ?? RESET_HEADERS.map(name => resetDelay(get(name), now)).find(value => value !== undefined);
    if (delay !== undefined) return delay;
  }
  for (const item of sources) {
    const after = item?.retryAfter ?? item?.retry_after ?? item?.resets_in_seconds ?? item?.resetAfter;
    const retryInfo = Array.isArray(item?.details)
      ? item.details.find(detail => detail?.['@type'] === 'type.googleapis.com/google.rpc.RetryInfo')
      : undefined;
    const delay = validDelay(numeric(after) * 1000) ?? durationMs(after) ?? dateDelay(after, now)
      ?? resetDelay(item?.resetAt ?? item?.reset_at ?? item?.resets_at, now, true) ?? durationMs(retryInfo?.retryDelay);
    if (delay !== undefined) return delay;
  }
  for (const text of signals) {
    const after = /\bretry-after\s*:\s*([^\r\n]+)/i.exec(text)?.[1]?.trim();
    const delay = validDelay(numeric(after) * 1000) ?? dateDelay(after, now)
      ?? RETRY_TEXT.map(pattern => durationMs(pattern.exec(text)?.[1])).find(value => value !== undefined);
    if (delay !== undefined) return delay;
  }
}

/** Classify a failed Pi assistant message or transport error without retaining its contents. */
export function healthFailure(error, now = Date.now()) {
  if (error?.stopReason !== undefined && error.stopReason !== 'error') return { kind: 'ignored' };
  if (error?.role !== undefined && error.role !== 'assistant') return { kind: 'ignored' };
  if (error?.aborted === true || error?.cancelled === true || error?.canceled === true) return { kind: 'ignored' };
  // An established HTTP stream can still end with a Pi error event.
  if (error?.stopReason !== 'error' && !(error instanceof Error)
    && [error?.status, error?.statusCode, error?.response?.status].some(nonErrorHttp)) {
    return { kind: 'ignored' };
  }
  const { status, sources, signals } = failureEvidence(error);
  const matches = pattern => signals.some(text => pattern.test(text));
  if (status === 499 || matches(CANCELLED)) return { kind: 'ignored' };
  const timeout = [408, 504, 522, 524].includes(status) || matches(TIMEOUT);
  if (!timeout && matches(ABORTED)) return { kind: 'ignored' };
  if (status === 402 || matches(BALANCE)) return { kind: 'balance' };
  if (status === 401 || matches(CREDENTIAL)) return { kind: 'credential' };
  const plan = matches(PLAN);
  if (!plan && matches(RETIRED) && !matches(AMBIGUOUS_MODEL)) return { kind: 'retired' };
  if (status === 413 || matches(IGNORED)) return { kind: 'ignored' };
  let kind = 'unknown';
  if (plan) kind = 'plan';
  else if (status === 429 || matches(RATE)) kind = 'rate';
  else if (timeout) kind = 'timeout';
  else if (matches(REFUSED) && localRefusal(sources, signals)) return { kind: 'local_offline' };
  else if (status >= 500 || matches(TRANSIENT)) kind = 'transient';
  else if (status === 400 || status === 422) kind = 'ignored';
  if (kind === 'unknown' || kind === 'ignored') return { kind };
  const retryAfterMs = retryDelay(error, sources, signals, now);
  return retryAfterMs === undefined ? { kind } : { kind, retryAfterMs };
}
