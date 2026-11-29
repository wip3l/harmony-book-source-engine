// 原生书源的密钥变量（vars[].secret）：值存在 loginInfo 里，不进书源变量；规则照常读 vars.名称；
// 定义校验拦下会随导出带出密钥的写法；调试记录按值去掉密钥。
// 运行：node --experimental-strip-types scripts/native-secret-vars-check.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { loadNativeSourceModules } from './lib/load-native-source-modules.mjs';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const code = read('../sourceengine/src/main/ets/core/nativesource/NativeSourceService.ts');
const method = (signature, from = 0) => {
  const start = code.indexOf(`\n  ${signature}`, from);
  assert.ok(start >= 0, `production method ${signature}`);
  return code.slice(start + 1, code.indexOf('\n  }', start + 1) + 4);
};
const serviceStart = code.indexOf('export class NativeSourceService');
const methods = ['static secretVarKeys(', 'private static loginInfoRecord(', 'private static storedSecrets(',
  'static loginInfoWithSecrets(', 'static runtimeVars(', 'static storedVars(', 'private static effectiveVariable(',
  'private static effectiveLoginInfo(', 'static variableWithValues(', 'static loginInfoWithValues(',
  'static loginInfoWith('].map((signature) => method(signature, serviceStart));
const saveVars = method('async saveVars(');
assert.ok(code.indexOf('async saveVars(') < serviceStart, 'saveVars 在 NativeHost 里');

const debugCode = read('../sourceengine/src/main/ets/core/book/BookSourceDebugModels.ts');
const redactorStart = debugCode.indexOf('export class BookSourceDebugRedactor');
const redactorSource = debugCode.slice(redactorStart, debugCode.indexOf('\n}\n', redactorStart) + 3)
  .replace('export class', 'class');

const saved = [];
const context = vm.createContext({
  NativeSourceSpec: { unpack: (jsLib) => jsLib ? JSON.parse(jsLib) : null },
  NativeExpr: { toText: (value) => typeof value === 'string' ? value : JSON.stringify(value) },
  encodeURIComponent
});
const Redactor = vm.runInContext(stripTypeScriptTypes(`${redactorSource}\nBookSourceDebugRedactor;`), context);
context.BookSourceDebugRedactor = Redactor;
const Service = vm.runInContext(stripTypeScriptTypes(`class NativeSourceService {
  static SECRET_VARS_KEY = 'nativeSecretVars';
  static runtimeState = new Map();
  ${methods.join('\n')}
}
NativeSourceService.saveRuntime = async (source, variable, loginInfo) => {
  if (variable !== null) source.variable = variable;
  if (loginInfo !== null) source.loginInfo = loginInfo;
  globalThis.__saved.push({ variable, loginInfo });
};
NativeSourceService;`), Object.assign(context, { __saved: saved }));
context.NativeSourceService = Service;
const Host = vm.runInContext(stripTypeScriptTypes(`class NativeHost {
  constructor(source) { this.source = source; }
  ${saveVars}
}
NativeHost;`), context);

const definition = {
  nativeSource: 1,
  vars: [{ key: 'mode', options: ['a', 'b'] }, { key: 'apiKey', label: 'API Key', secret: true }]
};
const source = {
  bookSourceUrl: 'https://example.com',
  jsLib: JSON.stringify(definition),
  // 作者后来才把 apiKey 标成 secret：旧值还在书源变量里。
  variable: JSON.stringify({ mode: 'b', apiKey: 'old-plain-key', extra: 'x' }),
  loginInfo: JSON.stringify({ nativeToken: 'tok', nativeUser: 'u' })
};

assert.deepEqual(Array.from(Service.secretVarKeys(source)), ['apiKey']);
assert.equal(Service.runtimeVars(source).apiKey, 'old-plain-key', '还没转存时沿用书源变量里的旧值');

// 设置页保存：密钥进 loginInfo，书源变量里去掉旧明文，登录凭据不动。
const items = [{ key: 'mode', label: 'mode', options: ['a', 'b'], value: 'a' },
  { key: 'apiKey', label: 'API Key', options: [], value: 'sk-123456', secret: true }];
