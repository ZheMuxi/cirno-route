// Keep daily shortcuts as actual Pi commands. Older settings spellings are
// accepted locally but no longer occupy five more slots in the command list.
const settings = new Map([
  ['price','价格偏好'], ['learn','本地学习'], ['models','模型管理'],
  ['habits','习惯路由'], ['prefs','模型偏好'], ['stats','学习统计'],
]);
const legacy = /^\/baka(price|learn|models|habits|prefs)(?:\s+([\s\S]*))?$/u;
const menus = {
  '路由模式': [
    ['开启普通路由','bakarouter'], ['开启 Super 协作','superbakarouter'],
    ['关闭路由','bakarouter off'], ['当前状态','bakarouter status'], ['协作分工','superbakarouter status'],
  ],
  '本地学习': [
    ['查看学习状态','bakalearn status'], ['仅用本地反馈','bakalearn local'],
    ['混合已有榜单快照','bakalearn hybrid'], ['关闭学习，恢复原榜单和联网策略','bakalearn off'],
    ['清空本地评分','bakalearn clear'],
  ],
  '模型管理': [
    ['可用性与冷却','bakamodels health'], ['硬性能力','bakamodels capabilities'],
    ['榜单与价格状态','bakamodels'], ['重新检查可用性','bakamodels health refresh'],
    ['刷新榜单','bakamodels refresh'], ['更新 API 参考价','bakamodels prices'],
    ['导入榜单快照','bakamodels import','快照文件路径'],
  ],
  '习惯与偏好': [
    ['查看习惯状态','bakahabits status'], ['开启习惯学习','bakahabits on'], ['关闭习惯学习','bakahabits off'],
    ['修改习惯门槛','bakahabits threshold','使用次数（1–1000）'], ['准备 E5 模型','bakahabits prepare'],
    ['查看模型偏好','bakaprefs status'], ['开启模型偏好','bakaprefs on'], ['关闭模型偏好','bakaprefs off'],
    ['只清空模型偏好','bakaprefs clear'], ['清空习惯和模型偏好','bakahabits clear'],
  ],
  '文件保护': [
    ['查看保护规则','bakaprivacy status'], ['添加保护路径','bakaprivacy add','文件或文件夹路径'],
    ['移除保护路径','bakaprivacy remove','文件或文件夹路径'], ['信任模型','bakaprivacy trust','provider/model'],
    ['登记本机推理模型','bakaprivacy local','仅限确实在本机推理的 provider/model'],
    ['撤销模型许可','bakaprivacy revoke','provider/model'],
  ],
};

export function createSettingsMenu(pi, { title, notice, pendingRating }) {
  const handlers = new Map();
  function registerCommand(name, command) {
    handlers.set(name, command.handler);
    if (!name.startsWith('baka') || !settings.has(name.slice(4))) pi.registerCommand(name,command);
  }
  const invoke = (name, args, ctx) => handlers.get(name)(args, ctx);
  async function menu(ctx) {
    const groups = ['路由模式','价格偏好','本地学习','模型管理','习惯与偏好'];
    if (handlers.has('bakastats')) groups.splice(3,0,'学习统计');
    if (handlers.has('bakaprivacy')) groups.push('文件保护');
    const group = await ctx.ui.select(title(), groups);
    if (!groups.includes(group)) return;
    if (group === '学习统计') return invoke('bakastats','menu',ctx);
    if (group === '价格偏好') return invoke('bakaprice','',ctx);
    const pending = group === '本地学习' && pendingRating?.();
    const actions = pending ? [
      ...menus[group].slice(0,1), ['上轮满意','bakalearn good'], ['上轮不满意','bakalearn bad'],
      ...menus[group].slice(1),
    ] : menus[group];
    const selected = await ctx.ui.select(pending ? group + ' · 上轮 ' + pending.label : group, actions.map(([label]) => label));
    const item = actions.find(([label]) => label === selected);
    if (!item) return;
    const [label, command, prompt] = item;
    const [name, ...args] = command.split(' ');
    if (command === 'bakamodels import') {
      const sources = ['livebench','superclue','decathlon'];
      const source = await ctx.ui.select('快照来源',sources);
      if (!sources.includes(source)) return;
      args.push(source);
    }
    if (prompt) {
      const value = (await ctx.ui.input(prompt))?.trim();
      if (!value) return;
      args.push(value);
    }
    if ((args[0] === 'clear' || ['remove','trust','local','revoke'].includes(args[0]))
        && !await ctx.ui.confirm(label, args[0] === 'clear' ? '清空后无法恢复，确定继续？' : args[1])) return;
    if (pending && ['good','bad'].includes(args[0]) && pendingRating() !== pending) return;
    return invoke(name,args.join(' '),ctx);
  }
  pi.registerCommand('baka', {
    description:'CirnoRoute 菜单 · 路由、价格、学习、统计、模型和文件保护',
    getArgumentCompletions:prefix => Array.from(settings, ([value,label]) => ({ value,label }))
      .filter(item => item.value.startsWith(prefix.trimStart())),
    async handler(input,ctx) {
      const text = input.trim();
      if (!text && ctx.mode === 'tui' && typeof ctx.ui?.select === 'function') return menu(ctx);
      if (text === 'status') return invoke('bakarouter','status',ctx);
      const [,key,args] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
      if (settings.has(key)) return invoke('baka'+key,args ?? '',ctx);
      notice('CirnoRoute · /baka 打开菜单，/baka status 查看状态。\n'
        + Array.from(settings, ([key,label]) => '/baka ' + key + '  ' + label).join('\n'),ctx);
    },
  });
  // Pi sends unregistered slash commands to the model by default. Consume
  // legacy spellings even on failure, without letting injected messages edit settings.
  pi.on('input',async (event,ctx) => {
    const match = legacy.exec(event.text);
    if (!match) return;
    try {
      if (event.source !== 'extension') await invoke('baka'+match[1],match[2] ?? '',ctx);
    } catch {
      notice('设置未完成，请通过 /baka 检查当前状态。',ctx,true);
    }
    return { action:'handled' };
  });
  return { registerCommand };
}
