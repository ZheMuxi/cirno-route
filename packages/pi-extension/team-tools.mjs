import { Type } from '@earendil-works/pi-ai';
import { ClassifierError } from './core.mjs';
import { PrivacyError } from './privacy-policy.mjs';
import { PricingError } from './pricing.mjs';
import { MAX_CHECK, MAX_CHECKS, MAX_CONTEXT, MAX_PATHS, MAX_SCOPE_PATH, TEAM_MODES, TeamError } from './team-router.mjs';

const choices = values => Type.Union(values.map(value => Type.Literal(value)));
const part = Type.Object({
  role: Type.String({ minLength: 1, maxLength: 60, description: '工作职责，如规划、后端、前端、审阅；不要指定型号。' }),
  brief: Type.String({ minLength: 1, maxLength: 8000, description: '该工作包可以独立理解的具体任务。' }),
  key: Type.Optional(Type.String({ maxLength: 64, description: '为同一批提交中的其他工作包提供依赖别名。' })),
  mode: Type.Optional(choices(TEAM_MODES)),
  paths: Type.Optional(Type.Array(Type.String({ maxLength: MAX_SCOPE_PATH }), { maxItems: MAX_PATHS,
    description: '工作区内相对路径，可列文件或目录。implement 必填，仅允许修改所列范围。' })),
  dependencies: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), {
    description: '前置工作包 ID 或同批 key。前置任务验收后才可派发，其验收成果随派发传给下游。' })),
  deliverable: Type.Optional(Type.String({ maxLength: 2400, description: '可直接核对的交付物。使用工具的模式必填。' })),
  acceptance: Type.Optional(Type.String({ maxLength: 2400, description: '判定交付合格的具体条件。使用工具的模式必填。' })),
  checks: Type.Optional(Type.Array(Type.String({ maxLength: MAX_CHECK }), { maxItems: MAX_CHECKS,
    description: 'implement 或 verify 可运行的精确项目检查命令，由统筹按授权逐条列出。有检查命令的工作包会单独运行。' })),
}, { additionalProperties: false });
const delivery = Type.Object({
  id: Type.String({ description: '本轮分工表给出的工作包 ID。' }),
  context: Type.Optional(Type.String({ maxLength: MAX_CONTEXT, description: '仅传本工作包所需资料，例如接口契约或必要源码。' })),
  feedback: Type.Optional(Type.String({ maxLength: 2400, description: '旧版纯报告任务的返工反馈。新工作包通过 cirno_team_review 请求返工。' })),
  reassign: Type.Optional(Type.Boolean({ description: '旧版纯报告任务返工时排除已用模型。' })),
}, { additionalProperties: false });
const review = Type.Object({
  id: Type.String({ description: '本轮分工表给出的工作包 ID。' }),
  action: choices(['accept', 'rework', 'block']),
  reason: Type.String({ minLength: 1, maxLength: 2400,
    description: '验收时记录实际核对的依据；返工时列出需修正的问题；阻塞时注明尚缺的依赖、材料、权限、预算或决定。' }),
  reassign: Type.Optional(Type.Boolean({ description: '返工时排除此前模型，再按相同价格偏好选模。' })),
}, { additionalProperties: false });

const definitions = [
  { name: 'cirno_team_assign', label: '路由器分工',
    description: '按交付物和依赖拆分工作包，可同时提交或继续追加。read 阅读分析，implement 在范围内改文件，verify 核查成果和执行列明的检查，research 调研，report 直接交付纯文本报告。路由器按能力和价格偏好选模。',
    parameters: Type.Object({ parts: Type.Array(part, { minItems: 1 }) }, { additionalProperties: false }),
    run: (team, args, ctx, signal) => team.assign(args.parts, ctx, signal) },
  { name: 'cirno_team_dispatch', label: '统筹派发与接收汇报',
    description: '派发前置任务均已验收的工作包，取回报告和工具记录。同批最多同时执行两个，兼顾文件范围与检查命令。收到报告后需要验收。',
    parameters: Type.Object({ jobs: Type.Array(delivery, { minItems: 1 }) }, { additionalProperties: false }),
    run: (team, args, ctx, signal) => team.dispatch(args.jobs, ctx, signal) },
  { name: 'cirno_team_review', label: '验收、返工或记录阻塞',
    description: '核对交付物后以 accept 记录验收依据；使用工具的工作包须有成功工具记录，列明的项目检查须全部通过。以 rework 说明待修正问题后重新派发；以 block 记录确实无法推进的原因。重新打开已验收的工作包会使下游旧成果待复核。',
    parameters: review,
    run: (team, args, ctx, signal) => team.review(args, ctx, signal) },
  { name: 'cirno_team_status', label: '查看协作进度',
    description: '查看工作包的状态、前置任务、尝试次数、工作进度及明确的阻塞原因。',
    parameters: Type.Object({}, { additionalProperties: false }),
    run: (team, _args, ctx, signal) => team.inspect(ctx, signal) },
];
export const TEAM_TOOLS = definitions.map(({ name }) => name);

export function registerTeamTools(pi, getTeam) {
  for (const { run, ...definition } of definitions) {
    pi.registerTool({
      ...definition, defaultActive: false, executionMode: 'sequential',
      async execute(_id, args, signal, _update, ctx) {
        const team = getTeam();
        if (!team) throw new Error('TEAM_INACTIVE');
        try {
          const value = await run(team, args, ctx, signal);
          const count = Array.isArray(value) ? value.length : (value.jobs?.length ?? 1);
          return { content: [{ type: 'text', text: JSON.stringify(value) }], details: { count } };
        } catch (e) {
          if (e instanceof PrivacyError) ctx.abort();
          const known = e instanceof TeamError || e instanceof PrivacyError || e instanceof ClassifierError || e instanceof PricingError;
          throw new Error(known ? e.code : 'TEAM_UNAVAILABLE');
        }
      },
    });
  }
}
