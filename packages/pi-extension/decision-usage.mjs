import { resolvePrice } from './pricing.mjs';

const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const priceRate = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100000;

export function usageOf(message, book, now = new Date()) {
  const usage = message?.usage ?? {};
  const input = tokenCount(usage.input), output = tokenCount(usage.output);
  const cacheRead = tokenCount(usage.cacheRead), cacheWrite = tokenCount(usage.cacheWrite);
  const counts = [input, output, cacheRead, cacheWrite];
  // Pi already excludes both cache buckets from input and includes reasoning in output.
  const sum = counts.reduce((total, value) => total + (value ?? 0), 0);
  const complete = counts.every(value => value !== null) && Number.isSafeInteger(sum);
  const reported = tokenCount(usage.totalTokens);
  const tokens = reported > 0 && reported >= sum ? reported : complete && sum > 0 ? sum : null;
  // Providers initialize usage to all zeros before streaming. A zero-only report
  // cannot establish consumption, even if the request itself finished.
  const result = sum > 0 ? { input, output, cacheRead, cacheWrite, tokens, usd: null }
    : { input: null, output: null, cacheRead: null, cacheWrite: null, tokens, usd: null };

  if (!book?.models || typeof message?.provider !== 'string' || typeof message?.model !== 'string') return result;
  const price = resolvePrice(book, message.provider, message.model, now);
  if (price.status !== 'known' || !priceRate(price.input_per_million) || !priceRate(price.output_per_million)) return result;
  // Effective prices identify verified local deployments explicitly. Their API
  // fee is zero, even when their backend does not report token usage.
  if (price.source === 'local' && price.input_per_million === 0 && price.output_per_million === 0
    && price.cache_read_per_million === 0) {
    result.usd = 0;
    return result;
  }
  if (!['official', 'reference', 'user'].includes(price.source) || !complete || tokens === null || tokens !== sum) return result;
  // The price book has no cache-write quote. A missing rate for consumed tokens
  // makes a complete cost estimate unavailable. Pi's own cost is deliberately ignored.
  if (cacheWrite > 0 || (cacheRead > 0 && !priceRate(price.cache_read_per_million))) return result;
  result.usd = (input * price.input_per_million + output * price.output_per_million
    + (cacheRead > 0 ? cacheRead * price.cache_read_per_million : 0)) / 1000000;
  return result;
}
