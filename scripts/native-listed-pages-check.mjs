// 原生书源 nextUrl 列表写法的剩余分页：滑动窗口并发、按页序拼接、失败页轮到时补抓一次、错误带页码。
// 运行：node --experimental-strip-types scripts/native-listed-pages-check.mjs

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
async function rejects(promise, pattern, message) {
  assertions++;
  let text = '';
  try {
    await promise;
  } catch (e) {
    text = e.message;
  }
  if (!pattern.test(text)) throw new Error(`${message}：应当报错，实际：${text || '未报错'}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const book = { bookUrl: 'https://api.example.com/b/1', tocUrl: '', name: '书', author: '', kind: '', type: 'text', vars: {} };
function definition(pages, batch, extra = {}) {
  return NativeSourceSpec.fromObject(JSON.parse(JSON.stringify({
    sourceFormat: 'native', version: 1, name: '列表分页', url: 'https://api.example.com',
    search: { url: '/s', list: '$.l', fields: { name: '$.n', bookUrl: '$.u' } },
    toc: {
      url: '/toc?p=1', list: '$.chapters[*]', fields: { title: '$.title', url: '= "/c/" + $.id' },
      nextUrl: `= data.first ? map(range(${pages - 1}), i => '/toc?p=' + (i + 2)) : ''`,
      batch, ...extra
    },
    content: {
      text: '$.text', batch,
      nextUrl: `= data.first ? map(range(${pages - 1}), i => '/c?p=' + (i + 2)) : ''`
    }
  })));
}
const pageOf = (request) => Number(/[?&]p=(\d+)/.exec(request.url)[1]);
const tocPage = (p) => ({ first: p === 1, chapters: [{ title: `第${p}页`, id: `p${p}` }] });
const titles = (n) => Array.from({ length: n }, (_, i) => `第${i + 1}页`);

try {
  // ---------- 滑动窗口：一页回来就补一页，不等整批里最慢的那页 ----------
  {
    let inFlight = 0;
    let peak = 0;
    const host = createTestHost(JsonPathEvaluator, async (request) => {
      const p = pageOf(request);
      inFlight++;
      peak = Math.max(peak, inFlight);
      // 每 4 页里有一页慢：分批（4 页一批）时每批都要等它，滑动窗口下慢页只占一个位置。
      await sleep(p % 4 === 2 ? 60 : 5);
      inFlight--;
      return tocPage(p);
    });
    const started = Date.now();
    const chapters = await new NativeSourceRunner(definition(41, 4), host, {}).toc(book);
    const elapsed = Date.now() - started;
    equal(chapters.map((c) => c.title), titles(41), '滑动窗口仍按列出顺序拼接');
    equal(host.requests.length, 41, '每页只请求一次');
    equal(peak, 4, '同时在途不超过 batch');
    // 分批时 40 页 = 10 批 × 60 ms ≈ 600 ms；窗口下 10 个慢页摊在 4 个位置上，约 200 ms。
    // Windows 上定时器粒度约 15 ms，sleep(5) 实际要 15 ms，窗口下也要 400 多毫秒；分批时 10 批各等一页慢页，约 620 ms 以上，
    // 500 ms 仍能把两种调度分开。
    equal(elapsed < 500, true, `慢页不拖住其余页（实际 ${elapsed} ms）`);
  }

  // ---------- 已到未解析的页最多领先 2×batch ----------
  {
    let release = null;
    const gate = new Promise((resolve) => { release = resolve; });
    const host = createTestHost(JsonPathEvaluator, async (request) => {
      const p = pageOf(request);
      // 第 2 页迟迟不回：解析停在它前面，后面的页最多再取 2×batch - 1 页。
      if (p === 2) await gate;
      return tocPage(p);
    });
    const running = new NativeSourceRunner(definition(30, 3), host, {}).toc(book);
    await sleep(60);
    equal(host.requests.length, 1 + 6, '解析卡住时最多领先 2×batch 页');
    release();
    equal((await running).map((c) => c.title), titles(30), '放行后取完全部页');
    equal(host.requests.length, 30, '领先受限不重复请求');
  }

  // ---------- 失败页轮到时补抓一次，成功则目录完整 ----------
  {
    const failed = new Set();
    const host = createTestHost(JsonPathEvaluator, async (request) => {
      const p = pageOf(request);
      if (p === 5 && !failed.has(p)) {
        failed.add(p);
        return null;
      }
      return tocPage(p);
    });
    const started = Date.now();
    const chapters = await new NativeSourceRunner(definition(12, 4), host, {}).toc(book);
    equal(chapters.map((c) => c.title), titles(12), '补抓成功后目录完整、顺序不变');
    equal(host.requests.filter((r) => pageOf(r) === 5).length, 2, '失败页只补抓一次');
    equal(host.requests.length, 13, '其他页不因一页失败而重取');
    equal(Date.now() - started >= 1900, true, '补抓前隔开约 2 秒');
    const trace = host.traces.find((t) => t.field === 'toc.nextUrl' && t.type === 'error');
    equal(!!trace && /第 5 页/.test(trace.error) && /\/toc\?p=5$/.test(trace.rule), true, '调试记录写明页码与地址');
  }

  // ---------- 补抓仍失败：报错带页码，不带地址 ----------
  {
    const host = createTestHost(JsonPathEvaluator, async (request) => (pageOf(request) === 7 ? null : tocPage(pageOf(request))));
    let message = '';
    try {
      await new NativeSourceRunner(definition(10, 4), host, {}).toc(book);
    } catch (e) {
      message = e.message;
    }
    equal(message, '目录第 7 页请求失败（HTTP 500）', '补抓仍失败时报错带页码');
    equal(host.requests.filter((r) => pageOf(r) === 7).length, 2, '仍失败也只补抓一次');
  }

  // ---------- 逐页跟随（nextUrl 只给一个地址）：报错同样带页码 ----------
  {
    const host = createTestHost(JsonPathEvaluator, async (request) => {
      const p = pageOf(request);
      return p === 3 ? null : { first: p === 1, chapters: [{ title: `第${p}页`, id: `p${p}` }], next: `/toc?p=${p + 1}` };
    });
    const source = definition(2, 4, { nextUrl: '= data.next' });
    await rejects(new NativeSourceRunner(source, host, {}).toc(book), /^目录第 3 页请求失败（HTTP 500）$/, '逐页跟随报错带页码');
    const firstFails = createTestHost(JsonPathEvaluator, async () => null);
    await rejects(new NativeSourceRunner(source, firstFails, {}).toc(book), /^目录请求失败（HTTP 500）$/, '第一页失败保持原文');
  }

  // ---------- 正文分页：同样补抓、同样带页码 ----------
  {
    const failed = new Set();
    const host = createTestHost(JsonPathEvaluator, async (request) => {
      const p = request.url.includes('/c/1') ? 1 : pageOf(request);
      if (p === 3 && !failed.has(p)) {
        failed.add(p);
        return null;
      }
      return { first: p === 1, text: `第${p}页` };
    });
    const chapter = { url: 'https://api.example.com/c/1', title: '', index: 0 };
    const result = await new NativeSourceRunner(definition(6, 2), host, {}).content(book, chapter);
    equal(result.text, titles(6).join('\n'), '正文分页补抓成功后完整');
    const broken = createTestHost(JsonPathEvaluator, async (request) => {
      const p = request.url.includes('/c/1') ? 1 : pageOf(request);
      return p === 4 ? null : { first: p === 1, text: `第${p}页` };
    });
    await rejects(new NativeSourceRunner(definition(6, 2), broken, {}).content(book, chapter),
      /^正文第 4 页请求失败（HTTP 500）$/, '正文分页仍失败时报错带页码');
  }

  // ---------- 取消：停下后不再发新请求 ----------
  {
    let cancel = false;
    const host = createTestHost(JsonPathEvaluator, async (request) => {
      await sleep(5);
      if (pageOf(request) === 6) cancel = true;
      return tocPage(pageOf(request));
    });
    const chapters = await new NativeSourceRunner(definition(100, 4), host, {}).setCancelCheck(() => cancel).toc(book);
    equal(chapters, [], '取消后返回空目录');
    const sent = host.requests.length;
    await sleep(60);
    equal(host.requests.length, sent, '取消后不再发新请求');
    equal(sent < 30, true, `取消时只多取窗口内的页（实际 ${sent}）`);
  }

  // ---------- batch 上限 32 ----------
  {
    equal(NativeSourceSpec.validate(definition(3, 32)), [], 'batch 32 通过校验');
    let rejected = '';
    try {
      definition(3, 33);
    } catch (e) {
      rejected = e.message;
    }
    equal(/toc\.batch 必须是 1 到 32 的整数/.test(rejected), true, 'batch 33 不通过');
    let inFlight = 0;
    let peak = 0;
    const host = createTestHost(JsonPathEvaluator, async (request) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await sleep(10);
      inFlight--;
      return tocPage(pageOf(request));
    });
    const chapters = await new NativeSourceRunner(definition(80, 32), host, {}).toc(book);
    equal([chapters.length, peak], [80, 32], 'batch 32 时同时在途 32 页');
  }

  console.log(`Native listed pages check passed: ${assertions} assertions.`);
} finally {
  mods.cleanup();
}
