import { Book, BookChapter, BookSource } from '../../model/data/Book';
import { RuleValue } from './RuleValue';
import { BookSourceDebugContext } from '../book/BookSourceDebugModels';

export class RuleExecutionPriority {
  static readonly BACKGROUND: number = 0;
  static readonly PRELOAD: number = 1;
  static readonly VISIBLE: number = 2;
  static readonly INTERACTIVE: number = 3;
}

export class RuleFieldRequest {
  name: string = '';
  rule: string = '';
  resolveUrl: boolean = false;
  listResult: boolean = false;
  joinMatches: boolean = false;

  constructor(name: string = '', rule: string = '', resolveUrl: boolean = false,
    listResult: boolean = false, joinMatches: boolean = false) {
    this.name = name;
    this.rule = rule;
    this.resolveUrl = resolveUrl;
    this.listResult = listResult;
    this.joinMatches = joinMatches;
  }
}

export class RuleBatchExecutionRequest {
  source: BookSource = new BookSource();
  book: Book | null = null;
  chapter: BookChapter | null = null;
  stage: string = '';
  ownerId: string = '';
  /** Preferred typed input. contents remains available for legacy call sites and display fallbacks. */
  typedContents: RuleValue[] = [];
  contents: string[] = [];
  /**
   * 条目是用 listRule 从 listContent（整页 HTML）里取出来的时填这三项：纯选择器的字段可以整页一次取完
   * （见 RuleExecutionService.listTableHost）。listTotal 是列表规则命中的条数，contents 只取了前面一部分时
   * 两者不同；不填按 contents 的条数算。
   */
  listContent: string = '';
  listRule: string = '';
  listTotal: number = 0;
  baseUrl: string = '';
  fields: RuleFieldRequest[] = [];
  contextValues: Record<string, string> = {};
  priority: number = RuleExecutionPriority.VISIBLE;
  timeoutMs: number = 15000;
  uiSliceMs: number = 6;
  itemChunkSize: number = 16;
  readerActionMode: boolean = false;
  debugContext: BookSourceDebugContext | null = null;
}

export class RuleBatchExecutionResult {
  values: Record<string, string>[] = [];
  contextValues: string[] = [];
  errors: string[] = [];
  elapsedMs: number = 0;
  yieldedCount: number = 0;
  cancelled: boolean = false;
}
