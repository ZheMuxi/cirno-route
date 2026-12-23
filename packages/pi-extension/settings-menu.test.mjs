import test from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsMenu } from './settings-menu.mjs';

function fixture() {
  const commands = new Map(), calls = [], notices = [];
  const pi = { registerCommand:(name, command) => commands.set(name,command),
    on:(name,handler) => { if (name === 'input') pi.input = handler; } };
  const menu = createSettingsMenu(pi, { title:() => 'CirnoRoute', notice:text => notices.push(text) });
  for (const name of ['bakarouter','superbakarouter','bakaprivacy','bakaprice','bakaprefs','bakalearn','bakahabits','bakamodels','bakastats']) {
    menu.registerCommand(name,{ async handler(args) {
      if (args === 'throw') throw new Error('failed');
      calls.push([name,args]);
    } });
  }
  const run = (text, ...answers) => commands.get('baka').handler(text, { mode:'tui',
    ui:{ async select(_title, options) {
      const answer = answers.shift();
      if (answer) assert.ok(options.includes(answer));
      return answer;
    }, input:async () => answers.shift(), confirm:async () => answers.shift() } });
  return { commands, calls, notices, run,
    input:(text,source = 'interactive') => pi.input({ text, source }, { mode:'tui' }) };
}

test('one menu covers the existing operations with no duplicated settings shortcuts', async () => {
  const h = fixture();
  assert.deepEqual([...h.commands.keys()], ['baka','bakarouter','superbakarouter','bakaprivacy']);
  await h.run('', '路由模式','开启普通路由');
  await h.run('', '路由模式','开启 Super 协作');
  await h.run('', '路由模式','关闭路由');
  await h.run('', '价格偏好');
  await h.run('', '本地学习','混合已有榜单快照');
  await h.run('', '学习统计');
  await h.run('', '模型管理','导入榜单快照','livebench','path with spaces.json');
  await h.run('', '习惯与偏好','修改习惯门槛','8');
  await h.run('', '习惯与偏好','关闭模型偏好');
  await h.run('', '文件保护','添加保护路径','docs/private file.txt');
  assert.deepEqual(h.calls,[
    ['bakarouter',''],['superbakarouter',''],['bakarouter','off'],['bakaprice',''],
    ['bakalearn','hybrid'],['bakastats','menu'],['bakamodels','import livebench path with spaces.json'],
    ['bakahabits','threshold 8'],['bakaprefs','off'],['bakaprivacy','add docs/private file.txt'],
  ]);
});

test('menu cancellation and destructive-operation confirmations preserve settings', async () => {
  const h = fixture();
  await h.run('');
  await h.run('', '习惯与偏好');
  await h.run('', '习惯与偏好','修改习惯门槛','');
  await h.run('', '本地学习','清空本地评分',false);
  await h.run('', '文件保护','信任模型','vendor/model',false);
  assert.deepEqual(h.calls,[]);
  await h.run('', '本地学习','清空本地评分',true);
  assert.deepEqual(h.calls,[['bakalearn','clear']]);
});

test('old commands dispatch locally once, malformed settings and injected messages cannot reach a provider', async () => {
  const h = fixture();
  for (const key of ['price','learn','prefs','habits','models']) {
    await h.run(key + ' status');
    assert.deepEqual(await h.input('/baka'+key+' status'),{ action:'handled' });
    assert.deepEqual(h.calls.at(-1),h.calls.at(-2));
  }
  assert.equal(h.calls.length,10);
  assert.deepEqual(await h.input('/bakalearn clear','extension'),{ action:'handled' });
  assert.deepEqual(await h.input('/bakaprice throw','rpc'),{ action:'handled' });
  assert.equal(h.notices.length,1);
  assert.equal(h.calls.length,10);
  assert.equal(await h.input('/bakalearn-extra'),undefined);
  assert.equal(await h.input('Discuss /bakaprice'),undefined);
});
