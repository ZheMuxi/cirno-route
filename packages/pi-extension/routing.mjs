import { endpointId } from './hard-capabilities.mjs';
import { suitable } from './pricing.mjs';

export class RoutingError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export const sameModel = (a, b) => !!a && !!b && a.provider === b.provider && a.id === b.id
  && a.api === b.api && a.baseUrl === b.baseUrl;

// Called only for an enabled ordinary user turn, never by /classify.
export async function switchRecommendedModel(result, options) {
  if (options.signal?.aborted || !options.isActive()) return { status: 'skipped' };
  const route = result.routing;
  const row = result.candidates.find(c => c.candidate_id === route?.recommended_candidate_id);
  if (!suitable(result, row)
      || row.provider !== route.provider || row.model !== route.model) {
    throw new RoutingError('ROUTER_NO_SUITABLE_MODEL');
  }
  return switchTargetModel({ provider: row.provider, model: row.model,
    price_preference: route.price_preference, reason: route.reason }, options, row.endpoint);
}

export async function switchHabitModel(hit, pricePreference, options) {
  if (!Number.isInteger(hit?.count) || !Number.isInteger(hit?.threshold) || hit.threshold < 1 || hit.count < hit.threshold) {
    throw new RoutingError('HABIT_NOT_READY');
  }
  return switchTargetModel({ provider:hit.provider, model:hit.model,
    price_preference:pricePreference, reason:'habit', source:'habit' }, options);
}

export async function switchPreferredModel(selection, pricePreference, options) {
  const expected = selection.model;
  const guard = model => sameModel(model, expected) && selection.isCurrent(model);
  return switchTargetModel({ provider: expected.provider, model: expected.id,
    price_preference: pricePreference, reason: selection.kind, source: 'preference' }, {
    ...options, getModels: () => options.getModels().filter(guard),
    isAvailable: async m => await options.isAvailable(m) && guard(m),
    eligibleAfterSwitch: model => guard(model) && (!options.eligibleAfterSwitch || options.eligibleAfterSwitch(model)),
  });
}

async function switchTargetModel(target, {
  getModels, getModel, setModel, isAvailable, isActive, signal, abort, state, eligibleAfterSwitch,
}, endpoint) {
  const active = () => !signal?.aborted && isActive();
  if (!active()) return { status: 'skipped' };
  const model = getModels().find(m => m.provider === target.provider && m.id === target.model
    && (endpoint == null || endpointId(m) === endpoint));
  if (!model) throw new RoutingError('ROUTER_MODEL_UNAVAILABLE');
  const expected = { ...model };
  const registered = () => getModels().some(m => sameModel(m, expected));
  const initial = getModel();
  const initialSnapshot = initial && { ...initial };
  let available = false;
  try {
    available = await isAvailable(model);
  } catch { /* Do not expose provider errors. */ }
  if (!active()) return { status: 'skipped' };
  if (!available || !sameModel(model, expected) || !registered()) throw new RoutingError('ROUTER_MODEL_UNAVAILABLE');
  const outcome = { ...target, provider: model.provider, model: model.id };
  const previous = getModel();
  if ((previous || initial) && !sameModel(previous, initialSnapshot)) return { status: 'skipped' };
  if (sameModel(previous, expected)) {
    if (eligibleAfterSwitch && !eligibleAfterSwitch(previous)) throw new RoutingError('ROUTER_MODEL_UNAVAILABLE');
    return { ...outcome, status: 'unchanged' };
  }
  // Model selection can await authentication. If cancellation/settings changes arrive meanwhile,
  // undo only our own selection; never replace a newer manual selection with the old model.
  state.restoreModel = previous;
  state.switchingTo = model;
  let switched = false;
  try {
    switched = await setModel(model);
  } catch {
    // Some SDK errors can happen after model state changed. Restore below before falling back.
  } finally {
    state.switchingTo = null;
  }
  const current = getModel();
  if (!active() || !switched || !sameModel(current, expected) || !registered()
      || (eligibleAfterSwitch && !eligibleAfterSwitch(current))) {
    const newerSelectionIsCurrent = state.restoreModel !== previous && sameModel(current, state.restoreModel);
    if (!newerSelectionIsCurrent && (sameModel(current, expected) || current === model)
        && !await restoreSelection({ getModel, setModel, state }, previous, initialSnapshot)) {
      abort();
      throw new RoutingError('ROUTER_RESTORE_FAILED');
    }
    if (!active()) return { status: 'skipped' };
    throw new RoutingError('ROUTER_SWITCH_FAILED');
  }
  return { ...outcome, status: 'switched' };
}

async function restoreSelection({ getModel, setModel, state }, previous, initialSnapshot) {
  let restore = state.restoreModel;
  while (restore) {
    const expected = restore === previous ? initialSnapshot : { ...restore };
    const requested = sameModel(restore, expected) ? restore : expected;
    let restored = false;
    state.switchingTo = requested;
    try { restored = await setModel(requested); }
    catch { /* A newer manual choice may already be active. */ }
    finally { state.switchingTo = null; }
    const current = getModel();
    const latest = state.restoreModel;
    if (latest !== restore && sameModel(current, latest)) return true;
    if (!sameModel(current, expected)) return false;
    if (latest === restore) return restored;
    restore = latest;
  }
  return false;
}
