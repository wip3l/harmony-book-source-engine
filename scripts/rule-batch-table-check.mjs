// 兼容格式书源批量取字段接“整页取表”的回归：同一批请求带取表宿主和不带各跑一遍，结果必须完全相同。
// 取表宿主这里用 AnalyzeRule 逐条目算出同样的表（原生模块在 Node 里加载不了），所以本脚本守的是
// RuleExecutionService 与 NativeFieldTable 的拼装：哪些字段走表、地址字段只取第一个命中并补全、
// 替换内容末尾的空格、条目只取前一部分、条数对不上或调试时回落、影子对比。
// 运行：node --experimental-strip-types scripts/rule-batch-table-check.mjs

import { ensureTransformTypes, loadAnalyzeRule } from './lib/load-analyze-rule.mjs';

ensureTransformTypes();
const mods = await loadAnalyzeRule(['core/rule/RuleExecutionService.ts', 'core/rule/RuleExecutionModels.ts']);
const { AnalyzeRule, RuleExecutionTarget } = mods;
const { RuleExecutionService } = await mods.load('core/rule/RuleExecutionService.ts');
const { RuleBatchExecutionRequest, RuleFieldRequest } = await mods.load('core/rule/RuleExecutionModels.ts');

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

const BASE = 'https://www.example.com/list/';
const page = `<html><body><div class="nav"><a href="/">首页</a></div><ul class="books">${Array.from({ length: 40 }, (_, i) =>
  `<li><a class="cv" href="/b/${i}/"><img src="/i/${i}.jpg"></a><h3><a href="../b/${i}/">书名${i}（别名）</a></h3>
<p class="au">作者：甲${i}</p><p class="kd"><span>玄幻</span><span>连载   中</span></p>${i % 4 === 0 ? '' : `<em>${i}万字</em>`}</li>`).join('\n')}</ul></body></html>`;

/** shadow 为 true 时宿主处于影子对比；tweak 用来故意改坏表里的值。 */
function makeHost(shadow = false, tweak = (cells) => cells) {
  const state = { table: 0, reports: [] };
  const host = {
    // 与原生一侧相同的约定：字段以 \u0001 开头时各命中用 \u0001 分隔，否则用换行；不认识的写法不接管。
    tableSupports: (rule) => !/:(contains|has|not|nth)|^text\.|@(html|ownText|textNodes|all)$|,/.test(rule),
    selectTable: (content, listRule, fieldRules) => {
      state.table++;
      const items = new AnalyzeRule(content, BASE).execute(listRule, RuleExecutionTarget.ELEMENTS).map((v) => v.asString());
      if (items.length === 0) return null;
      const cells = [];
      for (const item of items) {
        for (const field of fieldRules) {
          const split = field.startsWith('\u0001');
          const values = new AnalyzeRule(item, BASE).getStringList(split ? field.substring(1) : field);
          cells.push(values.join(split ? '\u0001' : '\n'));
        }
      }
      return tweak(cells, fieldRules.length);
    },
    tableShadow: () => shadow,
    tableShadowReport: (report) => state.reports.push(report),
    select: (content, rule, baseUrl) => {
      const value = new AnalyzeRule(content, baseUrl).analyzeFirst(rule);
      return value ? [value] : [];
    },
  };
  return { host, state };
}

const FIELDS = () => [
  new RuleFieldRequest('name', 'h3 a@text##（.*'),
  new RuleFieldRequest('author', 'p.au@text##^作者：'),
  new RuleFieldRequest('kind', 'p.kd span@text'),
  new RuleFieldRequest('status', 'p.kd span.1@text##\\s+## '),
  new RuleFieldRequest('bookUrl', 'a@href', true),
  new RuleFieldRequest('coverUrl', 'img@src'),
  new RuleFieldRequest('wordCount', 'em@text||p.au@text'),
  new RuleFieldRequest('intro', '{{@@h3 a@text}}的简介'),
  new RuleFieldRequest('lastChapter', 'h3 a@text||em@text##万字'),
];

