export class RoutingError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export const sameModel = (a, b) => !!a && !!b && a.provider === b.provider && a.id === b.id;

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
    price_preference: route.price_preference, reason: route.reason }, options);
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
  const guard = model => model && model.provider === expected.provider && model.id === expected.id &&
    model.api === expected.api && model.baseUrl === expected.baseUrl && selection.isCurrent(model);
  return switchTargetModel({ provider: expected.provider, model: expected.id,
    price_preference: pricePreference, reason: selection.kind, source: 'preference' }, {
    ...options, getModels: () => options.getModels().filter(m => m.provider === expected.provider && m.id === expected.id && guard(m)),
    isAvailable: async m => await options.isAvailable(m) && guard(m),
    eligibleAfterSwitch: guard,
  });
}

async function switchTargetModel(target, {
  getModels, getModel, setModel, isAvailable, isActive, signal, abort, state, eligibleAfterSwitch,
}) {
  const active = () => !signal?.aborted && isActive();
  if (!active()) return { status: 'skipped' };
  const model = getModels().find(m => m.provider === target.provider && m.id === target.model);
  if (!model) throw new RoutingError('ROUTER_MODEL_UNAVAILABLE');
  try {
    if (!await isAvailable(model)) throw new RoutingError('ROUTER_MODEL_UNAVAILABLE');
  } catch { throw new RoutingError('ROUTER_MODEL_UNAVAILABLE'); }
  if (!active()) return { status: 'skipped' };
  const outcome = { ...target, provider: model.provider, model: model.id };
  if (sameModel(getModel(), model)) {
    if (eligibleAfterSwitch && !eligibleAfterSwitch(getModel())) throw new RoutingError('ROUTER_MODEL_UNAVAILABLE');
    return { ...outcome, status: 'unchanged' };
  }
  // Model selection can await authentication. If cancellation/settings changes arrive meanwhile,
  // undo only our own selection; never replace a newer manual selection with the old model.
  state.restoreModel = getModel();
  state.switchingTo = model;
  let switched = false;
  try {
    switched = await setModel(model);
  } catch {
    // Some SDK errors can happen after model state changed. Restore below before falling back.
  } finally {
    state.switchingTo = null;
  }
  if (!active() || !switched || !sameModel(getModel(), model) || (eligibleAfterSwitch && !eligibleAfterSwitch(getModel()))) {
    if (sameModel(getModel(), model)) {
      const previous = state.restoreModel;
      state.switchingTo = previous;
      let restored = false;
      try { restored = !!previous && await setModel(previous) && sameModel(getModel(), previous); }
      catch {} finally { state.switchingTo = null; }
      if (!restored) {
        abort();
        throw new RoutingError('ROUTER_RESTORE_FAILED');
      }
    }
    if (!active()) return { status: 'skipped' };
    throw new RoutingError('ROUTER_SWITCH_FAILED');
  }
  return { ...outcome, status: 'switched' };
}
import { suitable } from './pricing.mjs';
