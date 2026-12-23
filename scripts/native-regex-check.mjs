// 原生正则替换（sourceengine/src/main/cpp/js_regex.cpp，PCRE2）与 BudgetedRegexReplace（JS 引擎）逐字比对；
// 找命中（Regex::FindRanges）与带 g 的 JS 正则从 lastIndex 起反复 exec 的结果比对。
//
// 用本机 C/C++ 编译器把 PCRE2、js_regex.cpp 和 scripts/native/js_regex_driver.cpp 编成命令行程序，
// 手写用例 + 按种子生成的随机正则/文本/替换串一起跑，要求：
// - JS 构造时报语法错误的规则，原生一律不接手（否则原生会执行一条 ArkTS 跳过的规则）；
// - 原生接手的，结果与 BudgetedRegexReplace.replace 完全相同；
// - 手写的常见写法必须接手。
// 没有编译器时跳过。用法：node --experimental-strip-types scripts/native-regex-check.mjs [--rounds N] [--seed S]
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { BudgetedRegexReplace } from '../sourceengine/src/main/ets/core/rule/BudgetedRegexReplace.ts';
import { JavaRegexCompat } from '../sourceengine/src/main/ets/core/rule/JavaRegexCompat.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cppRoot = path.join(root, 'sourceengine/src/main/cpp');
const pcreRoot = path.join(cppRoot, 'third_party/pcre2/src');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? Number(args[index + 1]) : fallback;
};
const rounds = option('--rounds', 4000);
let seed = option('--seed', 20261221) >>> 0;
const verbose = args.includes('--verbose');
// --sanitize：用 AddressSanitizer + UBSan 编译（需要 libasan/libubsan；不在系统目录时用 SANITIZER_LIB_DIR 指定，运行再配 LD_LIBRARY_PATH）。
const sanitize = args.includes('--sanitize');
const sanitizeFlags = sanitize ? ['-g', '-O1', '-fno-omit-frame-pointer', '-fsanitize=address,undefined',
  '-fno-sanitize-recover=undefined', ...(process.env.SANITIZER_LIB_DIR ? ['-L', process.env.SANITIZER_LIB_DIR] : [])] :
  ['-O2'];

function findCompiler(names) {
  for (const name of names) {
    const probe = spawnSync(name, ['--version'], { stdio: 'ignore' });
    if (probe.status === 0) return name;
  }
  return '';
}

const cc = findCompiler(['cc', 'gcc', 'clang']);
const cxx = findCompiler(['c++', 'g++', 'clang++']);
if (!cc || !cxx) {
  console.log('native-regex: skipped (no C/C++ compiler)');
  process.exit(0);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'native-regex-'));
const driver = path.join(work, 'driver');
const objects = [];
for (const file of fs.readdirSync(pcreRoot).filter((name) => name.endsWith('.c'))) {
  const object = path.join(work, file.replace(/\.c$/, '.o'));
  execFileSync(cc, ['-c', ...sanitizeFlags, '-DHAVE_CONFIG_H', '-DPCRE2_CODE_UNIT_WIDTH=16', '-I', pcreRoot,
    path.join(pcreRoot, file), '-o', object]);
  objects.push(object);
}
execFileSync(cxx, ['-std=c++17', ...sanitizeFlags, '-DPCRE2_CODE_UNIT_WIDTH=16', '-I', cppRoot, '-I', pcreRoot,
  path.join(cppRoot, 'js_regex.cpp'), path.join(root, 'scripts/native/js_regex_driver.cpp'), ...objects,
  '-o', driver]);

// ---------- 作业编解码 ----------

function putU32(chunks, value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  chunks.push(buffer);
}

function putU16(chunks, text) {
  putU32(chunks, text.length);
  const buffer = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i++) buffer.writeUInt16LE(text.charCodeAt(i), i * 2);
  chunks.push(buffer);
}

function runNative(jobs) {
  const chunks = [];
  putU32(chunks, jobs.length);
  for (const job of jobs) {
    putU16(chunks, job.source);
    putU32(chunks, job.flags.length);
    chunks.push(Buffer.from(job.flags, 'latin1'));
    putU16(chunks, job.replacement);
    putU16(chunks, job.text);
    chunks.push(Buffer.from([job.acrossLines ? 1 : 0]));
    putU32(chunks, job.budgetMs ?? 10000);
    chunks.push(Buffer.from([job.find ? 1 : 0]));
    putU32(chunks, job.from ?? 0);
    putU32(chunks, job.acceptEnd ?? 0);
  }
  const input = path.join(work, 'jobs.bin');
  const output = path.join(work, 'results.bin');
  fs.writeFileSync(input, Buffer.concat(chunks));
  execFileSync(driver, [input, output], { maxBuffer: 1 << 30 });
  const bytes = fs.readFileSync(output);
  let pos = 0;
  const u32 = () => {
    const value = bytes.readUInt32LE(pos);
    pos += 4;
    return value;
  };
  const u16 = () => {
    const length = u32();
    let text = '';
    for (let i = 0; i < length; i++) text += String.fromCharCode(bytes.readUInt16LE(pos + i * 2));
    pos += length * 2;
    return text;
  };
  const ascii = () => {
    const length = u32();
    const text = bytes.toString('latin1', pos, pos + length);
    pos += length;
    return text;
  };
  return jobs.map((job) => {
    const status = bytes[pos++];
    const result = { status };
    if (status === 0 && job.find) {
      result.next = u32();
      const count = u32();
      result.ranges = [];
      for (let i = 0; i < count; i++) result.ranges.push(u32() | 0);
    } else if (status === 0) {
      result.text = u16();
    } else {
      result.reason = ascii();
    }
    result.translated = u16();
    return result;
  });
}

