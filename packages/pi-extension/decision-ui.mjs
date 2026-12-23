import { TAXONOMY } from './habits.mjs';
import { PRICE_MODES, routingExplanation } from './pricing.mjs';
import { formatModels, formatOverview, formatTrend } from './decision-summary.mjs';

const outcomes = { completed:'正常完成', incomplete:'未完整结束', failed:'失败', cancelled:'已取消', reported:'已汇报' };
const feedback = { good:'满意', partial:'基本满意', bad:'不满意', skip:'跳过', none:'未评价',
  accept:'验收', rework:'返工', json_pass:'JSON 格式通过', json_fail:'JSON 格式未通过' };
const roles = { ordinary:'普通', fixed:'固定', coordinator:'统筹', 'worker:read':'阅读', 'worker:verify':'核查',
  'worker:implement':'实现', 'worker:report':'报告', 'worker:research':'调研' };
const difficulty = { routine:'常规', complex:'复杂', unknown:'难度未知' };
const labels = { local:'本地学习', hybrid:'混合评分', off:'原评分策略', fixed:'固定模型' };
const sources = { router:'自动评分', retry:'重选', preference:'模型偏好', habit:'习惯命中', fixed:'固定' };
const ms = n => n == null ? '未计时' : n+' ms';
const cost = n => n == null ? '未知' : n === 0 ? '$0' : '$' + Number(n.toPrecision(6));
const when = t => new Date(t).toLocaleString('zh-CN',{ hour12:false });

function caption(row,index) {
  return (index+1) + '. ' + when(row.createdAt) + ' · ' + roles[row.role] + ' · '
    + (row.model ?? '未确认模型') + ' · ' + outcomes[row.outcome] + ' · ' + feedback[row.feedback];
}

export function formatDecision(row) {
  const { candidates, calls, selections } = row.detail;
  const lines = [
    when(row.createdAt) + ' · ' + roles[row.role] + ' · ' + labels[row.mode] + ' · ' + (PRICE_MODES[row.preference] ?? '价格偏好未知'),
    (TAXONOMY.kinds[row.kind] ?? '类型未知') + ' · ' + difficulty[row.difficulty] + (row.requirements.length ? ' · ' + row.requirements.join(' / ') : ''),
    '选定 ' + (selections.map(s => sources[s.source]+' '+(s.model ?? '未知')).join(' → ') || '无') + ' · 实际 ' + (row.model ?? '未确认'),
    ...selections.filter(s => s.reason).map(s => (s.model ?? '选模依据') + ' · '
      + routingExplanation({ reason:s.reason, policy_version:row.policy, trial_trigger:s.trigger }) + (s.ties > 1 ? ' · '+s.ties+' 个同等候选轮换' : '')),
    outcomes[row.outcome] + ' · ' + feedback[row.feedback] + ' · 分类 ' + ms(row.classificationMs) + ' · 回答 ' + ms(row.answerMs),
    'Token ' + (row.tokens ?? '未知') + ' · 输入 ' + (row.input ?? '?') + ' · 输出 ' + (row.output ?? '?')
      + ' · 缓存读/写 ' + (row.cacheRead ?? '?') + '/' + (row.cacheWrite ?? '?'),
    '参考 API 费用 ' + cost(row.usd) + (row.usd == null && row.knownUsd > 0 ? ' · 已知部分 ' + cost(row.knownUsd) : ''),
    [row.pipeline,row.policy,row.alpha == null ? null : '探索系数上限 '+row.alpha].filter(Boolean).join(' · '),
  ];
  if (calls.length > 1) lines.push(...calls.map((c,i) =>
    '请求 ' + (i+1) + ' · ' + (c.model ?? '未知') + ' · ' + (c.tokens ?? '?') + ' token · ' + cost(c.usd)));
  if (candidates.length) {
    lines.push('候选模型 · ' + candidates.length + ' 个');
    for (const item of candidates) lines.push((item.model ?? '匿名型号') + ' · '
      + (item.score == null ? '未评分' : item.score.toFixed(1)+'/'+row.scale)
      + (item.eligible ? '' : ' · 未通过筛选')
      + (item.uncertainty == null ? '' : ' · 不确定性 '+item.uncertainty)
      + (item.prior > 0 ? ' · 榜单权重 '+(item.prior * 100).toFixed(1)+'%' : '')
      + (item.samples == null ? '' : ' · 历史反馈 '+item.samples+' 次')
      + (item.contextSamples == null ? '' : ' · 同类 '+item.contextSamples+' 次')
      + (item.explorationBonus > 0 ? ' · 探索奖励 +'+item.explorationBonus.toFixed(2)+' · 上界 '+item.upperBound?.toFixed(2) : '')
      + (item.effectiveAlpha > 0 ? ' · 探索系数 '+item.effectiveAlpha : ''));
  }
  return lines.filter(Boolean).join('\n');
}

