#include "html_table.h"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <unordered_set>

extern "C" {
#include <lexbor/css/css.h>
#include <lexbor/html/html.h>
#include <lexbor/selectors/selectors.h>
}

namespace htmlquery {
namespace {

// 与 AnalyzeRule.KNOWN_ATTRS / COMMON_TAGS 保持一致：规则最后一段是“取值名”还是“标签选择器”靠它们区分。
const char *const KNOWN_ATTRS[] = {"href", "src", "content", "data-src", "data-lazy", "data-original",
                                   "data-bid", "onclick", "title", "alt", "class", "id"};
const char *const COMMON_TAGS[] = {
    "a", "article", "audio", "body", "br", "button", "dd", "div", "dl", "dt", "em", "footer", "form", "h1", "h2",
    "h3", "h4", "h5", "h6", "head", "header", "html", "i", "iframe", "img", "input", "label", "li", "main", "meta",
    "nav", "ol", "option", "p", "script", "section", "select", "source", "span", "strong", "table", "tbody", "td",
    "textarea", "th", "thead", "title", "tr", "ul", "video"};

bool isAlpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
bool isDigit(char c) { return c >= '0' && c <= '9'; }
bool isNameChar(char c) { return isAlpha(c) || isDigit(c) || c == '_' || c == '-'; }

std::string lower(const std::string &text) {
    std::string out = text;
    for (char &c : out) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return out;
}

std::string trimAscii(const std::string &text) {
    size_t begin = 0;
    size_t end = text.size();
    while (begin < end && (text[begin] == ' ' || text[begin] == '\t' || text[begin] == '\n' || text[begin] == '\r')) begin++;
    while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t' || text[end - 1] == '\n' || text[end - 1] == '\r')) end--;
    return text.substr(begin, end - begin);
}

// AnalyzeRule.isAttrName
bool isAttrName(const std::string &part) {
    if (part.empty()) return false;
    for (char c : part) {
        if (c == '.' || c == '[' || c == ']' || c == '(' || c == ')' || c == ':') return false;
    }
    for (const char *known : KNOWN_ATTRS) {
        if (part == known) return true;
    }
    if (!(isAlpha(part[0]) || part[0] == '_')) return false;
    for (char c : part) {
        if (!isNameChar(c)) return false;
    }
    const std::string name = lower(part);
    for (const char *tag : COMMON_TAGS) {
        if (name == tag) return false;
    }
    return true;
}

// 选择器里的一步：一个复合选择器（标签、#id、.class、[属性] 的组合），以及它和上一步的关系。
// 在一步的命中结果里按位置挑选，对应 AnalyzeRule.matchSimpleElements 末尾的处理：
// 下标 li.1 / li.-1、区间 li.0:2（左闭右开）、三个以上的下标表 li.0:2:4、排除 li!0 / li!0:-1，
// 以及 :first :last :eq(n) :lt(n) :gt(n)。位置是“这一步在当前上下文里命中的第几个”，不是兄弟序号。
enum class PickMode { None, Range, List, Exclude, First, Last, Eq, Lt, Gt };

struct Pick {
    PickMode mode = PickMode::None;
    std::vector<long> values;
};

struct StepText {
    bool child = false;  // true：上一步的直接子元素；false：上一步的后代
    std::string css;
    // 这一步写到的 class 和 id 原样，命中后再按大小写核对一遍（见 sameCase）。
    std::vector<std::string> classes;
    std::vector<std::string> ids;
    Pick pick;
};

// 读 -?\d+(:-?\d+)*，读到的数放进 out，返回读完后的位置；开头不是数字时返回 npos。
size_t readInts(const std::string &text, size_t pos, std::vector<long> &out) {
    for (;;) {
        size_t i = pos;
        if (i < text.size() && text[i] == '-') i++;
        const size_t digits = i;
        while (i < text.size() && isDigit(text[i]) && i - digits < 9) i++;
        if (i == digits || (i < text.size() && isDigit(text[i]))) return std::string::npos;
        out.push_back(std::strtol(text.c_str() + pos, nullptr, 10));
        pos = i;
        if (pos < text.size() && text[pos] == ':' && pos + 1 < text.size() &&
            (isDigit(text[pos + 1]) || text[pos + 1] == '-')) {
            pos++;
            continue;
        }
        return pos;
    }
}

void applyPick(const Pick &pick, std::vector<lxb_dom_node_t *> &nodes) {
    const long size = static_cast<long>(nodes.size());
    const auto real = [size](long index) { return index < 0 ? size + index : index; };
    const auto slice = [&nodes, size](long from, long to) {
        from = std::max(0L, std::min(from, size));
        to = std::max(from, std::min(to, size));
        nodes.erase(nodes.begin() + to, nodes.end());
        nodes.erase(nodes.begin(), nodes.begin() + from);
    };
    const auto one = [&nodes, size, &real](long index) {
        const long at = real(index);
        if (at < 0 || at >= size) {
            nodes.clear();
        } else {
            lxb_dom_node_t *node = nodes[at];
            nodes.assign(1, node);
        }
    };
    switch (pick.mode) {
        case PickMode::None:
            return;
        case PickMode::First:
            one(0);
            return;
        case PickMode::Last:
            one(-1);
            return;
        case PickMode::Eq:
            one(pick.values[0]);
            return;
        case PickMode::Range:
            if (pick.values.size() == 1) one(pick.values[0]);
            else slice(real(pick.values[0]), real(pick.values[1]));
            return;
        case PickMode::Lt:
            slice(0, real(pick.values[0]));
            return;
        case PickMode::Gt: {
            // 与 Array.slice 一致：起点为负时从末尾数。
            long from = real(pick.values[0]) + 1;
            if (from < 0) from = std::max(0L, size + from);
            slice(from, size);
            return;
        }
        case PickMode::List: {
            std::vector<lxb_dom_node_t *> picked;
            std::vector<long> used;
            for (long index : pick.values) {
                const long at = real(index);
                if (at < 0 || at >= size || std::find(used.begin(), used.end(), at) != used.end()) continue;
                used.push_back(at);
                picked.push_back(nodes[at]);
            }
            nodes.swap(picked);
            return;
        }
        case PickMode::Exclude: {
            std::vector<lxb_dom_node_t *> kept;
            for (long i = 0; i < size; i++) {
                bool drop = false;
                for (long index : pick.values) drop = drop || real(index) == i;
                if (!drop) kept.push_back(nodes[i]);
            }
            nodes.swap(kept);
            return;
        }
    }
}

// 把一段选择器拆成若干步；写法不在接管范围内时返回 false。
// 接管：标签、#id、.class、[属性]、后代（空格）与子代（>）组合，以及旧式的 class.x / id.x / tag.x。
// 按位置挑选见 Pick。不接管：:contains :has :not :nth-child 等其余伪类、逗号分组、+ ~ 兄弟组合、* 通配。
bool splitSelector(const std::string &raw, std::vector<StepText> &steps) {
    steps.clear();
    std::string sel = trimAscii(raw);
    if (sel.compare(0, 5, "@css:") == 0) sel = trimAscii(sel.substr(5));
    if (sel.empty()) return false;
    for (const char *prefix : {"class.", "id.", "tag."}) {
        const size_t length = std::strlen(prefix);
        if (sel.compare(0, length, prefix) != 0) continue;
        size_t end = length;
        while (end < sel.size() && isNameChar(sel[end])) end++;
        const std::string name = sel.substr(length, end - length);
        if (name.empty() || isDigit(name[0]) || name[0] == '-') return false;
        StepText step;
        step.css = prefix[0] == 'c' ? "." + name : (prefix[0] == 'i' ? "#" + name : name);
        if (prefix[0] == 'c') step.classes.push_back(name);
        else if (prefix[0] == 'i') step.ids.push_back(name);
        if (end < sel.size()) {
            // tag.a.0 / tag.a.-1 取第几个；tag.a[0:2] 取区间（左闭右开）、tag.a[1] 取一个。
            const bool bracket = sel[end] == '[';
            if (!bracket && sel[end] != '.') return false;
            const size_t after = readInts(sel, end + 1, step.pick.values);
            if (after == std::string::npos) return false;
            if (bracket) {
                if (step.pick.values.size() > 2 || after + 1 != sel.size() || sel[after] != ']') return false;
            } else if (step.pick.values.size() != 1 || after != sel.size()) {
                return false;
            }
            step.pick.mode = PickMode::Range;
        }
        steps.push_back(step);
        return true;
    }
    if (sel.compare(0, 5, "text.") == 0) return false;
    StepText current;
    size_t i = 0;
    while (i < sel.size()) {
        const char c = sel[i];
        if (c == ' ' || c == '>') {
            bool child = false;
            while (i < sel.size() && (sel[i] == ' ' || sel[i] == '>')) {
                if (sel[i] == '>') {
                    if (child) return false;
                    child = true;
                }
                i++;
            }
            if (current.css.empty() || i >= sel.size()) return false;
            steps.push_back(current);
            current = StepText();
            current.child = child;
            continue;
        }
        if (isAlpha(c)) {
            if (!current.css.empty()) return false;  // 标签名只能在复合选择器开头
            const size_t start = i;
            while (i < sel.size() && isNameChar(sel[i])) i++;
            current.css.append(sel, start, i - start);
            continue;
        }
        // 位置挑选只能写在一步的末尾，后面要么结束，要么是空格或 >。
        if (current.pick.mode != PickMode::None) return false;
        if ((c == '.' || c == '!') && i + 1 < sel.size() &&
            (isDigit(sel[i + 1]) || (sel[i + 1] == '-' && i + 2 < sel.size() && isDigit(sel[i + 2])))) {
            if (current.css.empty()) return false;
            const size_t after = readInts(sel, i + 1, current.pick.values);
            if (after == std::string::npos) return false;
            current.pick.mode = c == '!' ? PickMode::Exclude :
                (current.pick.values.size() >= 3 ? PickMode::List : PickMode::Range);
            i = after;
            continue;
        }
        if (c == ':') {
            if (current.css.empty()) return false;
            size_t end = i + 1;
            while (end < sel.size() && isAlpha(sel[end])) end++;
            const std::string name = lower(sel.substr(i + 1, end - i - 1));
            if (name == "first" || name == "last") {
                // :first-child、:first-of-type 是另一回事，不接管。
                if (end < sel.size() && (isNameChar(sel[end]) || sel[end] == '(')) return false;
                current.pick.mode = name == "first" ? PickMode::First : PickMode::Last;
                i = end;
                continue;
            }
            if (name != "eq" && name != "lt" && name != "gt") return false;
            if (end >= sel.size() || sel[end] != '(') return false;
            const size_t close = sel.find(')', end);
            if (close == std::string::npos) return false;
            const std::string number = trimAscii(sel.substr(end + 1, close - end - 1));
            if (readInts(number, 0, current.pick.values) != number.size() || current.pick.values.size() != 1) return false;
            current.pick.mode = name == "eq" ? PickMode::Eq : (name == "lt" ? PickMode::Lt : PickMode::Gt);
            i = close + 1;
            continue;
        }
        if (c == '.' || c == '#') {
            const size_t start = i++;
            if (i >= sel.size() || !(isAlpha(sel[i]) || sel[i] == '_')) return false;
            while (i < sel.size() && isNameChar(sel[i])) i++;
            current.css.append(sel, start, i - start);
            (c == '.' ? current.classes : current.ids).push_back(sel.substr(start + 1, i - start - 1));
            continue;
        }
        if (c == '[') {
            const size_t close = sel.find(']', i);
            if (close == std::string::npos) return false;
            const std::string body = sel.substr(i + 1, close - i - 1);
            size_t n = 0;
            while (n < body.size() && isNameChar(body[n])) n++;
            if (n == 0 || !(isAlpha(body[0]) || body[0] == '_')) return false;  // [0:2] 这类下标区间不接管
            const std::string name = body.substr(0, n);
            if (n == body.size()) {
                current.css += "[" + name + "]";
            } else {
                std::string op;
                if (body[n] != '=') op += body[n++];
                if (n >= body.size() || body[n] != '=') return false;
                if (!op.empty() && std::strchr("^$*~|", op[0]) == nullptr) return false;
                op += '=';
                std::string value = body.substr(n + 1);
                if (value.size() >= 2 && (value.front() == '"' || value.front() == '\'') && value.back() == value.front()) {
                    value = value.substr(1, value.size() - 2);
                }
                if (value.find_first_of("\"'\\\n") != std::string::npos) return false;
                current.css += "[" + name + op + "\"" + value + "\"]";
            }
            i = close + 1;
            continue;
        }
        return false;
    }
    if (current.css.empty()) return false;
    steps.push_back(current);
    return true;
}

struct Step {
    bool child = false;
    lxb_css_selector_list_t *list = nullptr;
    std::vector<std::string> classes;
    std::vector<std::string> ids;
    Pick pick;
};

enum class Take { None, Text, Attr };

struct FieldPlan {
    Take take = Take::None;
    std::string attr;
    // 多个命中之间的分隔。规则以 \x01 开头时用 \x01 分隔，调用方要逐个值做替换再自己拼接。
    char joiner = '\n';
    // 每段选择器（@ 分隔）各自是一串步骤
    std::vector<std::vector<Step>> segments;
};

typedef std::vector<lxb_dom_node_t *> Nodes;

struct Hits {
    Nodes nodes;
    const Step *step = nullptr;
};

std::string attributeOf(lxb_dom_node_t *node, const char *name) {
    size_t length = 0;
    const lxb_char_t *value = lxb_dom_element_get_attribute(lxb_dom_interface_element(node),
        reinterpret_cast<const lxb_char_t *>(name), std::strlen(name), &length);
    return value == nullptr ? std::string() : std::string(reinterpret_cast<const char *>(value), length);
}

// 选择器引擎比较 class 和 id 时总是不分大小写（和页面是不是怪异模式无关），原实现区分大小写：.name 不该选到
// class="Name"，混淆过的类名（aB1x、Ab1x）更不能混在一起。所以引擎的命中要在这里按原样再核对一遍。
bool sameCase(lxb_dom_node_t *node, const Step &step) {
    if (!step.ids.empty()) {
        const std::string id = attributeOf(node, "id");
        for (const std::string &name : step.ids) {
            if (id != name) return false;
        }
    }
    if (step.classes.empty()) return true;
    const std::string list = attributeOf(node, "class");
    for (const std::string &name : step.classes) {
        bool found = false;
        size_t i = 0;
        while (!found && i < list.size()) {
            const size_t end = std::min(list.find_first_of(" \t\n\f\r", i), list.size());
            found = end - i == name.size() && list.compare(i, name.size(), name) == 0;
            i = end + 1;
        }
        if (!found) return false;
    }
    return true;
}

lxb_status_t onHit(lxb_dom_node_t *node, lxb_css_selector_specificity_t, void *ctx) {
    Hits *hits = static_cast<Hits *>(ctx);
    if (hits->step == nullptr || sameCase(node, *hits->step)) hits->nodes.push_back(node);
    return LXB_STATUS_OK;
}

// 与 AnalyzeRule.stripHtml 对齐：<br> 换行，</p>、</div> 空一行，</li> 换行，其余标签只取里面的文字。
// script、style 里的文字也照取，和原实现一样（原实现只是去掉标签）。
// 不用递归：不闭合的标签能让页面嵌套几万层，递归会把栈用完。
void appendText(lxb_dom_node_t *root, std::string &out) {
    const auto close = [&out](const lxb_dom_node_t *element) {
        if (element->local_name == LXB_TAG_P || element->local_name == LXB_TAG_DIV) out += "\n\n";
        else if (element->local_name == LXB_TAG_LI) out += '\n';
    };
    lxb_dom_node_t *node = root->first_child;
    while (node != nullptr) {
        if (node->type == LXB_DOM_NODE_TYPE_TEXT) {
            const lxb_dom_character_data_t *data = lxb_dom_interface_character_data(node);
            out.append(reinterpret_cast<const char *>(data->data.data), data->data.length);
        } else if (node->type == LXB_DOM_NODE_TYPE_ELEMENT) {
            if (node->local_name == LXB_TAG_BR) {
                out += '\n';
            } else if (node->local_name != LXB_TAG_TEMPLATE) {
                if (node->first_child != nullptr) {
                    node = node->first_child;
                    continue;
                }
                close(node);
            }
        }
        // 往后走；没有后一个兄弟就回到父元素（它里面的内容已经取完，补上它的结束分段），直到回到起点。
        while (node->next == nullptr) {
            node = node->parent;
            if (node == nullptr || node == root) return;
            close(node);
        }
        node = node->next;
    }
}

// JS 的 String.prototype.trim 认的空白：ASCII 空白、不换行空格、全角空格等。返回 p 处空白字符的字节数，不是空白返回 0。
size_t jsSpaceAt(const std::string &s, size_t p) {
    const unsigned char c = static_cast<unsigned char>(s[p]);
    if (c == ' ' || (c >= 0x09 && c <= 0x0D)) return 1;
    if (c == 0xC2 && p + 1 < s.size() && static_cast<unsigned char>(s[p + 1]) == 0xA0) return 2;
    if (p + 2 >= s.size()) return 0;
    const unsigned char d = static_cast<unsigned char>(s[p + 1]);
    const unsigned char e = static_cast<unsigned char>(s[p + 2]);
    if (c == 0xE1 && d == 0x9A && e == 0x80) return 3;                            // U+1680
    if (c == 0xE2 && d == 0x80 && ((e >= 0x80 && e <= 0x8A) || e == 0xA8 || e == 0xA9 || e == 0xAF)) return 3;
    if (c == 0xE2 && d == 0x81 && e == 0x9F) return 3;                            // U+205F
    if (c == 0xE3 && d == 0x80 && e == 0x80) return 3;                            // U+3000
    if (c == 0xEF && d == 0xBB && e == 0xBF) return 3;                            // U+FEFF
    return 0;
}

// HtmlEntities 把 &nbsp; 解成普通空格（正文缩进、空白折叠都按普通空格写），这里跟着做。
// DOM 里已经分不出字符是实体还是原文，原文里直接写的不换行空格也一并换掉。
void nbspToSpace(std::string &text) {
    size_t out = 0;
    for (size_t i = 0; i < text.size(); i++) {
        if (static_cast<unsigned char>(text[i]) == 0xC2 && i + 1 < text.size() &&
            static_cast<unsigned char>(text[i + 1]) == 0xA0) {
            text[out++] = ' ';
            i++;
        } else {
            text[out++] = text[i];
        }
    }
    text.resize(out);
}

std::string finishText(const std::string &raw) {
    // 三个以上连续换行压成两个
    std::string collapsed;
    collapsed.reserve(raw.size());
    size_t run = 0;
    for (char c : raw) {
        if (c == '\n') {
            if (++run <= 2) collapsed += c;
        } else {
            run = 0;
            collapsed += c;
        }
    }
    size_t begin = 0;
    while (begin < collapsed.size()) {
        const size_t n = jsSpaceAt(collapsed, begin);
        if (n == 0) break;
        begin += n;
    }
    size_t end = collapsed.size();
    while (end > begin) {
        // 向前找到上一个字符的起点
        size_t start = end - 1;
        while (start > begin && (static_cast<unsigned char>(collapsed[start]) & 0xC0) == 0x80) start--;
        const size_t n = jsSpaceAt(collapsed, start);
        if (n == 0 || start + n != end) break;
        end = start;
    }
    return collapsed.substr(begin, end - begin);
}

std::string elementText(lxb_dom_node_t *node) {
    std::string raw;
    appendText(node, raw);
    nbspToSpace(raw);
    // 元素自己的结束标签也算一次分段，随后会被首尾去空白吃掉，这里不必补。
    return finishText(raw);
}

// 解析时每块的字节数与允许的未闭合元素层数（见 Session::parse）。
const size_t PARSE_CHUNK_BYTES = 16 * 1024;
const size_t MAX_OPEN_ELEMENTS = 1024;

class Session {
public:
    Session() {
        memory_ = lxb_css_memory_create();
        parser_ = lxb_css_parser_create();
        selectors_ = lxb_selectors_create();
        ok_ = memory_ != nullptr && parser_ != nullptr && selectors_ != nullptr &&
              lxb_css_memory_init(memory_, 128) == LXB_STATUS_OK &&
              lxb_css_parser_init(parser_, nullptr) == LXB_STATUS_OK &&
              lxb_selectors_init(selectors_) == LXB_STATUS_OK;
        if (ok_) lxb_css_parser_memory_set(parser_, memory_);
    }
    ~Session() {
        if (doc_ != nullptr) lxb_html_document_destroy(doc_);
        if (selectors_ != nullptr) lxb_selectors_destroy(selectors_, true);
        if (parser_ != nullptr) lxb_css_parser_destroy(parser_, true);
        if (memory_ != nullptr) lxb_css_memory_destroy(memory_, true);
    }
    bool ok() const { return ok_; }

