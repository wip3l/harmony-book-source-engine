// 规则解析器 AnalyzeRule 的 HTML 选择器回归：一组页面 × 规则的结果必须与基准文件一致，
// 同一进程里再跑一遍（命中解析器内部缓存）结果也不能变。最后打印 HTML 目录取字段的耗时，只作参考。
// 运行：node --experimental-strip-types scripts/analyze-rule-check.mjs
// 有意改变选择器行为后更新基准：node --experimental-strip-types scripts/analyze-rule-check.mjs --update

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTransformTypes, loadAnalyzeRule } from './lib/load-analyze-rule.mjs';

ensureTransformTypes();

const GOLDEN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'analyze-rule-golden.json');
const BASE_URL = 'https://www.example.com/book/123/';

const PAGES = {
  catalog: `<html><head><title>某书 目录</title><meta name="keywords" content="甲,乙"></head><body>
<div class="nav top-nav"><a href="/">首页</a> &gt; <a href='/sort/1/'>玄幻</a></div>
<div id="info" class="book-info"><h1>某书</h1><p>作者：<a href="/author/9" title="作者 甲">甲</a></p>
<p class="intro">简介第一句。<br/>简介第二句&amp;更多</p><img src="/cover/1.jpg" data-src=/lazy/1.jpg alt="封面"></div>
<div id="list" class="listmain"><dl>
<dt>最新章节</dt>
<dd><a href="/book/123/9.html">第九章 新的</a></dd>
<dt>正文卷</dt>
<dd><a href="/book/123/1.html" class="vip free">第一章 开始</a></dd>
<dd><a href="/book/123/2.html" data-id="2">第二章 继续</a></dd>
<dd class="hidden"><a href="/book/123/3.html" rel="nofollow">第三章 隐藏</a></dd>
<dd><a href="/book/123/4.html" title="4">第四章 <span>标注</span>结尾</a></dd>
<dd><a HREF="/book/123/5.html" Class="x-y">第五章 大写属性</a></dd>
</dl></div>
<ul class="pages"><li><a href="?p=1">1</a></li><li class="cur"><a href="?p=2">2</a></li><li><a href="?p=3">3</a></li></ul>
<div class="footer">版权 <b>所有</b></div></body></html>`,
  search: `<div class="result-list">
<div class="result-item result-game-item"><div class="pic"><img src="//img.example.com/a.jpg" /></div>
<div class="detail"><h3><a href="/book/1/" title="书一">书<em>一</em></a></h3><p class="desc">描述一</p>
<p><span>作者：</span><span>张三</span></p><p><span>类型：</span><span>都市</span></p></div></div>
<div class="result-item result-game-item"><div class="pic"><img src="//img.example.com/b.jpg" /></div>
<div class="detail"><h3><a href="/book/2/" title="书二">书二</a></h3><p class="desc">描述二</p>
<p><span>作者：</span><span>李四</span></p><p><span>类型：</span><span>仙侠</span></p></div></div>
<div class="result-item ad"><a href="/ad">广告</a></div>
</div>`,
  table: `<table id="t"><tr><th>名</th><th>作者</th></tr>
<tr><td class="odd"><a href="/b/1">甲书</a></td><td>甲</td></tr>
<tr><td class="even"><a href="/b/2">乙书</a></td><td>乙</td></tr>
<tr><td class="odd"><a href="/b/3">丙书</a></td><td>丙</td></tr></table>`,
};

const RULES = [
  // CSS
  '#list dd a@text', '#list dd a@href', '#list dd a@html', '#list dd', 'dd a', 'dl > dd > a@href', 'div#list dd:first a@text',
  '#list dd:last a@text', '#list dd:eq(2) a@text', '#list dd:lt(2) a@text', '#list dd:gt(3) a@text',
  '#list dd:nth-child(3)@text', 'dd:nth-of-type(2) a@text', 'dd:contains(继续) a@href', 'dd:has(span) a@href',
  'dd:not(.hidden) a@text', 'dd a:not([rel]) @text', 'a[data-id]@href', 'a[data-id=2]@text', 'a[href$=4.html]@text',
  'a[href^=/book/123/1]@text', 'a[href*=123/3]@text', 'a[class~=vip]@text', 'a[class|=x]@text', '.vip.free@text',
  'a.vip@href', '.x-y@text', '#info img@src', '#info img@data-src', '#info img@alt', 'meta[name=keywords]@content',
  '.intro@text', '.intro@html', 'p.intro@ownText', '.nav a@href', '.nav a, .footer b@text', 'h1@text', 'title@text',
  '.pages li.cur a@href', '.pages li.1@text', '.pages li!0@text', '.pages li.0:2@text', '.pages li.0:1:2@text',
  '@css:#list dd a@text', '@css:.pages li a@href', 'a@title', 'a@HREF', 'dd a@Class',
  // 旧式写法
  'class.listmain@tag.dd@tag.a@text', 'id.list@tag.a.0@href', 'id.list@tag.a.-1@text', 'tag.dd.1@text',
  'class.nav@tag.a[0:1]@text', 'id.info@tag.p.1@text', 'text.第二章@href', 'text.简介@ownText',
  'class.result-item@tag.h3@tag.a@href', 'class.detail@tag.p.1@tag.span.1@text', 'class.result-item!2@class.desc@text',
  'id.t@tag.tr!0@tag.td.0@text', 'id.t@tag.td.odd@text', 'tag.td.1@text',
  // 组合与替换
  '#list dd a@text##第(.)章##$1', '#list dd a@href##\\.html$', 'h1@text||title@text', '.nothing@text||h1@text',
  '#list dd a@text&&.nav a@text', '.pages li a@text%%.pages li a@href', 'textNodes', 'text', 'html',
  // 只取元素
  '.result-item', '-.result-item', 'class.result-item', '.result-game-item', 'tr', '#list dd!0',
];

