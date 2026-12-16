/**
 * HTML 字符引用解码：HTML 4 全部命名实体（&ldquo; &hellip; &mdash; &middot; 等）+ 十进制/十六进制数字引用。
 *
 * 一次扫描完成，所以 `&amp;ldquo;` 只解成字面的 `&ldquo;`，不会被二次解成引号。
 * `&nbsp;` 解成普通空格（沿用此前各处的处理，正文缩进、空白折叠都按普通空格写）。
 * 数字引用 128–159 按浏览器的做法当 Windows-1252 解（`&#147;` → “）。
 * 不认识的实体原样保留；名字大小写敏感，查不到再按小写查（兼容 `&NBSP;` 这类写法）。
 */
export interface HtmlEntityDecodeOptions {
  /** 保留 `&lt;` `&gt;`（含数字写法）不解，供去完标签后还要再按尖括号处理的文本使用。 */
  keepAngleBrackets?: boolean;
}

// 160–255 连续一段，按码位顺序排列。
const LATIN1_NAMES: string =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute ' +
  'micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig ' +
  'Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash ' +
  'Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ' +
  'ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc ' +
  'uuml yacute thorn yuml';

const OTHER_ENTITIES: string =
  'quot:34 amp:38 apos:39 lt:60 gt:62 OElig:338 oelig:339 Scaron:352 scaron:353 Yuml:376 fnof:402 circ:710 ' +
  'tilde:732 Alpha:913 Beta:914 Gamma:915 Delta:916 Epsilon:917 Zeta:918 Eta:919 Theta:920 Iota:921 Kappa:922 ' +
  'Lambda:923 Mu:924 Nu:925 Xi:926 Omicron:927 Pi:928 Rho:929 Sigma:931 Tau:932 Upsilon:933 Phi:934 Chi:935 ' +
  'Psi:936 Omega:937 alpha:945 beta:946 gamma:947 delta:948 epsilon:949 zeta:950 eta:951 theta:952 iota:953 ' +
  'kappa:954 lambda:955 mu:956 nu:957 xi:958 omicron:959 pi:960 rho:961 sigmaf:962 sigma:963 tau:964 upsilon:965 ' +
  'phi:966 chi:967 psi:968 omega:969 thetasym:977 upsih:978 piv:982 ensp:8194 emsp:8195 thinsp:8201 zwnj:8204 ' +
  'zwj:8205 lrm:8206 rlm:8207 ndash:8211 mdash:8212 lsquo:8216 rsquo:8217 sbquo:8218 ldquo:8220 rdquo:8221 ' +
  'bdquo:8222 dagger:8224 Dagger:8225 bull:8226 hellip:8230 permil:8240 prime:8242 Prime:8243 lsaquo:8249 ' +
  'rsaquo:8250 oline:8254 frasl:8260 euro:8364 image:8465 weierp:8472 real:8476 trade:8482 alefsym:8501 ' +
  'larr:8592 uarr:8593 rarr:8594 darr:8595 harr:8596 crarr:8629 lArr:8656 uArr:8657 rArr:8658 dArr:8659 ' +
  'hArr:8660 forall:8704 part:8706 exist:8707 empty:8709 nabla:8711 isin:8712 notin:8713 ni:8715 prod:8719 ' +
  'sum:8721 minus:8722 lowast:8727 radic:8730 prop:8733 infin:8734 ang:8736 and:8743 or:8744 cap:8745 cup:8746 ' +
  'int:8747 there4:8756 sim:8764 cong:8773 asymp:8776 ne:8800 equiv:8801 le:8804 ge:8805 sub:8834 sup:8835 ' +
  'nsub:8836 sube:8838 supe:8839 oplus:8853 otimes:8855 perp:8869 sdot:8901 lceil:8968 rceil:8969 lfloor:8970 ' +
  'rfloor:8971 lang:9001 rang:9002 loz:9674 spades:9824 clubs:9827 hearts:9829 diams:9830';

// 数字引用 128–159 的 Windows-1252 对应码位（0 表示该位没有字符，按原码位输出）。
const CP1252_C1: number[] = [
  0x20AC, 0, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017D, 0,
  0, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0, 0x017E, 0x0178
];

const ENTITY_PATTERN: RegExp = /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g;

let entityTable: Map<string, string> | null = null;
let lowerEntityTable: Map<string, string> | null = null;

function table(): Map<string, string> {
  if (entityTable) return entityTable;
  const map = new Map<string, string>();
  const latin = LATIN1_NAMES.split(' ');
  for (let i = 0; i < latin.length; i++) map.set(latin[i], String.fromCharCode(160 + i));
  for (const pair of OTHER_ENTITIES.split(' ')) {
    const colon = pair.indexOf(':');
    map.set(pair.substring(0, colon), String.fromCodePoint(parseInt(pair.substring(colon + 1), 10)));
  }
  map.set('nbsp', ' ');
  entityTable = map;
  return map;
}

function lowerTable(): Map<string, string> {
  if (lowerEntityTable) return lowerEntityTable;
  const map = new Map<string, string>();
  table().forEach((value: string, key: string) => {
    const lower = key.toLowerCase();
    // 大小写成对的（Agrave/agrave）小写名本身就在表里，只给没有小写版本的补一条。
    if (!map.has(lower) && (lower === key || !table().has(lower))) map.set(lower, value);
  });
  lowerEntityTable = map;
  return map;
}

function decodeNumeric(body: string, keepAngle: boolean): string | null {
  const hex = body[1] === 'x' || body[1] === 'X';
  let code = hex ? parseInt(body.substring(2), 16) : parseInt(body.substring(1), 10);
  if (isNaN(code)) return null;
  if (keepAngle && (code === 60 || code === 62)) return null;
  if (code >= 0x80 && code <= 0x9F && CP1252_C1[code - 0x80] !== 0) code = CP1252_C1[code - 0x80];
  if (code === 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) return '\uFFFD';
  return String.fromCodePoint(code);
}

export class HtmlEntities {
  static decode(text: string, options?: HtmlEntityDecodeOptions): string {
    const value = text || '';
    if (value.indexOf('&') < 0) return value;
    const keepAngle = options?.keepAngleBrackets === true;
    return value.replace(ENTITY_PATTERN, (all: string, body: string): string => {
      if (body[0] === '#') {
        const decoded = decodeNumeric(body, keepAngle);
        return decoded === null ? all : decoded;
      }
      if (keepAngle && /^(?:lt|gt)$/i.test(body)) return all;
      const named = table().get(body);
      if (named !== undefined) return named;
      const lower = lowerTable().get(body.toLowerCase());
      return lower !== undefined ? lower : all;
    });
  }
}