// ---------- 期望值：应用里实际用的 BudgetedRegexReplace ----------
// 在单独的线程里算，每条限时：随机规则偶尔让 JS 自己指数级回溯（一次 exec 打断不了），超时就换个线程、这条不比。

const JS_TIMEOUT_MS = 5000;
const WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
import(workerData.module).then(({ BudgetedRegexReplace }) => {
  const flag = new Int32Array(workerData.flag);
  // 找命中：与阅读页 ReaderRegexRuleHits.regexRanges 相同的 exec 循环。
  const find = (regex, text, from, acceptEnd) => {
    const ranges = [];
    let next = from;
    regex.lastIndex = from;
    let match = regex.exec(text);
    while (match) {
      const start = match.index;
      if (start >= acceptEnd) break;
      const end = start + match[0].length;
      if (end > start) {
        ranges.push(start, end);
        next = end;
      } else {
        next = start + 1;
        if (start >= text.length) break;
        regex.lastIndex = Math.max(regex.lastIndex + 1, start + 1);
      }
      match = regex.exec(text);
    }
    return { ranges, next };
  };
  workerData.port.on('message', (job) => {
    let result;
    try {
      const regex = new RegExp(job.source, job.flags);
      if (job.find) {
        result = find(new RegExp(job.source, job.flags.indexOf('g') >= 0 ? job.flags : job.flags + 'g'), job.text,
          job.from, job.acceptEnd);
      } else {
        const matcher = new BudgetedRegexReplace(job.source, job.flags, job.text.indexOf('\\r') >= 0);
        result = { text: matcher.replace(job.text, job.replacement, Date.now() + 600000) };
      }
      void regex;
    } catch (_) {
      result = { syntaxError: true };
    }
    workerData.port.postMessage(result);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  });
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
`;

class JsBaseline {
  constructor() {
    this.start();
  }

  start() {
    this.flag = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        module: pathToFileURL(path.join(root, 'sourceengine/src/main/ets/core/rule/BudgetedRegexReplace.ts')).href,
        flag: this.flag.buffer,
        port: port2,
      },
      transferList: [port2],
    });
    if (Atomics.wait(this.flag, 0, 0, 60000) === 'timed-out') throw new Error('JS baseline worker did not start');
    Atomics.store(this.flag, 0, 0);
  }

  /** 与 BudgetedRegexReplace 的结果；JS 构造时报错返回 { syntaxError }，超时返回 null。 */
  run(job) {
    this.port.postMessage({ source: job.source, flags: job.flags, replacement: job.replacement, text: job.text,
      find: !!job.find, from: job.from ?? 0, acceptEnd: job.acceptEnd ?? 0 });
    if (Atomics.wait(this.flag, 0, 0, JS_TIMEOUT_MS) === 'timed-out') {
      this.worker.terminate();
      this.port.close();
      this.start();
      return null;
    }
    Atomics.store(this.flag, 0, 0);
    return receiveMessageOnPort(this.port).message;
  }

  close() {
    this.worker.terminate();
    this.port.close();
  }
}

function makeJob(source, flags, replacement, text) {
  const base = flags.replace(/[gy]/g, '');
  const acrossLines = BudgetedRegexReplace.canMatchAcrossLines(source, base, text.indexOf('\r') >= 0);
  return { source, flags, replacement, text, acrossLines };
}

/** 找命中的作业：from 起找，只认起点在 acceptEnd 之前的命中（默认整段）。 */
function makeFind(source, flags, text, from = 0, acceptEnd = text.length + 1) {
  return { source, flags, replacement: '', text, acrossLines: false, find: true, from, acceptEnd };
}

// ---------- 手写用例（必须接手） ----------

const chapter = [
  '　　第一章 风起',
  '　　他看着远处的山，心里想：“明天还会下雨吗？”',
  '　　最新网址：www.Example.com 请收藏本站',
  '',
  '　　ABC abc Abc 123 ４５６ é É σ Σ ς ſ K',
  '\u{1F600}表情\uD800孤代理\uDC00',
  '求推荐票！求月票！！',
  'a\r\nb\rc\u2028d\u2029e',
  '　'.repeat(3) + '长段落'.repeat(120),
].join('\n');
const short = '你好 world，Hello World！abc123 ABC';

const required = [
  ['\\s+', 'g', ' '],
  ['[\\s\\S]*?。', 'g', '[$&]'],
  ['^\\s*', 'gm', ''],
  ['\\s*$', 'gm', ''],
  ['^.', 'g', '<$&>'],
  ['.$', 'gm', '<$&>'],
  ['最新网址[:：]\\s*\\S+', 'g', ''],
  ['www\\.\\w+\\.com', 'gi', '[网址]'],
  ['求(推荐|月)票[！!]*', 'g', ''],
  ['(\\d+)', 'g', '#$1#'],
  ['(?<num>\\d+)', 'g', '<$<num>>'],
  ['(a)(b)?', 'gi', '[$1|$2|$&|$$|$0|$01|$10|$3]'],
  ['(?<=第)\\S+(?=章)', 'g', '十'],
  ['(?<!\\d)\\d{2}(?!\\d)', 'g', '##'],
  ['([a-z])\\1', 'gi', '$1'],
  ['(?<w>[a-z])\\k<w>', 'g', '$<w>$<w>'],
  ['\\bworld\\b', 'gi', 'WORLD'],
  ['\\Bor\\B', 'g', '0'],
  ['[^\\u4e00-\\u9fa5\\s]', 'g', ''],
  ['[\\u3000\\s]+', 'g', ' '],
  ['é|σ', 'gi', '*'],
  ['[a-c]+', 'gi', '_'],
  ['x*', 'g', '-'],
  ['', 'g', '|'],
  ['(?:)', 'g', '.'],
  ['.', 'gs', '.'],
  ['[^]', 'g', '.'],
  ['[]', 'g', '!'],
  ['a{2}|b{1,}|c{0,3}?', 'g', '+'],
  ['{', 'g', '['],
  ['a{,2}', 'g', 'X'],
  ['\\x41\\u4e2d\\t\\n\\cJ\\0', 'g', '?'],
  ['\\q\\p\\a\\-\\/', 'g', '?'],
  ['\\c1', 'g', '?'],
  ['[\\c1\\b\\-]', 'g', '?'],
  ['[\\d-z]', 'g', '?'],
  ['[-a]|[a-]', 'g', '?'],
  ['\\uD83D\\uDE00', 'g', '😃'],
  ['[\\uD800-\\uDFFF]', 'g', '?'],
  ['\\r\\n|\\r|\\n', 'g', '⏎'],
  ['^$', 'gm', '(空行)'],
  ['$', 'g', '!'],
  ['\\n{2,}', 'g', '\n'],
  ['(<br\\s*/?>\\s*)+', 'gi', '\n'],
  ['&nbsp;|&#160;', 'g', ' '],
];

const jobs = [];
const meta = [];
for (const [source, flags, replacement] of required) {
  for (const text of [chapter, short, '']) {
    jobs.push(makeJob(source, flags, replacement, text));
    meta.push({ required: true });
    jobs.push(makeFind(source, flags, text));
    meta.push({ required: true });
  }
  // 阅读页按段落窗口找：从中间起找、只认前一截里的起点。
  jobs.push(makeFind(source, flags, chapter, 20, 90));
  meta.push({ required: true });
}

// ---------- 阅读页强调规则的常见写法（找命中） ----------
// 跨段落匹配时分段换行换成私用区字 U+E000，. 与 [^】] 都能越过它。

const P = String.fromCharCode(0xE000);
const fontText = ['　　【叮！恭喜宿主获得新手大礼包】', '　　“你好，”他说，“明天见。”', '　　「这是', '跨段的话」',
  '　　张三看着李四，李四没说话。【系统提示：', '任务完成】', '　　“没有闭合的开引号' + '很长的一段'.repeat(60)].join('\n');
const fontRules = [
  '【.*?】', '【[^】]*】', '“[^”]*”', '「[^」]*」', '“.*?”', '张三|李四', '(?:张三|李四)(?=[看没])',
  '^　*【.+】$', '[【「“][^】」”]*[】」”]', '\\S+？', '第[0-9一二三四五六七八九十百千]+章',
];
for (const source of fontRules) {
  for (const text of [fontText, fontText.split('\n').join(P)]) {
    jobs.push(makeFind(source, 'g', text));
    meta.push({ required: true });
    jobs.push(makeFind(source, 'g', text, 30, 60));
    meta.push({ required: true });
  }
}

// ---------- Android 阅读写法（Java 方言）经 JavaRegexCompat 转换后 ----------

const javaRules = [
  // [规则, 替换, 必须接手]
  ['(?m)(?<=(!|？))\\1+|(^\\w+: )?"([^\\w\\r\\n“”]*)”', '$3', false],
  ['^.*正文卷|网\\W文\\W小\\W说|(?mi)^插图[^\\r\\n]*$', '', true],
  ['<(center|font).+?</\\1>|<img\\b[^>]+>|</br>|&\\b(nbsp|quot|ampl|lt|gt);|#[a-zA-Z]+;', '', true],
  ['(?is)<div[^>]*>.*?</div>', '', true],
  ['(?i)(?:正文|作品相关)卷', '', true],
  ['^(?i)<br\\s*/?>$', '', true],
  ['\\s*+\\z', '', true],
  ['(?>第[0-9]+章)[^\\r\\n]*', '[$0]', true],
  ['\\Q【】\\E\\d+', '', true],
  ['\\p{Lu}{2,}', '', false],
  ['(?m)^\\h*$', '', true],
  ['(?x) \\d+  # 章节序号', '#', true],
  ['(?i)(?s).+?\\z', '', true],
  ['第[零一二三四五六七八九十百千万0-9]+章', '', true],
  ['(?m)^\\s*第.{1,9}章.*$', '', true],
  ['本章未完.*?继续阅读', '', true],
  ['\\(本章完\\)|（本章完）', '', true],
  ['(?s)<script.*?</script>', '', true],
  ['(?<=[。！？”])\\s+(?=\\S)', '\n', true],
  ['\\w+\\.(com|net|org)', '', true],
  ['\\bhttps?://\\S+', '', true],
  ['([，。！？])\\1+', '$1', true],
  ['&(nbsp|emsp|ensp);', ' ', true],
  ['[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F]', '', true],
  ['(\\B\\W*)?([最更][快新]|本[站书](?![看籍])|(第?[1一])?小说|手(打|机(阅读|用户))|(高速)?首发).*(\\r\\n)?.*(访问|下载|广告|[网網地]址?|[最更][快新])\\W*', '', true],
  ['(^\\W*)?(\\(未完待续|求(.{1,2}票|收藏|订阅).*|本文地址|.?顶\\W?点\\W?小\\W?说|请牢记.*|.*免费更新|最\\s{0,3}新.{0,3}全.*)\\W*', '', true],
];
const javaTexts = [chapter, short, '第十二章 风起\n<div>广告</div>本章未完，点击下一页继续阅读\nwww.abc.com &nbsp; (本章完)',
  '　　他说：“好。”\n——最新章节请访问本站，手机用户请到m.abc.com阅读。\n（未完待续）求月票！！\n　　请牢记本站网址\n正文继续'];
for (const [rule, replacement, mustTake] of javaRules) {
  const conversion = JavaRegexCompat.convert(rule, 'g');
  for (const text of javaTexts) {
    jobs.push(makeJob(conversion.source, conversion.flags, JavaRegexCompat.convertReplacement(replacement), text));
    meta.push({ required: mustTake });
    jobs.push(makeFind(conversion.source, conversion.flags, text));
    meta.push({ required: mustTake });
  }
}

// ---------- 已知 JS 与 PCRE2 语义不同的写法：必须不接手，或接手后结果相同 ----------

const tricky = [
  // 可选的一轮匹配到空串：JS 让这一轮失败去试别的分支，PCRE2 直接结束循环。
  ['(?:|a)*', 'g', '[$&]', 'aab'],
  ['(?:|a)+', 'g', '[$&]', 'aab'],
  ['(?:a|)*?b', 'g', '[$&]', 'aab'],
  ['(?:|a){0,3}', 'g', '[$&]', 'aaaa'],
  // 量词里面的捕获组：JS 每轮清空，PCRE2 保留上一轮的值。
  ['(?:(a)|b)+', 'g', '[$1]', 'ab ba'],
  ['(?:(a)|b)+\\1', 'g', '[$&]', 'aba abaa'],
  // PCRE2 把 [Bb] 当作忽略大小写的 B：断言给出的首字符与必须出现的 b 只差大小写，单个 b 的命中不能跳过。
  ['(?=[Bb])(?:Bb|b)', 'g', '[$&]', 'Bb b x b'],
  ['(?=b)(?:[Bb]b|[Bb])', 'g', '[$&]', 'bb b x b'],
  ['((?<n>B[\\bZ])b)|b', 'g', '[$&]', 'xb\\r\\nb Bzb'],
  ['(?:Ww|w)', 'g', '[$&]', 'Ww w x w'],
  ['(?=[Kk])(?:Kk|k)', 'gi', '[$&]', 'k k \\u212a'],
  // 可重复的组里引用它自己：JS 每轮开始时把它清空。
  ['(\\1a){2}', 'g', '[$&]', 'aa aaa'],
  ['(\\1\\D){1,3}', 'g', '[$&]', 'xx yz'],
  ['(?=(\\1{1,3}.){1,3}?$)', 'gm', '-', 'a123,K '],
  ['(a\\1)?b', 'g', '[$&]', 'ab b'],
  // 反向引用本身带量词：所引用的组没参与匹配时每一轮都是空串。
  ['(?:(a)|b)\\1*c', 'g', '[$&]', 'bc aac abc'],
  ['(a)?\\1+', 'g', '[$&]', 'aa b ab'],
  ['(a|)\\1{0,3}x', 'g', '[$&]', 'aaax x ax'],
  ['(?:(?<x>a)|b)+', 'g', '[$<x>]', 'ab'],
  ['((a)|b)+', 'g', '[$1$2]', 'ab'],
  // 匹配开头的 .* 只在查找起点与换行之后尝试（kLeadingDotGuard）：同一行里多处匹配、跨 \r\n、量词套组时不能漏。
  ['x|.*b', 'g', '[$&]', 'aaxab cxb\\r\\nab\\nxxb\\u2028b'],
  ['(?:x|.*?b)c', 'g', '[$&]', 'xc abc abbc\\r\\nbc xc'],
  ['(.*a)?b', 'g', '[$1|$&]', 'cab bab\\nab b'],
  ['(?:.*a)+b', 'g', '[$&]', 'xaab yab\\nab'],
  ['(?:.*?a){2}b', 'g', '[$&]', 'xaxab yab aab'],
  ['(.*a)\\1', 'g', '[$&]', 'xaxa ba aa'],
  ['.*(a)|(b)\\2', 'g', '[$&]', 'ccab bb\\na'],
  ['k|.+', 'g', '[$&]', 'akb\\n\\nk\\r\\nzz'],
  ['k|.*', 'gs', '[$&]', 'akb\\nk\\r\\nzz'],
  ['k|.{2,}', 'g', '[$&]', 'akbbk\\nab\\nk'],
  ['(?=x).*|y', 'g', '[$&]', 'ayxb\\nxy'],
  ['(?<=a).*b|c', 'g', '[$&]', 'cacb\\nab'],
  ['(?:(?:.*a)|z)q', 'g', '[$&]', 'zqxaq\\naq'],
  ['.*?瓶[；~]|\\(本章完\\)', 'g', '', '他拿了一瓶；又一瓶~(本章完)\\n两瓶；'],
  // 只可选一次、内容能匹配空串的组：空走法在最后（贪婪）或整个懒惰时接手，否则不接手；结果都要与 JS 相同。
  ['(\\B\\W*)?(ab|c)\\W*', 'g', '[$1|$&]', 'xab, c!! ,ab\\n——c'],
  ['(^\\W*)?(ab|c).*', 'gm', '[$1|$&]', '  ab x\\n,,c\\nzab'],
  ['(\\W*)?x', 'g', '<$1>', ',,x x ;x'],
  ['(\\W*)??x', 'g', '<$1>', ',,x x ;x'],
  ['(a*?)?b', 'g', '<$1|$&>', 'aab b ab'],
  ['(a*|b)?c', 'g', '<$1|$&>', 'bc ac c aac'],
  ['(|a)?b', 'g', '<$1|$&>', 'ab b'],
  ['((?=(a)))?a', 'g', '<$1|$2|$&>', 'aa'],
  ['(?:\\b|a*)?x', 'g', '<$&>', 'ax x aax'],
  ['(?:a*\\b)?x', 'g', '<$&>', 'ax x aax a x'],
  ['(?:(?:a*)(?:b*))?c', 'g', '<$&>', 'abc bc ac c'],
  ['(?:a*|(?=b))?b', 'g', '<$&>', 'ab b aab'],
  // 上面几条 $& 两边本来就一样；下面这些分组的值会不同，接手条件放宽过头时能看出来。
  ['(|a)?a*', 'g', '<$1>', 'a aa b'],
  ['(a*|b)?b?', 'g', '<$1>', 'b ab a'],
  ['(a*?)?a*', 'g', '<$1>', 'aa a'],
  ['(\\b|a+)?(a*)x', 'g', '<$1|$2>', 'aax ax x'],
  ['(\\W*)*x', 'g', '<$1>', ',,x ,x x'],
  ['(?:(\\W*)\\b)+x', 'g', '<$1>', ',,x ,x'],
  // 多分支组前的首字符检查：首字符要算全（可空的前缀、反向引用、取反的类、.、\\d 这类整组）。
  ['(x)(?:\\1|a)', 'g', '<$&>', 'xx xa xb'],
  ['(x)(?:\\1y|a)', 'g', '<$&>', 'xxy xa xy'],
  ['(?:b?a?c|d)e', 'g', '<$&>', 'ace bce bace de'],
  ['(?:.|a)b', 'g', '<$&>', 'xb ab'],
  ['(?:[^a]|a)z', 'g', '<$&>', 'bz az'],
  ['(?:(?=b)|a)b', 'g', '<$&>', 'b ab'],
  ['(?:a?b|c)d', 'g', '<$&>', 'bd abd cd'],
  ['(?:\\d+|x)y', 'g', '<$&>', '12y xy ay'],
  ['(?:\\W|y)z', 'g', '<$&>', ',z yz az'],
  ['(?:\\0|z)q', 'g', '<$&>', '\\u0000q zq'],
  ['(?:\\cA|q)r', 'g', '<$&>', '\\u0001r qr'],
  ['(?:^a|b)c', 'gm', '<$&>', 'ac\\nbc ac'],
  ['ab|cd|e?f', 'g', '<$&>', 'ab cd ef f'],
  ['(?:[]|a)b', 'g', '<$&>', 'ab b'],
  ['((?:\\b|-)x|y)', 'g', '<$1>', 'x -x y'],
  ['(?:x{0}a|b)c', 'g', '<$&>', 'ac bc'],
  ['(?:(?:a|)b|c)d', 'g', '<$&>', 'bd abd cd'],
  ['(?:最新|更新|首发)[^\\n]*(?:网址|地址|本站)', 'g', '', '他说最新章节请到本站，更新快\\n首发地址'],
  // 断言里的 .* 不在匹配开头，不能只在行首尝试。
  ['(?=.*b)a', 'g', '[$&]', 'xab yab\\nab'],
  ['(?!.*c)a', 'g', '[$&]', 'xac yab\\nab'],
  ['(?<=.*b)a', 'g', '[$&]', 'xba yab'],
  // 忽略大小写：Å 符号、ẞ、ϴ、带下加 iota 的希腊字母。
  ['å', 'gi', '#', 'å Å \u212b'],
  ['ß', 'gi', '#', 'ß \u1e9e SS'],
  ['ω', 'gi', '#', 'ω Ω \u2126'],
  ['[α-ω]', 'gi', '#', 'ᾳ ᾼ ϴ θ'],
  ['k', 'gi', '#', 'k K \u212a'],
  ['s', 'gi', '#', 's S ſ'],
  ['[a-z]+', 'gi', '#', 'Kelvin \u212a ſ ı İ'],
];
for (const [source, flags, replacement, text] of tricky) {
  jobs.push(makeJob(source, flags, replacement, JSON.parse(`"${text}"`)));
  meta.push({ required: false });
  jobs.push(makeFind(source, flags, JSON.parse(`"${text}"`)));
  meta.push({ required: false });
}

// 灾难性回溯：原生要在时间预算处停下报超时（调用方保留原文，与 ArkTS 超时一致），不能卡住。
// JS 自己也会指数级回溯，这几条不跑 JS 对照。
for (const [source, text] of [['(a+)+b', 'a'.repeat(40) + 'cb'], ['(a|aa)+c', 'a'.repeat(50) + 'xc'],
  ['(?:a|aa)+$', 'a'.repeat(60) + 'b'],
  ['(\\w+\\s?)+$', 'word '.repeat(30) + '!']]) {
  jobs.push({ ...makeJob(source, 'g', '', text), budgetMs: 300 });
  meta.push({ required: false, mustTimeout: true });
}

// 每个起点都慢、但都不超过回溯上限的：一次调用会把整段的起点试完，也要在时间预算处停下。
for (const [source, text] of [['[^\\n]+[^\\n]+(?:Z|Q)', '中'.repeat(2000)]]) {
  jobs.push({ ...makeJob(source, 'g', '', text), budgetMs: 300 });
  meta.push({ required: false, mustTimeout: true });
  jobs.push({ ...makeFind(source, 'g', text), budgetMs: 300 });
  meta.push({ required: false, mustTimeout: true });
}

// 单个起点回溯超过初始上限、但在时间预算内能做完的：原生要按剩余时间放宽上限做完，结果与 JS 相同。
// 三个 .* 在一行上的回溯是立方级（这里约 8000 万步），没有固定的必需字符可以提前排除。
for (const [source, text] of [['a.*.*.*(?:q!|q\\?x)', 'a' + 'b'.repeat(800) + 'q?'],
  ['x(?:.*)(?:.*)(?:.*)(?:yz|y\\.)', 'x' + 'w'.repeat(800) + 'y']]) {
  jobs.push(makeJob(source, 'g', '#', text + '\n' + text.slice(0, 3)));
  meta.push({ required: true });
}

// ---------- 忽略大小写逐字对照 ----------
// 每个有大小写的字符各做一次 /c/gi：正文不含 kCaselessUnsafe 里的字符时必须接手且结果相同，含有时必须不接手。

const unsafeSource = fs.readFileSync(path.join(cppRoot, 'js_regex.cpp'), 'utf8')
  .match(/kCaselessUnsafe\[\] = \{([^}]*)\}/);
const unsafe = new Set((unsafeSource ? unsafeSource[1] : '').match(/0x[0-9A-Fa-f]+/g).map((value) => Number(value)));
const casedSet = new Set();
for (let c = 0; c < 0x10000; c++) {
  if (c >= 0xD800 && c <= 0xDFFF) continue;
  const s = String.fromCharCode(c);
  for (const t of [s.toUpperCase(), s.toLowerCase()]) {
    if (t === s) continue;
    casedSet.add(c);
    if (t.length === 1) casedSet.add(t.charCodeAt(0));
  }
}
const cased = [...casedSet].sort((a, b) => a - b);
const safeText = cased.filter((c) => !unsafe.has(c)).map((c) => String.fromCharCode(c)).join('');
const caselessStart = jobs.length;
for (const c of cased) {
  const source = `\\u${c.toString(16).padStart(4, '0')}`;
  jobs.push(makeJob(source, 'gi', '#', safeText));
  meta.push({ required: true });
}
for (const c of unsafe) {
  jobs.push(makeJob('a', 'gi', '#', `a${String.fromCharCode(c)}`));
  meta.push({ required: false, mustDecline: true });
}
jobs.push(makeFind('a', 'gi', `a${String.fromCharCode(0x212B)}`));
meta.push({ required: false, mustDecline: true });

// ---------- 随机用例 ----------

function random() {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return seed / 0x100000000;
}
const pick = (items) => items[Math.floor(random() * items.length)];
const chance = (p) => random() < p;

const LITERALS = ['a', 'b', 'c', 'A', 'B', '中', '文', 'é', 'É', ' ', '\u3000', '1', '2', '_', '-', '.', ',',
  '\u00a0', 'σ', 'Σ', 'k', 'K', 's', 'ſ', '\u212a'];
const ESCAPES = ['\\d', '\\D', '\\s', '\\S', '\\w', '\\W', '\\n', '\\t', '\\r', '\\x41', '\\u4e2d', '\\.', '\\-',
  '\\(', '\\[', '\\{', '\\}', '\\/', '\\\\', '\\cA', '\\0', '\\q', '\\p', '\\x4', '\\u12', '\\c', '\\k', '\\8',
  '\\v', '\\f', '\\uD83D', '\\uDE00'];
const CLASS_ITEMS = ['a', 'b', 'z', 'A', 'Z', '0', '9', '-', '^', ']', '\\]', '\\d', '\\s', '\\w', '\\D', '\\S',
  '\\W', '\\b', '\\-', 'a-c', 'A-Z', '0-9', '\\u4e00-\\u9fa5', '中', 'é', '\\x20', '\\n', '\\c1', '[', '.', '|',
  '\\uD800-\\uDFFF'];

function genClass() {
  let body = chance(0.3) ? '^' : '';
  const count = Math.floor(random() * 4);
  for (let i = 0; i < count; i++) body += pick(CLASS_ITEMS);
  return `[${body}]`;
}

function genQuantifier() {
  if (!chance(0.35)) return '';
  const base = pick(['*', '+', '?', '{2}', '{1,}', '{0,2}', '{1,3}', '{3,1}', '{,2}', '{2', '{70000}']);
  return base + (chance(0.3) ? '?' : '');
}

let groupCounter = 0;
function genAtom(depth) {
  const r = random();
  if (depth > 3 || r < 0.35) return pick(LITERALS);
  if (r < 0.5) return pick(ESCAPES);
  if (r < 0.6) return genClass();
  if (r < 0.66) return '.';
  if (r < 0.72) return pick(['^', '$', '\\b', '\\B']);
  if (r < 0.78) return groupCounter > 0 && chance(0.7) ? `\\${1 + Math.floor(random() * groupCounter)}` :
    pick(['\\k<n>', '\\k<x>']);
  const kind = pick(['(', '(?:', '(?=', '(?!', '(?<=', '(?<!', '(?<n>', '(?<n2>', '(?i:']);
  if (kind === '(' || kind.startsWith('(?<n')) groupCounter++;
  return `${kind}${genDisjunction(depth + 1)})`;
}

function genAlternative(depth) {
  let text = '';
  const count = 1 + Math.floor(random() * 3);
  for (let i = 0; i < count; i++) text += genAtom(depth) + genQuantifier();
  return text;
}

function genDisjunction(depth) {
  let text = genAlternative(depth);
  while (chance(0.2)) text += '|' + genAlternative(depth);
  return text;
}

const TEXT_PIECES = ['a', 'b', 'c', 'A', 'B', 'ab', 'abc', '中文', 'é', 'É', ' ', '\n', '\r\n', '\u3000', '123',
  '_', '-', '.', ',', '\u00a0', 'σΣς', 'k', 'K', 's', 'ſ', '\u212a', '\u2028', '\uD83D\uDE00', '\uD800', 'x'];

function genText() {
  const target = chance(0.15) ? 260 + Math.floor(random() * 300) : Math.floor(random() * 40);
  let text = '';
  while (text.length < target) text += pick(TEXT_PIECES);
  return text;
}

const REPLACEMENT_PIECES = ['', 'X', '$1', '$2', '$&', '$`', "$'", '$$', '$<n>', '$<x>', '$0', '$10', '$01', '$<',
  '$', '-', '中'];

