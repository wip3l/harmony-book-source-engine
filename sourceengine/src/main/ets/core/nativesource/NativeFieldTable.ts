import { NativeExpr } from './NativeExpr';
import type { NativeValue } from './NativeExpr';

/** 取表用到的宿主能力（NativeRunnerHost 的一部分）。 */
export interface NativeFieldTableHost {
  selectTable?(content: string, listRule: string, fieldRules: string[]): string[] | null;
  /** 字段规则的写法原生一侧接不接管。 */
  tableSupports?(fieldRule: string): boolean;
  /** 影子对比：结果仍用原路径的，取表只拿来逐格比较，差异经 tableShadowReport 报给宿主。 */
  tableShadow?(): boolean;
  tableShadowReport?(report: NativeTableShadowReport): void;
  select(content: string, rule: string, baseUrl: string, list: boolean): string[];
}

/** 影子对比里一个字段的差异：different 是不同的格数，后面三项是第一处不同的样例。 */
export interface NativeTableShadowField {
  name: string;
  rule: string;
  different: number;
  row: number;
  original: string;
  table: string;
}

/** 一页列表的影子对比结果。两边条目数不同时不逐格比较，compared 为 0。 */
export interface NativeTableShadowReport {
  source: string;
  stage: string;
  list: string;
  originalRows: number;
  tableRows: number;
  compared: number;
  different: number;
  fields: NativeTableShadowField[];
}

interface FieldPlan {
  /** 各备选规则（|| 分隔）在表里的列。没写的字段是空数组，值恒为空串。 */
  columns: number[];
  /** ## 起头的替换后缀；没有时为空串。 */
  processor: string;
  /** 规则原文，影子对比报告用。 */
  rule: string;
  /** 只要第一个非空的命中（地址字段），不把多个命中用换行连起来。 */
  first: boolean;
}

/** 多个命中之间的分隔符：带替换后缀的列让原生一侧用它分隔，这里逐个值替换后再用换行拼接。 */
const VALUE_SEPARATOR = '\u0001';

/**
 * 列表页上“能交给原生取表的字段”的结果。整页一次取完（见 HtmlTable），取值规则与逐条目调用
 * host.select(item, rule, baseUrl, false) 相同：多个命中用换行连接，|| 取第一个非空的备选，## 后缀逐个值替换。
 *
 * 表达式、模板、JSONPath、字面量这些字段不在表里（has 返回 false），调用方照原路径在每个条目上求值。
 */
export class NativeFieldTable {
  readonly rows: number;
  /** 有字段不在表里：调用方还得按原路径取条目。 */
  readonly partial: boolean;
  /** 影子对比中：调用方照原路径取值，再把每个值交给 compare。 */
  readonly shadow: boolean;
  private list: string;
  private compared: number = 0;
  private differences: Map<string, NativeTableShadowField> = new Map();
  private cells: string[];
  private width: number;
  private plans: Map<string, FieldPlan>;
  private host: NativeFieldTableHost;
  private baseUrl: string;

  private constructor(host: NativeFieldTableHost, baseUrl: string, cells: string[], width: number,
    plans: Map<string, FieldPlan>, partial: boolean, list: string) {
    this.host = host;
    this.list = list;
    this.shadow = !!host.tableShadow && host.tableShadow();
    this.baseUrl = baseUrl;
    this.cells = cells;
    this.width = width;
    this.rows = cells.length / width;
    this.plans = plans;
    this.partial = partial;
  }

  /**
   * names 是这类列表会读的全部字段名。列表规则不是纯选择器、内容不是 HTML、没有一个字段能走表，
   * 或者原生一侧不接手时返回 null。
   * firstOnly 不为 null 表示兼容格式书源：规则原样使用（不去首尾空白，替换内容末尾的空格有意义），
   * 其中列出的字段只取第一个非空的命中（地址字段）。
   */
  static build(host: NativeFieldTableHost, content: NativeValue, listRule: NativeValue,
    fields: Record<string, NativeValue>, names: string[], baseUrl: string,
    firstOnly: string[] | null = null): NativeFieldTable | null {
    if (!host.selectTable || !host.tableSupports || typeof content !== 'string' || !/^\s*</.test(content)) return null;
    const list = typeof listRule === 'string' ? listRule.trim() : '';
    if (!list || !NativeFieldTable.plainSelector(list)) return null;
    const columns: string[] = [];
    const plans: Map<string, FieldPlan> = new Map();
    let partial = false;
    let used = false;
    for (const name of names) {
      const spec = fields[name];
      if (spec === undefined || spec === null || spec === '') {
        plans.set(name, { columns: [], processor: '', rule: '', first: false });
        continue;
      }
      const plan = typeof spec === 'string' ?
        NativeFieldTable.plan(host, firstOnly ? spec : spec.trim(), columns, firstOnly !== null,
          firstOnly !== null && firstOnly.indexOf(name) >= 0) : null;
      if (plan === null) {
        partial = true;
        continue;
      }
      plans.set(name, plan);
      used = true;
    }
    if (!used) return null;
    const cells = host.selectTable(content, list, columns);
    if (!cells || cells.length === 0 || cells.length % columns.length !== 0) return null;
    return new NativeFieldTable(host, baseUrl, cells, columns.length, plans, partial, list);
  }

  has(name: string): boolean {
    return this.plans.has(name);
  }