    bool compile(const std::string &rule, std::vector<Step> &steps) {
        std::vector<StepText> texts;
        if (!splitSelector(rule, texts)) return false;
        steps.clear();
        for (const StepText &text : texts) {
            // 原实现里“直接子元素 + 位置”是在每个子元素自己的文本里数的，结果很少有意义，不接管。
            if (text.child && text.pick.mode != PickMode::None) return false;
            Step step;
            step.child = text.child;
            step.pick = text.pick;
            step.classes = text.classes;
            step.ids = text.ids;
            step.list = lxb_css_selectors_parse(parser_, reinterpret_cast<const lxb_char_t *>(text.css.data()), text.css.size());
            if (step.list == nullptr || parser_->status != LXB_STATUS_OK) return false;
            steps.push_back(step);
        }
        return true;
    }

    bool parse(const std::string &html) {
        doc_ = lxb_html_document_create();
        if (doc_ == nullptr) return false;
        // 分块喂给解析器，块与块之间看一眼还没闭合的元素有多少层：不闭合的标签重复几万次的页面，
        // 解析耗时按层数的平方涨（每来一个标签都要回头查一遍没闭合的祖先），几十万字节就能卡住十几秒。
        // 正常页面只有几十层；超过上限就不接手。
        if (lxb_html_document_parse_chunk_begin(doc_) != LXB_STATUS_OK) return false;
        const lxb_char_t *data = reinterpret_cast<const lxb_char_t *>(html.data());
        for (size_t offset = 0; offset < html.size(); offset += PARSE_CHUNK_BYTES) {
            const size_t size = std::min(PARSE_CHUNK_BYTES, html.size() - offset);
            if (lxb_html_document_parse_chunk(doc_, data + offset, size) != LXB_STATUS_OK) return false;
            const lxb_html_parser_t *parser = static_cast<const lxb_html_parser_t *>(doc_->dom_document.parser);
            if (parser != nullptr && parser->tree != nullptr && parser->tree->open_elements != nullptr &&
                parser->tree->open_elements->length > MAX_OPEN_ELEMENTS) {
                return false;
            }
        }
        if (lxb_html_document_parse_chunk_end(doc_) != LXB_STATUS_OK) return false;
        // 固定按标准模式匹配，不随页面有没有 doctype 变。class、id 的大小写另由 sameCase 核对。
        doc_->dom_document.compat_mode = LXB_DOM_DOCUMENT_CMODE_NO_QUIRKS;
        return true;
    }

