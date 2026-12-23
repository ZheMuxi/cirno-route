import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { BoardRouting, formatBoards, formatMatchSummary } from './benchmark-routing.mjs';
import { randomUUID } from 'node:crypto';
import { classify, ClassifierError, formatResult, readConfig } from './core.mjs';
import { LocalBackend } from './local-backend.mjs';
import { classifyCatalog, eligibleCatalog, formatResearch, resilientResearch } from './catalog.mjs';
import { HardCapabilities, capabilitySummary, checkedAt, enforceCapabilities, endpointId } from './hard-capabilities.mjs';
import { ModelRotation, PricePreference, PricingError, PRICE_MODES, priceMode, recommend, resolvePrice } from './pricing.mjs';
import { loadEffectivePrices, syncResearchPrices } from './pricing-sync.mjs';
import { buildPricingContext } from './pricing-context.mjs';
import { RoutingError, sameModel, switchRecommendedModel, switchHabitModel, switchPreferredModel } from './routing.mjs';
import { PreferenceStore, registerPreferenceCommand } from './preference-store.mjs';
import { preferenceId, preferenceCandidates, buildPreferenceScope, PreferenceApprovals } from './preference-routing.mjs';
import { SemanticBackend } from './semantic-backend.mjs';
import { HabitStore, HabitError, hash, habitScope, manualTaskProfile, validProfile, TAXONOMY } from './habits.mjs';
import { createPrivacyGuard } from './privacy.mjs';
import { PrivacyError } from './privacy-policy.mjs';
import { ModelHealth } from './model-health.mjs';
import { HealthChecks } from './health-checks.mjs';
import { healthFailure } from './health-errors.mjs';
import { installPrivacyTransport } from './privacy-transport.mjs';
import { binding, TEAM_GUIDE, TeamError, TeamTurn } from './team-router.mjs';
import { registerTeamTools, TEAM_TOOLS } from './team-tools.mjs';
import { runTeamSession, workerTools } from './team-session.mjs';

type RecordData = Awaited<ReturnType<typeof classify>> | { error: string };
const ENTRY = 'cirno-classification';
const EXECUTION_ENTRY = 'cirno-execution-model';
const TURN_GUIDELINE = '遵守本轮用户明确要求的交付内容和输出格式。历史对话只作为必要背景，不附加上一独立任务的答案；用户明确要求续接时保留相关上下文。';

export default function (pi: ExtensionAPI) {
  const cfg = readConfig(fileURLToPath(new URL('../../config/pi-classifier.json', import.meta.url)));
  const backend = new LocalBackend(fileURLToPath(new URL('../..', import.meta.url)));
  registerClassifier(pi, cfg, backend, undefined, undefined,
    cfg.leaderboards ? new LocalBackend(backend.project) : undefined);
}

