const countFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const costFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const isWorker = row => row.role.startsWith('worker:');
const hasNumber = value => Number.isFinite(value) && value >= 0;
const count = (rows, field, value) => rows.filter(row => row[field] === value).length;

function rate(numerator, denominator) {
  return denominator ? `${numerator}/${denominator}（${(100 * numerator / denominator).toFixed(1)}%）` : '暂无样本';
}

function money(value) {
  return value > 0 && value < 0.000001 ? '<$0.000001' : `$${costFormat.format(value)}`;
}

function duration(value) {
  return value < 1000 ? `${countFormat.format(value)}ms` : `${countFormat.format(value / 1000)}s`;
}

function totals(rows, field, knownField) {
  let total = 0, missing = 0;
  for (const row of rows) {
    if (!hasNumber(row[field])) missing++;
    if (hasNumber(row[knownField])) total += row[knownField];
    else if (hasNumber(row[field])) total += row[field];
  }
  return { total, missing, hasKnown: total > 0 || missing < rows.length };
}

function humanFeedback(roots) {
  const good = count(roots, 'feedback', 'good');
  const partial = count(roots, 'feedback', 'partial');
  const bad = count(roots, 'feedback', 'bad');
  const skip = count(roots, 'feedback', 'skip');
  const rated = good + partial + bad;
  return { good, partial, bad, skip, rated, missing: roots.length - rated };
}

function timing(rows, field) {
  const values = rows.map(row => row[field]).filter(hasNumber).sort((a, b) => a - b);
  if (!values.length) return '暂无样本';
  const percentile = p => duration(values[Math.ceil(values.length * p) - 1]);
  return `P50 ${percentile(0.50)} · P95 ${percentile(0.95)}（${values.length}/${rows.length} 有记录）`;
}

export function formatOverview(rows) {
  if (!rows.length) return '决策概览 · 暂无记录';
  const roots = rows.filter(row => !isWorker(row));
  const workers = rows.filter(isWorker);
  const feedback = humanFeedback(roots);
  const tokens = totals(rows, 'tokens', 'knownTokens');
  const cost = totals(rows, 'usd', 'knownUsd');
  const outcomes = [['failed', '失败'], ['cancelled', '取消'], ['incomplete', '未完结'], ['reported', '已报告']];
  const otherOutcomes = outcomes.filter(([value]) => count(roots, 'outcome', value))
    .map(([value, label]) => `${label} ${count(roots, 'outcome', value)}`);
  const lines = [
    `决策概览 · ${roots.length} 个主任务 · ${workers.length} 次协作执行`,
    `主任务 · 普通 ${count(roots, 'role', 'ordinary')} · 固定 ${count(roots, 'role', 'fixed')} · 统筹 ${count(roots, 'role', 'coordinator')}`,
    `响应完成率 ${rate(count(roots, 'outcome', 'completed'), roots.length)}${otherOutcomes.length ? ` · ${otherOutcomes.join(' · ')}` : ''}`,
    `人工满意率 ${rate(feedback.good, feedback.rated)} · 评价覆盖率 ${rate(feedback.rated, roots.length)}`,
    `人工评价 · 满意 ${feedback.good} · 基本满意 ${feedback.partial} · 不满意 ${feedback.bad} · 跳过 ${feedback.skip} · 未评价 ${feedback.missing - feedback.skip}`,
  ];
  const jsonPass = count(roots, 'feedback', 'json_pass'), jsonFail = count(roots, 'feedback', 'json_fail');
  const trials = roots.filter(row => row.trial);
  if (trials.length) {
    const ratings = humanFeedback(trials);
    lines.push('低风险探索选模 '+trials.length+' 次 · 人工满意率 '+rate(ratings.good,ratings.rated));
  }
  if (jsonPass + jsonFail) lines.push(`自动 JSON 检查 · 通过 ${jsonPass} · 失败 ${jsonFail}`);
  lines.push(
    `分类用时（主任务） ${timing(roots, 'classificationMs')}`,
    `回答用时（主任务） ${timing(roots, 'answerMs')}`,
    `Token（含协作） ${tokens.hasKnown ? `已知合计 ${countFormat.format(tokens.total)}` : '暂无已知用量'} · 用量缺失或不完整 ${tokens.missing}/${rows.length}`,
    `费用（含协作） ${cost.hasKnown ? `已知估算合计 ${money(cost.total)}` : '暂无已知金额'} · 金额缺失或不完整 ${cost.missing}/${rows.length}`,
  );
  if (workers.length) {
    const workerOutcomes = [['completed', '完成'], ['reported', '已报告'], ...outcomes.slice(0, 3)];
    lines.push(
      `协作执行结果 · ${workerOutcomes.map(([value, label]) => `${label} ${count(workers, 'outcome', value)}`).join(' · ')}`,
      `协作审查 · 验收 ${count(workers, 'feedback', 'accept')} · 返工 ${count(workers, 'feedback', 'rework')}`,
      `回答用时（协作） ${timing(workers, 'answerMs')}`,
    );
  }
  return lines.join('\n');
}

