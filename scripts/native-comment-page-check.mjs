import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { createTestHost, loadNativeSourceModules } from './lib/load-native-source-modules.mjs';
import { createNodeScriptEngine } from './lib/node-script-engine.mjs';

const mods = await loadNativeSourceModules();
const { NativeSourceRunner: Runner, NativeSourceSpec: Spec, NativeCommentPage: Page, JsonPathEvaluator } = mods;
const book = { bookUrl: '/book/1', tocUrl: '/toc/1', name: 'Book', author: '', kind: '', type: 'text', vars: {} };
const chapter = { url: '/chapter/1', title: 'One', index: 0 };
const definition = {
  nativeSource: 1, name: 'Inline', url: 'https://example.com',
  search: { url: '/search', list: '$.list[*]', fields: { name: '$.name', bookUrl: '$.url' } },
  content: { url: '= chapter.url', text: '= data.text', comments: {
    stats: { url: '/stats' }, counts: '= stats.counts', paragraphUrl: '/remote/{{para.index}}', chapterUrl: '/remote/chapter',
    page: { fetch: { reviews: { url: '/comments/{{para.index}}' } },
      html: '<p>{{para.text}}</p>', data: { index: '= para.index', count: '= para.count', list: '= reviews.items' },
      title: '第 {{para.index + 1}} 段', height: 0.7 },
    chapterPage: { html: '<p>本章 {{total}}</p>', data: { total: '= total' } }
  } }
};
let text = '第一段\n第二段';
const host = createTestHost(JsonPathEvaluator, async (req) => {
  if (req.url.includes('/stats')) return { counts: { 0: 2, 1: 3 } };
  if (req.url.includes('/comments/')) return { items: ['hello', '</script><script>evil()</script>'] };
  return { text };
});
const runner = (def = definition, vars = {}) => new Runner(def, host, vars);
try {
  assert.deepEqual(Spec.validate(definition), []);
  assert.deepEqual(Spec.unpack(Spec.pack(Spec.fromObject(Spec.toExportObject(definition)))),definition);
  for (const invalid of [{ html: '' }, { html: '<p/>', data: [] },
    { html: '<p/>', fetch: { para: { url: '/x' } } }, { html: '<p/>', fetch: { x: {} } },
    { html: '<p/>', fetch: Object.fromEntries([1,2,3,4].map(n => ['r' + n, {url:'/x'}])) }]) {
    const def = structuredClone(definition); def.content.comments.page = invalid;
    assert(Spec.validate(def).length > 0, JSON.stringify(invalid));
  }
  // height 已停用：任何取值都不报错，生成的页面也不带高度。
  for (const height of [0.1, 5, 'tall']) {
    const def = structuredClone(definition); def.content.comments.page.height = height;
    assert.deepEqual(Spec.validate(def), [], `ignored page.height ${JSON.stringify(height)}`);
  }
  const only = structuredClone(definition);
  delete only.content.comments.paragraphUrl; delete only.content.comments.chapterUrl;
  assert.deepEqual(Spec.validate(only), [], 'page-only source accepted by the new validator');
  const content = await runner().content(book, chapter);
  assert.equal(content.paragraphComments.length, 2);
  assert.equal(host.requests.length, 2, 'content only fetches body and counts, never page.fetch');

  const action = content.paragraphComments[1].url;
  assert(Page.isAction(action)); assert(!action.includes('第一段')); assert(!action.includes('HTML'));
  const page = await runner().commentPage(book, chapter, action);
  assert.equal(host.requests.length, 3, 'warm click reuses bounded context and only requests chosen paragraph');
  assert.equal(host.requests[2].url, 'https://example.com/comments/1');
  assert.equal(page.html, '<p>第二段</p>'); assert.equal(page.title, '第 2 段'); assert.equal(page.height, undefined);
  assert.deepEqual(JSON.parse(page.dataJson), { index: 1, count: 3, list: ['hello', '</script><script>evil()</script>'] });
  const chapterPage = await runner().commentPage(book, chapter, content.chapterCommentUrl);
  assert.equal(chapterPage.html, '<p>本章 5</p>'); assert.equal(JSON.parse(chapterPage.dataJson).total, 5);
  const beforeClear = host.requests.length;
  Runner.clearCommentContexts(definition.url);
  await runner().commentPage(book,chapter,action);
  assert.equal(host.requests.length-beforeClear,3,'source cache clearing drops inline context too');
  const realNow=Date.now;
  try {
    Date.now=()=>realNow()+300001;
    const beforeStale=host.requests.length;
    await runner().commentPage(book,chapter,action);
    assert.equal(host.requests.length-beforeStale,1,'a context older than five minutes still answers with one request');
    Date.now=()=>realNow()+3600001;
    const beforeExpiry=host.requests.length;
    await runner().commentPage(book,chapter,action);
    assert.equal(host.requests.length-beforeExpiry,3,'expired context is reconstructed');
  } finally {Date.now=realNow; Runner.clearCommentContexts(definition.url);}
  await assert.rejects(runner().commentPage(book, {...chapter, url:'/chapter/2'}, action), /失效/);
  await assert.rejects(runner().commentPage({...book, bookUrl:'/book/2'}, chapter, action), /失效/);
  const progressBook = structuredClone(book);
  progressBook.vars = { bookId: 'keep-1', nested: { a: 1, b: 2 }, lastReadTime: '1000' };
  const progressContent = await runner().content(progressBook, chapter);
  const progressAction = progressContent.paragraphComments[0].url;
  const clickedBook = structuredClone(progressBook);
  Object.assign(clickedBook.vars, { readStarted: '1', lastReadTime: '2000', readProgressChapterIndex: '0',
    readProgressPageCount: '9', readProgressCharOffsetV2: '400', readProgressCharOffsetChapterV2: '0',
    readProgressScrollAnchorV1: '{"version":1,"offset":400}',
    lastReadPageText: 'current page', lastReadPageImage: '', ttsReadChapterIndex: '0',
    ttsReadOffsetStart: '400', ttsReadOffsetEnd: '430', nested: { b: 2, a: 1 } });
  await runner().commentPage(clickedBook, chapter, progressAction);
  Runner.clearCommentContexts(definition.url);
  await runner().commentPage(clickedBook, chapter, progressAction);
  await assert.rejects(runner().commentPage({ ...clickedBook,
    vars: { ...clickedBook.vars, bookId: 'keep-2' } }, chapter, progressAction), /失效/);
  await assert.rejects(runner().commentPage({ ...clickedBook, name: 'Other book' }, chapter, progressAction), /失效/);
  await assert.rejects(runner(definition, {server:'changed'}).commentPage(book, chapter, action), /失效/);
  const changed = structuredClone(definition); changed.content.comments.page.html = '<p>changed</p>';
  await assert.rejects(runner(changed).commentPage(book, chapter, action), /失效/);
  await assert.rejects(runner().setCredential({token:'new',user:''}).commentPage(book, chapter, action), /失效/);
  const cancelled = runner().setCancelCheck(() => true);
  await assert.rejects(cancelled.commentPage(book, chapter, action), /取消/);

  // Evict the original context using real distinct chapters, then reconstruct it on click.
  for (let i=2;i<=5;i++) await runner().content(book, {...chapter,url:'/chapter/'+i});
  const beforeCold = host.requests.length;
  await runner().commentPage(book, chapter, action);
  assert.equal(host.requests.length-beforeCold, 3, 'cold click rebuilds body/stats before fetching paragraph');
  text = '第一段\n已经替换的第二段';
  await runner().content(book, chapter);
  await assert.rejects(runner().commentPage(book, chapter, action), /段落已变化/);
  await assert.rejects(runner().commentPage(book, chapter, content.chapterCommentUrl), /段落已变化/);
  text = '第一段\n第二段';

  for (const badHtml of ['= 42', '= ""', '中'.repeat(90000)]) {
    const def = structuredClone(definition); def.content.comments.page.html = badHtml;
    const c = await runner(def).content(book,chapter);
    const fallback = await runner(def).commentPage(book,chapter,c.paragraphComments[0].url);
    assert.equal(fallback.html,''); assert(fallback.error); assert.equal(fallback.fallbackUrl,'https://example.com/remote/0');
    delete def.content.comments.paragraphUrl;
    const noFallback = await runner(def).content(book,chapter);
    await assert.rejects(runner(def).commentPage(book,chapter,noFallback.paragraphComments[0].url));
  }
  const largeData = structuredClone(definition); largeData.content.comments.page.data = { text: '中'.repeat(22000) };
  const large = await runner(largeData).content(book,chapter);
  assert.match((await runner(largeData).commentPage(book,chapter,large.paragraphComments[0].url)).error,/64 KiB/);
  const failedHost=createTestHost(JsonPathEvaluator,async req=>req.url.includes('/comments/')?null:
    (req.url.includes('/stats')?{counts:{0:2}}:{text:'第一段'}));
  const failedContent=await new Runner(definition,failedHost).content(book,chapter);
  const failedPage=await new Runner(definition,failedHost).commentPage(book,chapter,failedContent.paragraphComments[0].url);
  assert.equal(failedPage.html,''); assert(failedPage.error); assert(failedPage.fallbackUrl);
  let cancelledDuringFetch=false;
  const cancelHost=createTestHost(JsonPathEvaluator,async req=>{
    if(req.url.includes('/comments/')) cancelledDuringFetch=true;
    return {};
  });
  await assert.rejects(new Runner(definition,cancelHost).setCancelCheck(()=>cancelledDuringFetch)
    .commentPage(book,chapter,failedContent.paragraphComments[0].url),/取消/);

  // Injection round-trip through a JS parser: user data never terminates the trusted script.
  const doc = Page.contentDocument(page);
  const injected = doc.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert(!injected.includes('</script>')); assert(doc.indexOf('Content-Security-Policy') < doc.indexOf('<script>'));
  const realm = {window:{}}; vm.runInNewContext(injected,realm);
  assert.equal(JSON.stringify(realm.window.__NATIVE_PAGE_DATA__),page.dataJson);
  for (const directive of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "base-uri 'none'", "form-action 'none'"]) {
    assert(doc.includes(directive));
  }
  assert(Page.document(page).includes('sandbox="allow-scripts"'));
  assert(!Page.document(page).includes('allow-same-origin'));
  for (const value of ['ascii', '中文', '😀', '\ud800', '\udc00', '\u2028']) assert.equal(Page.bytes(value),Buffer.byteLength(value));
  const example = Spec.fromObject(JSON.parse(fs.readFileSync(new URL('../docs/examples/native-inline-comments.json',import.meta.url),'utf8')));
  const exampleHost = createTestHost(JsonPathEvaluator,async()=>{throw Error('offline example must not request network');});
  exampleHost.scriptEngine = code => createNodeScriptEngine(mods.NativeJsPrelude,mods.NativeExpr.scriptBuiltinNames(),code);
  const demoRunner = new Runner(example,exampleHost);
  const demoContent = await demoRunner.content(book,chapter);
  assert.equal(demoContent.paragraphComments.length,2);
  const demoPage = await new Runner(example,exampleHost).commentPage(book,chapter,demoContent.paragraphComments[0].url);
  assert.equal(JSON.parse(demoPage.dataJson).count,2);
  assert(Page.document(demoPage).includes('测试本地交互'));
  assert.equal(exampleHost.requests.length,0);

  // 正文脚本写变量后，点击时的新运行器读保存值：默认值补齐、数字存成文本、键顺序不同都不能让入口失效，
  // 保存值真的变了仍要失效。
  const varCases = [
    { vars: [{ key: 'mode', default: 'on' }], initial: {}, write: "vars.set('chapterState','42');", opens: true },
    { vars: [{ key: 'mode', default: 'on' }], initial: { mode: 'on' }, write: "vars.set('chapterState','42');", opens: true },
    { vars: [{ key: 'limit', default: '1000' }], initial: { limit: '1000' }, write: "vars.set('limit',2000);", opens: true },
    { vars: [{ key: 'limit', default: '1000' }], initial: { limit: '1000' }, write: "vars.set('limit','2000');", opens: true },
    { vars: [], initial: { a: '1', b: '2' }, write: '', edit: saved => Object.fromEntries(Object.entries(saved).reverse()), opens: true },
    { vars: [], initial: { a: { x: 1, y: [1, 2] } }, write: '', edit: () => ({ a: { y: [1, 2], x: 1 } }), opens: true },
    { vars: [], initial: { a: [1, 2] }, write: '', edit: () => ({ a: [2, 1] }), opens: false },
    { vars: [{ key: 'limit', default: '1000' }], initial: {}, write: "vars.set('limit',2000);", edit: () => ({ limit: '3000' }), opens: false },
  ];
  for (const probe of varCases) {
    const def = { nativeSource: 1, name: 'Vars', url: 'https://vars.example.com', vars: probe.vars,
      js: `function body(ctx){${probe.write}return {text:'甲',counts:{0:1}};}`,
      content: { script: 'body', comments: { counts: '= data.counts', page: { html: '<p>ok</p>' } } } };
    let saved = structuredClone(probe.initial);
    const varHost = createTestHost(JsonPathEvaluator, async () => { throw Error('offline'); });
    varHost.scriptEngine = code => createNodeScriptEngine(mods.NativeJsPrelude, mods.NativeExpr.scriptBuiltinNames(), code);
    varHost.saveVars = async values => { saved = structuredClone(values); };
    const varContent = await new Runner(def, varHost, probe.initial).content(book, chapter);
    if (probe.edit) saved = probe.edit(saved);
    const opening = new Runner(def, varHost, saved).commentPage(book, chapter, varContent.paragraphComments[0].url);
    if (probe.opens) await opening; else await assert.rejects(opening, /失效/);
  }
  // hot as a request spec: only the busiest paragraphs are fetched, all at once; failures just drop the card.
  const hotDef = structuredClone(definition);
  hotDef.content.comments.hot = { top: 2, request: { url: '/hot/{{para.index}}?n={{para.count}}' },
    text: "= replace(default(first(res.list).content, ''), '\\[fn=\\d+\\]', '')", likes: '= first(res.list).likeCount' };
  assert.deepEqual(Spec.validate(hotDef), []);
  for (const bad of [{ request: { url: '/x' } }, { text: '= 1' }, { request: {}, text: '= 1' },
    { request: { url: '/x' }, text: '= 1', top: 13 }, []]) {
    const def = structuredClone(definition); def.content.comments.hot = bad;
    assert(Spec.validate(def).length > 0, JSON.stringify(bad));
  }
  const hotHost = createTestHost(JsonPathEvaluator, async (req) => {
    if (req.url.includes('/stats')) return { counts: { 0: 2, 1: 9, 2: 5 } };
    if (req.url.includes('/hot/1')) return { list: [{ content: '写得好[fn=12]', likeCount: 321 }] };
    if (req.url.includes('/hot/2')) throw new Error('offline');
    return { text: '第一段\n第二段\n第三段' };
  });
  const hotContent = await new Runner(hotDef, hotHost, {}).content(book, chapter);
  const hotUrls = hotHost.requests.map(req => req.url).filter(url => url.includes('/hot/')).sort();
  assert.deepEqual(hotUrls, ['https://example.com/hot/1?n=9', 'https://example.com/hot/2?n=5'],
    'only the top paragraphs by count are requested');
  assert.deepEqual(hotContent.paragraphComments.map(item => [item.line, item.preview ?? '', item.likes ?? '']),
    [[0, '', ''], [1, '写得好', '321'], [2, '', '']]);
  // chapterHot: one request for the 本章说 card, alongside the paragraph requests.
  const chapterDef = structuredClone(hotDef);
  delete chapterDef.content.comments.chapterPage;
  chapterDef.content.comments.chapterHot = { request: { url: '/hot/-1' }, text: '= first(res.list).content',
    likes: '= first(res.list).likeCount' };
  assert.deepEqual(Spec.validate(chapterDef), []);
  for (const bad of [{ request: { url: '/x' } }, { text: '= 1' }, 5]) {
    const def = structuredClone(definition); def.content.comments.chapterHot = bad;
    assert(Spec.validate(def).length > 0, JSON.stringify(bad));
  }
  const chapterHost = createTestHost(JsonPathEvaluator, async (req) => {
    if (req.url.includes('/stats')) return { counts: { 0: 2 } };
    if (req.url.includes('/hot/-1')) return { list: [{ content: '本章热评', likeCount: 13662 }] };
    if (req.url.includes('/hot/')) return { list: [] };
    return { text: '第一段' };
  });
  const chapterContent = await new Runner(chapterDef, chapterHost, {}).content(book, chapter);
  assert.equal(chapterContent.chapterCommentUrl, 'https://example.com/remote/chapter');
  assert.equal(chapterContent.chapterCommentPreview, '本章热评');
  assert.equal(chapterContent.chapterCommentLikes, '13662');
  const exprChapter = structuredClone(chapterDef);
  exprChapter.content.comments.chapterHot = '= "表达式本章热评"';
  assert.equal((await new Runner(exprChapter, chapterHost, {}).content(book, chapter)).chapterCommentPreview,
    '表达式本章热评');
  const hotsOf = content => (content.chapterCommentHots ?? []).map(hot => [hot.user, hot.text, hot.likes]);
  assert.deepEqual(hotsOf(chapterContent), [['', '本章热评', '13662']], 'the old single-text form is one hot comment');
  // A list of hot comments with nicknames, and the chapter's comment count for the title row.
  const listChapter = structuredClone(chapterDef);
  listChapter.content.comments.chapterHot = { request: { url: '/hot/-1' },
    text: '= map(res.list, x => ({ text: x.content, user: x.nick, likes: x.likeCount }))', count: '= res.total' };
  assert.deepEqual(Spec.validate(listChapter), []);
  const listHost = createTestHost(JsonPathEvaluator, async (req) => {
    if (req.url.includes('/stats')) return { counts: { 0: 2 } };
    if (req.url.includes('/hot/-1')) return { total: 79, list: [{ content: '第一条', nick: '甲', likeCount: 29 },
      { content: '', nick: '空的', likeCount: 1 }, { content: '第二条', nick: '乙', likeCount: '1.2万' },
      { content: '第三条', nick: '丙' }, { content: '第四条', nick: '丁' }] };
    if (req.url.includes('/hot/')) return { list: [] };
    return { text: '第一段' };
  });
  const listed = await new Runner(listChapter, listHost, {}).content(book, chapter);
  assert.deepEqual(hotsOf(listed), [['甲', '第一条', '29'], ['乙', '第二条', '1.2万'], ['丙', '第三条', '']],
    'empty comments are skipped and at most three are kept');
  assert.equal(listed.chapterCommentCount, '79条评论');
  assert.equal(listed.chapterCommentPreview, '第一条', 'the first hot comment still fills the old fields');
  assert.equal(listed.chapterCommentLikes, '29');
  const singleChapter = structuredClone(chapterDef);
  singleChapter.content.comments.chapterHot.user = "= 'UP主'";
  singleChapter.content.comments.chapterHot.count = "= '全部 3 条'";
  const single = await new Runner(singleChapter, chapterHost, {}).content(book, chapter);
  assert.deepEqual(hotsOf(single), [['UP主', '本章热评', '13662']]);
  assert.equal(single.chapterCommentCount, '全部 3 条', 'a count that is not a number is shown as written');
  const shapeChapter = structuredClone(chapterDef);
  shapeChapter.content.comments.chapterHot = "= { count: '1.2万', items: [{ text: '甲说', user: '甲' }, '乙说'] }";
  const shaped = await new Runner(shapeChapter, chapterHost, {}).content(book, chapter);
  assert.deepEqual(hotsOf(shaped), [['甲', '甲说', ''], ['', '乙说', '']]);
  assert.equal(shaped.chapterCommentCount, '1.2万条评论');
  // 表情代号的图片地址：条目里的 emojis 与整体的 emojis 合并；没出现在文字里、不是 http(s) 的丢掉。
  const emojiChapter = structuredClone(chapterDef);
  emojiChapter.content.comments.chapterHot = "= { items: [{ text: '好[吃瓜][吃瓜]', emojis: { '[吃瓜]': 'https://e.example.com/gua.png', '[无]': 'https://e.example.com/no.png' } }," +
    " { text: '妙[赞]', emojis: [{ token: '[赞]', url: 'https://e.example.com/zan.png' }] }], emojis: { '[赞]': 'https://e.example.com/other.png', '[哭]': 'javascript:1' } }";
  const emojied = await new Runner(emojiChapter, chapterHost, {}).content(book, chapter);
  assert.deepEqual(emojied.chapterCommentEmojis, { '[吃瓜]': 'https://e.example.com/gua.png', '[赞]': 'https://e.example.com/zan.png' });
  const Marker = mods.ReaderActionMarker;
  const emojiMarker = Marker.create('本章说', 'https://example.com/c', '本章说', '', '', '', emojied.chapterCommentHots,
    emojied.chapterCommentEmojis);
  assert.deepEqual(Marker.parse(emojiMarker).emojis, emojied.chapterCommentEmojis, 'emojis survive the marker');
  assert.equal(Marker.create('本章说', 'https://example.com/c', '本章说'), Marker.create('本章说', 'https://example.com/c', '本章说', '', '', '', [], {}),
    'no emojis keeps the old marker');
  assert.deepEqual(Marker.parse(Marker.create('段评 3', 'https://example.com/p', '段评', '前[笑]后', '', '', [],
    { '[笑]': 'https://e.example.com/x.png', 'a b': 'https://e.example.com/y.png' })).emojis, { '[笑]': 'https://e.example.com/x.png' });
  const emojiHotDef = structuredClone(hotDef);
  emojiHotDef.content.comments.hot.text = "= { text: first(res.list).content, emojis: { '[赞]': 'https://e.example.com/zan.png' } }";
  delete emojiHotDef.content.comments.hot.likes;
  const emojiHotHost = createTestHost(JsonPathEvaluator, async (req) => {
    if (req.url.includes('/stats')) return { counts: { 0: 2, 1: 9 } };
    if (req.url.includes('/hot/1')) return { list: [{ content: '写得好[赞]' }] };
    if (req.url.includes('/hot/')) return { list: [] };
    return { text: '第一段\n第二段' };
  });
  const emojiHot = await new Runner(emojiHotDef, emojiHotHost, {}).content(book, chapter);
  assert.deepEqual(emojiHot.paragraphComments.map(item => [item.line, item.preview ?? '', item.emojis ?? null]),
    [[0, '', null], [1, '写得好[赞]', { '[赞]': 'https://e.example.com/zan.png' }]]);
  const failChapter = structuredClone(chapterDef);
  failChapter.content.comments.chapterHot.request.url = '/broken';
  const failHost = createTestHost(JsonPathEvaluator, async (req) => {
    if (req.url.includes('/stats')) return { counts: { 0: 2 } };
    if (req.url.includes('/broken')) return null;
    return req.url.includes('/hot/') ? { list: [] } : { text: '第一段' };
  });
  const failed = await new Runner(failChapter, failHost, {}).content(book, chapter);
  assert.equal(failed.chapterCommentUrl, 'https://example.com/remote/chapter', 'a failed chapter hot keeps the entry');
  assert.equal(failed.chapterCommentPreview, undefined);

  const offDef = structuredClone(hotDef);
  offDef.content.comments.hot.when = "= vars.hot != '关'";
  offDef.vars = [{ key: 'hot', label: '热评', options: ['开', '关'], default: '开' }];
  const offHost = createTestHost(JsonPathEvaluator, async (req) => {
    if (req.url.includes('/stats')) return { counts: { 0: 2, 1: 9 } };
    return { text: '第一段\n第二段' };
  });
  await new Runner(offDef, offHost, { hot: '关' }).content(book, chapter);
  assert.equal(offHost.requests.filter(req => req.url.includes('/hot/')).length, 0, 'when false sends no hot request');
  const exprDef = structuredClone(definition);
  exprDef.content.comments.hot = '= {"1": {"text": "表达式热评", "likes": 7}}';
  const exprContent = await new Runner(exprDef, hotHost, {}).content(book, chapter);
  assert.deepEqual(exprContent.paragraphComments.map(item => item.preview ?? ''), ['', '表达式热评', '']);
  // 冷启动后点评论（应用重开、上下文过期）：重建只取正文和评论数，不取热评和本章说；取数失败时带出真实原因。
  Runner.clearCommentContexts(definition.url);
  const coldDef = structuredClone(hotDef);
  coldDef.content.comments.chapterHot = { request: { url: '/chot' }, text: '= res.text' };
  let failStats = false;
  const coldHost = createTestHost(JsonPathEvaluator, async (req) => {
    if (req.url.includes('/stats')) {
      // 评论数取不到只会让气泡消失；这里让上下文超出 2 MiB 上限，那才是重建本身失败。
      return { counts: { 0: 2, 1: 9, 2: 5 }, filler: failStats ? 'x'.repeat(3 * 1024 * 1024) : '' };
    }
    if (req.url.includes('/hot/')) return { list: [{ content: '热评', likeCount: 1 }] };
    if (req.url.includes('/chot')) return { text: '本章说' };
    if (req.url.includes('/comments/')) return { items: [] };
    return { text: '第一段\n第二段\n第三段' };
  });
  const coldContent = await new Runner(coldDef, coldHost, {}).content(book, chapter);
  const coldAction = coldContent.paragraphComments[1].url;
  assert(coldHost.requests.some(req => req.url.includes('/hot/')) && coldHost.requests.some(req => req.url.includes('/chot')),
    'normal load still fetches hot comments');
  Runner.clearCommentContexts(definition.url);
  const coldStart = coldHost.requests.length;
  const coldPage = await new Runner(coldDef, coldHost, {}).commentPage(book, chapter, coldAction);
  assert.equal(coldPage.html, '<p>第二段</p>');
  assert.deepEqual(coldHost.requests.slice(coldStart).map(req => req.url.replace('https://example.com', '')),
    ['/chapter/1', '/stats', '/comments/1'], 'context rebuild skips hot comments and the chapter card');
  // 预读别的章节会把共享表里最旧的上下文挤掉：重建出来的上下文直接用，不靠再去表里取。
  Runner.clearCommentContexts(definition.url);
  const sharedContexts = Runner.inlineContexts;
  const realGet = sharedContexts.get;
  sharedContexts.get = () => undefined;
  try {
    const evicted = await new Runner(coldDef, coldHost, {}).commentPage(book, chapter, coldAction);
    assert.equal(evicted.html, '<p>第二段</p>', 'rebuilt context does not depend on the shared table');
  } finally {
    sharedContexts.get = realGet;
  }
  // 放了一阵的上下文：令牌过期（请求失败，或接口用正常响应报错写在 data.error 里）时重建一次再取。
  {
    const def = structuredClone(definition);
    def.content.comments.page.fetch.reviews.url = '/comments/{{para.index}}?t={{stats.token}}';
    def.content.comments.page.data = { error: "= default(reviews.msg, '')", list: '= default(reviews.items, [])' };
    let token = 'a', soft = false, dead = false;
    const staleHost = createTestHost(JsonPathEvaluator, async (req) => {
      if (dead) return null;
      if (req.url.includes('/stats')) return { counts: { 0: 2, 1: 3 }, token };
      if (req.url.includes('/comments/')) {
        if (req.url.endsWith(`t=${token}`)) return { items: ['ok'] };
        return soft ? { msg: '令牌失效' } : null;
      }
      return { text: '第一段\n第二段' };
    });
    const paths = from => staleHost.requests.slice(from).map(req => req.url.replace('https://example.com', ''));
    const make = () => new Runner(def, staleHost, {});
    const entry = (await make().content(book, chapter)).paragraphComments[1].url;
    const now = Date.now;
    let shift = 0;
    Date.now = () => now() + shift;
    try {
      for (soft of [false, true]) {
        token += 'b';
        shift += 300001;
        const from = staleHost.requests.length;
        const page = await make().commentPage(book, chapter, entry);
        assert.deepEqual(JSON.parse(page.dataJson), { error: '', list: ['ok'] }, 'a stale token is renewed by one rebuild');
        assert.deepEqual(paths(from).map(path => path.split('?')[0]), ['/comments/1', '/chapter/1', '/stats', '/comments/1']);
      }
      // 刚建好的上下文报错就是真的错，不重跑正文。
      token += 'b';
      const fresh = staleHost.requests.length;
      assert.equal(JSON.parse((await make().commentPage(book, chapter, entry)).dataJson).error, '令牌失效');
      assert.equal(staleHost.requests.length - fresh, 1);
      // 重建也不成：第一次拿到的结果（带备用网页）照旧交出去。
      shift += 300001; dead = true;
      const offline = await make().commentPage(book, chapter, entry);
      assert.equal(offline.fallbackUrl, 'https://example.com/remote/1'); assert(offline.error);
    } finally { Date.now = now; Runner.clearCommentContexts(def.url); }
  }
  // 提前准备：建好后点开只发取评论这一个请求；已经有上下文时什么都不发；准备途中点开共用同一次重建。
  {
    const from = coldHost.requests.length;
    assert.equal(await new Runner(coldDef, coldHost, {}).prepareCommentPage(book, chapter, coldAction), true);
    assert.equal(await new Runner(coldDef, coldHost, {}).prepareCommentPage(book, chapter, coldAction), true);
    assert.equal(coldHost.requests.length - from, 2, 'preparing twice fetches the body and the counts once');
    await new Runner(coldDef, coldHost, {}).commentPage(book, chapter, coldAction);
    assert.equal(coldHost.requests.length - from, 3);
    Runner.clearCommentContexts(definition.url);
    const shared = coldHost.requests.length;
    const [ready, page] = await Promise.all([new Runner(coldDef, coldHost, {}).prepareCommentPage(book, chapter, coldAction),
      new Runner(coldDef, coldHost, {}).commentPage(book, chapter, coldAction)]);
    assert.equal(ready, true); assert.equal(page.html, '<p>第二段</p>');
    assert.equal(coldHost.requests.length - shared, 3, 'a tap during preparation joins the running rebuild');
    // 准备被取消（翻到别的章）时，点开的自己重建。
    Runner.clearCommentContexts(definition.url);
    const [dropped, own] = await Promise.all([
      new Runner(coldDef, coldHost, {}).setCancelCheck(() => true).prepareCommentPage(book, chapter, coldAction).catch(() => false),
      new Runner(coldDef, coldHost, {}).commentPage(book, chapter, coldAction)]);
    assert.equal(dropped, false); assert.equal(own.html, '<p>第二段</p>');
    await assert.rejects(new Runner(coldDef, coldHost, {}).prepareCommentPage(book, { ...chapter, url: '/chapter/9' }, coldAction), /失效/);
  }
  // 热评是附加请求，给点开的评论让出限流名额；正文、评论数和点开后的取数不让。
  assert(coldHost.requests.every(req => (req.yields === true) === /\/c?hot/.test(req.url)), 'only hot comments yield');
  Runner.clearCommentContexts(definition.url);
  failStats = true;
  await assert.rejects(new Runner(coldDef, coldHost, {}).commentPage(book, chapter, coldAction),
    /评论加载失败：内联评论上下文超过 2 MiB/, 'rebuild failure carries the real reason');
  failStats = false;
  Runner.clearCommentContexts(definition.url);
  console.log('native-comment-page-check: lazy fetch, schema, warm/cold contexts, stale actions, fallback, cancellation, UTF-8 limits, safe injection and saved-var identity passed');
} finally { mods.cleanup(); }
