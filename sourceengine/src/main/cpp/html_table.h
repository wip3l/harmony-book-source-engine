// 列表页取字段的原生实现：整页只建一次 DOM，一次调用取完所有条目的所有字段。
// 只接管写法简单的规则；有一条不认识就整体不接手，由 AnalyzeRule 照原路径解析。
// 这个文件不依赖 NAPI，可以在电脑上单独编译，和 AnalyzeRule 逐条比对。
#ifndef LEGADO_HTML_TABLE_H
#define LEGADO_HTML_TABLE_H

#include <string>
#include <vector>

namespace htmlquery {

struct TableResult {
    // false：规则里有不接管的写法，或者一个条目都没取到（碎片页面等情况交回原实现判断）。
    bool handled = false;
    size_t rows = 0;
    // 按行排列，每行 fields.size() 个；没写的字段（空规则）对应空串。
    std::vector<std::string> cells;
};

// html 为 UTF-8。listRule 是条目选择器，fields 是在每个条目上取值的规则。
TableResult table(const std::string &html, const std::string &listRule, const std::vector<std::string> &fields);

// 字段规则的写法是否在接管范围内（只看写法，不解析页面）。调用方据此决定哪些字段走取表、哪些留给原路径。
bool supports(const std::string &fieldRule);

}  // namespace htmlquery

#endif