function request(listRule, limit, fields = FIELDS()) {
  const all = new AnalyzeRule(page, BASE).execute(listRule, RuleExecutionTarget.ELEMENTS);
  const typed = limit > 0 ? all.slice(0, limit) : all;
  const r = new RuleBatchExecutionRequest();
  r.stage = 'search';
  r.ownerId = 'rule-batch-table-check';
  r.baseUrl = BASE;
  r.typedContents = typed;
  r.contents = typed.map((v) => v.asString());
  r.listContent = page;
  r.listRule = listRule;
  r.listTotal = all.length;
  r.fields = fields;
  return r;
}

async function run(host, req) {
  RuleExecutionService.listTableHost = host;
  const result = await RuleExecutionService.get().executeBatch(req);
  equal(result.errors, [], '批量取字段不应出错');
  return result.values;
}

try {
  const plain = await run(null, request('ul.books li', 0));
  equal(plain.length, 40, '应取到 40 条');
  equal(plain[1].status, '连载 中', '替换内容末尾的空格要保留');
  equal(plain[1].bookUrl, 'https://www.example.com/b/1/', '地址字段只取第一个命中并补全');

  const withTable = makeHost();
  equal(await run(withTable.host, request('ul.books li', 0)), plain, '带取表的结果要与逐条目解析相同');
  equal(withTable.state.table, 1, '整页只取一次表');

  // 只取前 15 条：表按整页取，条数按列表规则的命中数核对。
  const limited = makeHost();
  equal(await run(limited.host, request('ul.books li', 15)), plain.slice(0, 15), '只取前一部分条目时结果相同');
  equal(limited.state.table, 1, '只取前一部分条目时仍走表');

  // 列表规则带倒序、组合时不走表。
  for (const listRule of ['-ul.books li', 'ul.books li||ul.none li']) {
    const skipped = makeHost();
    const want = await run(null, request(listRule, 0));
    equal(await run(skipped.host, request(listRule, 0)), want, `列表规则 ${listRule} 的结果相同`);
    equal(skipped.state.table, 0, `列表规则 ${listRule} 不走表`);
  }

  // 没给整页内容（条目来自脚本）时不走表。
  const noPage = makeHost();
  const noPageRequest = request('ul.books li', 0);
  noPageRequest.listContent = '';
  equal(await run(noPage.host, noPageRequest), plain, '没有整页内容时结果相同');
  equal(noPage.state.table, 0, '没有整页内容时不走表');

  // 表的条数与列表规则命中数不同：整批回落；影子对比时报告两边的条数。
  equal(await run(makeHost(false, (cells, width) => cells.slice(width)).host, request('ul.books li', 0)), plain,
    '条数对不上时回落到逐条目解析');
  const short = makeHost(true, (cells, width) => cells.slice(width));
  equal(await run(short.host, request('ul.books li', 0)), plain, '影子对比条数对不上时结果不变');
  equal(short.state.reports.length, 1, '条数对不上要报告一次');
  equal([short.state.reports[0].originalRows, short.state.reports[0].tableRows], [40, 39], '报告里是两边的条数');

  // 影子对比：结果用逐条目解析的，表里改坏的值只出现在报告里。
  const broken = makeHost(true, (cells) => cells.map((cell, i) => (i === 0 ? `改${cell}` : cell)));
  equal(await run(broken.host, request('ul.books li', 0)), plain, '影子对比时结果用逐条目解析的');
  equal(broken.state.reports.length, 1, '影子对比每批报告一次');
  ok(broken.state.reports[0].different === 1 && broken.state.reports[0].compared > 200, '报告里有一格不同');
  equal(broken.state.reports[0].fields.filter((f) => f.different > 0).map((f) => f.name), ['name'], '不同的是 name 字段');

  const clean = makeHost(true);
  await run(clean.host, request('ul.books li', 0));
  equal(clean.state.reports[0].different, 0, '表正确时影子对比没有差异（地址字段按补全后的比）');
} finally {
  RuleExecutionService.listTableHost = null;
  mods.cleanup();
}
console.log(`rule-batch-table-check passed: ${assertions} assertions`);
