// 纯点号 JSONPath 的直接取值（AnalyzeRule.plainJsonValue）必须与完整规则流程给出同样的结果。
// 运行：node --experimental-strip-types scripts/json-plain-path-check.mjs

import { ensureTransformTypes, loadAnalyzeRule } from './lib/load-analyze-rule.mjs';

ensureTransformTypes();
const mods = await loadAnalyzeRule();
const { AnalyzeRule } = mods;
let assertions = 0;
try {
  const records = [
    { title: '第一章 开始', is_vip: true, is_pay: false, n: 0, f: 1.5, big: 12345678901234567890, neg: -3, e: '', nil: null,
      tag: '2026-12-01', url: '/c/1.html', abs: 'https://a.example.com/c/1', html: '<p>段落</p><br>第二行', multi: '甲\n乙',
      spaced: '  两边有空格  ', jsish: 'result + 1', tpl: '{{$.title}}', proc: 'a##b', or: 'x||y', list: ['a', 'b'],
      nums: [1, 2], objs: [{ name: '子' }], empty: [], obj: { name: '内层', deep: { v: 7, s: '深' }, arr: [{ k: 1 }] },
      constructor: '自有键', 'has-dash': 'x', data: { list: [{ name: 'n1' }, { name: 'n2' }] } },
    { title: '', is_vip: 'true', obj: 'not-object' },
    { title: 0, obj: [] },
    {},
  ];
  const contents = [...records.map((r) => JSON.stringify(r)), ` ${JSON.stringify(records[0])}`, '[{"title":"数组"}]',
    '{"title": "坏 JSON"', '<div class="title">网页</div>', 'title', ''];
  const rules = ['$.title', '$.is_vip', '$.is_pay', '$.n', '$.f', '$.big', '$.neg', '$.e', '$.nil', '$.tag', '$.url', '$.abs',
    '$.html', '$.multi', '$.spaced', '$.jsish', '$.tpl', '$.proc', '$.or', '$.list', '$.nums', '$.objs', '$.empty', '$.obj',
    '$.obj.name', '$.obj.deep.v', '$.obj.deep.s', '$.obj.deep', '$.obj.arr', '$.obj.arr.k', '$.obj.missing', '$.missing',
    '$.missing.deeper', '$.constructor', '$.toString', '$.__proto__', '$.hasOwnProperty', '$.data.list', '$.data.list.name',
    '$.title.length', '$.n.x', '$.e.x',
    // 不在直接取值范围内的写法：开关不该影响它们
    ' $.title', '$.title ', '$.title##第', '$.title||$.tag', '$.missing||$.tag', '$.title&&$.tag', '$.has-dash', '$.list[0]',
    '$.data.list[*].name', '$..name', '$', '$.', 'title', '@.title', '@json:$.title', '{{$.title}}', '$.url@js:result+1'];
  const run = (fast, content, rule, how) => {
    AnalyzeRule.plainJsonPathFast = fast;
    try {
      const analyzer = new AnalyzeRule(content, 'https://www.example.com/book/');
      if (how === 'first') return analyzer.analyzeFirst(rule);
      if (how === 'single') return analyzer.analyzeFirst(rule, false);
      if (how === 'url') return analyzer.getString(rule, true);
      if (how === 'list') return JSON.stringify(analyzer.getStringList(rule));
      // 同一个解析器连着取几个字段、中途换内容：解析好的对象不能串
      const a = analyzer.getString(rule);
      const b = analyzer.setContent('{"title":"换过的内容","obj":{"name":"新"}}').getString(rule);
      return `${a}\u0000${b}\u0000${analyzer.getString('$.title')}`;
    } catch (e) {
      return `ERR ${e.message}`;
    }
  };
  for (const content of contents) {
    for (const rule of rules) {
      for (const how of ['first', 'single', 'url', 'list', 'reuse']) {
        const want = run(false, content, rule, how);
        const got = run(true, content, rule, how);
        assertions++;
        if (want !== got) {
          throw new Error(`直接取值与完整流程不一致：${how} ${JSON.stringify(rule)} 内容 ${content.slice(0, 60)}\n  完整流程：${JSON.stringify(want)}\n  直接取值：${JSON.stringify(got)}`);
        }
      }
    }
  }
  // 交进来的已解析对象（setJsonRoot）只对 JSON 对象生效，换内容后失效。
  AnalyzeRule.plainJsonPathFast = true;
  const seeded = new AnalyzeRule('{"title":"文本里的"}', '').setJsonRoot({ title: '对象里的' });
  assertions += 3;
  if (seeded.getString('$.title') !== '对象里的') throw new Error('setJsonRoot 交进来的对象应被直接使用');
  if (seeded.setContent('{"title":"新内容"}').getString('$.title') !== '新内容') throw new Error('setContent 后应重新解析');
  if (new AnalyzeRule('{"title":"文本里的"}', '').setJsonRoot(['x']).getString('$.title') !== '文本里的') throw new Error('数组不当作根对象');
  console.log(`JSON plain path check passed: ${assertions} assertions.`);
} finally {
  AnalyzeRule.plainJsonPathFast = true;
  mods.cleanup();
}