const run = (AnalyzeRule, RuleExecutionTarget) => {
  const out = {};
  for (const [name, html] of Object.entries(PAGES)) {
    for (const rule of RULES) {
      const key = `${name} :: ${rule}`;
      const analyzer = () => new AnalyzeRule(html, BASE_URL);
      const safe = (fn) => {
        try {
          return fn();
        } catch (error) {
          return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
        }
      };
      out[key] = {
        string: safe(() => analyzer().getString(rule)),
        url: safe(() => analyzer().getString(rule, true)),
        list: safe(() => analyzer().getStringList(rule)),
        elements: safe(() => analyzer().execute(rule, RuleExecutionTarget.ELEMENTS).map((value) => value.asString())),
      };
    }
  }
  return out;
};

const mods = await loadAnalyzeRule(['core/nativesource/NativeSourceService.ts']);
try {
  const { AnalyzeRule, RuleExecutionTarget } = mods;
  const first = run(AnalyzeRule, RuleExecutionTarget);
  const second = run(AnalyzeRule, RuleExecutionTarget);
  let assertions = 0;
  for (const key of Object.keys(first)) {
    assertions++;
    if (JSON.stringify(first[key]) !== JSON.stringify(second[key])) {
      throw new Error(`同一进程第二次执行结果不同：${key}\n  first:  ${JSON.stringify(first[key])}\n  second: ${JSON.stringify(second[key])}`);
    }
  }
  if (process.argv.includes('--update')) {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, `${JSON.stringify(first, null, 1)}\n`);
    console.log(`已更新基准：${Object.keys(first).length} 条`);
  } else {
    const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
    const keys = new Set([...Object.keys(golden), ...Object.keys(first)]);
    const diffs = [];
    for (const key of keys) {
      assertions++;
      const expected = JSON.stringify(golden[key]);
      const actual = JSON.stringify(first[key]);
      if (expected !== actual) diffs.push(`${key}\n  expected: ${expected}\n  actual:   ${actual}`);
    }
    if (diffs.length > 0) throw new Error(`选择器结果与基准不一致（${diffs.length} 条）：\n${diffs.slice(0, 10).join('\n')}`);
  }

  // 属性值跨行（例如多行的 og:description）时整段取出，不能只取到一个引号。
  const multiline = '<head><meta property="og:description" content="  第一行\n  第二行“引号”\n" /></head>';
  for (const rule of ['@css:meta[property="og:description"]@content', "@css:meta[property='og:description']@content"]) {
    assertions++;
    const value = new AnalyzeRule(multiline, BASE_URL).getString(rule);
    if (!/第一行[\s\S]*第二行“引号”/.test(value)) throw new Error(`跨行属性值取值不对：${rule} => ${JSON.stringify(value)}`);
  }

  // CRLF/CR 站点：先统一行尾，再压缩空行，取文本不能留下 \r 或多出空行。
  for (const [html, expected] of [['<div id="c">甲\r\n<br/>\r\n<br/>乙</div>', '甲\n\n乙'],
    ['<div id="c">甲\r<br>\r<br>乙</div>', '甲\n\n乙'], ['<div id="c">甲\n<br>乙</div>', '甲\n\n乙']]) {
    assertions++;
    const value = new AnalyzeRule(html, BASE_URL).getString('#c@text');
    if (value !== expected) throw new Error(`行尾归一化不对：${JSON.stringify(html)} => ${JSON.stringify(value)}`);
  }

  // 主线程截止时间：过期后 JS 不再执行（各条路径都经 evalResultJs），调用方据 deadlineExceeded() 判定失败；
  // 没设或未过期时不受影响。
  const listHtml = `<ul>${Array.from({ length: 30 }, (_, i) => `<li>第${i}本</li>`).join('')}</ul>`;
  const listRule = '@js:result';
  const unbounded = new AnalyzeRule(listHtml, BASE_URL);
  unbounded.execute(listRule, RuleExecutionTarget.ELEMENTS);
  assertions++;
  if (unbounded.deadlineExceeded()) throw new Error('没设截止时间时不应判定超时');
  const roomy = new AnalyzeRule(listHtml, BASE_URL).setDeadline(60000);
  roomy.execute(listRule, RuleExecutionTarget.ELEMENTS);
  assertions++;
  if (roomy.deadlineExceeded()) throw new Error('截止时间充裕时不应判定超时');
  const expired = new AnalyzeRule(listHtml, BASE_URL).setDeadline(1);
  const waitUntil = Date.now() + 5;
  while (Date.now() < waitUntil) { /* 让截止时间过去 */ }
  expired.execute(listRule, RuleExecutionTarget.ELEMENTS);
  assertions++;
  if (!expired.deadlineExceeded()) throw new Error('截止时间过后执行逐条 JS 应判定超时');
  assertions++;
  if (expired.setDeadline(0).deadlineExceeded()) throw new Error('重新设置截止时间应清掉超时标记');

  // :first-child / :first-of-type 按序号 1 处理；:last-child 仍不支持（取空，原生书源导入时提示）。
  const siblings = '<div><p class="m"><i>x</i><span>a</span><span>b</span></p><ul><li>1</li><li>2</li></ul></div>';
  for (const [rule, expected] of [['p.m span:first-child@text', []], ['p.m i:first-child@text', ['x']],
    ['p.m span:first-of-type@text', ['a']], ['ul li:first-child@text', ['1']], ['ul li:last-child@text', []]]) {
    assertions++;
    const value = new AnalyzeRule(siblings, BASE_URL).getStringList(rule);
    if (JSON.stringify(value) !== JSON.stringify(expected)) {
      throw new Error(`位置伪类不对：${rule} => ${JSON.stringify(value)}，应为 ${JSON.stringify(expected)}`);
    }
  }

  // `##` 串联只对原生书源开启；兼容书源保持阅读语义（多出的段走首个命中）。结尾 ### 两边都是首个命中。
  const meta = '<p class="meta">作者：张三 · 玄幻 · 连载</p>';
  for (const [rule, chained, compat] of [
    ['p.meta@text##^作者[:：]\\s*####\\s*·.*$', '张三', ''],
    ['p.meta@text##连载##连载中##玄幻##玄幻魔法', '作者：张三 · 玄幻魔法 · 连载中', '连载中'],
    ['p.meta@text##^作者：##', '张三 · 玄幻 · 连载', '张三 · 玄幻 · 连载'],
    ['p.meta@text##张(三)##$1###', '三', '三']]) {
    assertions += 2;
    const nativeValue = new AnalyzeRule(meta, BASE_URL).enableChainedReplacements().getString(rule);
    const compatValue = new AnalyzeRule(meta, BASE_URL).getString(rule);
    if (nativeValue !== chained || compatValue !== compat) {
      throw new Error(`## 串联不对：${rule} => 原生 ${JSON.stringify(nativeValue)}，兼容 ${JSON.stringify(compatValue)}`);
    }
  }

  // 切整元素（<p> 除外，见下）：结束标签省略、同名嵌套、自闭合、大小写混用时，结果与“从开始标签往后数深度”一致；
  // 大页面里几千个不闭合的项不能每项都扫到文末（曾在目录页卡死主线程）。
  const sliceByDepth = (html, start, startTag, tag) => {
    const re = new RegExp(`<\\/?${tag}(?:\\s[^>]*)?>`, 'gi');
    re.lastIndex = start + startTag.length;
    let depth = 1;
    let m;
    while ((m = re.exec(html)) !== null) {
      if (m[0].startsWith('</')) depth--;
      else if (!m[0].endsWith('/>')) depth++;
      if (depth === 0) return html.substring(start, re.lastIndex);
    }
    return startTag;
  };
  const expectByDepth = (html, className) => {
    const out = [];
    const re = /<([a-zA-Z][a-zA-Z0-9_-]*)(\s[^>]*)?>/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      if (!new RegExp(`class=["']?[^"'>]*\\b${className}\\b`, 'i').test(m[2] || '')) continue;
      out.push(['br', 'img', 'hr', 'input', 'meta', 'link'].includes(m[1].toLowerCase()) ? m[0] : sliceByDepth(html, m.index, m[0], m[1]));
    }
    return out;
  };
  const tricky = [
    '<ul><li class="ch"><a href="/1">一</a><li class="ch"><a href="/2">二</a><li class="ch">三</ul>',
    '<ul><li class="ch">一<li class="ch">二</li><li class="ch">三</li></ul><li class="ch">四',
    '<div class="ch">外<div class="ch">中<div class="ch">内</div></div><div class="ch">旁</div></div><div class="ch">尾',
    '<DIV class="ch">大写<div class="ch">小写</DIV></div><Li class="ch">x</LI><li class="ch"/>y</li>',
    `${'<div class="ch">段'.repeat(12)}${'</div>'.repeat(5)}<span class="ch">s<span class="ch">t</span>`,
    `<dl>${Array.from({ length: 20 }, (_, i) => `<dd class="ch"><a href="/c/${i}">第${i}章</a>${i % 3 ? '</dd>' : ''}`).join('')}</dl>`,
  ];
  for (const html of tricky) {
    const expected = expectByDepth(html, 'ch');
    for (const rule of ['class.ch', '.ch']) {
      assertions++;
      const actual = new AnalyzeRule(html, BASE_URL).execute(rule, RuleExecutionTarget.ELEMENTS).map((v) => v.asString());
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`切整元素与数深度不一致：${rule} @ ${html.slice(0, 60)}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
      }
    }
  }
  const pad = '这是一个比较长的章节标题'.repeat(8);
  const bigCatalog = (closed) => `<html><body><ul class="list">${Array.from({ length: 6000 },
    (_, i) => `<li class="ch"><a href="/book/123/${i}.html">第${i + 1}章 ${pad}</a>${closed ? '</li>' : ''}`).join('\n')}</ul></body></html>`;
  const timeList = (html) => {
    const startedAt = performance.now();
    const count = new AnalyzeRule(html, BASE_URL).execute('class.ch', RuleExecutionTarget.ELEMENTS).length;
    return { count, ms: performance.now() - startedAt };
  };
  const closedList = timeList(bigCatalog(true));
  const openList = timeList(bigCatalog(false));
  assertions++;
  if (closedList.count !== 6000 || openList.count !== 6000) {
    throw new Error(`大目录项数不对：闭合 ${closedList.count}，不闭合 ${openList.count}`);
  }
  assertions++;
  if (openList.ms > closedList.ms * 10 + 100) {
    throw new Error(`不闭合的大目录切元素太慢：${openList.ms.toFixed(0)} ms（闭合 ${closedList.ms.toFixed(0)} ms）`);
  }

  // <p> 不能嵌套：遇到新的 <p> 前一个就结束，省略的结束标签补上；先遇到 </p> 的照旧切到 </p>。预期值与 jsoup 的断开位置相同。
  const intro = (review) => `<div class="s"><p class="btn"><a>开始阅读</a></p>${review}</div><div>页脚</div>`;
  const button = '<p class="btn"><a>开始阅读</a></p>';
  for (const [review, expected] of [
    ['<p class="r">简介</p>', ['<p class="r">简介</p>']],
    ['<p class="r"> <p>简介</p></p>', ['<p class="r"> </p>', '<p>简介</p>']],
    ['<p class="r"><b>书名</b><p>简介</p></p>', ['<p class="r"><b>书名</b></p>', '<p>简介</p>']],
    ['<P class="r">书名<p>简介', ['<P class="r">书名</p>', '<p>简介</p>']],
    ['<p>甲<div>乙<p>丙</p></div>', ['<p>甲</p>', '<p>丙</p>']],
    ['<p>甲<div>乙</div></p>', ['<p>甲<div>乙</div></p>']],
    ['<p>甲<!-- <br><p> -->乙</p>', ['<p>甲<!-- <br><p> -->乙</p>', '<p> -->乙</p>']],
    ['<p>甲<!-->乙</p><p>丙<!-- 注 -->丁</p>', ['<p>甲<!-->乙</p>', '<p>丙<!-- 注 -->丁</p>']],
    ['<p>甲<!--->乙</p><p>丙<!-- 注 -->丁</p>', ['<p>甲<!--->乙</p>', '<p>丙<!-- 注 -->丁</p>']],
    ['<p>甲<script>w("<p>")</script>乙</p>', ['<p>甲<script>w("<p>")</script>乙</p>', '<p>")</script>乙</p>']],
    ['<p>甲<a title="</p>">乙</a>丙</p>', ['<p>甲<a title="</p>">乙</a>丙</p>']],
    ['<p>甲<a title="x>乙</a></p><p class="y">丙</p>', ['<p>甲<a title="x>乙</a></p>', '<p class="y">丙</p>']],
    ['<p>甲<p/>乙</p><pre>丙</pre>', ['<p>甲<p/>乙</p>']],
  ]) {
    for (const [mode, padding] of [['逐次扫描', ''], ['开始标签表', `<div>${'<i>x</i>'.repeat(1000)}</div>`]]) {
      assertions++;
      const html = intro(review) + padding;
      const actual = new AnalyzeRule(html, BASE_URL).getStringList('.s@p@html');
      if (JSON.stringify(actual) !== JSON.stringify([button, ...expected])) {
        throw new Error(`<p> 切得不对（${mode}）：${review}\n  expected: ${JSON.stringify([button, ...expected])}\n  actual:   ${JSON.stringify(actual)}`);
      }
    }
  }
  const nested = '<div class="s"><p class="r"><b>书名</b><p><i>简介</i></p></p><p>尾</p></div>';
  for (const [rule, expected] of [['p.r > b@text', '书名'], ['p.r@ownText', ''], ['.s > p > i@text', '简介'],
    ['.s > p@text', '书名\n简介\n尾'], ['text.尾@html', '<p>尾</p>']]) {
    assertions++;
    const actual = new AnalyzeRule(nested, BASE_URL).getString(rule);
    if (actual !== expected) throw new Error(`<p> 断开后取值不对：${rule} => ${JSON.stringify(actual)}，应为 ${JSON.stringify(expected)}`);
  }
  // 几万个不闭合的 <p>、不闭合的注释，也只相当于把整段扫一遍。
  for (const [name, unit] of [['不闭合', '<p>段落'], ['不闭合的注释', '<p>段<!-- 落']]) {
    const html = `<div class="s">${unit.repeat(40000)}</div>`;
    const startedAt = performance.now();
    const count = new AnalyzeRule(html, BASE_URL).execute('tag.p', RuleExecutionTarget.ELEMENTS).length;
    const ms = performance.now() - startedAt;
    assertions += 2;
    if (count !== 40000) throw new Error(`大量 <p>（${name}）个数不对：${count}`);
    if (ms > 1500) throw new Error(`大量 <p>（${name}）切元素太慢：${ms.toFixed(0)} ms`);
  }

  // 同一页面多次整页查询时改查开始标签表（PageTagIndex），结果必须与每次重新扫描相同。
  // 1) 基准用例：同一个解析器依次跑全部规则（建表门槛调到 0），与上面每条新建解析器的结果逐条比较。
  const defaultMinLength = AnalyzeRule.rootIndexMinLength;
  const defaultOwnTextMinLength = AnalyzeRule.ownTextScanMinLength;
  let ownTextTiming = '';
  // 参照结果一律走正则扫描：建表门槛调到极大，算完恢复。
  const scanning = (fn) => {
    const saved = AnalyzeRule.rootIndexMinLength;
    AnalyzeRule.rootIndexMinLength = Number.MAX_SAFE_INTEGER;
    try {
      return fn();
    } finally {
      AnalyzeRule.rootIndexMinLength = saved;
    }
  };
  AnalyzeRule.rootIndexMinLength = 0;
  try {
    for (const [name, html] of Object.entries(PAGES)) {
      const shared = {
        string: new AnalyzeRule(html, BASE_URL), url: new AnalyzeRule(html, BASE_URL),
        list: new AnalyzeRule(html, BASE_URL), elements: new AnalyzeRule(html, BASE_URL),
      };
      for (const rule of RULES) {
        const key = `${name} :: ${rule}`;
        const safe = (fn) => {
          try {
            return fn();
          } catch (error) {
            return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
          }
        };
        const actual = {
          string: safe(() => shared.string.getString(rule)),
          url: safe(() => shared.url.getString(rule, true)),
          list: safe(() => shared.list.getStringList(rule)),
          elements: safe(() => shared.elements.execute(rule, RuleExecutionTarget.ELEMENTS).map((value) => value.asString())),
        };
        assertions++;
        if (JSON.stringify(actual) !== JSON.stringify(first[key])) {
          throw new Error(`共用开始标签表后结果不同：${key}\n  scan:  ${JSON.stringify(first[key])}\n  index: ${JSON.stringify(actual)}`);
        }
      }
    }

    // 2) 随机页面：属性值里夹“<标签”、大小写混用、不闭合、自闭合、注释、同名嵌套。
    let seed = 20261208;
    const rand = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const tags = ['div', 'DIV', 'p', 'span', 'a', 'A', 'li', 'dd', 'section', 'img', 'br'];
    const classes = ['book', 'name', 'info', 'book-name', 'x', 'Name'];
    const piece = (depth) => {
      const tag = tags[rand(tags.length)];
      const attrs = [];
      if (rand(2)) attrs.push(`class="${classes[rand(classes.length)]}${rand(3) ? '' : ' ' + classes[rand(classes.length)]}"`);
      if (rand(4) === 0) attrs.push(`id="${classes[rand(classes.length)]}"`);
      if (rand(5) === 0) attrs.push(`title="<${tags[rand(tags.length)]} class='name'>"`);
      if (rand(7) === 0) attrs.push(`data-x="</${tags[rand(tags.length)]}>"`);
      if (rand(6) === 0) attrs.push(`href='/b/${rand(99)}.html'`);
      const open = `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}${rand(9) === 0 ? ' /' : ''}>`;
      if (tag === 'img' || tag === 'br') return open;
      let inner = rand(3) ? `文字${rand(50)}` : '';
      if (depth < 4) for (let i = rand(4); i > 0; i--) inner += piece(depth + 1);
      if (rand(10) === 0) inner += '<!-- <div class="name">注释</div> -->';
      const closes = [`</${tag}>`, `</${tag.toUpperCase()} >`, `</${tag}\n>`, `</${tag}x>`, `< /${tag}>`];
      return `${open}${inner}${rand(8) === 0 ? '' : closes[rand(5) === 0 ? rand(closes.length) : 0]}`;
    };
    const fuzzRules = ['.name@text', 'div.name@html', 'class.book-name@text', '#info@text', 'div@text', 'a@href',
      'li.x@text', 'dd, span.book@text', '.book .name@text', 'id.name@tag.a@href', 'tag.div.1@text', 'section.info@html',
      'text.文字1@html', '.Name@text', 'p.book.name@text', 'span[title]@title', 'div:not(.x)@text', 'tag.a.-1@href'];
    for (let round = 0; round < 60; round++) {
      let html = '<html><body>';
      for (let i = 0; i < 25; i++) html += piece(0);
      html += '</body></html>';
      const shared = new AnalyzeRule(html, BASE_URL);
      for (const rule of fuzzRules) {
        const expected = scanning(() => JSON.stringify(new AnalyzeRule(html, BASE_URL).getStringList(rule)));
        const actual = JSON.stringify(shared.getStringList(rule));
        assertions++;
        if (expected !== actual) {
          throw new Error(`随机页面共用开始标签表后结果不同（第 ${round} 轮）：${rule}\n  scan:  ${expected}\n  index: ${actual}`);
        }
      }
      // 一遍配好全部标签（endOf）与按标签名逐个用正则配对、数深度（slice）给出的元素结束位置必须相同。
      const index = shared.rootTags;
      const Spans = index.spans.constructor;
      const once = new Spans(html);
      const perTag = new Spans(html);
      for (const entry of index.all()) {
        const end = once.endOf(entry.index, entry.startTag, entry.tag);
        const sliced = perTag.slice(entry.index, entry.startTag, entry.tag);
        assertions++;
        const inPlace = html.substring(entry.index, end);
        // <p> 省略结束标签时 slice 会补上 </p>，endOf 只报原文里的位置。
        if (inPlace !== sliced && !(entry.tag.toLowerCase() === 'p' && `${inPlace}</p>` === sliced)) {
          throw new Error(`一遍配对的结束位置不对（第 ${round} 轮，位置 ${entry.index} ${entry.startTag}）：` +
            `${end} 对 ${entry.index + sliced.length}`);
        }
      }
    }

    // 2b) 文字选择器（text.xxx）先按词出现的位置与 indexOf 预筛元素：正文里混入数字实体、命名实体、空格和内嵌标签，
    // 结果必须与关掉两道预筛、逐个元素计算相同（走正则扫描与走开始标签表都比）。
    const texts = ['文字1', '文&#23383;1', '文字&nbsp;1', '文字 1', 'A&amp;B', '文<b>字</b>1', '字1文', '&#x6587;字1', '文字12'];
    const textRules = ['text.文字1@html', 'text.文字@text', 'text.文字 1@html', 'text.A&B@text', 'text.字1@ownText',
      'text.文@html', 'text.<b>@text'];
    const prefilter = AnalyzeRule.ownTextMayContain;
    const hitsOf = AnalyzeRule.literalHits;
    // 第 0 轮是固定页面：每段文字单独放在叶子元素里，预筛判断错了必然漏掉元素；其余轮次随机生成。
    for (let round = 0; round <= 40; round++) {
      let html = '<html><body>';
      if (round === 0) {
        html += `<div>${texts.map((text, i) => `<p class="t${i}">${text}</p>`).join('')}</div>`;
      } else {
        for (let i = 0; i < 25; i++) html += piece(0).replace(/文字\d+/g, () => texts[rand(texts.length)]);
      }
      html += '</body></html>';
      for (const rule of textRules) {
        AnalyzeRule.ownTextMayContain = () => true;
        AnalyzeRule.literalHits = () => null;
        let expected;
        try {
          expected = scanning(() => JSON.stringify(new AnalyzeRule(html, BASE_URL).getStringList(rule)));
        } finally {
          AnalyzeRule.ownTextMayContain = prefilter;
          AnalyzeRule.literalHits = hitsOf;
        }
        const shared = new AnalyzeRule(html, BASE_URL);
        shared.getStringList('div@text');
        const scanOwnText = () => {
          AnalyzeRule.ownTextScanMinLength = 0;
          try {
            return JSON.stringify(new AnalyzeRule(html, BASE_URL).getStringList(rule));
          } finally {
            AnalyzeRule.ownTextScanMinLength = defaultOwnTextMinLength;
          }
        };
        for (const actual of [scanning(() => JSON.stringify(new AnalyzeRule(html, BASE_URL).getStringList(rule))),
          JSON.stringify(new AnalyzeRule(html, BASE_URL).getStringList(rule)), JSON.stringify(shared.getStringList(rule)),
          scanOwnText()]) {
          assertions++;
          if (expected !== actual) {
            throw new Error(`文字选择器预筛后结果不同（第 ${round} 轮）：${rule}\n  full:   ${expected}\n  filter: ${actual}`);
          }
        }
      }
    }
  } finally {
    AnalyzeRule.rootIndexMinLength = defaultMinLength;
  }

  // 2c) 自身文字的第一步：一遍扫描（scanOwnTextRest）与三个正则逐字相同。随机串专挑尖括号、斜杠、空白和半截标签。
  {
    const regexRest = (html) => html.replace(/^<[^>]+>/, '').replace(/<\/[^>]+>\s*$/, '')
      .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ');
    const atoms = ['<', '>', '/', '</', '<>', '</>', 'a', 'b', ' ', '\n', '\u3000', '文', '<b>', '</b>', '<br/>', '< /a>',
      '<a href="x">', '</a >', '&amp;', '>>', '<<'];
    let seed = 20261214;
    const next = (n) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let round = 0; round < 40000; round++) {
      let html = '';
      for (let i = next(24); i >= 0; i--) html += atoms[next(atoms.length)];
      const expected = regexRest(html);
      const actual = AnalyzeRule.scanOwnTextRest(html);
      assertions++;
      if (expected !== actual) {
        throw new Error(`自身文字一遍扫描与正则不同：${JSON.stringify(html)}\n  regex: ${JSON.stringify(expected)}\n  scan:  ${JSON.stringify(actual)}`);
      }
    }
  }

  // 2d) 文字选择器在大页面上：外层容器整段含这个词，自身文字却没有。结果与逐个 replace 相同，而且不再成倍复制整页。
  {
    const rows = Array.from({ length: 20000 }, (_, i) =>
      `<li class="r"><a href="/b/${i}.html">推荐书名${i}</a><span>作者${i}</span></li>`).join('\n');
    const page = `<html><body><div class="wrap"><div class="main"><ul>${rows}</ul>` +
      `<div class="info"><p>作者：<span>甲</span></p><p class="status">连载中</p></div>` +
      `<ul>${rows}</ul></div></div></body></html>`;
    const run = (minLength) => {
      AnalyzeRule.ownTextScanMinLength = minLength;
      try {
        const startedAt = performance.now();
        const values = ['text.连载中@text', 'text.作者：@text', 'text.推荐书名19999@html']
          .map((rule) => JSON.stringify(new AnalyzeRule(page, BASE_URL).getStringList(rule)));
        return { values, ms: performance.now() - startedAt };
      } finally {
        AnalyzeRule.ownTextScanMinLength = defaultOwnTextMinLength;
      }
    };
    // 共享 CI 机器上单次计时会被 GC、JIT 抖动带偏：交替各跑三次，取各自最快的一次比较。
    let replaced = run(Number.MAX_SAFE_INTEGER);
    let scanned = run(defaultOwnTextMinLength);
    for (let i = 0; i < 2; i++) {
      const r = run(Number.MAX_SAFE_INTEGER);
      if (r.ms < replaced.ms) replaced = r;
      const s = run(defaultOwnTextMinLength);
      if (s.ms < scanned.ms) scanned = s;
    }
    assertions++;
    if (JSON.stringify(replaced.values) !== JSON.stringify(scanned.values) || scanned.values[0] === '[]') {
      throw new Error(`大页面文字选择器结果不同：\n  replace: ${replaced.values}\n  scan:    ${scanned.values}`);
    }
    assertions++;
    // 一遍扫描省的是临时字符串和内存，耗时与逐个 replace 相当即可，只拦明显变慢。
    if (scanned.ms > replaced.ms * 1.5 + 10) {
      throw new Error(`大页面文字选择器一遍扫描反而变慢：${scanned.ms.toFixed(0)} ms（逐个 replace ${replaced.ms.toFixed(0)} ms）`);
    }
    ownTextTiming = `${(page.length / 1048576).toFixed(1)} MB 页面三条文字选择器：逐个 replace ${replaced.ms.toFixed(0)} ms，` +
      `一遍扫描 ${scanned.ms.toFixed(0)} ms`;
  }

  // 3) 大详情页（约 2 MB）一次取十个字段：取值相同，共用开始标签表不能比逐字段扫描慢。
  // V8 的正则很快，两者只差一两倍；方舟上逐次执行正则的开销大得多，差距要真机看。
  const filler = Array.from({ length: 6000 }, (_, i) =>
    `<div class="item i${i}"><a href="/x/${i}.html" title="推荐${i}"><img src="/c/${i}.jpg" alt="x"></a>` +
    `<span class="t">推荐书名${i}，这里是一段比较长的介绍文字</span><p class="d">作者${i} · 都市 · 连载</p></div>\n`).join('');
  const detail = `<html><head><title>某书</title><meta property="og:novel:author" content="甲"></head><body>${filler}` +
    `<div id="info" class="book-info"><h1>某书</h1><p class="author">作者：<a href="/a/1">甲</a></p>` +
    `<p class="intro">简介</p><img class="cover" src="/cover.jpg"><span class="kind">玄幻</span>` +
    `<span class="status">连载</span><a class="last" href="/b/9.html">第九章</a><a class="toc" href="/toc">目录</a></div>` +
    `${filler}</body></html>`;
  const detailRules = ['#info h1@text', '.author a@text', 'img.cover@src', '.intro@text', 'class.kind@text',
    'class.status@text', 'a.last@text', 'meta[property=og:novel:author]@content', 'class.book-info@tag.a.0@href', 'a.toc@href'];
  const timeDetail = (minLength) => {
    AnalyzeRule.rootIndexMinLength = minLength;
    try {
      const analyzer = new AnalyzeRule(detail, BASE_URL);
      const startedAt = performance.now();
      const values = detailRules.map((rule) => analyzer.getString(rule));
      return { values, ms: performance.now() - startedAt };
    } finally {
      AnalyzeRule.rootIndexMinLength = defaultMinLength;
    }
  };
  const scanned = timeDetail(Number.MAX_SAFE_INTEGER);
  const indexed = timeDetail(defaultMinLength);
  assertions++;
  if (JSON.stringify(scanned.values) !== JSON.stringify(indexed.values) || !indexed.values[0] || !indexed.values[9]) {
    throw new Error(`大详情页取值不对：\n  scan:  ${JSON.stringify(scanned.values)}\n  index: ${JSON.stringify(indexed.values)}`);
  }
  assertions++;
  if (indexed.ms > scanned.ms * 1.2 + 5) {
    throw new Error(`大详情页共用开始标签表反而变慢：${indexed.ms.toFixed(0)} ms（逐字段扫描 ${scanned.ms.toFixed(0)} ms）`);
  }
  const detailTiming = `${(detail.length / 1048576).toFixed(1)} MB 详情页十个字段：逐字段扫描 ${scanned.ms.toFixed(0)} ms，` +
    `共用开始标签表 ${indexed.ms.toFixed(0)} ms；${ownTextTiming}`;

  // 4) 每个字段新建一个解析器、只共用整页标签表（原生书源的取法）：取值与各建各的相同；内容不同时不得共用。
  const ruleOnce = (html, rule, before) => {
    const analyzer = new AnalyzeRule(html, BASE_URL).enableChainedReplacements().sharePageTags(before);
    return { analyzer, value: analyzer.getString(rule) };
  };
  let before = null;
  let table = null;
  for (const rule of detailRules) {
    const one = ruleOnce(detail, rule, before);
    assertions++;
    if (one.value !== ruleOnce(detail, rule, null).value) throw new Error(`共用整页标签表后取值变了：${rule}`);
    if (table === null) table = one.analyzer.rootTags;
    assertions++;
    if (table === null || one.analyzer.rootTags !== table) throw new Error(`同一页的字段没有共用整页标签表：${rule}`);
    before = one.analyzer;
  }
  // 长度相同、标签位置不同的另一页：误用上一页的表就会取错。
  const swapped = detail.replace('<h1>某书</h1><p class="author">', '<p class="author"><h1>某书</h1>');
  assertions++;
  if (swapped.length !== detail.length || swapped === detail) throw new Error('对照页构造不对');
  for (const rule of detailRules) {
    const other = ruleOnce(swapped, rule, before);
    assertions++;
    if (other.analyzer.rootTags === table || other.value !== ruleOnce(swapped, rule, null).value) {
      throw new Error(`内容不同的页共用了标签表：${rule}`);
    }
  }

  // 5) 原生书源取一次详情、一章正文：整页上的各个字段走的确实是同一张标签表。
  const { NativeSourceService } = await mods.load('core/nativesource/NativeSourceService.ts');
  const { AnalyzeUrl } = await mods.load('core/rule/AnalyzeUrl.ts');
  const { Book, BookChapter } = await mods.load('model/data/Book.ts');
  const chapterPage = `<html><body>${filler.substring(0, 20000)}</p></div><div id="content"><p>第一段</p><p>第二段</p></div>` +
    '<a id="next" href="">没有了</a></body></html>';
  AnalyzeUrl.prototype.fetch = async (url) => ({
    success: true, statusCode: 200, statusCodeAvailable: true, body: url.includes('/c/') ? chapterPage : detail,
    finalUrl: url, url, headers: {}, headersAvailable: true
  });
  const nativeSource = NativeSourceService.importObject({
    sourceFormat: 'native', version: 1, name: '共用', url: 'https://www.example.com',
    search: { url: '/s', list: '.item', fields: { name: '.t@text', bookUrl: 'a@href' } },
    detail: { fields: { name: '#info h1@text', author: '.author a@text', intro: '.intro@text', kind: 'class.kind@text',
      status: 'class.status@text', lastChapter: 'a.last@text', wordCount: "= sel('#info h1@text')" } },
    toc: { list: 'a.last', fields: { title: 'text', url: 'href' } },
    content: { text: '#content p@text', nextUrl: '#next@href' }
  });
  const share = AnalyzeRule.prototype.sharePageTags;
  const seen = [];
  AnalyzeRule.prototype.sharePageTags = function (other) { seen.push(this); return share.call(this, other); };
  try {
    const book = new Book();
    book.bookUrl = 'https://www.example.com/b/1';
    await NativeSourceService.getBookInfo(nativeSource, {}, book);
    assertions += 2;
    if (book.name !== '某书' || book.author !== '甲' || book.intro !== '简介' || book.latestChapterTitle !== '第九章') {
      throw new Error(`原生书源详情取值不对：${JSON.stringify([book.name, book.author, book.intro, book.latestChapterTitle])}`);
    }
    if (seen.length < 7 || new Set(seen.map((one) => one.rootTags)).size !== 1 || seen[0].rootTags === null) {
      throw new Error(`原生书源详情页的字段没有共用整页标签表：取值 ${seen.length} 次`);
    }
    seen.length = 0;
    const chapter = new BookChapter();
    chapter.url = 'https://www.example.com/c/1';
    const content = await NativeSourceService.getContent(nativeSource, {}, book, chapter, () => false);
    assertions += 2;
    if (content.text !== '第一段\n第二段') throw new Error(`原生书源正文取值不对：${JSON.stringify(content.text)}`);
    if (seen.length < 2 || new Set(seen.map((one) => one.rootTags)).size !== 1 || seen[0].rootTags === null) {
      throw new Error(`原生书源正文页的规则没有共用整页标签表：取值 ${seen.length} 次`);
    }
  } finally {
    AnalyzeRule.prototype.sharePageTags = share;
  }

  // HTML 目录取字段耗时（参考值，不做断言）。
  const timings = [];
  for (const count of [1000, 8000]) {
    let html = `<html><body><div id="list"><dl><dt>正文</dt>`;
    for (let i = 0; i < count; i++) {
      html += `<dd><a href="/book/123/${1000000 + i}.html" title="第${i + 1}章">第${i + 1}章 这是一个比较长的章节标题</a></dd>\n`;
    }
    html += '</dl></div></body></html>';
    const startedAt = performance.now();
    const items = new AnalyzeRule(html, BASE_URL).execute('#list dd', RuleExecutionTarget.ELEMENTS).map((v) => v.asString());
    const listedAt = performance.now();
    for (const item of items) {
      new AnalyzeRule(item, BASE_URL).getString('a@text');
      new AnalyzeRule(item, BASE_URL).getString('a@href', true);
    }
    const doneAt = performance.now();
    timings.push(`${count} 章：列表 ${(listedAt - startedAt).toFixed(0)} ms，字段 ${(doneAt - listedAt).toFixed(0)} ms`);
  }
  console.log(`AnalyzeRule check passed: ${assertions} assertions (${mods.stagedFiles} files staged). ` +
    `HTML 目录参考耗时：${timings.join('；')}；${detailTiming}`);
} finally {
  mods.cleanup();
}