export function formatModels(rows) {
  if (!rows.length) return '实际模型分布 · 暂无记录';
  const uses = rows.flatMap(row => row.byModel?.length ? row.byModel.map(part => ({
    ...row, ...part, feedback:row.model === part.model ? row.feedback : 'none',
  })) : [row]);
  const byModel = new Map();
  for (const row of uses) {
    const model = row.model ?? null;
    if (!byModel.has(model)) byModel.set(model, []);
    byModel.get(model).push(row);
  }
  const unknown = byModel.get(null) ?? [];
  byModel.delete(null);
  const models = [...byModel].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  function modelLine(model, used) {
    const workers = used.filter(isWorker).length;
    const cost = totals(used, 'usd', 'knownUsd');
    const ratings = humanFeedback(used.filter(row => !isWorker(row)));
    return `${model} · ${rate(used.length, uses.length)}（主任务 ${used.length - workers} · 协作 ${workers}）· ${cost.hasKnown ? money(cost.total) : '暂无已知金额'} · 金额缺失或不完整 ${cost.missing}/${used.length}`
      + (ratings.rated ? ' · 人工满意率 '+rate(ratings.good,ratings.rated) : '');
  }
  const lines = [
    `实际模型分布 · ${rows.length} 条执行记录 · ${uses.length} 条模型记录 · ${models.length} 个已知模型`,
    '每条执行记录中每个响应模型计一次。金额为已知估算费用，人工评价只归入最终回答模型。',
    ...models.slice(0, 10).map(([model, used]) => modelLine(model, used)),
  ];
  if (models.length > 10) lines.push(modelLine(`其余 ${models.length - 10} 个模型`, models.slice(10).flatMap(([, used]) => used)));
  if (unknown.length) lines.push(modelLine('模型未知', unknown));
  return lines.join('\n');
}

function fullyPricedTasks(roots, workersByGroup, rootCountByGroup) {
  let total = 0, priced = 0;
  for (const root of roots) {
    if (root.group == null && root.role === 'coordinator') continue;
    if (root.group != null && rootCountByGroup.get(root.group) !== 1) continue;
    const workers = workersByGroup.get(root.group) ?? [];
    const taskRows = [root, ...workers];
    if (!taskRows.every(row => hasNumber(row.usd))) continue;
    total += taskRows.reduce((sum, row) => sum + row.usd, 0);
    priced++;
  }
  return priced ? `${money(total / priced)}（${priced}/${roots.length} 完整计价）` : `暂无完整计价（0/${roots.length}）`;
}

export function formatTrend(rows) {
  const roots = rows.filter(row => !isWorker(row));
  const size = Math.min(20, Math.floor(roots.length / 2));
  if (!size) return `近期趋势 · ${roots.length} 个主任务，尚不足两个独立比较窗口`;
  const windows = [roots.slice(0, size), roots.slice(size, size * 2)];
  const workersByGroup = new Map(), rootCountByGroup = new Map();
  for (const row of rows) {
    if (row.group == null) continue;
    if (isWorker(row)) {
      if (!workersByGroup.has(row.group)) workersByGroup.set(row.group, []);
      workersByGroup.get(row.group).push(row);
    } else {
      rootCountByGroup.set(row.group, (rootCountByGroup.get(row.group) ?? 0) + 1);
    }
  }
  const lines = [`近期趋势 · 以上一个窗口 → 最近窗口排列，每窗 ${size} 个主任务`];
  function compare(label, metric) {
    lines.push(`${label} ${metric(windows[1])} → ${metric(windows[0])}`);
  }
  compare('响应完成率', tasks => rate(count(tasks, 'outcome', 'completed'), tasks.length));
  compare('人工满意率', tasks => {
    const feedback = humanFeedback(tasks);
    return rate(feedback.good, feedback.rated);
  });
  compare('人工评价缺失（含跳过）', tasks => rate(humanFeedback(tasks).missing, tasks.length));
  compare('分类用时', tasks => timing(tasks, 'classificationMs'));
  compare('回答用时', tasks => timing(tasks, 'answerMs'));
  compare('单任务平均估算费用（含同组协作）', tasks => fullyPricedTasks(tasks, workersByGroup, rootCountByGroup));
  const ordinary = roots.filter(row => row.role === 'ordinary' && hasNumber(row.samplesBefore));
  const contextual = ordinary.filter(row => hasNumber(row.contextSamplesBefore));
  const scored = contextual.length ? contextual : ordinary;
  const sampleKey = contextual.length ? 'contextSamplesBefore' : 'samplesBefore';
  if (scored.length) {
    lines.push(contextual.length ? '普通自动路由 · 按选模时已有的同类反馈分组（仅含新版记录）'
      : '普通自动路由 · 按选模时该模型已有的学习反馈分组（旧版记录）');
    for (const [label,group] of [['尚无反馈',scored.filter(r => !r[sampleKey])],
      ['已有反馈',scored.filter(r => r[sampleKey] > 0)]]) {
      const f = humanFeedback(group);
      lines.push(label+' · '+group.length+' 次 · 人工满意率 '+rate(f.good,f.rated)+' · 评价覆盖率 '+rate(f.rated,group.length));
    }
  }
  if (size < 5 || windows.some(tasks => humanFeedback(tasks).rated < 5)) {
    lines.push('任务或人工评价样本较少，比较存在较大不确定性。');
  }
  lines.push('仅供观察，任务类型、难度、模型及其他条件可能不同，不能推断路由的因果效果。');
  return lines.join('\n');
}
