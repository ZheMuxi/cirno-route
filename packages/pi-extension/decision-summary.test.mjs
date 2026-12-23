import test from 'node:test';
import assert from 'node:assert/strict';
import { formatOverview, formatModels, formatTrend } from './decision-summary.mjs';

function row(overrides = {}) {
  return {
    role: 'ordinary', model: 'provider/model', outcome: 'completed', feedback: 'none',
    classificationMs: null, answerMs: null, tokens: null, usd: null, mode: 'local',
    ...overrides,
  };
}

test('empty records and a single root cannot produce a trend', () => {
  assert.equal(formatOverview([]), '决策概览 · 暂无记录');
  assert.equal(formatModels([]), '实际模型分布 · 暂无记录');
  assert.match(formatTrend([]), /0 个主任务，尚不足/);
  assert.match(formatTrend([row({ role: 'worker:implement' }), row()]), /1 个主任务，尚不足/);
});

test('learning comparisons count actual pre-selection feedback, excluding unscored and non-ordinary turns', () => {
  const summary = formatTrend([
    row({ feedback:'good', samplesBefore:3 }), row({ feedback:'partial', samplesBefore:1 }),
    row({ feedback:'skip',samplesBefore:0 }), row({ feedback:'bad',samplesBefore:0 }),
    row({ feedback:'good',role:'fixed',samplesBefore:4 }), row({ feedback:'good' }),
  ]);
  assert.match(summary,/尚无反馈 · 2 次 · 人工满意率 0\/1.*评价覆盖率 1\/2/);
  assert.match(summary,/已有反馈 · 2 次 · 人工满意率 1\/2.*评价覆盖率 2\/2/);
});

test('v2 learning comparisons separate transfer from actual context feedback and leave historical v1 data intact', () => {
  const rows = [
    row({ feedback:'good',samplesBefore:12,contextSamplesBefore:0,trial:true }),
    row({ feedback:'bad',samplesBefore:3,contextSamplesBefore:2 }),
    row({ feedback:'partial',samplesBefore:2 }),
  ];
  const summary = formatTrend(rows);
  assert.match(summary,/同类反馈分组/);
  assert.match(summary,/尚无反馈 · 1 次 · 人工满意率 1\/1/);
  assert.match(summary,/已有反馈 · 1 次 · 人工满意率 0\/1/);
  assert.match(formatOverview(rows),/低风险探索选模 1 次 · 人工满意率 1\/1/);
});

test('overview distinguishes completion, human ratings, worker reviews and missing usage', () => {
  const rows = [
    row({ feedback: 'good', classificationMs: 20, answerMs: 100, tokens: 100, usd: 0.01 }),
    row({ role: 'fixed', feedback: 'partial', outcome: 'failed', classificationMs: 10, answerMs: 500, knownTokens: 3, knownUsd: 0.002 }),
    row({ role: 'coordinator', feedback: 'bad', classificationMs: 50, answerMs: 3000, tokens: 10, usd: 0, knownTokens: 10, knownUsd: 0 }),
    row({ feedback: 'skip', outcome: 'cancelled', classificationMs: 0, tokens: 0, usd: 0 }),
    row({ outcome: 'incomplete' }),
    row({ role: 'worker:implement', feedback: 'accept', outcome: 'reported', answerMs: 30, tokens: 5, usd: 0.001 }),
    row({ role: 'worker:implement', feedback: 'rework', answerMs: 50, knownTokens: 7, knownUsd: 0.0005 }),
    row({ role: 'worker:review', feedback: 'json_pass', answerMs: 200, tokens: 30, usd: 0.03 }),
    row({ role: 'worker:review', feedback: 'json_fail', outcome: 'failed', answerMs: 100 }),
  ];
  const before = structuredClone(rows);
  const summary = formatOverview(rows);
  assert.match(summary, /5 个主任务 · 4 次协作执行/);
  assert.match(summary, /响应完成率 2\/5（40\.0%） · 失败 1 · 取消 1 · 未完结 1/);
  assert.match(summary, /人工满意率 1\/3（33\.3%） · 评价覆盖率 3\/5（60\.0%）/);
  assert.match(summary, /满意 1 · 基本满意 1 · 不满意 1 · 跳过 1 · 未评价 1/);
  assert.match(summary, /分类用时（主任务） P50 10ms · P95 50ms（4\/5 有记录）/);
  assert.match(summary, /回答用时（主任务） P50 500ms · P95 3s（3\/5 有记录）/);
  assert.match(summary, /Token（含协作） 已知合计 155 · 用量缺失或不完整 4\/9/);
  assert.match(summary, /费用（含协作） 已知估算合计 \$0\.0435 · 金额缺失或不完整 4\/9/);
  assert.match(summary, /协作执行结果 · 完成 2 · 已报告 1 · 失败 1/);
  assert.match(summary, /协作审查 · 验收 1 · 返工 1/);
  assert.match(summary, /回答用时（协作） P50 50ms · P95 200ms（4\/4 有记录）/);
  assert.doesNotMatch(summary, /JSON/);
  assert.deepEqual(rows, before);
});

