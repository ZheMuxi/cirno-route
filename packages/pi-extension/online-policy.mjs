// The prediction is a quality estimate. Optimism is used only for a bounded
// challenger, never to clear a hard requirement or win an ordinary price tie.
export const ONLINE_POLICY = 'linucb-price-v3';

export function explorationAlpha(count, ceiling = 0.4) {
  const factor = count < 3 ? 1 : count < 6 ? 0.75 : count < 16 ? 0.5 : count < 31 ? 0.25 : 0.125;
  return Math.round(ceiling * factor * 1e6) / 1e6;
}

export function scheduledTrial(progress, count, interval, globalInterval) {
  if (!interval) return null;
  const same = progress.contextCount + 1, all = progress.globalCount + 1;
  if (progress.lastGlobalTrial != null && all - progress.lastGlobalTrial < 2) return null;
  if (same % interval === 0) return 'periodic';
  if (count < 6 && same % 3 === 0) return 'cold';
  // Count mixed workloads even when no single task type reaches its interval.
  if (globalInterval && all > same && all % globalInterval === 0
    && (progress.lastGlobalTrial == null || all - progress.lastGlobalTrial >= 3)) return 'global';
  return null;
}

export function recentRejection(arm, turns) {
  if (arm?.lastNegativeContextCount == null) return false;
  const age = turns - arm.lastNegativeContextCount;
  return age >= 0 && age < (arm.consecutiveHumanNegative >= 2 ? 3 : 1);
}

export const modelCost = row => row.pricing.status === 'known'
  ? row.pricing.estimated_cost ?? row.pricing.comparison_cost : Infinity;
const finiteCost = row => Number.isFinite(modelCost(row));
const save30 = (lower, higher) => higher > 0 && lower <= higher * 0.7 + Number.EPSILON * higher;
const optimistic = r => r.online?.ucb_score ?? r.quality_level;

// All rows passed the same hard requirements. Return the full peer group so
// the existing session rotation can break ties without a provider/ID bias.
function bestBy(rows, metric, maximum = true) {
  const value = (maximum ? Math.max : Math.min)(...rows.map(metric));
  return rows.filter(r => metric(r) === value);
}

function normal(rows, mode) {
  const quality = r => r.quality_level;
  const top = bestBy(rows, quality);
  const highest = quality(top[0]);
  const known = top.filter(finiteCost);
  if (mode === 'cheap') {
    const affordable = rows.filter(r => finiteCost(r) && quality(r) >= Math.max(5, highest - 1.5));
    if (affordable.length) return { pool:bestBy(bestBy(affordable, modelCost, false), quality), reason:'CHEAPEST_SUITABLE' };
  }
  if (!known.length) return { pool:top, reason:'PRICE_UNKNOWN_QUALITY_ONLY' };
  if (mode === 'premium') return { pool:bestBy(known, modelCost), reason:'QUALITY_FIRST_EXPENSIVE_TIE' };
  const lowest = bestBy(known, modelCost, false);
  if (mode === 'cheap') return { pool:lowest, reason:'QUALITY_FIRST' };
  const base = modelCost(lowest[0]);
  const options = rows.filter(r => finiteCost(r) && quality(r) >= Math.max(5, highest - 0.5)
    && save30(modelCost(r), base));
  if (options.length) return { pool:bestBy(bestBy(options, modelCost, false), quality),
    reason:'LARGE_SAVING_WITH_SMALL_QUALITY_GAP' };
  // Rotate tied leaders within the cheapest price band, excluding anyone
  // for whom the cheapest peer already represents a material saving.
  return { pool:known.filter(r => !save30(base, modelCost(r))), reason:'QUALITY_FIRST' };
}

function withinBudget(row, leader, mode, report) {
  const maxExtra = report.max_extra_usd ?? 0;
  const cost = modelCost(row), base = modelCost(leader);
  if (!Number.isFinite(cost) || !Number.isFinite(base)) return false;
  if (!base) return cost <= Math.min(maxExtra, report.zero_max_usd ?? 0);
  const multiplier = mode === 'cheap' ? 1.2 : mode === 'balanced' ? 3 : Infinity;
  return cost <= Math.min(base * multiplier, base + maxExtra) + Number.EPSILON * base;
}

export function onlineChoice(rows, report, mode, allowTrial, breakTie) {
  if (!rows.length) return { selected:null, peers:[], reason:'NO_SUITABLE_CANDIDATE' };
  const { pool, reason } = normal(rows, mode);
  const leader = breakTie(pool);
  const standard = { selected:leader, peers:pool, reason };
  if (!allowTrial || !report.trial_due || !report.alpha || report.warning || !finiteCost(leader)) return standard;
  const rejected = leader.online?.rejected;
  const trigger = rejected ? 'negative' : report.trial_trigger;
  if (!trigger) return standard;
  // A new context may not have any labels. An already-used arm is still a
  // useful baseline; an untouched one does not need to be displaced.
  if (!rejected && !leader.online?.selections && !leader.online?.context_count) return standard;
  const challengers = rows.filter(r => {
    const a = r.online;
    if (r === leader || !a || a.rejected || a.uncertainty == null
      || !withinBudget(r, leader, mode, report)) return false;
    // Give unfamiliar candidates the benefit of uncertainty, without repeatedly
    // trying known poor performers or displacing a much stronger incumbent.
    if (a.context_count && a.mean < 0.5) return false;
    if (!rejected && (a.context_count >= 2 || a.recent_trial
      || (a.context_count >= leader.online.context_count && a.selections >= leader.online.selections))) return false;
    return optimistic(r) + (rejected ? 2 : 1) >= leader.quality_level;
  });
  if (!challengers.length) return standard;
  // Prioritise new evidence at cold start. Negative feedback can instead
  // recover a previously successful alternative.
  let peers = rejected ? challengers : bestBy(challengers, r => r.online.context_count, false);
  if (!rejected) peers = bestBy(peers, r => r.online.selections, false);
  if (mode === 'cheap') peers = bestBy(peers, modelCost, false);
  peers = bestBy(peers, optimistic);
  peers = bestBy(peers, modelCost, mode === 'premium');
  return { selected:breakTie(peers), peers, reason:'BOUNDED_CONTEXT_TRIAL', trigger };
}