    lxb_dom_node_t *root() { return lxb_dom_interface_node(doc_); }

    // 从 start 出发按步骤选元素，结果按文档顺序、不重复。
    // 组合关系自己一步步走，不交给选择器引擎：引擎判断“后代”时会一直看到 start 以外的祖先，
    // 而字段规则只应该在条目内部匹配（原实现是在条目的 HTML 文本里找）。
    // includeSelf：第一步让 start 自己也参与——条目本身是 <a> 时，字段规则 a@href 取的就是它自己。
    bool select(lxb_dom_node_t *start, const std::vector<Step> &steps, bool includeSelf, Nodes &out) {
        Nodes current(1, start);
        Nodes next;
        for (size_t i = 0; i < steps.size(); i++) {
            const Step &step = steps[i];
            hits_.step = &step;
            next.clear();
            // 只有一个上下文时结果本来就不重复，不用查重（逐条目取字段几乎都是这种情况）。
            const bool single = current.size() == 1;
            if (!single) seen_.clear();
            if (step.child) {
                for (lxb_dom_node_t *context : current) {
                    for (lxb_dom_node_t *child = context->first_child; child != nullptr; child = child->next) {
                        if (child->type != LXB_DOM_NODE_TYPE_ELEMENT || !matches(child, step.list)) continue;
                        if (single || seen_.insert(child).second) next.push_back(child);
                    }
                }
            } else if (step.pick.mode != PickMode::None) {
                // 位置是按每个上下文各自的命中结果数的，所以逐个上下文搜、各自挑完再合并。
                for (lxb_dom_node_t *context : current) {
                    hits_.nodes.clear();
                    lxb_selectors_opt_set(selectors_, static_cast<lxb_selectors_opt_t>(
                        LXB_SELECTORS_OPT_MATCH_FIRST | (i == 0 && includeSelf ? LXB_SELECTORS_OPT_MATCH_ROOT : 0)));
                    if (lxb_selectors_find(selectors_, context, step.list, onHit, &hits_) != LXB_STATUS_OK) return false;
                    applyPick(step.pick, hits_.nodes);
                    for (lxb_dom_node_t *node : hits_.nodes) {
                        if (single || seen_.insert(node).second) next.push_back(node);
                    }
                }
            } else {
                if (!single) covered_.clear();
                for (lxb_dom_node_t *context : current) {
                    // 已经搜过的上下文里面的上下文不用再搜：它的后代都在外层那次的结果里。
                    bool inside = false;
                    for (lxb_dom_node_t *up = single ? nullptr : context->parent; up != nullptr; up = up->parent) {
                        if (covered_.count(up) != 0) {
                            inside = true;
                            break;
                        }
                    }
                    if (inside) continue;
                    if (!single) covered_.insert(context);
                    hits_.nodes.clear();
                    lxb_selectors_opt_set(selectors_, static_cast<lxb_selectors_opt_t>(
                        LXB_SELECTORS_OPT_MATCH_FIRST | (i == 0 && includeSelf ? LXB_SELECTORS_OPT_MATCH_ROOT : 0)));
                    if (lxb_selectors_find(selectors_, context, step.list, onHit, &hits_) != LXB_STATUS_OK) return false;
                    if (single) {
                        next.swap(hits_.nodes);
                    } else {
                        for (lxb_dom_node_t *node : hits_.nodes) {
                            if (seen_.insert(node).second) next.push_back(node);
                        }
                    }
                }
            }
            current.swap(next);
            if (current.empty()) break;
        }
        out.swap(current);
        return true;
    }

private:
    bool matches(lxb_dom_node_t *node, lxb_css_selector_list_t *list) {
        hits_.nodes.clear();
        lxb_selectors_opt_set(selectors_, LXB_SELECTORS_OPT_MATCH_FIRST);
        lxb_selectors_match_node(selectors_, node, list, onHit, &hits_);
        return !hits_.nodes.empty();
    }

