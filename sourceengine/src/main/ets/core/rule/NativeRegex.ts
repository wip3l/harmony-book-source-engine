// @ts-ignore 原生模块的默认导出由 N-API 加载器提供
import nativeSourceRegex from 'libsourceregex.so';

interface SourceRegexNativeApi {
  supports(source: string, flags: string, replacement: string): string;
  replace(source: string, flags: string, replacement: string, parts: string[], acrossLines: boolean,
    budgetMs: number): string[] | null | undefined;
  find(source: string, flags: string, subject: string, from: number, acceptEnd: number,
    budgetMs: number): Int32Array | null | undefined;
}

/**
 * 正则替换的原生通道（libsourceregex.so：按 JS 语义改写后交给 PCRE2 执行），结果与 BudgetedRegexReplace 逐字相同
 * （scripts/native-regex-check.mjs 与 JS 引擎对照）。ArkTS 的正则执行器既慢又不能打断，长章节配复杂规则会卡住
 * 共享堆 GC；原生一侧在 NAPI 回调里执行，线程处于原生状态，GC 不用等它，单条规则由时间预算兜住。
 *
 * PCRE2 与 JS 语义不同、又没法改写的写法（见 js_regex.h）不接手，调用方照原样用 BudgetedRegexReplace。
 *
 * 开关由宿主设置。TaskPool 里看不到这里的静态字段，宿主在主线程读 mode() 后作为参数传进任务。
 */
export class NativeRegex {
  static readonly MODE_OFF: number = 0;
  static readonly MODE_NATIVE: number = 1;
  /** 影子对比：仍用 ArkTS 的结果，同时让原生算一遍比较，只适合调试版。 */
  static readonly MODE_SHADOW: number = 2;

  static enabled: boolean = false;
  static shadow: boolean = false;

  static mode(): number {
    if (NativeRegex.enabled) return NativeRegex.MODE_NATIVE;
    return NativeRegex.shadow ? NativeRegex.MODE_SHADOW : NativeRegex.MODE_OFF;
  }

  /**
   * 对每一段做与 BudgetedRegexReplace.replace 相同的全局替换；acrossLines 用 canMatchAcrossLines 算。
   * 返回各段结果；超出 budgetMs 返回 null（调用方保留原文，与 ArkTS 超时相同）；不接手返回 undefined。
   */
  static replaceParts(source: string, flags: string, replacement: string, parts: string[], acrossLines: boolean,
    budgetMs: number): string[] | null | undefined {
    try {
      const result = (nativeSourceRegex as SourceRegexNativeApi).replace(source, flags, replacement, parts,
        acrossLines, Math.max(0, budgetMs));
      if (result === null) return null;
      return Array.isArray(result) && result.length === parts.length ? result : undefined;
    } catch (e) {
      return undefined;
    }
  }

  /**
   * 与带 g 的 JS 正则从 lastIndex = from 起反复 exec 相同（阅读页强调规则找命中）：只处理起点在 acceptEnd 之前的
   * 命中，空命中不计入。返回 [next, 起, 止, 起, 止, …]（subject 下标），next 是之后该从哪接着找；超出 budgetMs
   * 返回 null；不接手返回 undefined。可以在主线程调用：一章正文上的一条规则通常只要几毫秒。
   */
  static findRanges(source: string, flags: string, subject: string, from: number, acceptEnd: number,
    budgetMs: number): Int32Array | null | undefined {
    try {
      const result = (nativeSourceRegex as SourceRegexNativeApi).find(source, flags, subject, from, acceptEnd,
        Math.max(0, budgetMs));
      if (result === null) return null;
      return result instanceof Int32Array && result.length >= 1 && result.length % 2 === 1 ? result : undefined;
    } catch (e) {
      return undefined;
    }
  }

  /** 规则写法不接手的原因；接手时返回空串（正文里的个别字母仍可能让某次替换不接手）。 */
  static unsupportedReason(source: string, flags: string, replacement: string): string {
    try {
      const reason = (nativeSourceRegex as SourceRegexNativeApi).supports(source, flags, replacement);
      return typeof reason === 'string' ? reason : 'native unavailable';
    } catch (e) {
      return 'native unavailable';
    }
  }
}