test('worker ratings and machine checks never count as human satisfaction', () => {
  const summary = formatOverview([
    row({ feedback: 'json_pass' }), row({ feedback: 'json_fail' }), row({ feedback: 'none' }),
    row({ role: 'worker:implement', feedback: 'good' }),
  ]);
  assert.match(summary, /人工满意率 暂无样本 · 评价覆盖率 0\/3（0\.0%）/);
  assert.match(summary, /自动 JSON 检查 · 通过 1 · 失败 1/);
  assert.match(summary, /分类用时（主任务） 暂无样本/);
  assert.match(summary, /回答用时（主任务） 暂无样本/);
});

test('model counts use actual models, with unknown and smaller groups counted', () => {
  const rows = [
    ...Array.from({ length: 11 }, (_, index) => row({ model: `p/${String(index).padStart(2, '0')}`, usd: 0.01 })),
    row({ model: 'p/00', role: 'worker:review', knownUsd: 0.005, selectedModel: 'unused/model' }),
    row({ model: null, knownUsd: 0.002, selectedModel: 'unused/model' }),
  ];
  const summary = formatModels(rows);
  assert.match(summary, /13 条执行记录 · 13 条模型记录 · 11 个已知模型/);
  assert.match(summary, /p\/00 · 2\/13（15\.4%）（主任务 1 · 协作 1）· \$0\.015 · 金额缺失或不完整 1\/2/);
  assert.match(summary, /其余 1 个模型 · 1\/13（7\.7%）.*\$0\.01/);
  assert.match(summary, /模型未知 · 1\/13（7\.7%）.*\$0\.002 · 金额缺失或不完整 1\/1/);
  assert.doesNotMatch(summary, /p\/10|unused\/model/);
});

test('model retries contribute once per actual responding model and use each model subtotal', () => {
  const rows = [
    row({ model: 'p/primary', feedback:'good', knownUsd: 0.05, usd: null, byModel: [
      { model: 'p/primary', knownUsd: 0.01, usd: 0.01 },
      { model: 'p/retry', knownUsd: 0.04, usd: null },
    ] }),
    row({ model: 'p/retry', role: 'worker:implement', usd: 0.01 }),
  ];
  const summary = formatModels(rows);
  assert.match(summary, /2 条执行记录 · 3 条模型记录 · 2 个已知模型/);
  assert.match(summary, /p\/retry · 2\/3（66\.7%）（主任务 1 · 协作 1）· \$0\.05 · 金额缺失或不完整 1\/2/);
  assert.match(summary, /p\/primary · 1\/3（33\.3%）（主任务 1 · 协作 0）· \$0\.01 · 金额缺失或不完整 0\/1/);
  assert.match(summary, /p\/primary .*人工满意率 1\/1/);
  assert.doesNotMatch(summary, /p\/retry .*人工满意率/);
  assert.match(formatOverview(rows), /已知估算合计 \$0\.06/);
});