    Hits hits_;
    std::unordered_set<lxb_dom_node_t *> seen_;
    std::unordered_set<lxb_dom_node_t *> covered_;
    bool ok_ = false;
    lxb_css_memory_t *memory_ = nullptr;
    lxb_css_parser_t *parser_ = nullptr;
    lxb_selectors_t *selectors_ = nullptr;
    lxb_html_document_t *doc_ = nullptr;
};

// 字段规则：若干段选择器用 @ 连接，最后一段是取值名（text 或属性名）。只有取值名时在条目自身上取。
bool planField(Session &session, const std::string &rule, FieldPlan &plan) {
    std::string text = trimAscii(rule);
    if (!text.empty() && text[0] == '\x01') {
        plan.joiner = '\x01';
        text = trimAscii(text.substr(1));
    }
    if (text.compare(0, 5, "@css:") == 0) text = trimAscii(text.substr(5));
    if (text.empty()) return true;  // 没写的字段
    std::vector<std::string> parts;
    size_t start = 0;
    while (start <= text.size()) {
        const size_t at = text.find('@', start);
        const std::string part = trimAscii(text.substr(start, at == std::string::npos ? std::string::npos : at - start));
        if (!part.empty()) parts.push_back(part);
        if (at == std::string::npos) break;
        start = at + 1;
    }
    if (parts.empty()) return false;
    const std::string &last = parts.back();
    if (!isAttrName(last)) return false;
    if (last == "text") {
        plan.take = Take::Text;
    } else if (last == "html" || last == "ownText" || last == "textNodes" || last == "all" || last == "js") {
        return false;
    } else {
        plan.take = Take::Attr;
        plan.attr = lower(last);
    }
    for (size_t i = 0; i + 1 < parts.size(); i++) {
        // 中间出现取值名（a@href@text 之类）不是这里接管的写法。
        if (isAttrName(parts[i])) return false;
        std::vector<Step> steps;
        if (!session.compile(parts[i], steps)) return false;
        plan.segments.push_back(steps);
    }
    return true;
}

}  // namespace

bool supports(const std::string &fieldRule) {
    Session session;
    if (!session.ok()) return false;
    FieldPlan plan;
    return planField(session, fieldRule, plan) && plan.take != Take::None;
}

namespace {
// 取字段阶段的上限：正常页面远远到不了（几千章的目录是几百 KB、几十毫秒）。
const size_t MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const std::chrono::milliseconds MAX_EXTRACT_TIME(1500);
}  // namespace

TableResult table(const std::string &html, const std::string &listRule, const std::vector<std::string> &fields) {
    TableResult result;
    if (html.empty() || fields.empty()) return result;
    Session session;
    if (!session.ok()) return result;
    std::vector<Step> listSteps;
    if (!session.compile(listRule, listSteps)) return result;
    std::vector<FieldPlan> plans(fields.size());
    for (size_t i = 0; i < fields.size(); i++) {
        if (!planField(session, fields[i], plans[i])) return result;
    }
    if (!session.parse(html)) return result;
    Nodes items;
    if (!session.select(session.root(), listSteps, false, items) || items.empty()) return result;

    // 条目层层嵌套的页面（成千上万层没闭合的标签）上，每个条目都要把里面所有条目再扫一遍、再输出一遍，
    // 工作量和输出按条目数的平方涨。超过上限就不接手，交回原路径按它自己的限制处理。
    const auto startedAt = std::chrono::steady_clock::now();
    size_t outputBytes = 0;
    result.cells.reserve(items.size() * fields.size());
    Nodes current;
    Nodes next;
    Nodes found;
    for (lxb_dom_node_t *item : items) {
        if (outputBytes > MAX_OUTPUT_BYTES || std::chrono::steady_clock::now() - startedAt > MAX_EXTRACT_TIME) {
            return TableResult();
        }
        for (const FieldPlan &plan : plans) {
            if (plan.take == Take::None) {
                result.cells.emplace_back();
                continue;
            }
            current.assign(1, item);
            for (const std::vector<Step> &segment : plan.segments) {
                next.clear();
                for (lxb_dom_node_t *node : current) {
                    if (!session.select(node, segment, true, found)) return TableResult();
                    next.insert(next.end(), found.begin(), found.end());
                }
                current.swap(next);
                if (current.empty()) break;
            }
            // 多个命中用换行连接，空值不参与（与 getString 的拼接规则一致）。
            std::string cell;
            for (lxb_dom_node_t *node : current) {
                std::string value;
                if (plan.take == Take::Text) {
                    value = elementText(node);
                } else {
                    size_t length = 0;
                    const lxb_char_t *attr = lxb_dom_element_get_attribute(
                        lxb_dom_interface_element(node), reinterpret_cast<const lxb_char_t *>(plan.attr.data()),
                        plan.attr.size(), &length);
                    if (attr != nullptr) {
                        value.assign(reinterpret_cast<const char *>(attr), length);
                        nbspToSpace(value);
                    }
                }
                if (value.empty()) continue;
                if (!cell.empty()) cell += plan.joiner;
                cell += value;
            }
            outputBytes += cell.size();
            result.cells.push_back(std::move(cell));
        }
    }
    result.rows = items.size();
    result.handled = true;
    return result;
}

}  // namespace htmlquery
