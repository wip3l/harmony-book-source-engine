/** 原生是否接手这条规则（只看写法，不看正文）：接手返回空串，否则返回不接手的原因。 */
export const supports: (source: string, flags: string, replacement: string) => string;

/**
 * 对每一段做与 BudgetedRegexReplace.replace 相同的全局替换（acrossLines 由 canMatchAcrossLines 算出）。
 * 返回替换后的各段；任一段超出 budgetMs 时返回 null（保留原文）；规则或正文不接手时返回 undefined。
 */
export const replace: (source: string, flags: string, replacement: string, parts: string[], acrossLines: boolean,
  budgetMs: number) => string[] | null | undefined;

/**
 * 与带 g 的 JS 正则从 lastIndex = from 起反复 exec 相同：只处理起点在 acceptEnd 之前的命中，空命中不计入。
 * 返回 Int32Array [next, 起, 止, 起, 止, …]，next 是之后该从哪接着找；超出 budgetMs 返回 null；不接手返回 undefined。
 */
export const find: (source: string, flags: string, subject: string, from: number, acceptEnd: number,
  budgetMs: number) => Int32Array | null | undefined;