export function registerClassifier(pi: ExtensionAPI, cfg: ReturnType<typeof readConfig>,
  backend: LocalBackend, classifyFn = cfg.candidate_source === 'pi' ? classifyCatalog : classify,
  habitServices?: { store: HabitStore; semantic: SemanticBackend; manualProfile?: typeof manualTaskProfile },
  boardAdmin?: LocalBackend) {
  const boards = cfg.leaderboards ? new BoardRouting(cfg.leaderboards, backend, boardAdmin ?? backend) : null;
  let lastMatchSummary = '';
  const startRotations = () => ({ ordinary:new ModelRotation(), coordinator:new ModelRotation(), worker:new ModelRotation() });
  let rotations = startRotations();
  const capabilities = boards?.capabilities ?? new HardCapabilities();
  let evidenceRevision = capabilities.revision;
  let automatic = false;
  let superMode = false;
  let team: TeamTurn | null = null;
  let preparingTeam: AbortController | null = null;
  let abortTeamRun: (() => void) | null = null;
  let lastTeam: ReturnType<TeamTurn['status']> | null = null;
  let lastContinuation = '';
  let stalledTeam = false;
  const modeLabel = () => superMode ? '协作路由：开' : automatic ? '自动路由：开' : '自动路由：关';
  function closeTeam(cancelRun = false) {
    if (cancelRun) preparingTeam?.abort();
    if (team) { lastTeam = team.close(); team = null; }
    const abort = abortTeamRun; abortTeamRun = null;
    if (cancelRun) abort?.();
  }
  function setTeamTools(enabled: boolean) {
    if (!pi.getActiveTools || !pi.setActiveTools || !pi.registerTool) return !enabled;
    const current = pi.getActiveTools();
    const next = current.filter(name => !TEAM_TOOLS.includes(name));
    if (enabled) next.push(...TEAM_TOOLS);
    if (next.length !== current.length || next.some((n, i) => current[i] !== n)) pi.setActiveTools(next);
    return !enabled || TEAM_TOOLS.every(name => pi.getActiveTools().includes(name));
  }
  if (pi.registerTool) registerTeamTools(pi, () => superMode ? team : null);
  let busy = false;
  let displayedModel: string | null = null;
  let routeEpoch = 0;
  let routeState: { restoreModel: ExtensionContext['model']; switchingTo: ExtensionContext['model'] | null } | null = null;
  const active = new Set<AbortController>();
  const pricePreference = new PricePreference(cfg.price_preference_file, cfg.price_preference);
  const habits = process.env.CIRNO_HABITS === '0' ? null : habitServices ?? (cfg.habits ? {
    store: new HabitStore(cfg.habits),
    semantic: new SemanticBackend(fileURLToPath(new URL('../..', import.meta.url)), cfg.habits.cache),
  } : null);
  let manualModel: ExtensionContext['model'] | null = null;
  const preferences = cfg.preferences && process.env.CIRNO_HABITS !== '0' ? new PreferenceStore(cfg.preferences) : null;
  const approvals = new PreferenceApprovals();
  let boardRevision = boards?.revision;
  type PreferenceScope = ReturnType<typeof buildPreferenceScope>;
  type ActiveModel = NonNullable<ExtensionContext['model']>;
  let pendingPreference: { id: string; text: string; scope: PreferenceScope; source: 'automatic' | 'manual';
    modelId: string; epoch: number; current: () => boolean; completed: boolean; failed: boolean } | null = null;
  const health = new ModelHealth(cfg.model_health);
  const checks = new HealthChecks(health, backend.project);
  let dispatchGuard: { close(): void } | undefined;
  type HealthBinding = Pick<ActiveModel,'provider' | 'id' | 'api' | 'baseUrl'>;
  let turnModels: HealthBinding[] = [];
  const turnTargets = new Map<string,ReturnType<typeof health.target>>();
  let responseMeta: { status:number; retryAfterMs?:number } | undefined;
  let turnResult: { model:HealthBinding; target:ReturnType<typeof health.target>; result:ReturnType<typeof health.outcome> } | undefined;
  let retryRoute: ((model:HealthBinding) => Promise<boolean>) | undefined;
  let turnHasOutput = false;
  let turnToolError = false;
  let routedBinding: string | undefined;
  function snapshotModels(ctx: ExtensionContext) {
    const snapshot = ({ provider,id,api,baseUrl }: ActiveModel) => ({ provider,id,api,baseUrl });
    turnModels = (ctx.modelRegistry?.getAvailable() ?? []).map(snapshot);
    if (ctx.model) {
      turnModels = turnModels.filter(m => m.id !== ctx.model!.id || m.provider !== ctx.model!.provider);
      turnModels.push(snapshot(ctx.model));
    }
    turnTargets.clear();
    for (const m of turnModels) turnTargets.set(endpointId(m),health.target(m));
  }
  function finishHealth(cancelled = false) {
    const current = turnResult;
    turnResult = undefined;
    if (!current || cancelled || (turnToolError && current.result?.kind === 'unknown')) return;
    checks.record(current.model, current.target, current.result);
    return current;
  }
  let pendingUse: { id: string; source: string; text: string; profile: any; scope: string;
    provider: string; model: string; epoch: number; embedding?: number[] } | null = null;
  // Store only derived vectors/labels in this process; never task text or a cached model choice.
  const verifiedTasks = new Map<string, { vector: number[]; profile: any; groupKey: string }>();
  const privacy = createPrivacyGuard(pi, cfg, { onChange: () => {
    closeTeam(true);
    approvals.clear(); pendingPreference = null;
    routeEpoch++; pendingUse = null; manualModel = null;
    verifiedTasks.clear();
    for (const controller of active) controller.abort();
  } });

  function pricingOptions(ctx: ExtensionContext) {
    const registered = privacy.policy?.read().models.filter(model => model.kind === 'local') ?? [];
    return { models: ctx.modelRegistry?.getAvailable() ?? [], localModels: [
      ...(cfg.local_price_models ?? []),
      ...registered.map(model => ({ provider: model.provider, model: model.id, base_url: model.baseUrl })),
    ] };
  }
  function effectivePrices(ctx: ExtensionContext) {
    return loadEffectivePrices(cfg, pricingOptions(ctx));
  }
  function updatePrices(result, ctx: ExtensionContext) {
    const update = syncResearchPrices(cfg, result, pricingOptions(ctx));
    if (update.error) {
      const message = `模型能力查询已完成，价格保存未完成：${update.error}；继续使用有效旧价。`;
      if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.notify(message, 'warning');
      else process.stderr.write(JSON.stringify({ type: 'cirno-pricing-warning', message }) + '\n');
    }
    return update;
  }

  function habitNotice(message: string, ctx: ExtensionContext, warning = false) {
    if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.notify(message, warning ? 'warning' : 'info');
    else process.stderr.write(JSON.stringify({ type: 'cirno-habits', message }) + '\n');
  }
  function habitFailure(error: unknown, ctx: ExtensionContext) {
    const code = error instanceof HabitError || error instanceof ClassifierError ? error.code : 'HABITS_UNAVAILABLE';
    habitNotice(`习惯功能未完成：${code}；继续使用原有路由。`, ctx, true);
  }
  function learningEnabled(ctx: ExtensionContext) {
    try { return !!habits?.store.enabled(); } catch (error) { habitFailure(error, ctx); return false; }
  }

  function preferencesEnabled(ctx: ExtensionContext) {
    return !!boards && !!preferences?.status().enabled && (!habits || learningEnabled(ctx));
  }
  registerPreferenceCommand(pi, preferences, {
    notice: habitNotice,
    availability: ctx => !boards ? '当前配置未启用榜单资格核验。'
      : habits && !learningEnabled(ctx) ? '习惯总开关已关闭，使用 /bakahabits on 恢复。' : '',
    onChange() {
      routeEpoch++;
      pendingPreference = null; pendingUse = null; manualModel = null;
      approvals.clear();
      closeTeam(true);
    },
  });
  function preferenceView(ctx: ExtensionContext, getModels: () => ActiveModel[], role: string, mode: string,
    tools: string[], prices = effectivePrices(ctx)) {
    if (boards?.revision !== boardRevision || evidenceRevision !== capabilities.revision) {
      approvals.clear(); boardRevision = boards?.revision;
      evidenceRevision = capabilities.revision;
    }
    const models = preferenceCandidates(cfg, ctx, getModels());
    return { models, generation: preferences?.generation(), scope: buildPreferenceScope({ role, priceMode: mode, models, prices, tools,
      thinking: role.startsWith('worker:') ? null : pi.getThinkingLevel?.(),
      restricted: privacy.restricted(ctx) }) };
  }
  type PreferenceView = ReturnType<typeof preferenceView>;
  async function choosePreference(task: string, ctx: ExtensionContext, signal: AbortSignal,
    view: () => PreferenceView, initial: PreferenceView, score: () => Promise<any>) {
    const { scope, models } = initial;
    const hit = preferences?.lookup({ text: task, scope });
    if (!hit || signal.aborted) return null;
    const model = models.find(m => preferenceId(m) === hit.modelId);
    if (!model) return null;
    // An unobserved wording must establish its own requirements, even for a strong prediction.
    if (!approvals.get(task, scope)?.has(hit.modelId)) await score();
    const isCurrent = (candidate: ActiveModel) => {
      if (signal.aborted || !preferencesEnabled(ctx) || !sameModel(model, candidate)) return false;
      try {
        const live = view();
        return live.scope.namespace === scope.namespace && live.models.some(m => binding(m) === binding(candidate))
          && approvals.get(task, scope)?.has(hit.modelId) === true
          && preferences?.lookup({ text: task, scope })?.modelId === hit.modelId;
      } catch { return false; }
    };
    return isCurrent(model) ? { ...hit, model: { ...model }, isCurrent } : null;
  }
  function stagePreference(text: string, source: 'automatic' | 'manual', ctx: ExtensionContext,
    model: ActiveModel, initial: PreferenceView, view: () => PreferenceView) {
    if (!initial.models.some(m => binding(m) === binding(model))) return;
    pendingPreference = { id: randomUUID(), text, source, scope: initial.scope, modelId: preferenceId(model),
      epoch: routeEpoch, completed: false, failed: false,
      current: () => preferencesEnabled(ctx) && preferences!.generation() === initial.generation
        && view().scope.namespace === initial.scope.namespace
        && binding(ctx.model) === binding(model) };
  }

  pi.registerEntryRenderer<RecordData>(ENTRY, (entry) => new Text(formatResult(entry.data), 1, 1));
  pi.registerEntryRenderer<{ model: string }>(EXECUTION_ENTRY,
    (entry) => new Text(`本次回答模型：${entry.data.model}`, 1, 1));

  function display(data: RecordData, ctx: ExtensionContext) {
    // Custom entries stay outside model context and retain no raw task text.
    pi.appendEntry(ENTRY, data);
    if (ctx.mode === 'rpc') ctx.ui.notify(formatResult(data), 'info');
    else if (ctx.mode === 'json') process.stderr.write(JSON.stringify({ type: ENTRY, data }) + '\n');
    else if (ctx.mode === 'print') process.stderr.write(formatResult(data) + '\n');
  }

  function reportError(error: string, ctx: ExtensionContext, showScores: boolean) {
    if (showScores) display({ error }, ctx);
    else if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.notify(error === 'ROUTER_RESTORE_FAILED'
      ? `自动路由恢复失败，已停止本轮回答：${error}`
      : error === 'TASK_INPUT_MISSING' ? '本轮已暂停：请补充原文、代码或附件等必要材料后重新发送。'
      : error === 'TASK_INPUT_UNCLEAR' ? '本轮已暂停：请说明要完成的任务，并提供所指的材料。'
      : `自动路由未完成，已停止本轮回答：${error}`, 'warning');
    else process.stderr.write(JSON.stringify({ type: 'cirno-classifier-warning', error }) + '\n');
  }

  function teamNotice(ctx: ExtensionContext, message: string) {
    if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.notify(message, 'info');
    else process.stderr.write(JSON.stringify({ type: 'cirno-team', message }) + '\n');
  }
  function teamModels(ctx: ExtensionContext) {
    // The team tools are opaque tools under the existing file policy. Assign only
    // trusted/local bindings when rules exist; do not weaken that policy by tool name.
    const rules = privacy.policy?.hasRules();
    return privacy.models(ctx, ctx.modelRegistry.getAvailable()).filter(m => health.isAvailable(m)
      && m.api !== 'pi-virtual' && (!rules || privacy.policy!.allowed(m))
      && (!ctx.scopedModels?.length || ctx.scopedModels.some(s => binding(s.model) === binding(m))));
  }
  function guardTeam(ctx: ExtensionContext, data: unknown) {
    privacy.restricted(ctx, data);
    if (ctx.model && !health.isAvailable(ctx.model)) {
      ctx.abort();
      throw new TeamError('TEAM_MODEL_UNAVAILABLE');
    }
    if (!privacy.enforce(ctx) || !teamModels(ctx).some(m => binding(m) === binding(ctx.model))) {
      ctx.abort();
      throw new PrivacyError('PRIVACY_TEAM_COORDINATOR_UNAVAILABLE');
    }
  }
  async function scoreTask(text: string, ctx: ExtensionContext, { signal, getModels, limitConfigured,
    images = false, includeTaskProfile = false, worker = false, coordinator = false,
    activeTools = pi.getActiveTools?.() ?? [], onProgress }) {
    if (boards) {
      const result = await boards.score(cfg, text, {signal, images, worker, coordinator, onProgress,
        activeTools, thinking: pi.getThinkingLevel?.(), currentModel: ctx.model, thinkingSettings: pi.getSettings?.(),
        getModels: () => getModels().filter(m => health.isAvailable(m)
          && (!ctx.scopedModels?.length || ctx.scopedModels.some(s => binding(s.model) === binding(m))))});
      if (!signal?.aborted && result.input_status === 'ready') {
        lastMatchSummary = formatMatchSummary(result.candidates, worker ? '工作模型' : coordinator ? '统筹' : '普通');
      }
      return result;
    }
    const before = getModels().map(m => ({ ...m }));
    const classificationConfig = cfg.candidate_source !== 'pi' && Array.isArray(cfg.candidates)
      ? { ...cfg, candidates: cfg.candidates.filter(c => before.some(m =>
        m.provider === (c.provider ?? 'cirno-gateway') && m.id === c.model)) } : cfg;
    if ((limitConfigured || cfg.candidates?.length) && classificationConfig.candidate_source !== 'pi' && classificationConfig.candidates?.length === 0) {
      if (privacy.restricted(ctx)) throw new PrivacyError('PRIVACY_NO_ALLOWED_MODEL');
      throw new ClassifierError('NO_ELIGIBLE_MODEL');
    }
    const result = await classifyFn(classificationConfig, text, { signal, images, getModels: () => before,
      includeTaskProfile: includeTaskProfile || cfg.candidate_source === 'pi' || !!cfg.candidates?.length,
      getPricingContext: catalog => buildPricingContext(effectivePrices(ctx), catalog),
      research: async body => {
        const researched = resilientResearch(await backend.research(body, { signal, onProgress }), body.models);
        if (!signal.aborted) updatePrices(researched, ctx);
        return researched;
      }, onProgress,
      localClassify: (body, requestSignal) => backend.classify(body, { signal: requestSignal, onProgress }),
    });
    const required = new Set<string>(result.task_profile?.requirements ?? []);
    if (coordinator || (worker && activeTools.length)) required.add('tools');
    if (images) required.add('vision');
    const live = getModels();
    return { ...result, candidates:result.candidates.map(row => {
      const matches = before.filter(model => model.provider === row.provider && model.id === row.model);
      const m = matches[0];
      if (matches.length !== 1 || !live.some(model => sameModel(model,m)) || !health.isAvailable(m)
        || (row.endpoint && endpointId(m) !== row.endpoint)) return { ...row, hard_ok:false };
      if (!required.size) return { ...row, endpoint:endpointId(m) };
      const checks = new Set(required);
      if (checks.has('web') && !capabilities.nativeWeb(m)) checks.add('tools');
      return { ...enforceCapabilities(row, capabilities.effective(m, { activeTools, worker }), [...checks]),
        endpoint:endpointId(m) };
    }) };
  }
  function beginTeam(ctx: ExtensionContext, preference: string) {
    abortTeamRun = () => ctx.abort();
    lastContinuation = '';
    stalledTeam = false;
    const workerRunId = randomUUID();
    const workerView = ({ ctx: current, getModels, role }) => preferenceView(current, getModels,
      'worker:' + role.mode, preference, workerTools(role.mode, pi.getActiveTools(), role.checks));
    team = new TeamTurn({ coordinator: ctx.model!, preference, sessionId: ctx.sessionManager?.getSessionId?.(),
      rotation:rotations.worker,
      guard: guardTeam, models: teamModels, prices: effectivePrices, notify: teamNotice,
      eligible: (model, row, role) => capabilities.stillEligible(model, row, { worker:true,
        activeTools:workerTools(role.mode, pi.getActiveTools(), role.checks) }),
      available: async (m, signal) => health.isAvailable(m) && (await eligibleCatalog(cfg, [m], signal)).length === 1,
      preferenceScope: input => {
        if (!preferencesEnabled(input.ctx)) return null;
        const { scope, generation } = workerView(input);
        return { namespace: scope.namespace, generation };
      },
      selectPreference: async input => {
        if (!preferencesEnabled(input.ctx)) return null;
        const view = () => workerView(input);
        return choosePreference(input.task, input.ctx, input.signal, view, view(), input.score);
      },
      recordPreference: async input => {
        if (!input.selectionScope || !preferencesEnabled(input.ctx)) return;
        const view = workerView(input);
        const id = preferenceId(input.model);
        if (view.scope.namespace !== input.selectionScope.namespace || view.generation !== input.selectionScope.generation
          || !approvals.qualified(input.result).includes(id)) return;
        const epoch = routeEpoch;
        await preferences!.record({ text: input.task, scope: view.scope, modelId: id, source: 'automatic',
          id: workerRunId + '/' + input.id, shouldRecord: () => epoch === routeEpoch && !input.signal.aborted
            && preferencesEnabled(input.ctx) && preferences!.generation() === view.generation
            && workerView(input).scope.namespace === view.scope.namespace });
      },
      runWorker: (model, packet, current, signal, options) => {
        const selected = { ...model };
        const endpoint = binding(selected);
        const target = health.target(selected);
        return runTeamSession(selected, packet, current, signal, {
          ...options, activeTools: () => pi.getActiveTools(), privacyFile: cfg.privacy_file,
          observe: reply => capabilities.observe(selected, reply),
          onOutcome: result => checks.record(selected,turnTargets.get(endpointId(selected)) ?? target,result),
          guard(data) {
            guardTeam(current, data);
            if (!teamModels(current).some(m => binding(m) === endpoint)) {
              throw new PrivacyError('PRIVACY_TEAM_WORKER_UNAVAILABLE');
            }
          },
        });
      },
      score: async (task, current, signal, getModels, role = { mode: 'report', checks: [] }) => {
        if (busy) throw new TeamError('TEAM_BUSY');
        const tools = workerTools(role.mode, pi.getActiveTools(), role.checks);
        if ((role.mode !== 'report' && !tools.length) ||
            (role.mode === 'implement' && !tools.some(name => name === 'write' || name === 'edit')) ||
            (role.checks?.length && !tools.includes('check'))) throw new TeamError('TEAM_ROLE_TOOLS_UNAVAILABLE');
        busy = true;
        try {
          const input = { ctx: current, getModels, role };
          const initial = preferencesEnabled(current) ? workerView(input) : null;
          const revision = boards?.revision;
          const result = await scoreTask(task, current, { signal, getModels, limitConfigured: true, worker:true, activeTools:tools,
            onProgress: message => current.ui.setStatus(ENTRY, message) });
          if (initial && !signal.aborted && revision === boards?.revision && workerView(input).scope.namespace === initial.scope.namespace) {
            approvals.remember(task, initial.scope, result);
          }
          return result;
        } finally { busy = false; current.ui.setStatus(ENTRY, modeLabel()); }
      },
    });
    teamNotice(ctx, '本轮统筹：' + team.status().coordinator + '；价格偏好：' + PRICE_MODES[preference] + '。');
  }

  async function run(text: string, ctx: ExtensionContext, images = false, showScores = true) {
    if (busy) {
      if (!showScores) ctx.abort?.();
      reportError('CLASSIFIER_BUSY', ctx, showScores); return;
    }
    busy = true;
    const controller = new AbortController();
    const epoch = routeEpoch;
    const coordinator = !showScores && superMode;
    const rotation = coordinator ? rotations.coordinator : rotations.ordinary;
    if (coordinator) preparingTeam = controller;
    const initialModel = ctx.model && { ...ctx.model };
    const state = { restoreModel: initialModel, switchingTo: null };
    if (!showScores) routeState = state;
    active.add(controller);
    if (ctx.mode === 'tui') ctx.ui.setStatus(ENTRY, 'Gemma 分类中…');
    try {
      const restricted = privacy.restricted(ctx, text);
      const permittedModels = () => privacy.models(ctx, ctx.modelRegistry?.getAvailable() ?? []);
      const roster = coordinator ? new Set(teamModels(ctx).map(binding)) : null;
      const getModels = () => coordinator ? teamModels(ctx).filter(m => roster!.has(binding(m)))
        : permittedModels().filter(model => showScores || health.isAvailable(model));
      if (restricted && !permittedModels().length) throw new PrivacyError('PRIVACY_NO_ALLOWED_MODEL');
      if (coordinator && !roster!.size) throw new RoutingError('TEAM_NO_ELIGIBLE_COORDINATOR');
      // Freeze preference; research may refresh prices before this turn's recommendation.
      // Numeric prices enter a separate context table, never capability evidence.
      const mode = pricePreference.get();
      let prices = effectivePrices(ctx);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
      const onProgress = (message: string) => {
        if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.setStatus(ENTRY, message);
        else process.stderr.write(JSON.stringify({ type: 'cirno-setup', message }) + '\n');
      };
      let scoredResult;
      const stillEligible = model => {
        const live = getModels().find(m => binding(m) === binding(model));
        if (!live || !health.isAvailable(model)) return false;
        if (!scoredResult) return true;
        const row = scoredResult.candidates.find(c => c.provider === model.provider && c.model === model.id
          && (!c.endpoint || c.endpoint === endpointId(model)));
        const options = { activeTools:pi.getActiveTools?.() ?? [] };
        return !!live && capabilities.stillEligible(live, row, options)
          && capabilities.stillEligible(model, row, options);
      };
      const routeOptions = {
        getModels, getModel: () => ctx.model,
        setModel: (model) => pi.setModel(model),
        isAvailable: async (model) => health.isAvailable(model)
          && (await eligibleCatalog(cfg, [model], signal)).length === 1 && stillEligible(model),
        eligibleAfterSwitch:stillEligible,
        isActive: () => automatic && epoch === routeEpoch,
        signal, abort: () => ctx.abort(), state,
      };
      const light = !showScores && !images && preferencesEnabled(ctx);
      const learn = !showScores && !coordinator && !images && learningEnabled(ctx);
      const view = (book?: typeof prices) => preferenceView(ctx, getModels, coordinator ? 'coordinator' : 'ordinary',
        mode, pi.getActiveTools?.() ?? [], book);
      const initialView = light ? view(prices) : null;
      const revision = boards?.revision;
      let preferredSwitchFailed = false;
      const target = coordinator ? '统筹以下任务：理解目标、按需要拆分和派工、核对各部分并整合交付；需要调用工具。\n用户任务：' + text : text;
      let scored;
      const scores = () => scored ??= scoreTask(target, ctx, { signal, images, coordinator, includeTaskProfile: learn,
        getModels, limitConfigured: restricted || coordinator, onProgress }).then(result => {
          scoredResult = result;
          if (initialView && !signal.aborted && epoch === routeEpoch && revision === boards?.revision
            && view().scope.namespace === initialView.scope.namespace) approvals.remember(text, initialView.scope, result);
          return result;
        });
      function rememberSelection() {
        if (showScores || !ctx.model || !routeOptions.isActive()) return;
        const original = { ...ctx.model };
        routedBinding = binding(original);
        // Keep only one recovery opportunity, for this user turn. Reuse scores
        // unless a cached preference/habit bypassed classification entirely.
        retryRoute = async failed => {
          if (!sameModel(original,failed) || !sameModel(original,ctx.model) || !routeOptions.isActive()
            || busy || signal.aborted || !privacy.enforce(ctx)) return false;
          busy = true;
          active.add(controller);
          routeState = state;
          try {
            const previous = await scores();
            const live = getModels();
            const candidates = previous.candidates.filter(row => live.some(m =>
              m.provider === row.provider && m.id === row.model && !sameModel(m,failed)
              && (!row.endpoint || endpointId(m) === row.endpoint) && health.isAvailable(m)));
            if (!sameModel(original,ctx.model) || !routeOptions.isActive()) return false;
            const alternative = recommend({ ...previous, candidates },effectivePrices(ctx),mode, new Date(), { rotation });
            const outcome = await switchRecommendedModel(alternative,routeOptions);
            if (outcome.status === 'skipped' || !ctx.model || !privacy.enforce(ctx)) return false;
            routedBinding = binding(ctx.model);
            if (coordinator) { closeTeam(); guardTeam(ctx,undefined); beginTeam(ctx,mode); }
            rotation.record(alternative.routing);
            teamNotice(ctx,'连接超时，本轮改用 ' + outcome.provider + '/' + outcome.model + '。');
            return true;
          } catch (error) {
            if (error instanceof PrivacyError || (error instanceof RoutingError && error.code === 'ROUTER_RESTORE_FAILED')) ctx.abort();
            teamNotice(ctx,'连接超时，未能切换到其他符合条件的模型。');
            return false;
          } finally {
            if (routeState === state) routeState = null;
            active.delete(controller);
            busy = false;
            if (ctx.mode === 'tui') ctx.ui.setStatus(ENTRY,modeLabel());
          }
        };
      }
      if (initialView) {
        const selection = await choosePreference(text, ctx, signal, view, initialView, scores);
        if (selection) {
          try {
            const outcome = await switchPreferredModel(selection, mode, routeOptions);
            if (outcome.status === 'skipped') return;
            if (coordinator) { guardTeam(ctx, undefined); beginTeam(ctx, mode); }
            rememberSelection();
            habitNotice(`本地偏好命中（${selection.kind === 'exact' ? '相同任务' : '相近任务'}，${selection.supports} 条支持）：${outcome.provider}/${outcome.model}。`, ctx);
            return;
          } catch (error) {
            if (!(error instanceof RoutingError) || !['ROUTER_MODEL_UNAVAILABLE','ROUTER_SWITCH_FAILED'].includes(error.code)) throw error;
            preferredSwitchFailed = true;
          }
        }
      }
      let scope: string | undefined, embedding: number[] | undefined;
      if (learn && habits) {
        // Temporary channel failures must not create a different learning scope.
        scope = habitScope(mode, prices, permittedModels());
        try {
          if (habits.store.eligible(scope)) {
            const cacheKey = hash([scope, hash(text)]);
            const canVerify = cfg.habits?.verify_uncertain !== false && typeof backend.profile === 'function';
            let verification = '';
            let hit = habits.store.lookupExact(scope, hash(text));
            const cached = canVerify ? verifiedTasks.get(cacheKey) : null;
            if (!hit && cached) {
              const checked = habits.store.lookupVerified(scope, cached.vector, cached.profile);
              if (checked?.group_key === cached.groupKey) {
                hit = checked; verification = '（已核验缓存）';
              } else verifiedTasks.delete(cacheKey);
            }
            if (!hit) {
              const encoded = await habits.semantic.embed(text, { signal, onProgress });
              embedding = encoded.vector;
              hit = habits.store.lookup(scope, embedding);
              if (!hit && canVerify) {
                const candidate = habits.store.verificationCandidate(scope, embedding);
                if (candidate) {
                  onProgress('Gemma 核验任务类型与要求…');
                  const checked = await backend.profile(text, { signal, onProgress });
                  if (signal.aborted || !routeOptions.isActive()) return;
                  if (checked?.schema_version !== '1' || !['ready', 'missing', 'unclear'].includes(checked.input_status)
                    || !validProfile(checked.task_profile)) throw new ClassifierError('TASK_PROFILE_INVALID');
                  if (checked.input_status !== 'ready') {
                    throw new RoutingError(checked.input_status === 'missing' ? 'TASK_INPUT_MISSING' : 'TASK_INPUT_UNCLEAR');
                  }
                  hit = habits.store.lookupVerified(scope, embedding, checked.task_profile);
                  if (hit?.group_key !== candidate.group_key) hit = null;
                  if (hit) {
                    verifiedTasks.delete(cacheKey);
                    verifiedTasks.set(cacheKey, { vector: embedding, profile: checked.task_profile, groupKey: hit.group_key });
                    if (verifiedTasks.size > 64) verifiedTasks.delete(verifiedTasks.keys().next().value!);
                    verification = '（Gemma 已核验，跳过全候选评分）';
                  }
                }
              }
            }
            // A price refresh or expiry during semantic verification invalidates
            // this habit's scope; classify against the current prices instead.
            if (hit && boards) {
              const ranked = recommend(await scores(), effectivePrices(ctx), mode, new Date(), { rotation }).routing;
              if (hit.provider !== ranked.provider || hit.model !== ranked.model) hit = null;
              else verification = '（已核对本轮榜单、硬性要求及价格）';
            }
            if (hit && !boards && hit.profile?.requirements?.length) {
              const candidate = getModels().find(m => m.provider === hit.provider && m.id === hit.model);
              if (!candidate || !enforceCapabilities({}, capabilities.effective(candidate, {
                activeTools:pi.getActiveTools?.() ?? [],
              }), hit.profile.requirements).hard_ok) hit = null;
            }
            if (hit && scope === habitScope(mode, effectivePrices(ctx), permittedModels())) {
              const outcome = await switchHabitModel(hit, mode, routeOptions);
              if (outcome.status !== 'skipped') {
                rememberSelection();
                habitNotice(`习惯命中${verification}：${TAXONOMY.kinds[hit.profile.kind]} → ${hit.provider}/${hit.model}（已累计 ${hit.count} 次）；${verification ? '不增加计数或样本。' : '本轮跳过 Gemma，不增加计数。'}`, ctx);
              }
              return;
            }
          }
        } catch (error) {
          if (error instanceof RoutingError && ['ROUTER_RESTORE_FAILED', 'TASK_INPUT_MISSING', 'TASK_INPUT_UNCLEAR'].includes(error.code)) throw error;
          if (signal.aborted || epoch !== routeEpoch) return;
          // Long inputs and uncertain matches simply use Gemma; unavailable winners never select a runner-up.
          if (!(error instanceof RoutingError) && !(error instanceof ClassifierError && error.code === 'SEMANTIC_INPUT_TOO_LONG')) habitFailure(error, ctx);
        }
      }
      if (signal.aborted || (!showScores && epoch !== routeEpoch)) return;
      const result = await scores();
      // Check again after classification: trust or endpoints may have changed while it ran.
      if (!showScores || privacy.restricted(ctx) || coordinator) {
        const allowed = getModels();
        result.candidates = result.candidates.filter(row => allowed.some(m => m.provider === row.provider && m.id === row.model
          && (!row.endpoint || row.endpoint === endpointId(m))));
      }
      if (!showScores) {
        if (['missing', 'unclear'].includes(result.input_status)) {
          throw new RoutingError(result.input_status === 'missing' ? 'TASK_INPUT_MISSING' : 'TASK_INPUT_UNCLEAR');
        }
      }
      // Automatic classification never appends a score entry (including on session replay).
      // Endpoint bindings may have changed while the remote research was running.
      prices = effectivePrices(ctx);
      if (learn) scope = habitScope(mode, prices, permittedModels());
      let recommendation = recommend(result, prices, mode, new Date(), { rotation });
      if (showScores) display(recommendation, ctx);
      else {
        // A changed toggle, price preference or manual model choice invalidates an in-flight route.
        let outcome;
        try {
          outcome = await switchRecommendedModel(recommendation, routeOptions);
        } catch (error) {
          // No user task has been sent yet. Only retry after a clean failed selection,
          // never replay a coordinator run which could already have edited files.
          if (!coordinator || !(error instanceof RoutingError)
            || !['ROUTER_MODEL_UNAVAILABLE','ROUTER_SWITCH_FAILED'].includes(error.code)
            || !routeOptions.isActive() || signal.aborted || !sameModel(initialModel, ctx.model)) throw error;
          recommendation = recommend({ ...result, candidates: result.candidates.filter(row =>
            row.candidate_id !== recommendation.routing.recommended_candidate_id
            && getModels().some(m => m.provider === row.provider && m.id === row.model)) }, effectivePrices(ctx), mode, new Date(), { rotation });
          teamNotice(ctx, '首选统筹未能切换，正在按原价格偏好选择其他达标模型。');
          outcome = await switchRecommendedModel(recommendation, routeOptions);
        }
        if (coordinator && outcome.status !== 'skipped' && routeOptions.isActive() && !signal.aborted) {
          if (!roster!.has(binding(ctx.model))) throw new RoutingError('ROUTER_MODEL_UNAVAILABLE');
          guardTeam(ctx, undefined);
          beginTeam(ctx, mode);
        }
        if (outcome.status !== 'skipped') {
          rotation.record(recommendation.routing);
          rememberSelection();
        }
        if (outcome.status !== 'skipped' && initialView && !preferredSwitchFailed && ctx.model
          && approvals.qualified(result).includes(preferenceId(ctx.model))) {
          stagePreference(text, 'automatic', ctx, { ...ctx.model }, initialView, view);
        }
        if (outcome.status !== 'skipped' && !light && learn && scope && validProfile(result.task_profile) && result.task_profile.reusable) {
          pendingUse = { id: randomUUID(), source: 'gemma', text, profile: result.task_profile,
            scope, provider: outcome.provider, model: outcome.model, epoch, embedding };
        } else if (outcome.status !== 'skipped' && !light && learn) {
          habitNotice('本轮类型或任务材料不适合复用，不计入习惯；回答模型仍按分类结果选择。', ctx);
        }
        if (ctx.mode === 'json' && outcome.status !== 'skipped') {
          // No scores or task text, and no extra message in the execution model's context.
          process.stderr.write(JSON.stringify({ type: 'cirno-routing', ...outcome }) + '\n');
        }
      }
    } catch (error) {
      // A newer manual selection or toggle owns the turn; don't abort it for a stale route.
      if (!showScores && (!automatic || epoch !== routeEpoch)) return;
      if (!showScores) { pendingUse = null; ctx.abort?.(); }
      if (error instanceof PrivacyError) {
        if (showScores) display({ error: error.code }, ctx);
        else {
          habitNotice(`文件保护已拦截：${error.code}；请通过 /bakaprivacy 配置本地或可信模型。`, ctx, true);
        }
        return;
      }
      reportError(error instanceof ClassifierError || error instanceof PricingError || error instanceof RoutingError
        ? error.code : 'CLASSIFIER_INTERNAL_ERROR', ctx, showScores);
    } finally {
      active.delete(controller);
      if (preparingTeam === controller) preparingTeam = null;
      if (routeState === state) routeState = null;
      busy = false;
      if (ctx.mode === 'tui') ctx.ui.setStatus(ENTRY, modeLabel());
    }
  }

  pi.registerCommand('classify', {
    description: '本地 Gemma 对任务的候选模型评分；只分类，不调用执行模型',
    handler: async (args, ctx) => { await run(args, ctx); },
  });
  pi.registerCommand('bakaprice', {
    description: '选择价格偏好：希望便宜 / 均衡 / 接受昂贵；/bakaprice status 查看当前档位',
    handler: async (args, ctx) => {
      const option = args.trim();
      const usage = '/bakaprice 希望便宜 | 均衡 | 接受昂贵（也支持 cheap / balanced / premium）';
      const notify = (message: string, error = false) => {
        if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.notify(message, error ? 'error' : 'info');
        else process.stderr.write(JSON.stringify({ type: 'cirno-price-preference', message }) + '\n');
      };
      try {
        if (option === 'status' || (!option && ctx.mode !== 'tui')) {
          notify(`当前价格偏好：${PRICE_MODES[pricePreference.get()]}。${usage}`); return;
        }
        let selected: string | undefined = option;
        if (!selected) {
          selected = await ctx.ui.select(`价格偏好（当前：${PRICE_MODES[pricePreference.get()]}）`,
            Object.values(PRICE_MODES));
          if (selected === undefined) return;
        }
        const mode = priceMode(selected);
        if (!mode) { notify(`用法：${usage}`); return; }
        pricePreference.set(mode);
        closeTeam(true);
        routeEpoch++;
        verifiedTasks.clear();
        pendingUse = null;
        notify(`价格偏好：${PRICE_MODES[mode]}，已保存；普通路由、协作统筹及各工作包选模共用此设置。/classify 只展示推荐。`);
      } catch (error) {
        notify(`价格设置未完成：${error instanceof PricingError ? error.code : 'PRICING_ERROR'}`, true);
      }
    },
  });
  pi.registerCommand('bakamodels', {
    description: 'health 查看模型健康，health refresh 重新检查，capabilities 查看硬性能力，refresh 刷新榜单，import 导入官方快照，prices 更新 API 价格。',
    handler: async (args, ctx) => {
      if (['health','health refresh'].includes(args.trim())) {
        if (args.trim() === 'health refresh') await checks.start(ctx.modelRegistry);
        teamNotice(ctx,checks.summary(ctx.modelRegistry.getAvailable()));
        return;
      }
      if (args.trim() === 'capabilities') {
        const text = ctx.modelRegistry.getAvailable().map(m => m.provider + '/' + m.id + ' · '
          + capabilitySummary(capabilities.table(m)));
        teamNotice(ctx, ['模型能力 · 文档快照 ' + checkedAt
          + '（含本次会话最近补查，执行时还需核对接口、工具与权限）', ...text].join('\n'));
        return;
      }
      if (boards && args.trim() !== 'prices') {
        try {
          const option = args.trim();
          const match = /^import\s+(livebench|superclue|decathlon)\s+(.+)$/u.exec(option);
          let status;
          if (match) {
            const input = match[2].replace(/^(["'])(.*)\1$/, '$2');
            status = await boards.import(match[1], resolve(ctx.cwd, input));
          } else if (option === 'refresh') status = await boards.refresh('refresh');
          else if (!option || option === 'status') status = await boards.status();
          else { teamNotice(ctx, '用法 /bakamodels [status | health | health refresh | capabilities | refresh | prices | import 来源 文件路径]'); return; }
          const models = ctx.modelRegistry.getAvailable();
          const book = effectivePrices(ctx);
          const known = models.filter(m => resolvePrice(book, m.provider, m.id).status === 'known').length;
          teamNotice(ctx, [formatBoards(status, !!boards.refreshing),
            '官方 API 参考价格 ' + known + '/' + models.length + ' 已知', lastMatchSummary].filter(Boolean).join('\n'));
        } catch (e) { teamNotice(ctx, '榜单操作未完成 ' + (e instanceof ClassifierError ? e.code : 'LEADERBOARD_UNAVAILABLE')); }
        return;
      }
      if (!['', 'refresh', ...(boards ? ['prices'] : [])].includes(args.trim())) {
        ctx.ui.notify('用法：/bakamodels 或 /bakamodels refresh', 'info'); return;
      }
      if (busy) { ctx.ui.notify('分类器忙，请稍后重试。', 'info'); return; }
      busy = true;
      const controller = new AbortController();
      active.add(controller);
      try {
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
        const models = await eligibleCatalog(cfg, ctx.modelRegistry.getAvailable(), signal);
        if (!models.length) throw new ClassifierError('NO_ELIGIBLE_MODEL');
        const result = resilientResearch(await backend.research({
          models, action: boards ? 'prices' : args.trim() === 'refresh' ? 'refresh' : 'status',
        }, { signal, onProgress: (message) => ctx.ui.setStatus(ENTRY, message) }), models);
        const update = args.trim() && !signal.aborted ? updatePrices(result, ctx) : null;
        const book = update?.book ?? effectivePrices(ctx);
        const statuses = models.map(model => resolvePrice(book, model.provider, model.model).status);
        const unresolvedPrices = result.models.filter(row =>
          resolvePrice(book, row.provider, row.candidate.model).status !== 'known').map(row => {
          const note = typeof row.pricing?.note === 'string'
            ? row.pricing.note.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120) : '没有有效价格资料';
          return `${row.provider}/${row.candidate.model}：${note}`;
        });
        const message = (boards ? '官方 API 价格更新' : formatResearch(result)) + `\n价格：${statuses.filter(s => s === 'known').length} 可比 · ${statuses.filter(s => s !== 'known').length} 未知/过期（官方 API 参考价，本地为 0）`
          + (update ? `；本次更新 ${update.updated} 项` : '（只读查看）')
          + (unresolvedPrices.length ? '\n未确认价格：\n' + unresolvedPrices.join('\n') : '');
        if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.notify(message, 'info');
        else process.stderr.write(JSON.stringify({ type: 'cirno-research', message }) + '\n');
      } catch (error) {
        const code = error instanceof ClassifierError || error instanceof PricingError ? error.code : 'RESEARCH_ERROR';
        ctx.ui.notify(`模型资料不可用：${code}`, 'error');
      } finally {
        active.delete(controller); busy = false;
        ctx.ui.setStatus(ENTRY, modeLabel());
      }
    },
  });
  pi.registerCommand('bakarouter', {
    description: '/bakarouter 开启自动路由；off 关闭；status 查看状态及失败模型冷却',
    handler: async (args, ctx) => {
      const option = args.trim();
      if (option === 'status') {
        const models = ctx.modelRegistry?.getAvailable() ?? [];
        habitNotice(modeLabel() + '。\n' + checks.summary(models,true), ctx);
        return;
      }
      if (!['', 'off'].includes(option)) {
        ctx.ui.notify('用法：/bakarouter 开启；/bakarouter off 关闭；/bakarouter status 查看状态', 'info'); return;
      }
      if (superMode) { closeTeam(true); setTeamTools(false); }
      superMode = false;
      automatic = option === '';
      routeEpoch++;
      verifiedTasks.clear();
      pendingUse = null;
      manualModel = null;
      ctx.ui.setStatus(ENTRY, modeLabel());
      const message = automatic
        ? '自动路由已开启；普通输入按任务能力和价格偏好选择回答模型。/classify 仍只分类。'
        : '自动路由已关闭；后续使用当前选中的模型，可通过 /model 手动更换。';
      if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.notify(message, 'info');
      else process.stderr.write(JSON.stringify({ type: 'cirno-router-status', enabled: automatic, message }) + '\n');
    },
  });
  pi.registerCommand('superbakarouter', {
    description: '开启协作路由：统筹派发、本地选模、各角色汇报；off 关闭，status 查看分工。',
    handler: async (args, ctx) => {
      const option = args.trim().toLowerCase();
      if (option === 'status') {
        const info = team?.status() ?? lastTeam;
        const states = { assigned: '已分配', running: '执行中', reported: '待验收', accepted: '已验收',
          rework: '待返工', stale: '前置成果已变化，待复验', blocked: '受阻', failed: '执行失败',
          unsent: '未派发', cancelled: '已取消' };
        const jobs = info?.jobs.map(j => {
          const details = [states[j.state], '累计派发 ' + j.attempts.length + ' 次'];
          if (j.revision > 1) details.push('第 ' + j.revision + ' 版');
          if (j.dependencies.length) details.push('前置 ' + j.dependencies.join('、'));
          if (j.state === 'running' && j.progress) {
            details.push((j.progress.event === 'tool' ? '工具调用 ' : '模型请求 ') + j.progress.count);
          }
          if (j.error) details.push(j.error);
          return j.id + ' ' + j.role + ' → ' + (j.attempts.join(' → ') || j.model) + '（' + details.join('，') + '）';
        }) ?? [];
        teamNotice(ctx, '协作路由：' + (superMode ? '开' : '关') + '；价格偏好：' + PRICE_MODES[pricePreference.get()]
          + (info ? '\n' + (team ? '本轮' : '上轮') + '统筹：' + info.coordinator + (jobs.length ? '\n' + jobs.join('\n') : '；没有工作包。') : '；尚无分工。')
          + (info && stalledTeam ? '\n统筹未推进待办，协作已暂停。' : ''));
        return;
      }
      if (!['', 'on', 'off'].includes(option)) { teamNotice(ctx, '用法：/superbakarouter [on | off | status]'); return; }
      if (option === 'off' && !superMode) { teamNotice(ctx, '协作路由已关闭。'); return; }
      if (option !== 'off' && superMode) { teamNotice(ctx, '协作路由已开启。'); return; }
      if (!setTeamTools(option !== 'off')) {
        setTeamTools(false);
        teamNotice(ctx, '协作工具未加载或被当前 Pi 配置排除，未开启协作路由。'); return;
      }
      closeTeam(true);
      automatic = superMode = option !== 'off';
      routeEpoch++; pendingUse = null; manualModel = null; verifiedTasks.clear();
      ctx.ui.setStatus(ENTRY, modeLabel());
      teamNotice(ctx, superMode ? '协作路由已开启：普通输入先选统筹，再按工作包选模；各执行模型调用可能分别计费。'
        : '协作路由已关闭，后续使用当前模型；/bakarouter 可开启单模型路由。');
    },
  });
  pi.registerCommand('bakahabits', {
    description: '习惯路由：status / on / off / threshold 5 / prepare / clear',
    handler: async (args, ctx) => {
      if (!habits) { habitNotice('习惯功能未配置或已由 CIRNO_HABITS=0 禁用。', ctx); return; }
      const option = args.trim() || 'status';
      const threshold = /^threshold ([1-9]\d{0,3})$/.exec(option);
      if (!['status', 'on', 'off', 'prepare', 'clear'].includes(option) && !threshold) {
        habitNotice('用法：/bakahabits status | on | off | threshold 5 | prepare | clear', ctx); return;
      }
      if (busy && option === 'prepare') { habitNotice('分类器忙，请稍后重试。', ctx); return; }
      const controller = new AbortController(); active.add(controller);
      try {
        if (option === 'prepare') {
          await habits.semantic.prepare({ signal: controller.signal, onProgress: message => ctx.ui.setStatus(ENTRY, message) });
          habitNotice('多语言匹配模型已准备好，后续推理在本机运行。', ctx); return;
        }
        if (option !== 'status') {
          routeEpoch++; pendingUse = null;
          verifiedTasks.clear();
          await habits.store.configure({ ...(threshold ? { threshold: Number(threshold[1]) } : {}),
            ...(['on', 'off'].includes(option) ? { enabled: option === 'on' } : {}), clear: option === 'clear' });
          approvals.clear(); pendingPreference = null;
          if (option === 'clear' && preferences) await preferences.configure({ clear: true });
          if (option === 'off') await habits.semantic.close();
        }
        const data = habits.store.read();
        const count = data.groups.reduce((n, g) => n + g.counts.reduce((s, c) => s + c.count, 0), 0);
        habitNotice(`习惯学习：${data.enabled ? '开' : '关'}；门槛 ${data.threshold} 次；${data.groups.length} 个类型/价格范围，${count} 次成功使用。近邻 Gemma 核验：${cfg.habits?.verify_uncertain === false ? '关' : '开'}。命中不强化；/bakahabits off 恢复每次 Gemma 分类，clear 清空记录。`, ctx);
      } catch (error) { habitFailure(error, ctx); }
      finally { active.delete(controller); ctx.ui.setStatus(ENTRY, modeLabel()); }
    },
  });
  pi.on('session_start', async (_event, ctx) => {
    lastMatchSummary = '';
    rotations = startRotations();
    closeTeam(); lastTeam = null;
    stalledTeam = false;
    if (superMode) automatic = false;
    setTeamTools(false);
    superMode = false;
    routeEpoch++; pendingUse = null; manualModel = null;
    verifiedTasks.clear(); approvals.clear(); pendingPreference = null;
    privacy.start(ctx);
    dispatchGuard?.close();
    routedBinding = undefined; retryRoute = undefined;
    // Reuse Pi's final dispatch guard so an auth-time URL override cannot
    // silently redirect a previously scored model or a Super worker.
    try {
      dispatchGuard = installPrivacyTransport(ctx.modelRegistry,{
        assertRequest(model, _context, options, requested) {
          if (model.type && model.type !== 'chat') return;
          if (sameModel(requested,model) && (options?.apiKey || options?.headers?.authorization)) {
            turnTargets.set(endpointId(model),health.bind(model,options));
          }
          if (!routedBinding || !automatic) return;
          if (!sameModel(requested,model)) {
            health.note(health.target(requested),{ kind:'address' });
            throw new RoutingError('ROUTER_ENDPOINT_CHANGED');
          }
          if ((!team && routedBinding !== binding(model)) || !health.isAvailable(model)
              || !ctx.modelRegistry.getAvailable().some(m => sameModel(m,model)))
            throw new RoutingError('ROUTER_MODEL_UNAVAILABLE');
        },
      });
    } catch { dispatchGuard = undefined; } // Registries without a Pi transport still have the selection checks.
    void checks.start(ctx.modelRegistry);
    if (boards) void boards.start().catch(() => {});
    if (ctx.mode === 'tui') ctx.ui.setStatus(ENTRY, modeLabel());
  });
  pi.on('before_agent_start', async (event, ctx) => {
    closeTeam();
    pendingUse = null; pendingPreference = null;
    snapshotModels(ctx);
    turnResult = undefined; responseMeta = undefined;
    retryRoute = undefined; routedBinding = undefined;
    turnHasOutput = false; turnToolError = false;
    try { privacy.observe(event, ctx); }
    catch { privacy.enforce(ctx); return; }
    if (event.messageType !== 'user') { privacy.enforce(ctx); return; }
    if (automatic && event.systemPromptOptions) {
      const options = event.systemPromptOptions;
      const guideline = superMode ? TURN_GUIDELINE + '\n' + TEAM_GUIDE : TURN_GUIDELINE;
      if (options.customPrompt) {
        if (!options.appendSystemPrompt?.includes(guideline)) {
          options.appendSystemPrompt = [options.appendSystemPrompt, guideline].filter(Boolean).join('\n');
        }
      } else if (!options.promptGuidelines.includes(guideline)) options.promptGuidelines.push(guideline);
    }
    if (superMode) {
      if (!TEAM_TOOLS.every(name => pi.getActiveTools().includes(name))) {
        ctx.abort(); reportError('TEAM_TOOLS_UNAVAILABLE', ctx, false); return;
      }
      await run(event.prompt, ctx, !!event.images?.length, false);
      if (!team || !privacy.enforce(ctx)) { closeTeam(); ctx.abort(); }
      return;
    }
    // An explicit manual selection owns the next turn; when routing is off it remains the current choice.
    if (manualModel && automatic && !health.isAvailable(manualModel)) manualModel = null;
    if (manualModel && sameModel(manualModel, ctx.model) && preferencesEnabled(ctx)) {
      manualModel = null;
      if (privacy.enforce(ctx) && !event.images?.length && ctx.model) {
        const mode = pricePreference.get();
        const models = () => privacy.models(ctx, ctx.modelRegistry.getAvailable()).filter(m => health.isAvailable(m));
        const view = () => preferenceView(ctx, models, 'ordinary', mode, pi.getActiveTools?.() ?? []);
        stagePreference(event.prompt, 'manual', ctx, { ...ctx.model }, view(), view);
      }
      return;
    }
    if (manualModel && sameModel(manualModel, ctx.model) && learningEnabled(ctx)) {
      if (!privacy.enforce(ctx)) return;
      if (!event.images?.length) {
        try {
          const profile = (habitServices?.manualProfile ?? manualTaskProfile)(event.prompt);
          if (profile?.reusable && validProfile(profile)) pendingUse = { id: randomUUID(), source: 'manual',
            text: event.prompt, profile, scope: habitScope(pricePreference.get(), effectivePrices(ctx), privacy.models(ctx, ctx.modelRegistry.getAvailable())),
            provider: ctx.model!.provider, model: ctx.model!.id, epoch: routeEpoch };
        } catch (error) { habitFailure(error, ctx); }
      }
      if (automatic) manualModel = null;
      return;
    }
    if (automatic) await run(event.prompt, ctx, !!event.images?.length, false);
    if (!privacy.enforce(ctx)) { pendingUse = null; pendingPreference = null; }
  });
  pi.on('model_select', async (event) => {
    if (routeState && event.source === 'set' && sameModel(event.model, routeState.switchingTo)) return;
    closeTeam(true);
    routeEpoch++;
    verifiedTasks.clear();
    pendingUse = null;
    manualModel = event.source === 'restore' ? null : { ...event.model };
    retryRoute = undefined; routedBinding = undefined;
    if (routeState) routeState.restoreModel = event.model;
  });
  pi.on('agent_start', async (_event, ctx) => {
    displayedModel = null; responseMeta = undefined; snapshotModels(ctx);
  });
  pi.on('tool_execution_start', async () => { turnHasOutput = true; });
  pi.on('message_update', async event => {
    const chunk = event.assistantMessageEvent;
    if (chunk?.type === 'text_delta' && chunk.delta.length) turnHasOutput = true;
  });
  pi.on('after_provider_response', async event => {
    // Only keep interpreted timing hints. Provider headers may contain credentials.
    const result = healthFailure(event);
    responseMeta = event.status >= 400 ? { status:event.status,
      ...(result.retryAfterMs !== undefined ? {retryAfterMs:result.retryAfterMs} : {}) } : undefined;
  });
  pi.on('agent_end', async (event, ctx) => {
    for (const reply of event.messages) {
      if (reply.role !== 'assistant') continue;
      const matches = turnModels.filter(m => m.provider === reply.provider && m.id === reply.model);
      if (matches.length === 1 && (!(reply as any).baseUrl || (reply as any).baseUrl === matches[0].baseUrl))
        capabilities.observe(matches[0], reply);
    }
    // Pi may emit agent_end for each automatic retry. Count only after the entire run settles.
    // Retain outcome metadata only, never task text or provider error bodies.
    const final = event.messages.findLast(message => message.role === 'assistant');
    const sent = turnModels.filter(m => m.provider === final?.provider && m.id === final?.model);
    turnResult = final && sent.length === 1 ? { model:sent[0],target:turnTargets.get(endpointId(sent[0])),
      result:health.outcome(sent[0],final,responseMeta) } : undefined;
    responseMeta = undefined;
    turnToolError ||= event.messages.some(m => m.role === 'toolResult' && m.isError);
    turnHasOutput ||= event.messages.some(m => m.role === 'toolResult' || (m.role === 'assistant'
      && (m.stopReason === 'toolUse' || m.content?.some(c => c.type === 'toolCall' || (c.type === 'text' && c.text.trim())))));
    if (pendingPreference) {
      const use = pendingPreference;
      const replies = event.messages.filter(m => m.role === 'assistant');
      use.completed = final?.stopReason === 'stop' && final.content.some(c => c.type === 'text' && c.text.trim());
      if (!use.completed || use.epoch !== routeEpoch || ctx.signal?.aborted ||
          replies.some(m => JSON.stringify([m.provider, m.model]) !== use.modelId || ['error','aborted','length'].includes(m.stopReason)) ||
          event.messages.some(m => m.role === 'toolResult' && m.isError) ||
          event.messages.filter(m => m.role === 'user').length > 1) use.failed = true;
    }
    const use = pendingUse; pendingUse = null;
    if (!use || !habits || use.epoch !== routeEpoch || ctx.signal?.aborted) return;
    const replies = event.messages.filter(m => m.role === 'assistant');
    const last = replies.at(-1);
    // Count one completed answer, never tool continuations, failed/truncated attempts, or a different model.
    if (!last || last.stopReason !== 'stop' || !last.content.some(c => c.type === 'text' && c.text.trim())
      || replies.some(m => m.provider !== use.provider || m.model !== use.model || ['error','aborted','length'].includes(m.stopReason))
      || event.messages.some(m => m.role === 'toolResult' && m.isError)
      || event.messages.filter(m => m.role === 'user').length > 1) return;
    const controller = new AbortController(); active.add(controller);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
    try {
      if (!habits.store.enabled()) return;
      const embedding = use.embedding ?? (await habits.semantic.embed(use.text, { signal,
        onProgress: message => ctx.ui.setStatus(ENTRY, message) })).vector;
      if (signal.aborted || use.epoch !== routeEpoch) return;
      await habits.store.record({ ...use, embedding, taskHash: hash(use.text),
        shouldRecord: () => !signal.aborted && use.epoch === routeEpoch });
    } catch (error) {
      if (!signal.aborted && !(error instanceof ClassifierError && error.code === 'SEMANTIC_INPUT_TOO_LONG')) habitFailure(error, ctx);
    } finally { active.delete(controller); ctx.ui.setStatus(ENTRY, modeLabel()); }
  });
  pi.on('agent_before_settle', async (event, ctx) => {
    if (event.outcome === 'error' && !ctx.signal?.aborted && !event.continue && !event.context.pendingMessages.length) {
      const outcome = finishHealth();
      const retry = retryRoute;
      retryRoute = undefined;
      if (outcome?.result?.kind === 'timeout' && retry && !turnHasOutput && !team?.status().jobs.length
          && await retry(outcome.model)) {
        pendingUse = null; pendingPreference = null;
        return { continue:true, entries:[{ type:'custom_message' as const, customType:'cirno-timeout-recovery',
          display:false, content:'上一模型在返回内容前超时。请完成本轮用户原始任务。' }] };
      }
      return;
    }
    if (!superMode || !team || event.outcome !== 'completed' || ctx.signal?.aborted ||
        team.controller.signal.aborted || event.continue || event.context.pendingMessages.length) return;
    const jobs = team.status().jobs;
    const pending = jobs.filter(j => !['accepted', 'blocked', 'cancelled', 'unsent'].includes(j.state));
    if (!pending.length) return;
    if (!privacy.enforce(ctx)) return;
    // A settlement boundary ensures the same coordinator and child task state
    // survive the continuation. Repeated final prose alone cannot consume more calls.
    const progress = JSON.stringify(jobs.map(j => [j.id, j.revision, j.state, j.attempts.length]));
    if (progress === lastContinuation) {
      stalledTeam = true;
      teamNotice(ctx, '统筹收到提醒后仍有工作包未推进，本轮已暂停。通过 /superbakarouter status 查看未完成项。');
      return;
    }
    lastContinuation = progress;
    const summary = pending.slice(0, 16).map(j => j.id + '=' + j.state).join('，');
    return { continue: true, entries: [{ type: 'custom_message' as const, customType: 'cirno-team-continue',
      display: false, content: '协作任务仍有 ' + pending.length + ' 项待办。' + summary +
        '。使用 cirno_team_status 查看完整分工，检查依赖，派发可执行的工作，依据实际证据验收或返工。若确实需要用户决定、预算或材料，记录具体阻碍并汇报。' }] };
  });
  pi.on('agent_settled', async (event, ctx) => {
    const use = pendingPreference;
    pendingPreference = null;
    const teamComplete = !superMode || (!!team && !stalledTeam && team.status().jobs.every(job => job.state === 'accepted'));
    if (use && preferences && teamComplete && use.completed && !use.failed) {
      const current = () => !event.aborted && !ctx.signal?.aborted && use.epoch === routeEpoch && use.current();
      await preferences.record({ ...use, shouldRecord: current });
    }
    closeTeam();
    finishHealth(event.aborted || !!ctx.signal?.aborted);
    retryRoute = undefined; routedBinding = undefined;
    turnModels = []; turnTargets.clear();
  });
  // Read the actual assistant message, so a model switched by another extension is not mislabeled.
  // message_end is a fallback for transports that omit model identity at message_start.
  for (const eventName of ['message_start', 'message_end'] as const) pi.on(eventName, async (event, ctx) => {
    const message = event.message;
    if (message.role !== 'assistant' || !message.provider || !message.model) return;
    const model = `${message.provider}/${message.model}`.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 400);
    if (model === displayedModel) return;
    displayedModel = model;
    pi.appendEntry(EXECUTION_ENTRY, { model });
    const label = `本次回答模型：${model}`;
    if (ctx.mode === 'rpc') ctx.ui.notify(label, 'info');
    else if (ctx.mode === 'json') process.stderr.write(JSON.stringify({ type: EXECUTION_ENTRY, model }) + '\n');
    else if (ctx.mode === 'print') process.stderr.write(label + '\n');
  });
  pi.on('session_shutdown', async () => {
    closeTeam(); superMode = false; lastTeam = null;
    automatic = false;
    routeEpoch++;
    pendingUse = null; manualModel = null;
    verifiedTasks.clear();
    for (const controller of active) controller.abort();
    approvals.clear(); pendingPreference = null;
    privacy.close();
    dispatchGuard?.close(); dispatchGuard = undefined;
    retryRoute = undefined; routedBinding = undefined; turnResult = undefined;
    await Promise.all([backend.close(), habits?.semantic.close(), boards?.close(), checks.close()]);
  });
}
