// 原生书源列表页“取表”的接线回归：同一份定义分别带取表宿主和不带取表宿主跑搜索、发现、目录，结果必须完全相同。
// 取表宿主这里用 AnalyzeRule 逐条目算出同样的表（原生模块在 Node 里加载不了），所以本脚本守的是
// NativeFieldTable 与 NativeSourceRunner 的拼装逻辑：哪些字段走表、||、## 后缀、条目数对不上时回落。
// 运行：node --experimental-strip-types scripts/native-field-table-check.mjs

import { ensureTransformTypes, loadAnalyzeRule } from './lib/load-analyze-rule.mjs';
import { createTestHost, loadNativeSourceModules } from './lib/load-native-source-modules.mjs';

ensureTransformTypes();
const ruleMods = await loadAnalyzeRule();
const mods = await loadNativeSourceModules();
const { AnalyzeRule, RuleExecutionTarget } = ruleMods;
const { NativeSourceSpec, NativeSourceRunner, JsonPathEvaluator } = mods;

let assertions = 0;
function equal(actual, expected, message) {
  assertions++;
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message}\n  expected: ${b}\n  actual:   ${a}`);
}
function ok(value, message) {
  assertions++;
  if (!value) throw new Error(message);
}

const SITE = 'https://www.example.com';
const cards = Array.from({ length: 12 }, (_, i) => `<div class="card"><a class="cv" href="/b/${i}/"><img src="/i/${i}.jpg" alt="图${i}"></a>
<h3><a href="/b/${i}/">书名${i}（别名${i}）</a></h3><p class="au">作者：甲${i}</p><p class="kd"><span>玄幻</span><span>连载</span></p>
<p class="in">简介&nbsp;第${i}本<br>第二行</p><p class="up"><a href="/b/${i}/9.html">第${i}章 最新</a></p>${i % 3 === 0 ? '' : `<span class="wc">${i}万字</span>`}</div>`).join('\n');
const searchPage = `<html><body><div class="nav"><a href="/">首页</a></div><div class="result">${cards}</div></body></html>`;
const tocPage = `<html><body><div id="list"><dl><dt>正文</dt>${Array.from({ length: 300 }, (_, i) =>
  `<dd${i % 50 === 0 ? ' class="vol"' : ''}><a href="/b/1/${1000 + i}.html" title="t${i}">第${i + 1}章 标题${i}</a>${i % 7 === 0 ? '<i class="vip">VIP</i>' : ''}</dd>`).join('\n')}</dl></div></body></html>`;

const pages = { '/s': searchPage, '/x': searchPage, '/toc': tocPage };

/** 选择器走 AnalyzeRule 的宿主；withTable 时再加上取表两项能力，并记下取表与逐条目取值的次数。 */
function makeHost(withTable, tweakTable = (cells) => cells) {
  const host = createTestHost(JsonPathEvaluator, (request) => pages[new URL(request.url).pathname] ?? null);
  const counters = { table: 0, select: 0 };
  delete host.trace;
  host.select = (content, rule, baseUrl, list) => {
    counters.select++;
    const analyzer = new AnalyzeRule(content, baseUrl).enableChainedReplacements();
    if (list) return analyzer.getStringList(rule);
    const value = analyzer.getString(rule);
    return value ? [value] : [];
  };
  host.selectItems = (content, rule, baseUrl) => new AnalyzeRule(content, baseUrl).enableChainedReplacements()
    .execute(rule, RuleExecutionTarget.ELEMENTS).map((value) => value.asString());
  if (withTable) {
    // 与原生一侧相同的约定：字段以 \u0001 开头时各命中用 \u0001 分隔，否则用换行；不认识的写法不接管。
    host.tableSupports = (rule) => !/:(contains|has|not|nth)|^text\.|@(html|ownText|textNodes|all)$|,/.test(rule);
    host.selectTable = (content, listRule, fieldRules) => {
      counters.table++;
      const items = host.selectItems(content, listRule, SITE);
      if (items.length === 0) return null;
      const cells = [];
      for (const item of items) {
        for (const field of fieldRules) {
          const raw = field.startsWith('\u0001');
          const rule = raw ? field.substring(1) : field;
          const values = new AnalyzeRule(item, SITE).enableChainedReplacements().getStringList(rule).filter((v) => v.length > 0);
          cells.push(values.join(raw ? '\u0001' : '\n'));
        }
      }
      return tweakTable(cells, fieldRules.length);
    };
  }
  return { host, counters };
}

function definition(overrides = {}) {
  const bookFields = {
    name: 'h3 a@text##（.*',
    author: '.au@text##作者：',
    kind: '.kd span@text',
    intro: '.in@text',
    coverUrl: 'img@data-src||img@src',
    wordCount: '.wc@text||.none@text',
    lastChapter: '.up a@text',
    bookUrl: 'h3 a@href',
    // 表达式、模板、字面量字段不走表，仍在每个条目上求值
    status: "= contains(sel('.kd@text', item), '连载') ? '连载' : '完结'",
    updateTime: '更新于 {{index}}',
    type: 'text',
  };
  return NativeSourceSpec.fromObject(JSON.parse(JSON.stringify({
    sourceFormat: 'native', version: 1, name: '取表', url: SITE,
    search: { url: '/s', list: '.result .card', fields: bookFields },
    explore: { menus: [{ title: '全部', url: '/x' }], list: '.card', fields: bookFields },
    toc: {
      url: '/toc', list: '#list dd',
      fields: { title: 'a@text', url: 'a@href', isVip: '.vip@text', isVolume: '', tag: 'a@title##^t' },
      ...(overrides.toc || {})
    },
    content: { text: '#content@html' },
  })));
}

const book = { bookUrl: `${SITE}/b/1/`, tocUrl: '', name: '书', author: '', kind: '', type: 'text', vars: {} };
try {
  const run = async (withTable, def = definition(), tweak) => {
    const { host, counters } = makeHost(withTable, tweak);
    const runner = () => new NativeSourceRunner(def, host, {});
    const search = await runner().search('关键词');
    const explore = await runner().explore((await runner().exploreMenus())[0].target);
    const toc = await runner().toc(book);
    return { search, explore, toc, counters };
  };

  const plain = await run(false);
  const tabled = await run(true);
  ok(plain.search.length === 12 && plain.toc.length === 300, `基准结果不对：搜索 ${plain.search.length} 条，目录 ${plain.toc.length} 章`);
  equal(plain.search[1].name, '书名1', '搜索：## 后缀去掉别名');
  equal(plain.search[0].wordCount, '', '搜索：|| 两个备选都没有时为空');
  equal(tabled.search, plain.search, '搜索：取表与原路径结果相同');
  equal(tabled.explore, plain.explore, '发现：取表与原路径结果相同');
  equal(tabled.toc, plain.toc, '目录：取表与原路径结果相同');
  ok(tabled.counters.table === 3, `搜索、发现、目录各取一次表，实际 ${tabled.counters.table} 次`);
  // 目录字段全在表里：逐条目取值只剩 ## 后缀的替换（每章一次），不再有选择器查询。
  ok(tabled.counters.select < plain.counters.select / 2,
    `取表后逐条目取值应明显减少：${tabled.counters.select} 对 ${plain.counters.select}`);

  // 目录里混一个表达式字段：其余字段走表，这个字段照旧逐条目求值，结果仍相同。
  const mixed = definition({ toc: { fields: { title: 'a@text', url: "= '/c' + sel('a@href', item)", isVip: '.vip@text' } } });
  equal((await run(true, mixed)).toc, (await run(false, mixed)).toc, '目录：表达式字段与取表混用结果相同');

  // 取表给出的条目数与原路径不同（不规范页面两种解析结果不同）：搜索整页回到原路径。
  const short = await run(true, definition(), (cells, width) => cells.slice(0, cells.length - width));
  equal(short.search, plain.search, '搜索：条目数对不上时回到原路径');
  // 目录字段全在表里时也要核对：章数变了阅读位置会错位，少一章、多一章都整页回到原路径。
  equal(short.toc, plain.toc, '目录：取表少一条时回到原路径');
  const long = await run(true, definition(), (cells, width) => cells.concat(cells.slice(cells.length - width)));
  equal(long.toc, plain.toc, '目录：取表多一条时回到原路径');

  // 调试时（宿主提供 trace）不取表，执行明细照常逐条记录。
  {
    const { host, counters } = makeHost(true);
    const traces = [];
    host.trace = (entry) => traces.push(entry);
    const toc = await new NativeSourceRunner(definition(), host, {}).toc(book);
    equal(toc, plain.toc, '调试：结果相同');
    ok(counters.table === 0 && traces.some((entry) => entry.field === 'toc.fields.title'), '调试：不取表且记录了字段规则');
  }
  // 影子对比：结果全用原路径的（即使取表给的值不一样），差异按字段报给宿主。
  {
    const { host, counters } = makeHost(true, (cells, width) => cells.map((cell, i) => (i % width === 0 && i >= width ? `改${cell}` : cell)));
    const reports = [];
    host.tableShadow = () => true;
    host.tableShadowReport = (report) => reports.push(report);
    const runner = () => new NativeSourceRunner(definition(), host, {});
    equal(await runner().search('关键词'), plain.search, '影子对比：搜索结果用原路径的');
    equal(await runner().toc(book), plain.toc, '影子对比：目录结果用原路径的');
    ok(counters.table === 2 && reports.length === 2, `影子对比：每页取一次表、报一次，实际 ${counters.table} / ${reports.length}`);
    const [search, toc] = reports;
    equal([search.stage, search.list, search.originalRows, search.tableRows], ['search', '.result .card', 12, 12], '影子对比：搜索报告的基本信息');
    equal(search.fields.map((f) => [f.name, f.rule, f.different, f.row]), [['name', 'h3 a@text##（.*', 11, 1]], '影子对比：只报不同的字段');
    equal([search.fields[0].original, search.fields[0].table], ['书名1', '改书名1'], '影子对比：带第一处不同的样例');
    equal([toc.stage, toc.originalRows, toc.different, toc.fields.length], ['toc', 300, 299, 1], '影子对比：目录报告');
    ok(toc.compared > toc.different && search.compared > 12 * 5, '影子对比：记下比较过的格数');
  }
  // 影子对比时两边条目数不同：照报，不逐格比。
  {
    const { host } = makeHost(true, (cells, width) => cells.slice(0, cells.length - width));
    const reports = [];
    host.tableShadow = () => true;
    host.tableShadowReport = (report) => reports.push(report);
    equal(await new NativeSourceRunner(definition(), host, {}).toc(book), plain.toc, '影子对比：条目数不同时结果不变');
    equal([reports.length, reports[0].originalRows, reports[0].tableRows, reports[0].compared], [1, 300, 299, 0], '影子对比：报出两边条目数');
  }
  console.log(`Native field table check passed: ${assertions} assertions.`);
} finally {
  mods.cleanup();
  ruleMods.cleanup();
}