function genReplacement() {
  let text = '';
  const count = Math.floor(random() * 3);
  for (let i = 0; i < count; i++) text += pick(REPLACEMENT_PIECES);
  return text;
}

for (let round = 0; round < rounds; round++) {
  groupCounter = 0;
  const source = genDisjunction(0);
  let flags = 'g';
  if (chance(0.3)) flags += 'i';
  if (chance(0.25)) flags += 'm';
  if (chance(0.15)) flags += 's';
  if (chance(0.03)) flags += 'u';
  if (chance(0.02)) flags += pick(['i', 'm', 's', 'd', 'x']);
  const text = genText();
  jobs.push(makeJob(source, flags, genReplacement(), text));
  meta.push({ required: false });
  // 找命中：起点与截止位置由轮次推出，不动随机数序列（同一种子生成的规则与文本不变）。
  const from = round % 3 === 0 ? (round * 7) % (text.length + 1) : 0;
  const acceptEnd = round % 2 === 0 ? text.length + 1 : from + Math.floor((text.length - from) / 2) + 1;
  jobs.push(makeFind(source, flags, text, from, acceptEnd));
  meta.push({ required: false });
}

// ---------- 比对 ----------

const results = runNative(jobs);
const baseline = new JsBaseline();
let jsTooSlow = 0;
let failures = 0;
let unsupported = 0;
let supported = 0;
let syntaxErrors = 0;
const reasons = new Map();
const show = (value) => JSON.stringify(value).slice(0, 300);
void caselessStart;
for (let index = 0; index < jobs.length; index++) {
  const job = jobs[index];
  const actual = results[index];
  if (meta[index].mustTimeout) {
    if (actual.status !== 1) {
      failures++;
      console.error(`FAIL pathological rule did not stop at the match limit: /${job.source}/ (status ${actual.status})`);
    }
    continue;
  }
  const want = baseline.run(job);
  if (want === null) {
    jsTooSlow++;
    if (meta[index].required) {
      failures++;
      console.error(`FAIL JS baseline timed out on a required case: /${job.source}/${job.flags}`);
    }
    continue;
  }
  const label = `/${job.source}/${job.flags} → ${show(job.replacement)} on ${show(job.text)}`;
  if (want.syntaxError) {
    syntaxErrors++;
    if (actual.status !== 2) {
      failures++;
      console.error(`FAIL native accepted a rule JS rejects: ${label}`);
    }
    continue;
  }
  if (meta[index].mustDecline) {
    if (actual.status !== 2) {
      failures++;
      console.error(`FAIL caseless-unsafe text was not declined: ${label}`);
    }
    continue;
  }
  if (actual.status === 2) {
    unsupported++;
    reasons.set(actual.reason, (reasons.get(actual.reason) || 0) + 1);
    if (meta[index].required) {
      failures++;
      console.error(`FAIL required rule not supported (${actual.reason}): ${label}`);
    }
    continue;
  }
  if (actual.status === 1) {
    failures++;
    console.error(`FAIL native timed out (${actual.reason}): ${label}`);
    continue;
  }
  supported++;
  if (job.find) {
    if (actual.next !== want.next || actual.ranges.join(',') !== want.ranges.join(',')) {
      failures++;
      console.error(`FAIL find from ${job.from} before ${job.acceptEnd}: ${label}\n` +
        `  pcre2:    ${show(actual.translated)}\n  expected: next ${want.next} ${show(want.ranges)}\n` +
        `  actual:   next ${actual.next} ${show(actual.ranges)}`);
    }
    continue;
  }
  if (actual.text !== want.text) {
    failures++;
    console.error(`FAIL ${label}\n  pcre2:    ${show(actual.translated)}\n  expected: ${show(want.text)}\n` +
      `  actual:   ${show(actual.text)}`);
  }
}

baseline.close();
fs.rmSync(work, { recursive: true, force: true });
if (verbose) {
  for (const [reason, count] of [...reasons.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${count} ${reason}`);
}
console.log(`native-regex: ${jobs.length} cases, ${supported} compared, ${unsupported} not taken, ` +
  `${syntaxErrors} JS syntax errors, ${jsTooSlow} too slow in JS, ${failures} failures`);
if (failures > 0) process.exit(1);