test('fully unknown cost or usage is distinct from a measured zero', () => {
  const unknown = row({ knownUsd: 0, knownTokens: 0 });
  const measured = row({ usd: 0, tokens: 0, knownUsd: 0, knownTokens: 0 });
  assert.match(formatOverview([unknown]), /暂无已知用量 · 用量缺失或不完整 1\/1/);
  assert.match(formatOverview([unknown]), /暂无已知金额 · 金额缺失或不完整 1\/1/);
  assert.match(formatModels([unknown]), /暂无已知金额 · 金额缺失或不完整 1\/1/);
  assert.match(formatOverview([unknown, measured]), /已知估算合计 \$0\.00 · 金额缺失或不完整 1\/2/);
  assert.match(formatModels([unknown, measured]), /\$0\.00 · 金额缺失或不完整 1\/2/);
});

test('trend compares equal root windows and counts only fully priced tasks including associated workers', () => {
  const rows = [
    row({ role: 'coordinator', group: 'recentA', usd: 0.1, feedback: 'good', answerMs: 1000 }),
    row({ role: 'worker:implement', group: 'recentA', usd: 0.2, feedback: 'accept', answerMs: 60 }),
    row({ role: 'coordinator', group: 'recentB', knownUsd: 0.4, outcome: 'incomplete' }),
    row({ role: 'coordinator', group: 'priorA', usd: 0.05, feedback: 'partial', answerMs: 500 }),
    row({ role: 'worker:review', group: 'priorA', usd: 0.05, feedback: 'json_pass' }),
    row({ group: 'priorB', usd: 0.01, feedback: 'good', answerMs: 100 }),
    row({ role: 'worker:implement', group: 'recentB', usd: 5 }),
    row({ group: 'older', usd: 99, feedback: 'bad' }),
    row({ role: 'worker:implement', group: 'older', usd: 99 }),
  ];
  const summary = formatTrend(rows);
  assert.match(summary, /每窗 2 个主任务/);
  assert.match(summary, /响应完成率 2\/2（100\.0%） → 1\/2（50\.0%）/);
  assert.match(summary, /人工满意率 1\/2（50\.0%） → 1\/1（100\.0%）/);
  assert.match(summary, /人工评价缺失（含跳过） 0\/2（0\.0%） → 1\/2（50\.0%）/);
  assert.match(summary, /回答用时 P50 100ms · P95 500ms（2\/2 有记录） → P50 1s · P95 1s（1\/2 有记录）/);
  assert.match(summary, /单任务平均估算费用（含同组协作） \$0\.055（2\/2 完整计价） → \$0\.30（1\/2 完整计价）/);
  assert.match(summary, /样本较少/);
  assert.match(summary, /不能推断路由的因果效果/);
});

test('trend limits windows to 20 root tasks and excludes tasks with incomplete worker cost', () => {
  const rows = [
    row({ group: 'missingWorker', role: 'coordinator', usd: 5, feedback: 'good' }),
    row({ role: 'worker:implement', group: 'missingWorker', knownUsd: 0.2 }),
    ...Array.from({ length: 19 }, () => row({ usd: 0.1, feedback: 'good' })),
    ...Array.from({ length: 20 }, () => row({ usd: 0.2, feedback: 'partial' })),
    ...Array.from({ length: 4 }, () => row({ usd: 10, feedback: 'skip' })),
  ];
  const summary = formatTrend(rows);
  assert.match(summary, /每窗 20 个主任务/);
  assert.match(summary, /单任务平均估算费用（含同组协作） \$0\.20（20\/20 完整计价） → \$0\.10（19\/20 完整计价）/);
  assert.doesNotMatch(summary, /样本较少/);
});

test('ambiguous group associations cannot double-count worker costs', () => {
  const rows = [
    row({ group: 'ambiguous', role: 'coordinator', usd: 0.1 }),
    row({ group: 'ambiguous', role: 'coordinator', usd: 0.1 }),
    row({ group: 'ambiguous', role: 'worker:implement', usd: 0.3 }),
    row({ group: null, role: 'coordinator', usd: 0.1 }),
    row({ role: 'worker:implement', usd: 1 }),
    row({ usd: 0 }),
  ];
  assert.match(formatTrend(rows), /\$0\.00（1\/2 完整计价） → 暂无完整计价（0\/2）/);
});