source.variable = Service.variableWithValues(source, items);
source.loginInfo = Service.loginInfoWithValues(source, items);
assert.deepEqual(JSON.parse(source.variable), { mode: 'a', extra: 'x' }, '书源变量不含密钥');
assert.deepEqual(JSON.parse(source.loginInfo),
  { nativeToken: 'tok', nativeUser: 'u', nativeSecretVars: { apiKey: 'sk-123456' } }, '密钥和凭据存在一起');
assert.equal(Service.runtimeVars(source).apiKey, 'sk-123456', '规则读到密钥');
assert.equal(Service.runtimeVars(source).mode, 'a');

// 退出登录只清凭据，密钥保留。
source.loginInfo = Service.loginInfoWith(source, '', '');
assert.deepEqual(JSON.parse(source.loginInfo), { nativeSecretVars: { apiKey: 'sk-123456' } }, '退出登录保留密钥');

// 脚本 vars.set 写密钥变量：拆开保存。
await new Host(source).saveVars({ mode: 'b', apiKey: 'sk-from-script', note: 1 });
assert.deepEqual(JSON.parse(source.variable), { mode: 'b', note: 1 }, '脚本写入的密钥不进书源变量');
assert.equal(JSON.parse(source.loginInfo).nativeSecretVars.apiKey, 'sk-from-script', '脚本写入的密钥存进 loginInfo');

// 清空密钥：从 loginInfo 里删掉整组。
source.loginInfo = Service.loginInfoWithValues(source, [{ key: 'apiKey', label: '', options: [], value: '', secret: true }]);
assert.deepEqual(JSON.parse(source.loginInfo), {}, '清空后不留空对象');

// 没有密钥变量的书源：脚本保存行为不变。
const plainSource = { bookSourceUrl: 'p', jsLib: JSON.stringify({ nativeSource: 1, vars: [{ key: 'k' }] }), variable: '', loginInfo: '' };
saved.length = 0;
await new Host(plainSource).saveVars({ k: 'v' });
assert.equal(JSON.stringify(saved), JSON.stringify([{ variable: '{"k":"v"}', loginInfo: null }]), '无密钥变量时只写书源变量');
assert.equal(Service.loginInfoWithValues(plainSource, []), '', '无密钥变量时 loginInfo 原样返回');

// 调试记录：参数名看不出是密钥时也按值去掉。
source.loginInfo = JSON.stringify({ nativeSecretVars: { apiKey: 'zz9 key/+' } });
Service.runtimeVars(source);
assert.equal(Redactor.url('https://api.example.com/x?k=zz9%20key%2F%2B&q=1'), 'https://api.example.com/x?k=[REDACTED]&q=1',
  '地址里编码过的密钥');
assert.equal(JSON.stringify(Redactor.headers({ 'X-Ak': 'Bearer zz9 key/+' })), JSON.stringify({ 'X-Ak': 'Bearer [REDACTED]' }), '请求头里的密钥');
assert.equal(Redactor.text('{"echo":"zz9 key/+"}'), '{"echo":"[REDACTED]"}', '响应预览里的密钥');

// 定义校验：会随导出带出密钥、或没有意义的组合要拦下。
const { NativeSourceSpec } = await loadNativeSourceModules();
const validate = (vars) => {
  try {
    NativeSourceSpec.fromObject({ sourceFormat: 'native', name: 'n', url: 'https://example.com',
      search: { url: '/s', list: '$.list[*]', fields: { name: '$.name', bookUrl: '$.url' } }, vars });
    return '';
  } catch (e) {
    return e.message;
  }
};
assert.equal(validate([{ key: 'apiKey', secret: true }]), '', '只写 secret 合法');
assert.match(validate([{ key: 'apiKey', secret: true, default: 'sk' }]), /不能写 default/);
assert.match(validate([{ key: 'apiKey', secret: true, options: ['a'] }]), /不能带 options/);
assert.match(validate([{ key: 'apiKey', secret: 'yes' }]), /secret 必须是 true 或 false/);

console.log('native-secret-vars-check: ok');