  /** 只在 has(name) 为 true 时调用。 */
  value(row: number, name: string): string {
    const plan = this.plans.get(name) as FieldPlan;
    const base = row * this.width;
    for (let i = 0; i < plan.columns.length; i++) {
      let value = this.cells[base + plan.columns[i]];
      if ((plan.processor || plan.first) && value) {
        const parts: string[] = [];
        for (const part of value.split(VALUE_SEPARATOR)) {
          let text = part;
          if (plan.processor) {
            // 规则以 ## 起头时 AnalyzeRule 直接对内容做替换，与 selector##… 对每个命中做的处理是同一段代码。
            const replaced = this.host.select(part, plan.processor, this.baseUrl, false);
            text = replaced.length > 0 ? replaced[0] : '';
          }
          if (!text) continue;
          parts.push(text);
          if (plan.first) break;
        }
        value = parts.join('\n');
      }
      // 只有一个备选时原样返回；有 || 时取第一个去掉空白后非空的。
      if (plan.columns.length === 1 || value.trim()) return value;
    }
    return '';
  }

  /**
   * 影子对比：原路径在第 row 条上取到的 name 字段与表里的比一比。不在表里的字段不比。
   * 原路径的值经过了后处理（如补全地址）时，用 finish 给表里的值做同样的处理再比。
   */
  compare(row: number, name: string, original: NativeValue, finish?: (value: string) => string): void {
    if (!this.plans.has(name) || row >= this.rows) return;
    this.compared++;
    const want = (typeof original === 'string' ? original : NativeExpr.toText(original)).trim();
    const raw = this.value(row, name);
    const got = (finish ? finish(raw) : raw).trim();
    if (want === got) return;
    const known = this.differences.get(name);
    if (known) {
      known.different++;
      return;
    }
    this.differences.set(name, {
      name: name, rule: (this.plans.get(name) as FieldPlan).rule, different: 1, row: row,
      original: want.substring(0, 200), table: got.substring(0, 200)
    });
  }

  /** 影子对比收尾：把这一页的结果报给宿主。originalRows 是原路径取到的条目数。 */
  report(source: string, stage: string, originalRows: number): void {
    if (!this.shadow || !this.host.tableShadowReport) return;
    let different = 0;
    const fields: NativeTableShadowField[] = [];
    this.differences.forEach((field: NativeTableShadowField): void => {
      different += field.different;
      fields.push(field);
    });
    this.host.tableShadowReport({
      source: source, stage: stage, list: this.list, originalRows: originalRows, tableRows: this.rows,
      compared: this.compared, different: different, fields: fields
    });
  }

  /** 把一条字段规则拆成备选与替换后缀，登记要取的列；有一个备选不能走表时返回 null（已登记的列不回收，多取一列无妨）。 */
  private static plan(host: NativeFieldTableHost, rule: string, columns: string[], compatible: boolean,
    first: boolean): FieldPlan | null {
    // 模板、变量读写、脚本后缀、&& %% 组合不管出现在哪一段都交给原路径。
    if (/\{\{|&&|%%|<js>|js\s*:|java\.|@(?:get|put):/i.test(rule)) return null;
    // 与 AnalyzeRule 一样在第一个 ## 处切开：前面是取值，后面是替换（替换里的 | 和 {n} 是正则，不参与下面的判断）。
    const cut = rule.indexOf('##');
    const processor = cut < 0 ? '' : rule.substring(cut);
    const extraction = cut < 0 ? rule : rule.substring(0, cut);
    if (!NativeFieldTable.plainSelector(extraction)) return null;
    // 兼容格式里备选和替换写在一起时，替换归哪一段与原生格式不同，交给原路径。
    if (compatible && processor && extraction.indexOf('||') >= 0) return null;
    const alternatives: string[] = [];
    for (const alternative of extraction.split('||')) {
      const text = alternative.trim();
      // || 落在方括号或引号里面时（切出来的一段括号、引号不成对）不是备选分隔，交给原路径。
      if (!text || !NativeFieldTable.balanced(text)) return null;
      // 不带 @ 的单个词只认 text 和常见属性名：别的词原实现还会当字面量、正则去试，结果说不准。
      if (text.indexOf('@') < 0 && !/^(?:text|href|src|content|title|alt|class|id|data-[\w-]+)$/.test(text)) return null;
      if (!host.tableSupports!(text)) return null;
      alternatives.push(text);
    }
    const plan: FieldPlan = { columns: [], processor: processor, rule: rule, first: first };
    for (const text of alternatives) {
      const column = (processor || first ? VALUE_SEPARATOR : '') + text;
      let index = columns.indexOf(column);
      if (index < 0) {
        index = columns.length;
        columns.push(column);
      }
      plan.columns.push(index);
    }
    return plan;
  }

  private static balanced(text: string): boolean {
    let depth = 0;
    let quote = '';
    for (let i = 0; i < text.length; i++) {
      const c = text.charAt(i);
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '[') {
        depth++;
      } else if (c === ']') {
        depth--;
        if (depth < 0) return false;
      }
    }
    return depth === 0 && !quote;
  }

  /** 取值部分是不是单纯的选择器：不是表达式、JSONPath、XPath，也不是 true / false 这样的字面量。 */
  private static plainSelector(rule: string): boolean {
    return !/^[=$%:-]|\{|^\/|^@(?:json|xpath):|^(?:true|false)$/i.test(rule.trim());
  }
}
