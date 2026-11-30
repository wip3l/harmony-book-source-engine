// 原生书源搜索、发现地址的页码候选写法 <,index_{{page}}.html>：第 N 页取第 N 项，超出取最后一项。
// 运行：node --experimental-strip-types scripts/native-page-candidate-check.mjs

import { createTestHost, loadNativeSourceModules } from './lib/load-native-source-modules.mjs';

const mods = await loadNativeSourceModules();
const { NativeSourceSpec, NativeSourceRunner, JsonPathEvaluator } = mods;

let assertions = 0;
function equal(actual, expected, message) {
  assertions++;
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message}\n  expected: ${b}\n  actual:   ${a}`);
}

const fields = { name: '$.n', bookUrl: '$.u' };
const definition = NativeSourceSpec.fromObject({
  sourceFormat: 'native', version: 1, name: '页码候选', url: 'https://www.example.com',
  search: { url: '/s/{{urlencode(key)}}/<,p_{{page}}>', list: '$.l', fields },
  explore: {
    list: '$.l', fields,
    menus: [
      { title: '言情', url: '/yanqing/<,index_{{page}}.html>' },
      { title: '排行', url: 'https://www.example.com/top/<index,index_2,index_3>.html' }
    ],
    dynamicMenus: { url: '/menus', list: '$.menus[*]', title: '$.title',
      target: "= '/' + $.path + '/<,index_' + page + '.html>'" }
  }
});
const host = createTestHost(JsonPathEvaluator, async (request) => request.url.endsWith('/menus') ?
  { menus: [{ title: '玄幻', path: 'xuanhuan' }] } : { l: [{ n: '书', u: '/b/1' }] });
const runner = new NativeSourceRunner(definition, host, {});
const urls = () => host.requests.splice(0).map((r) => r.url);

try {
  const menus = await runner.exploreMenus();
  urls();
  equal(menus.map((m) => m.title), ['言情', '排行', '玄幻'], '静态与动态分类都在');

  for (const page of [1, 2, 3]) await runner.explore(menus[0].target, page);
  equal(urls(), ['https://www.example.com/yanqing/', 'https://www.example.com/yanqing/index_2.html',
    'https://www.example.com/yanqing/index_3.html'], '静态分类：第 1 页取空候选，之后带页码');

  for (const page of [1, 2, 3, 4]) await runner.explore(menus[1].target, page);
  equal(urls(), ['https://www.example.com/top/index.html', 'https://www.example.com/top/index_2.html',
    'https://www.example.com/top/index_3.html', 'https://www.example.com/top/index_3.html'],
  '多候选按页取，超出沿用最后一项');

  for (const page of [1, 2]) await runner.explore(menus[2].target, page);
  equal(urls(), ['https://www.example.com/xuanhuan/', 'https://www.example.com/xuanhuan/index_2.html'],
    '动态分类的 target 也认候选写法');

  equal((await runner.search('我', 1)).length, 1, '搜索有结果');
  await runner.search('我', 2);
  equal(urls(), ['https://www.example.com/s/%E6%88%91/', 'https://www.example.com/s/%E6%88%91/p_2'],
    '搜索地址同样按页取候选');
} catch (e) {
  console.error(`native-page-candidate-check failed after ${assertions} assertions`);
  throw e;
}
console.log(`native-page-candidate-check passed: ${assertions} assertions`);