function byTask(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.role.startsWith('worker:')) continue;
    if (!groups.has(row.kind)) groups.set(row.kind,{ total:0, good:0, rated:0, complex:0 });
    const stats = groups.get(row.kind);
    stats.total++;
    if (row.difficulty === 'complex') stats.complex++;
    if (['good','partial','bad'].includes(row.feedback)) stats.rated++;
    if (row.feedback === 'good') stats.good++;
  }
  return ['按任务类型 · 只统计主任务 · 满意数 / 有效人工评价数',
    ...Array.from(groups).sort((a,b) => b[1].total-a[1].total).map(([kind,x]) =>
      (TAXONOMY.kinds[kind] ?? '未知') + ' · ' + x.total + ' 次 · 复杂 ' + x.complex + ' · '
        + (x.rated ? '满意 '+x.good+'/'+x.rated : '暂无评价')),
    ...(groups.size ? [] : ['暂无记录'])].join('\n');
}

export async function showStatistics(store, input, ctx) {
  const tui = ctx.mode === 'tui' && typeof ctx.ui?.select === 'function';
  const show = (message,warning = false) => {
    if (ctx.mode === 'tui' || ctx.mode === 'rpc') ctx.ui.notify(message,warning ? 'warning' : 'info');
    else process.stderr.write(JSON.stringify({ type:'cirno-stats', message }) + '\n');
  };
  if (!store) return show('当前配置未启用决策记录。');
  try {
    const state = store.status();
    const title = '学习统计 · ' + (state.enabled ? '记录中' : '已暂停') + ' · 最多保留 ' + store.limit + ' 个主任务';
    let option = input.trim() || 'overview';
    if (option === 'menu' && tui) {
      const actions = new Map([['统计概览','overview'],['最近决策','recent'],['实际模型分布','models'],
        ['按任务类型查看','tasks'],['近期变化','trend'],state.enabled ? ['暂停记录','off'] : ['恢复记录','on'],
        ['清空统计记录','clear']]);
      option = actions.get(await ctx.ui.select(title,[...actions.keys()]));
      if (!option) return;
    }
    if (['on','off','clear'].includes(option)) {
      if (option === 'clear' && tui && !await ctx.ui.confirm('清空统计记录','将删除全部本地决策记录，保留学习参数和习惯。确定继续？')) return;
      store.configure(option);
      return show({ on:'已开启决策记录。', off:'已暂停决策记录，已有统计和在线学习保持不变。', clear:'统计记录已清空，学习参数和习惯保持不变。' }[option]);
    }
    const format = { overview:formatOverview, status:formatOverview, models:formatModels, trend:formatTrend, tasks:byTask };
    if (Object.hasOwn(format,option)) return show(title+'\n'+format[option](store.rows()));
    const detail = /^detail ([1-9]\d?)(?: ([1-9]\d*))?$/.exec(option);
    if (option === 'recent' || detail) {
      const roots = store.rows(10).filter(r => !r.role.startsWith('worker:'));
      if (!roots.length) return show('最近决策 · 暂无记录');
      const entries = roots.map(caption);
      if (!detail && !tui) return show(entries.join('\n')+'\n/baka stats detail 序号 [执行序号]');
      const index = detail ? Number(detail[1])-1 : entries.indexOf(await ctx.ui.select('最近决策 · 按主任务查看',entries));
      if (index < 0) return;
      const group = roots[index]?.group;
      const records = group ? store.detail(group) : [];
      if (!records.length) return show('该记录已清空、已过期或序号无效。');
      let chosen = detail?.[2] ? Number(detail[2])-1 : 0;
      if (!detail && records.length > 1) {
        const parts = records.map(caption);
        chosen = parts.indexOf(await ctx.ui.select('选择统筹或一次工作包执行',parts));
        if (chosen < 0) return;
      }
      if (!records[chosen]) return show('执行序号无效。');
      return show(formatDecision(records[chosen]) + (detail && !detail[2] && records.length > 1
        ? '\n' + records.map(caption).join('\n') : ''));
    }
    show('用法 /baka stats [overview | recent | detail 序号 | models | tasks | trend | on | off | clear]');
  } catch {
    show('无法读取或修改统计记录，请检查 SQLite 和本地目录权限。',true);
  }
}
