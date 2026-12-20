// @ts-ignore 原生模块的默认导出由 N-API 加载器提供
import nativeHtmlQuery from 'libhtmlquery.so';

import type { NativeTableShadowReport } from '../nativesource/NativeFieldTable';
import { AnalyzeRule } from './AnalyzeRule';
import { RuleExecutionService } from './RuleExecutionService';

interface HtmlQueryNativeApi {
  table(html: string, listRule: string, fields: string[]): string[] | undefined;
  supports(fieldRule: string): boolean;
}

/**
 * 列表页取字段的原生通道：整页只建一次 DOM，一次调用取完所有条目的所有字段，省掉逐条目新建解析器的开销
 * （几千章的目录主要慢在这里）。只接管写法简单的规则——标签、#id、.class、[属性]、后代与子代组合，
 * 取值为 text 或属性名；有一条不认识就返回 null，调用方照原路径用 AnalyzeRule 解析。
 *
 * 默认关闭，由宿主打开。打开后接管的规则按标准 HTML 解析：不规范的页面按浏览器的方式纠错，
 * <script> 模板里的标记不再当元素，嵌套容器不重复返回。
 */
export class HtmlTable {
  static enabled: boolean = false;
  /**
   * 影子对比：enabled 关着时也取表，但结果仍用原路径的，只把两边逐格比较，每页列表的比较结果交给
   * onShadowReport。用来在打开 enabled 之前找出会受影响的书源规则；原路径照跑、再多取一遍表，只适合调试版。
   */
  static shadow: boolean = false;
  static onShadowReport: ((report: NativeTableShadowReport) => void) | null = null;

  private static supported: Map<string, boolean> = new Map();

  /** 这条字段规则的写法原生一侧接不接管。结果按规则文本记住，同一条规则只问一次。 */
  static supports(fieldRule: string): boolean {
    if (!HtmlTable.enabled && !HtmlTable.shadow) return false;
    const known = HtmlTable.supported.get(fieldRule);
    if (known !== undefined) return known;
    let result = false;
    try {
      result = (nativeHtmlQuery as HtmlQueryNativeApi).supports(fieldRule) === true;
    } catch (e) {
      result = false;
    }
    if (HtmlTable.supported.size >= 2048) HtmlTable.supported.clear();
    HtmlTable.supported.set(fieldRule, result);
    return result;
  }

  /** 接手时返回按行排列的单元格（长度 = 条目数 × fields.length），否则 null。 */
  static rows(html: string, listRule: string, fields: string[]): string[] | null {
    if ((!HtmlTable.enabled && !HtmlTable.shadow) || fields.length === 0) return null;
    try {
      const cells = (nativeHtmlQuery as HtmlQueryNativeApi).table(html, listRule, fields);
      return Array.isArray(cells) && cells.length > 0 && cells.length % fields.length === 0 ? cells : null;
    } catch (e) {
      return null;
    }
  }
}

// 兼容书源的批量取字段也走这条通道。替换后缀按兼容书源的语义（不串联）逐个值处理。
RuleExecutionService.listTableHost = {
  selectTable: (content: string, listRule: string, fieldRules: string[]): string[] | null =>
    HtmlTable.rows(content, listRule, fieldRules),
  tableSupports: (fieldRule: string): boolean => HtmlTable.supports(fieldRule),
  tableShadow: (): boolean => HtmlTable.shadow && !HtmlTable.enabled,
  tableShadowReport: (report: NativeTableShadowReport): void => {
    if (HtmlTable.onShadowReport) HtmlTable.onShadowReport(report);
  },
  select: (content: string, rule: string, baseUrl: string, list: boolean): string[] => {
    const value = new AnalyzeRule(content, baseUrl).analyzeFirst(rule);
    return value ? [value] : [];
  }
};
