/**
 * 列表页一次取完所有条目的字段。html 整页只解析一次。
 * 返回按行排列的字符串数组（长度 = 条目数 × fields.length）；规则里有不接管的写法或没取到条目时返回 undefined。
 */
export const table: (html: string, listRule: string, fields: string[]) => string[] | undefined;

/** 字段规则的写法是否在接管范围内（只看写法）。 */
export const supports: (fieldRule: string) => boolean;
