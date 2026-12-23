#include "js_regex.h"

#ifndef PCRE2_CODE_UNIT_WIDTH
#define PCRE2_CODE_UNIT_WIDTH 16
#endif
#include "pcre2.h"

#include <algorithm>
#include <chrono>
#include <functional>
#include <list>
#include <mutex>
#include <unordered_map>
#include <utility>
#include <vector>

namespace jsregex {
namespace {

/** BudgetedRegexReplace.NATIVE_CHUNK_LIMIT：不超过这个长度的文本整段替换。 */
constexpr size_t kNativeChunkLimit = 256;
constexpr uint32_t kUnbounded = UINT32_MAX;
/** PCRE2 量词次数的上限；JS 允许更大，超过就不接手。 */
constexpr uint32_t kMaxRepeat = 65535;
/** 后行断言最长匹配的字符数（PCRE2 的 max_varlookbehind）。 */
constexpr uint32_t kMaxLookbehind = 1000;
/** 替换结果超过这么多个 UTF-16 码元按超出预算处理（失控的空匹配替换）。 */
constexpr size_t kMaxOutput = 64u * 1024 * 1024;
constexpr int kMaxNesting = 200;
constexpr uint32_t kMatchLimit = 10000000;
/** 按剩余时间调高回溯上限时的封顶（单个起点）。 */
constexpr uint32_t kMaxMatchLimit = 2000000000;
/** 一次 pcre2_match 最多试多少个起点：从 kFirstWindow 起按用时放大或缩小，见 Matcher::Next。 */
constexpr size_t kFirstWindow = 8;
constexpr size_t kMaxWindow = 65536;
constexpr int64_t kWindowFastMs = 5;
constexpr int64_t kWindowSlowMs = 20;
constexpr uint32_t kHeapLimitKiB = 20 * 1024;
/** 首字符检查（见 Parser::WantsFirstGuard）只在可能的首字符不超过这么多个码元时加。 */
constexpr uint32_t kMaxGuardCoverage = 0x2000;

struct Range {
  char16_t lo;
  char16_t hi;
};

/** 一组 UTF-16 码元区间。 */
class CharSet {
 public:
  void Add(char16_t c) { Add(c, c); }
  void Add(char16_t lo, char16_t hi) { ranges_.push_back({lo, hi}); }
  void AddSet(const CharSet& other) { ranges_.insert(ranges_.end(), other.ranges_.begin(), other.ranges_.end()); }

  void Normalize() {
    std::sort(ranges_.begin(), ranges_.end(), [](const Range& a, const Range& b) { return a.lo < b.lo; });
    std::vector<Range> merged;
    for (const Range& range : ranges_) {
      if (!merged.empty() && static_cast<uint32_t>(range.lo) <= static_cast<uint32_t>(merged.back().hi) + 1) {
        merged.back().hi = std::max(merged.back().hi, range.hi);
      } else {
        merged.push_back(range);
      }
    }
    ranges_.swap(merged);
  }

  CharSet Complement() const {
    CharSet copy = *this;
    copy.Normalize();
    CharSet result;
    uint32_t next = 0;
    for (const Range& range : copy.ranges_) {
      if (range.lo > next) result.Add(static_cast<char16_t>(next), static_cast<char16_t>(range.lo - 1));
      next = static_cast<uint32_t>(range.hi) + 1;
    }
    if (next <= 0xFFFF) result.Add(static_cast<char16_t>(next), static_cast<char16_t>(0xFFFF));
    return result;
  }

  const std::vector<Range>& ranges() const { return ranges_; }

  /** 一共有多少个码元（要先 Normalize）。 */
  uint32_t Coverage() const {
    uint32_t total = 0;
    for (const Range& range : ranges_) total += static_cast<uint32_t>(range.hi) - range.lo + 1;
    return total;
  }

 private:
  std::vector<Range> ranges_;
};

CharSet DigitSet() {
  CharSet set;
  set.Add(u'0', u'9');
  return set;
}

CharSet WordSet() {
  CharSet set;
  set.Add(u'0', u'9');
  set.Add(u'A', u'Z');
  set.Add(u'_');
  set.Add(u'a', u'z');
  return set;
}

/** JS 的 \s：WhiteSpace（含所有 Zs 类空白与 U+FEFF）加 LineTerminator。 */
CharSet SpaceSet() {
  CharSet set;
  set.Add(0x09, 0x0D);
  set.Add(0x20);
  set.Add(0xA0);
  set.Add(0x1680);
  set.Add(0x2000, 0x200A);
  set.Add(0x2028, 0x2029);
  set.Add(0x202F);
  set.Add(0x205F);
  set.Add(0x3000);
  set.Add(0xFEFF);
  return set;
}

bool IsDigit(char16_t c) { return c >= u'0' && c <= u'9'; }

int HexValue(char16_t c) {
  if (c >= u'0' && c <= u'9') return c - u'0';
  if (c >= u'a' && c <= u'f') return c - u'a' + 10;
  if (c >= u'A' && c <= u'F') return c - u'A' + 10;
  return -1;
}

bool IsAsciiLetter(char16_t c) { return (c >= u'a' && c <= u'z') || (c >= u'A' && c <= u'Z'); }

void AppendHex(std::u16string& out, uint32_t value) {
  static const char16_t kDigits[] = u"0123456789abcdef";
  out += u"\\x{";
  char16_t buffer[8];
  int length = 0;
  do {
    buffer[length++] = kDigits[value & 0xF];
    value >>= 4;
  } while (value != 0);
  while (length > 0) out += buffer[--length];
  out += u'}';
}

/** 字面字符：ASCII 字母数字照写，其余一律 \x{…}，避免被 PCRE2 当成元字符或别的转义。 */
void EmitChar(std::u16string& out, char16_t c) {
  if ((c >= u'0' && c <= u'9') || IsAsciiLetter(c)) {
    out += c;
  } else {
    AppendHex(out, c);
  }
}

void EmitSet(std::u16string& out, CharSet set, bool negate) {
  set.Normalize();
  if (set.ranges().empty()) {
    // [] 什么都不匹配，[^] 匹配任意码元。
    out += negate ? u"[\\x{0}-\\x{ffff}]" : u"(?!)";
    return;
  }
  out += negate ? u"[^" : u"[";
  for (const Range& range : set.ranges()) {
    AppendHex(out, range.lo);
    if (range.hi != range.lo) {
      out += u'-';
      AppendHex(out, range.hi);
    }
  }
  out += u']';
}

/**
 * 忽略大小写时 PCRE2（Unicode 大小写集合）比 JS（非 u 模式按 toUpperCase 规范化）多认作同一个字母的字符：
 * Å/Ω/K 这类符号字母与对应字母、ß 与 ẞ、ϴ 与 θ、带下加 iota 的希腊字母、ﬅ 与 ﬆ。成对出现的两边都在表里，
 * 所以只要正文里没有这些字符，两边的忽略大小写匹配就完全相同；有的话整条交回 ArkTS。
 * 由 native-regex-check.mjs 逐个字符对照 JS 核对（改动 PCRE2 版本后要重跑）。
 */
const char16_t kCaselessUnsafe[] = {
    0x00C5, 0x00DF, 0x00E5, 0x0390, 0x0398, 0x03A9, 0x03B0, 0x03B8, 0x03C9, 0x03D1, 0x03F4, 0x1E9E,
    0x1F80, 0x1F81, 0x1F82, 0x1F83, 0x1F84, 0x1F85, 0x1F86, 0x1F87, 0x1F88, 0x1F89, 0x1F8A, 0x1F8B,
    0x1F8C, 0x1F8D, 0x1F8E, 0x1F8F, 0x1F90, 0x1F91, 0x1F92, 0x1F93, 0x1F94, 0x1F95, 0x1F96, 0x1F97,
    0x1F98, 0x1F99, 0x1F9A, 0x1F9B, 0x1F9C, 0x1F9D, 0x1F9E, 0x1F9F, 0x1FA0, 0x1FA1, 0x1FA2, 0x1FA3,
    0x1FA4, 0x1FA5, 0x1FA6, 0x1FA7, 0x1FA8, 0x1FA9, 0x1FAA, 0x1FAB, 0x1FAC, 0x1FAD, 0x1FAE, 0x1FAF,
    0x1FB3, 0x1FBC, 0x1FC3, 0x1FCC, 0x1FD3, 0x1FE3, 0x1FF3, 0x1FFC, 0x2126, 0x212B, 0xFB05, 0xFB06,
};

bool HasCaselessUnsafe(std::u16string_view text) {
  for (char16_t c : text) {
    if (c < 0x00C5) continue;
    if (std::binary_search(std::begin(kCaselessUnsafe), std::end(kCaselessUnsafe), c)) return true;
  }
  return false;
}

uint32_t AddLength(uint32_t a, uint32_t b) {
  if (a == kUnbounded || b == kUnbounded) return kUnbounded;
  uint64_t sum = static_cast<uint64_t>(a) + b;
  return sum >= kUnbounded ? kUnbounded : static_cast<uint32_t>(sum);
}

uint32_t MulLength(uint32_t a, uint32_t times) {
  if (a == 0 || times == 0) return 0;
  if (a == kUnbounded || times == kUnbounded) return kUnbounded;
  uint64_t product = static_cast<uint64_t>(a) * times;
  return product >= kUnbounded ? kUnbounded : static_cast<uint32_t>(product);
}

/** 一段子表达式的性质：能否匹配空串、最长匹配多少码元、里面有哪些捕获组与反向引用。 */
struct Info {
  bool nullable = true;
  /** 整个原子就是一个反向引用：里面没有可回溯的分支，也不设捕获组。 */
  bool backrefOnly = false;
  /**
   * 回溯时匹配到空串的走法都排在所有非空走法之后（如贪婪的 \W*、断言）。这样的 X 套上 ? 时，PCRE2 比 JS 只多出
   * “X 匹配空串”这一步，它与跳过 X 的状态相同、紧挨在跳过之前，结果与 JS 一样（见 ParseQuantifier）。
   */
  bool emptyLast = true;
  uint32_t maxLength = 0;
  /** 非空匹配的第一个码元可能是哪些（可以多算，不能漏）；firstAny 表示不清楚，当作什么都可能。 */
  CharSet first;
  bool firstAny = false;
  /** first 上次整理后的区间数：长分支表逐个并进来时，攒到翻倍再整理一次。 */
  size_t firstNormalized = 0;
  std::vector<int> captures;
  std::vector<int> backrefs;

  void AddFirst(const Info& other) {
    firstAny = firstAny || other.firstAny;
    if (firstAny) return;
    first.AddSet(other.first);
    if (first.ranges().size() <= 2 * firstNormalized + 16) return;
    first.Normalize();
    firstNormalized = first.ranges().size();
    if (first.Coverage() > kMaxGuardCoverage) {
      // 已经多到不加首字符检查了，不必再记。
      firstAny = true;
      first = CharSet();
      firstNormalized = 0;
    }
  }

  void Concat(const Info& other) {
    backrefOnly = false;
    // 前面能匹配空串时，第一个码元也可能来自后面。
    if (nullable) AddFirst(other);
    // 前后都能匹配空串时，整体的空走法是“前空、后空”：前后各自的空走法都在最后，它也在最后。
    bool bothNullable = nullable && other.nullable;
    emptyLast = bothNullable ? emptyLast && other.emptyLast : true;
    nullable = bothNullable;
    maxLength = AddLength(maxLength, other.maxLength);
    captures.insert(captures.end(), other.captures.begin(), other.captures.end());
    backrefs.insert(backrefs.end(), other.backrefs.begin(), other.backrefs.end());
  }

  void Alternate(const Info& other) {
    backrefOnly = false;
    AddFirst(other);
    // 前面的分支能匹配空串时，它的空走法排在后面分支的非空走法之前。
    emptyLast = nullable ? emptyLast && other.maxLength == 0 : other.emptyLast;
    nullable = nullable || other.nullable;
    maxLength = std::max(maxLength, other.maxLength);
    captures.insert(captures.end(), other.captures.begin(), other.captures.end());
    backrefs.insert(backrefs.end(), other.backrefs.begin(), other.backrefs.end());
  }
};

/**
 * 匹配开头的 .* 只需在本次查找的起点与换行之后尝试：从同一行里更靠后的位置 p 起、以 .* 打头能成功的匹配，
 * 从这一行里先试过的位置 q 起同样能成功（.* 多吞下 q..p 这一段，其后完全相同），而 q 已经失败了。
 * PCRE2 只在每个分支都以 .* 打头时自己做这一优化，且只认它自己的 .；规则里常见“字面分支|.*关键字.*”的写法，
 * 不加这一道，每个位置都要把行尾扫一遍，长段落上按平方变慢。分析时先放占位符，确认整条规则没有反向引用
 * （它会让 q 与 p 捕获到的内容不同）后再换成 kLeadingDotGuard。
 */
constexpr char16_t kLeadingDotMarker = u'\x01';
constexpr char16_t kLeadingDotGuard[] = u"(?:\\G|(?<=[\\x{a}\\x{d}\\x{2028}\\x{2029}]))";

void StripLeadingDotMarkers(std::u16string& text) {
  text.erase(std::remove(text.begin(), text.end(), kLeadingDotMarker), text.end());
}

/** 字符集里的一项：单个码元，或 \d \s \w 这类整组（附录 B：整组不能作区间端点）。 */
struct ClassAtom {
  bool isSet = false;
  char16_t c = 0;
  CharSet set;
};

class Parser {
 public:
  Parser(std::u16string_view source, bool ignoreCase, bool multiline, bool dotAll)
      : src_(source), ignoreCase_(ignoreCase), multiline_(multiline), dotAll_(dotAll) {}

  bool Run(std::u16string& out, std::string& reason) {
    PreScan();
    repeated_.assign(groupCount_ + 1, false);
    groupNames_.assign(groupCount_ + 1, std::u16string());
    Info info;
    int branches = 0;
    if (!ParseDisjunction(out, info, 0, true, &branches)) {
      reason = reason_;
      return false;
    }
    if (pos_ < src_.size()) {
      // 多出来的 ')'：JS 语法错误。
      reason = "unmatched )";
      return false;
    }
    for (int group : info.backrefs) {
      if (group >= 0 && group < static_cast<int>(repeated_.size()) && repeated_[group]) {
        reason = "backreference to a capture inside a repeated group";
        return false;
      }
    }
    if (nextGroup_ != groupCount_) {
      reason = "group count mismatch";
      return false;
    }
    if (WantsFirstGuard(info, branches)) {
      std::u16string guarded;
      AppendFirstGuard(guarded, info, out);
      out.swap(guarded);
    }
    if (info.backrefs.empty()) {
      std::u16string guarded;
      for (char16_t c : out) {
        if (c == kLeadingDotMarker) {
          guarded += kLeadingDotGuard;
        } else {
          guarded += c;
        }
      }
      out.swap(guarded);
    } else {
      StripLeadingDotMarkers(out);
    }
    return true;
  }

  int groupCount() const { return groupCount_; }
  bool hasNamedGroups() const { return namedGroups_; }
  const std::vector<std::u16string>& groupNames() const { return groupNames_; }
  const std::vector<bool>& repeated() const { return repeated_; }

 private:
  bool Fail(const char* why) {
    if (reason_.empty()) reason_ = why;
    return false;
  }

  bool AtEnd() const { return pos_ >= src_.size(); }
  char16_t Peek(size_t offset = 0) const { return pos_ + offset < src_.size() ? src_[pos_ + offset] : 0; }
  bool Has(size_t offset) const { return pos_ + offset < src_.size(); }

  /** 先数出捕获组总数并看有没有命名分组：决定 \N 是反向引用还是转义、\k 是否有效（与 JS 相同）。 */
  void PreScan() {
    bool inClass = false;
    for (size_t i = 0; i < src_.size(); i++) {
      char16_t c = src_[i];
      if (c == u'\\') {
        i++;
        continue;
      }
      if (inClass) {
        if (c == u']') inClass = false;
        continue;
      }
      if (c == u'[') {
        inClass = true;
        continue;
      }
      if (c != u'(') continue;
      if (i + 1 >= src_.size() || src_[i + 1] != u'?') {
        groupCount_++;
      } else if (i + 2 < src_.size() && src_[i + 2] == u'<' && i + 3 < src_.size() && src_[i + 3] != u'=' &&
                 src_[i + 3] != u'!') {
        groupCount_++;
        namedGroups_ = true;
      }
    }
  }

  /**
   * 多分支的组（含整条规则）前面先看一眼第一个码元：(?=[首字符])(?:分支|分支…)。PCRE2 只对 0–255 的码元做
   * 起点筛选，中文关键词组成的长分支表在每个位置都要逐个分支进去试；“.*关键词表”在长段落上要试上百万次。
   * 分支表不能匹配空串、首字符可知且不多时才加，加与不加匹配结果完全相同。忽略大小写时不加（首字符要按大小写
   * 展开），断言里也不加。
   */
  bool WantsFirstGuard(const Info& info, int branches) const {
    if (branches < 2 || ignoreCase_ || lookaround_ > 0 || info.nullable || info.firstAny) return false;
    CharSet first = info.first;
    first.Normalize();
    uint32_t coverage = first.Coverage();
    return coverage > 0 && coverage <= kMaxGuardCoverage;
  }

  static void AppendFirstGuard(std::u16string& out, const Info& info, const std::u16string& body) {
    out += u"(?=";
    EmitSet(out, info.first, false);
    out += u")(?:";
    out += body;
    out += u')';
  }

  /** startsMatch：各分支的第一项就是整个匹配的开头（见 kLeadingDotMarker）。branches 可选，返回分支数。 */
  bool ParseDisjunction(std::u16string& out, Info& info, int depth, bool startsMatch, int* branches = nullptr) {
    if (depth > kMaxNesting) return Fail("nesting too deep");
    if (!ParseAlternative(out, info, depth, startsMatch)) return false;
    int count = 1;
    while (Peek() == u'|' && !AtEnd()) {
      pos_++;
      out += u'|';
      Info alternative;
      if (!ParseAlternative(out, alternative, depth, startsMatch)) return false;
      info.Alternate(alternative);
      count++;
    }
    if (branches) *branches = count;
    return true;
  }

  bool ParseAlternative(std::u16string& out, Info& info, int depth, bool startsMatch) {
    info = Info();
    bool first = true;
    while (!AtEnd() && Peek() != u'|' && Peek() != u')') {
      Info term;
      if (!ParseTerm(out, term, depth, first && startsMatch)) return false;
      first = false;
      info.Concat(term);
    }
    return true;
  }

  /** 当前位置是否是合法的量词开头（* + ? 或完整的 {n}、{n,}、{n,m}）。 */
  bool QuantifierAhead() const {
    char16_t c = Peek();
    if (c == u'*' || c == u'+' || c == u'?') return true;
    if (c != u'{') return false;
    uint32_t min = 0;
    uint32_t max = 0;
    size_t length = 0;
    return ParseBraces(pos_, min, max, length);
  }

  /** 解析 {n}、{n,}、{n,m}；不是完整的花括号量词时返回 false（附录 B 里 '{' 就是普通字符）。 */
  bool ParseBraces(size_t start, uint32_t& min, uint32_t& max, size_t& length) const {
    size_t i = start;
    if (i >= src_.size() || src_[i] != u'{') return false;
    i++;
    auto readNumber = [&](uint32_t& value) -> bool {
      size_t begin = i;
      uint64_t number = 0;
      while (i < src_.size() && IsDigit(src_[i])) {
        number = std::min<uint64_t>(number * 10 + (src_[i] - u'0'), 0xFFFFFFFFull);
        i++;
      }
      value = static_cast<uint32_t>(std::min<uint64_t>(number, kUnbounded - 1));
      return i > begin;
    };
    if (!readNumber(min)) return false;
    if (i < src_.size() && src_[i] == u'}') {
      max = min;
    } else if (i < src_.size() && src_[i] == u',') {
      i++;
      if (i < src_.size() && src_[i] == u'}') {
        max = kUnbounded;
      } else if (!readNumber(max)) {
        return false;
      }
      if (i >= src_.size() || src_[i] != u'}') return false;
    } else {
      return false;
    }
    length = i + 1 - start;
    return true;
  }

  bool ParseTerm(std::u16string& out, Info& info, int depth, bool startsMatch) {
    char16_t c = Peek();
    info = Info();
    if (c == u'^' || c == u'$') {
      pos_++;
      if (c == u'^') {
        out += multiline_ ? u"(?:\\A|(?<=[\\x{a}\\x{d}\\x{2028}\\x{2029}]))" : u"\\A";
      } else {
        out += multiline_ ? u"(?=[\\x{a}\\x{d}\\x{2028}\\x{2029}]|\\z)" : u"\\z";
      }
      if (QuantifierAhead()) return Fail("quantified anchor");
      return true;
    }
    if (c == u'\\' && (Peek(1) == u'b' || Peek(1) == u'B')) {
      out += Peek(1) == u'b' ? u"\\b" : u"\\B";
      pos_ += 2;
      if (QuantifierAhead()) return Fail("quantified word boundary");
      return true;
    }
    if (c == u'(' && Peek(1) == u'?') {
      bool lookahead = Peek(2) == u'=' || Peek(2) == u'!';
      bool lookbehind = Peek(2) == u'<' && (Peek(3) == u'=' || Peek(3) == u'!');
      if (lookahead || lookbehind) {
        bool negative = lookahead ? Peek(2) == u'!' : Peek(3) == u'!';
        pos_ += lookahead ? 3 : 4;
        std::u16string body;
        Info inner;
        lookaround_++;
        bool parsed = ParseDisjunction(body, inner, depth + 1, false);
        lookaround_--;
        if (!parsed) return false;
        if (Peek() != u')' || AtEnd()) return Fail("unterminated group");
        pos_++;
        if (lookbehind) {
          if (!inner.captures.empty() || !inner.backrefs.empty()) {
            return Fail("lookbehind with captures or backreferences");
          }
          if (inner.maxLength > kMaxLookbehind) return Fail("unbounded lookbehind");
        }
        out += lookahead ? (negative ? u"(?!" : u"(?=") : (negative ? u"(?<!" : u"(?<=");
        out += body;
        out += u')';
        if (QuantifierAhead()) return Fail("quantified lookaround");
        info.nullable = true;
        info.maxLength = 0;
        info.captures = inner.captures;
        info.backrefs = inner.backrefs;
        return true;
      }
    }
    std::u16string atom;
    Info atomInfo;
    int ownGroup = -1;
    bool simpleAtom = true;
    bool leadingDot = startsMatch && c == u'.';
    if (!ParseAtom(atom, atomInfo, ownGroup, simpleAtom, depth, startsMatch)) return false;
    return ParseQuantifier(out, info, atom, atomInfo, ownGroup, simpleAtom, leadingDot);
  }

  bool ParseQuantifier(std::u16string& out, Info& info, std::u16string& atom, const Info& atomInfo,
                       int ownGroup, bool simpleAtom, bool leadingDot) {
    char16_t c = Peek();
    uint32_t min = 1;
    uint32_t max = 1;
    bool quantified = true;
    if (c == u'*') {
      min = 0;
      max = kUnbounded;
      pos_++;
    } else if (c == u'+') {
      min = 1;
      max = kUnbounded;
      pos_++;
    } else if (c == u'?') {
      min = 0;
      max = 1;
      pos_++;
    } else if (c == u'{') {
      size_t length = 0;
      if (ParseBraces(pos_, min, max, length)) {
        pos_ += length;
      } else {
        quantified = false;
      }
    } else {
      quantified = false;
    }
    if (!quantified) {
      out += atom;
      info = atomInfo;
      return true;
    }
    bool lazy = false;
    if (Peek() == u'?' && !AtEnd()) {
      lazy = true;
      pos_++;
    }
    if (max != kUnbounded && min > max) return Fail("numbers out of order in quantifier");
    if (min > kMaxRepeat || (max != kUnbounded && max > kMaxRepeat)) return Fail("repeat count too large");
    // JS 让可选的那一轮匹配到空串时失败、回溯别的分支；PCRE2 则结束循环接受空串，结果可能不同。
    // 单个反向引用（如 ([，。])\1+）里没有别的分支可回溯、也不设捕获组，两边都停在同一位置，照常接手。
    // 只可选一次的 X? 也照常接手，只要 X 里除了它自己没有捕获组（X 匹配空串时它自己捕获到空串、JS 里是未定义，
    // 替换出来都是空），并且是懒惰的 ?? 或 X 的空走法排在最后：PCRE2 多出的“X 匹配空串”与跳过 X 状态相同，
    // 懒惰时它排在已经失败的跳过之后，贪婪时它紧挨在跳过之前，都不改变结果。常见于 (\B\W*)?、(^\W*)? 这类写法。
    bool optionalOnce = false;
    if (max > min && atomInfo.nullable && !atomInfo.backrefOnly) {
      bool ownCapturesOnly = true;
      for (int group : atomInfo.captures) {
        if (group != ownGroup) ownCapturesOnly = false;
      }
      optionalOnce = min == 0 && max == 1 && ownCapturesOnly && (lazy || atomInfo.emptyLast);
      if (!optionalOnce) return Fail("quantified expression can match empty");
    }
    if (max > 1) {
      // 组里引用它自己（(\1x){2}）：JS 每一轮开始时连它一起清空，引用到的是空；PCRE2 引用到的是上一轮的值。
      if (ownGroup >= 0 &&
          std::find(atomInfo.backrefs.begin(), atomInfo.backrefs.end(), ownGroup) != atomInfo.backrefs.end()) {
        return Fail("backreference to its own group inside a repeated group");
      }
      // JS 每一轮开始时清空量词内部的捕获组，PCRE2 保留上一轮的值；量词所作用的那个组本身在循环外看都是最后一轮的值。
      for (int group : atomInfo.captures) {
        if (group != ownGroup && group >= 0 && group < static_cast<int>(repeated_.size())) repeated_[group] = true;
      }
      // 第二轮起不在匹配开头，组里的 .* 不能只在行首尝试。
      StripLeadingDotMarkers(atom);
    }
    if (leadingDot && max == kUnbounded) out += kLeadingDotMarker;
    if (simpleAtom) {
      out += atom;
    } else {
      out += u"(?:";
      out += atom;
      out += u')';
    }
    if (min == 0 && max == kUnbounded) {
      out += u'*';
    } else if (min == 1 && max == kUnbounded) {
      out += u'+';
    } else if (min == 0 && max == 1) {
      out += u'?';
    } else {
      out += u'{';
      std::string minText = std::to_string(min);
      out += std::u16string(minText.begin(), minText.end());
      if (max != min) {
        out += u',';
        if (max != kUnbounded) {
          std::string text = std::to_string(max);
          out += std::u16string(text.begin(), text.end());
        }
      }
      out += u'}';
    }
    if (lazy) out += u'?';
    info = atomInfo;
    info.backrefOnly = false;
    if (!atomInfo.nullable) {
      // 懒惰且可以一轮都不要时，最先试的就是空串。
      info.emptyLast = !(lazy && min == 0);
    } else if (min == max) {
      info.emptyLast = atomInfo.emptyLast;
    } else if (optionalOnce) {
      info.emptyLast = !lazy && atomInfo.emptyLast;
    } else {
      info.emptyLast = false;
    }
    info.nullable = min == 0 || atomInfo.nullable;
    info.maxLength = MulLength(atomInfo.maxLength, max);
    return true;
  }

  bool ParseAtom(std::u16string& out, Info& info, int& ownGroup, bool& simpleAtom, int depth, bool startsMatch) {
    char16_t c = Peek();
    info.nullable = false;
    info.maxLength = 1;
    if (c == u'(') {
      return ParseGroup(out, info, ownGroup, depth, startsMatch);
    }
    if (c == u'[') {
      return ParseClass(out, simpleAtom, info);
    }
    if (c == u'.') {
      pos_++;
      info.firstAny = true;
      if (dotAll_) {
        out += u"[\\x{0}-\\x{ffff}]";
      } else {
        out += u"[^\\x{a}\\x{d}\\x{2028}\\x{2029}]";
      }
      return true;
    }
    if (c == u'\\') {
      return ParseAtomEscape(out, info);
    }
    if (c == u'*' || c == u'+' || c == u'?') return Fail("nothing to repeat");
    if (c == u'{' && QuantifierAhead()) return Fail("nothing to repeat");
    if (c == u')') return Fail("unmatched )");
    // 附录 B：']'、'{'、'}' 都是普通字符。
    pos_++;
    EmitChar(out, c);
    info.first.Add(c);
    return true;
  }

  bool ParseGroup(std::u16string& out, Info& info, int& ownGroup, int depth, bool startsMatch) {
    pos_++;  // '('
    bool capture = true;
    std::u16string name;
    if (Peek() == u'?') {
      if (Peek(1) == u':') {
        capture = false;
        pos_ += 2;
      } else if (Peek(1) == u'<') {
        pos_ += 2;
        if (!ParseGroupName(name)) return false;
      } else {
        return Fail("unsupported group");
      }
    }
    int group = -1;
    if (capture) {
      group = ++nextGroup_;
      if (group > groupCount_) return Fail("group count mismatch");
      if (!name.empty()) {
        for (const std::u16string& existing : groupNames_) {
          if (existing == name) return Fail("duplicate group name");
        }
        groupNames_[group] = name;
      }
    }
    std::u16string body;
    Info inner;
    int branches = 0;
    if (!ParseDisjunction(body, inner, depth + 1, startsMatch, &branches)) return false;
    if (AtEnd() || Peek() != u')') return Fail("unterminated group");
    pos_++;
    out += capture ? u"(" : u"(?:";
    if (WantsFirstGuard(inner, branches)) {
      AppendFirstGuard(out, inner, body);
    } else {
      out += body;
    }
    out += u')';
    info = inner;
    if (capture) {
      info.captures.push_back(group);
      ownGroup = group;
    }
    return true;
  }

  /** 分组名：ASCII 字母数字、_、$ 与非 ASCII 字符，不以数字开头；名字里写转义的不接手。 */
  bool ParseGroupName(std::u16string& name) {
    while (!AtEnd() && Peek() != u'>') {
      char16_t c = Peek();
      bool ok = IsAsciiLetter(c) || c == u'_' || c == u'$' || c >= 0x80 || (IsDigit(c) && !name.empty());
      if (!ok) return Fail("unsupported group name");
      name += c;
      pos_++;
    }
    if (AtEnd() || name.empty()) return Fail("invalid group name");
    pos_++;  // '>'
    return true;
  }

  bool ParseAtomEscape(std::u16string& out, Info& info) {
    if (!Has(1)) return Fail("\\ at end of pattern");
    char16_t c = Peek(1);
    switch (c) {
      case u'd':
      case u'D':
      case u's':
      case u'S':
      case u'w':
      case u'W': {
        pos_ += 2;
        CharSet set = c == u'd' || c == u'D' ? DigitSet() : (c == u's' || c == u'S' ? SpaceSet() : WordSet());
        if (c == u'D' || c == u'S' || c == u'W') set = set.Complement();
        EmitSet(out, set, false);
        info.first = set;
        return true;
      }
      case u'0':
        if (IsDigit(Peek(2))) return Fail("legacy octal escape");
        pos_ += 2;
        EmitChar(out, 0);
        info.first.Add(0);
        return true;
      case u'k':
        if (namedGroups_) {
          pos_ += 2;
          if (Peek() != u'<') return Fail("invalid named reference");
          pos_++;
          std::u16string name;
          while (!AtEnd() && Peek() != u'>') {
            name += Peek();
            pos_++;
          }
          if (AtEnd()) return Fail("invalid named reference");
          pos_++;
          int group = -1;
          for (size_t i = 1; i < groupNames_.size(); i++) {
            if (groupNames_[i] == name) group = static_cast<int>(i);
          }
          if (group < 0) {
            // 名字可能在后面才定义：先把整段的分组名都找出来。
            group = FindNamedGroup(name);
          }
          if (group < 0) return Fail("undefined group name");
          return EmitBackref(out, info, group);
        }
        break;
      default:
        break;
    }
    if (c >= u'1' && c <= u'9') {
      size_t i = pos_ + 1;
      uint64_t number = 0;
      while (i < src_.size() && IsDigit(src_[i])) {
        number = std::min<uint64_t>(number * 10 + (src_[i] - u'0'), 0xFFFFFFFFull);
        i++;
      }
      if (number > static_cast<uint64_t>(groupCount_)) return Fail("octal or identity escape for missing group");
      pos_ = i;
      return EmitBackref(out, info, static_cast<int>(number));
    }
    char16_t value = 0;
    size_t consumed = 2;
    if (!CharacterEscape(c, value, consumed, false)) {
      if (c == u'c') {
        // 附录 B：\c 后面不是字母时，'\' 本身是字面字符，'c' 留给下一个原子。
        pos_ += 1;
        EmitChar(out, u'\\');
        info.first.Add(u'\\');
        return true;
      }
      return false;
    }
    pos_ += consumed;
    EmitChar(out, value);
    info.first.Add(value);
    return true;
  }

  int FindNamedGroup(const std::u16string& name) const {
    // 与 PreScan 同样的扫描，按出现顺序给捕获组编号，找名字相同的那个。
    bool inClass = false;
    int index = 0;
    for (size_t i = 0; i < src_.size(); i++) {
      char16_t c = src_[i];
      if (c == u'\\') {
        i++;
        continue;
      }
      if (inClass) {
        if (c == u']') inClass = false;
        continue;
      }
      if (c == u'[') {
        inClass = true;
        continue;
      }
      if (c != u'(') continue;
      if (i + 1 >= src_.size() || src_[i + 1] != u'?') {
        index++;
      } else if (i + 2 < src_.size() && src_[i + 2] == u'<' && i + 3 < src_.size() && src_[i + 3] != u'=' &&
                 src_[i + 3] != u'!') {
        index++;
        size_t end = i + 3;
        while (end < src_.size() && src_[end] != u'>') end++;
        if (end < src_.size() && src_.substr(i + 3, end - i - 3) == name) return index;
      }
    }
    return -1;
  }

  bool EmitBackref(std::u16string& out, Info& info, int group) {
    std::string text = std::to_string(group);
    out += u"\\g{";
    out += std::u16string(text.begin(), text.end());
    out += u'}';
    info.nullable = true;
    info.backrefOnly = true;
    info.firstAny = true;
    info.maxLength = kUnbounded;
    info.backrefs.push_back(group);
    return true;
  }

  /**
   * 单字符转义（类内外共用）：\f \n \r \t \v、\cX、\xHH、\uHHHH 和附录 B 的“身份转义”。
   * c 是 '\' 后面的字符；成功时 value 是字符，consumed 是连同 '\' 一共用掉的码元数。
   * 返回 false 且没有原因时，表示 \c 后面不是控制字母（由调用方按附录 B 处理）。
   */
  bool CharacterEscape(char16_t c, char16_t& value, size_t& consumed, bool inClass) {
    consumed = 2;
    switch (c) {
      case u'f':
        value = 0x0C;
        return true;
      case u'n':
        value = 0x0A;
        return true;
      case u'r':
        value = 0x0D;
        return true;
      case u't':
        value = 0x09;
        return true;
      case u'v':
        value = 0x0B;
        return true;
      case u'c': {
        char16_t letter = Peek(2);
        bool ok = IsAsciiLetter(letter) || (inClass && (IsDigit(letter) || letter == u'_'));
        if (!Has(2) || !ok) return false;
        value = static_cast<char16_t>(letter % 32);
        consumed = 3;
        return true;
      }
      case u'x': {
        int high = HexValue(Peek(2));
        int low = HexValue(Peek(3));
        if (Has(3) && high >= 0 && low >= 0) {
          value = static_cast<char16_t>(high * 16 + low);
          consumed = 4;
        } else {
          value = u'x';
        }
        return true;
      }
      case u'u': {
        int digits[4];
        bool ok = Has(5);
        for (int i = 0; ok && i < 4; i++) {
          digits[i] = HexValue(Peek(2 + i));
          ok = digits[i] >= 0;
        }
        if (ok) {
          value = static_cast<char16_t>((digits[0] << 12) | (digits[1] << 8) | (digits[2] << 4) | digits[3]);
          consumed = 6;
        } else {
          value = u'u';
        }
        return true;
      }
      case u'k':
        if (namedGroups_) return Fail("\\k in character class");
        value = c;
        return true;
      default:
        value = c;
        return true;
    }
  }

  bool ParseClassAtom(ClassAtom& atom) {
    char16_t c = Peek();
    if (c != u'\\') {
      atom.c = c;
      pos_++;
      return true;
    }
    if (!Has(1)) return Fail("\\ at end of pattern");
    char16_t e = Peek(1);
    switch (e) {
      case u'd':
      case u'D':
      case u's':
      case u'S':
      case u'w':
      case u'W': {
        CharSet set = e == u'd' || e == u'D' ? DigitSet() : (e == u's' || e == u'S' ? SpaceSet() : WordSet());
        if (e == u'D' || e == u'S' || e == u'W') set = set.Complement();
        atom.isSet = true;
        atom.set = set;
        pos_ += 2;
        return true;
      }
      case u'b':
        atom.c = 0x08;
        pos_ += 2;
        return true;
      case u'-':
        atom.c = u'-';
        pos_ += 2;
        return true;
      default:
        break;
    }
    if (IsDigit(e)) {
      if (e == u'0' && !IsDigit(Peek(2))) {
        atom.c = 0;
        pos_ += 2;
        return true;
      }
      return Fail("legacy octal escape in class");
    }
    char16_t value = 0;
    size_t consumed = 2;
    if (!CharacterEscape(e, value, consumed, true)) {
      if (!reason_.empty()) return false;
      // 附录 B：类里 \c 后面不是控制字母时，'\' 是字面字符，'c' 另算一项。
      atom.c = u'\\';
      pos_ += 1;
      return true;
    }
    atom.c = value;
    pos_ += consumed;
    return true;
  }

  bool ParseClass(std::u16string& out, bool& simpleAtom, Info& info) {
    pos_++;  // '['
    bool negate = false;
    if (Peek() == u'^' && !AtEnd()) {
      negate = true;
      pos_++;
    }
    CharSet set;
    while (true) {
      if (AtEnd()) return Fail("unterminated character class");
      if (Peek() == u']') {
        pos_++;
        break;
      }
      ClassAtom first;
      if (!ParseClassAtom(first)) return false;
      if (Peek() == u'-' && Has(1) && Peek(1) != u']') {
        pos_++;  // '-'
        ClassAtom second;
        if (!ParseClassAtom(second)) return false;
        if (first.isSet || second.isSet) {
          // 附录 B：一端是 \d 这类整组时，'-' 是普通字符。
          if (first.isSet) set.AddSet(first.set); else set.Add(first.c);
          set.Add(u'-');
          if (second.isSet) set.AddSet(second.set); else set.Add(second.c);
          continue;
        }
        if (first.c > second.c) return Fail("range out of order in character class");
        set.Add(first.c, second.c);
        continue;
      }
      if (first.isSet) set.AddSet(first.set); else set.Add(first.c);
    }
    set.Normalize();
    // 空集写成 (?!)，带量词时要包一层。
    simpleAtom = negate || !set.ranges().empty();
    EmitSet(out, set, negate);
    info.first = negate ? set.Complement() : set;
    return true;
  }

  std::u16string_view src_;
  bool ignoreCase_;
  bool multiline_;
  bool dotAll_;
  size_t pos_ = 0;
  int groupCount_ = 0;
  int nextGroup_ = 0;
  bool namedGroups_ = false;
  int lookaround_ = 0;
  std::vector<std::u16string> groupNames_;
  std::vector<bool> repeated_;
  std::string reason_;
};

}  // namespace

int64_t NowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
}

struct Regex::Impl {
  pcre2_code_16* code = nullptr;
  pcre2_match_context_16* matchContext = nullptr;
  std::u16string translated;
  int groupCount = 0;
  bool namedGroups = false;
  bool ignoreCase = false;
  std::vector<std::u16string> groupNames;
  std::vector<bool> repeated;

  ~Impl() {
    if (matchContext) pcre2_match_context_free_16(matchContext);
    if (code) pcre2_code_free_16(code);
  }

  int NamedGroup(std::u16string_view name) const {
    for (size_t i = 1; i < groupNames.size(); i++) {
      if (!groupNames[i].empty() && groupNames[i] == name) return static_cast<int>(i);
    }
    return -1;
  }
};

Regex::Regex(std::unique_ptr<Impl> impl) : impl_(std::move(impl)) {}
Regex::~Regex() = default;

const std::u16string& Regex::Translated() const { return impl_->translated; }

std::shared_ptr<const Regex> Regex::Compile(std::u16string_view source, std::string_view flags, std::string& reason) {
  bool ignoreCase = false;
  bool multiline = false;
  bool dotAll = false;
  // g/y 由 BudgetedRegexReplace 去掉后重加，重复无所谓；其余标志重复时 JS 构造会报错，同样不接手。
  std::string seen;
  for (char flag : flags) {
    if (flag != 'g' && flag != 'y') {
      if (seen.find(flag) != std::string::npos) {
        reason = std::string("duplicate flag ") + flag;
        return nullptr;
      }
      seen += flag;
    }
    switch (flag) {
      case 'g':
      case 'y':
      case 'd':
        break;
      case 'i':
        ignoreCase = true;
        break;
      case 'm':
        multiline = true;
        break;
      case 's':
        dotAll = true;
        break;
      default:
        reason = std::string("unsupported flag ") + flag;
        return nullptr;
    }
  }
  if (source.size() > kMaxPatternLength) {
    reason = "pattern too long";
    return nullptr;
  }
  Parser parser(source, ignoreCase, multiline, dotAll);
  auto impl = std::make_unique<Impl>();
  if (!parser.Run(impl->translated, reason)) return nullptr;
  impl->ignoreCase = ignoreCase;
  impl->groupCount = parser.groupCount();
  impl->namedGroups = parser.hasNamedGroups();
  impl->groupNames = parser.groupNames();
  impl->repeated = parser.repeated();

  uint32_t options =
      PCRE2_USE_OFFSET_LIMIT | PCRE2_MATCH_UNSET_BACKREF | PCRE2_NEVER_UTF | PCRE2_NEVER_BACKSLASH_C;
  uint32_t extra = PCRE2_EXTRA_NEVER_CALLOUT;
  if (ignoreCase) {
    // 大小写按 Unicode 规则折叠（JS 非 u 模式也认非 ASCII 字母的大小写），但 ASCII 与非 ASCII 不互认（ſ≠s、K≠k），
    // \b 仍只认 ASCII 单词字符。
    options |= PCRE2_CASELESS | PCRE2_UCP;
    extra |= PCRE2_EXTRA_CASELESS_RESTRICT | PCRE2_EXTRA_ASCII_BSD | PCRE2_EXTRA_ASCII_BSS | PCRE2_EXTRA_ASCII_BSW |
             PCRE2_EXTRA_ASCII_POSIX | PCRE2_EXTRA_ASCII_DIGIT;
  }
  pcre2_compile_context_16* compileContext = pcre2_compile_context_create_16(nullptr);
  if (!compileContext) {
    reason = "out of memory";
    return nullptr;
  }
  pcre2_set_compile_extra_options_16(compileContext, extra);
  pcre2_set_max_varlookbehind_16(compileContext, kMaxLookbehind);
  int errorCode = 0;
  PCRE2_SIZE errorOffset = 0;
  impl->code = pcre2_compile_16(reinterpret_cast<PCRE2_SPTR16>(impl->translated.data()), impl->translated.size(),
                                options, &errorCode, &errorOffset, compileContext);
  pcre2_compile_context_free_16(compileContext);
  if (!impl->code) {
    PCRE2_UCHAR16 message[256];
    int length = pcre2_get_error_message_16(errorCode, message, 256);
    reason = "pcre2: ";
    for (int i = 0; i < length; i++) reason += static_cast<char>(message[i] < 0x80 ? message[i] : '?');
    return nullptr;
  }
  uint32_t captureCount = 0;
  pcre2_pattern_info_16(impl->code, PCRE2_INFO_CAPTURECOUNT, &captureCount);
  if (static_cast<int>(captureCount) != impl->groupCount) {
    reason = "capture count mismatch";
    return nullptr;
  }
  impl->matchContext = pcre2_match_context_create_16(nullptr);
  if (!impl->matchContext) {
    reason = "out of memory";
    return nullptr;
  }
  pcre2_set_match_limit_16(impl->matchContext, kMatchLimit);
  pcre2_set_depth_limit_16(impl->matchContext, kMatchLimit);
  pcre2_set_heap_limit_16(impl->matchContext, kHeapLimitKiB);
  return std::shared_ptr<const Regex>(new Regex(std::move(impl)));
}

namespace {

using Piece = ReplacementPiece;

/** 按 GetSubstitution 的规则拆开替换串。 */
std::vector<Piece> ParseReplacement(std::u16string_view replacement, int groupCount, bool namedGroups,
                                    const std::function<int(std::u16string_view)>& namedGroup) {
  std::vector<Piece> pieces;
  auto literal = [&](size_t start, size_t length) {
    if (length == 0) return;
    if (!pieces.empty() && pieces.back().kind == 0 && pieces.back().start + pieces.back().length == start) {
      pieces.back().length += length;
    } else {
      Piece piece;
      piece.start = start;
      piece.length = length;
      pieces.push_back(piece);
    }
  };
  size_t i = 0;
  while (i < replacement.size()) {
    char16_t c = replacement[i];
    if (c != u'$' || i + 1 >= replacement.size()) {
      literal(i, 1);
      i++;
      continue;
    }
    char16_t next = replacement[i + 1];
    Piece piece;
    if (next == u'$') {
      literal(i, 1);
      i += 2;
      continue;
    }
    if (next == u'&' || next == u'`' || next == u'\'') {
      piece.kind = next == u'&' ? 1 : (next == u'`' ? 2 : 3);
      pieces.push_back(piece);
      i += 2;
      continue;
    }
    if (IsDigit(next)) {
      int one = next - u'0';
      bool twoDigits = i + 2 < replacement.size() && IsDigit(replacement[i + 2]);
      int two = twoDigits ? one * 10 + (replacement[i + 2] - u'0') : -1;
      if (twoDigits && two >= 1 && two <= groupCount) {
        piece.kind = 4;
        piece.group = two;
        pieces.push_back(piece);
        i += 3;
      } else if (one >= 1 && one <= groupCount) {
        piece.kind = 4;
        piece.group = one;
        pieces.push_back(piece);
        i += 2;
      } else {
        literal(i, 1);
        i++;
      }
      continue;
    }
    if (next == u'<' && namedGroups) {
      size_t close = replacement.find(u'>', i + 2);
      if (close == std::u16string_view::npos) {
        literal(i, 1);
        i++;
        continue;
      }
      int group = namedGroup(replacement.substr(i + 2, close - i - 2));
      if (group < 0) {
        piece.kind = 5;
      } else {
        piece.kind = 4;
        piece.group = group;
      }
      pieces.push_back(piece);
      i = close + 1;
      continue;
    }
    literal(i, 1);
    i++;
  }
  return pieces;
}

}  // namespace

bool Regex::ReplacementSupported(std::u16string_view replacement, std::string& reason) const {
  if (replacement.find(u'$') == std::u16string_view::npos) return true;
  const Impl& impl = *impl_;
  std::vector<Piece> pieces = ParseReplacement(replacement, impl.groupCount, impl.namedGroups,
                                               [&](std::u16string_view name) { return impl.NamedGroup(name); });
  for (const Piece& piece : pieces) {
    if (piece.kind == 4 && piece.group < static_cast<int>(impl.repeated.size()) && impl.repeated[piece.group]) {
      reason = "replacement refers to a capture inside a repeated group";
      return false;
    }
  }
  return true;
}

bool Regex::SubjectSupported(std::u16string_view subject, std::string& reason) const {
  if (impl_->ignoreCase && HasCaselessUnsafe(subject)) {
    reason = "text has letters whose case-insensitive matching differs";
    return false;
  }
  return true;
}

ReplaceStatus Regex::Replace(std::u16string_view subject, std::u16string_view replacement, int64_t deadlineMs,
                             std::u16string& out, std::string& error) const {
  if (!SubjectSupported(subject, error)) return ReplaceStatus::kUnsupported;
  Replacer replacer(*this, replacement);
  return replacer.Run(subject, deadlineMs, out, error);
}

Regex::Matcher::Matcher(const Regex& regex) : regex_(regex) {
  const Impl& impl = *regex.impl_;
  data_ = pcre2_match_data_create_from_pattern_16(impl.code, nullptr);
  // 各自一份匹配上下文：回溯上限要按本次的剩余时间调高，编译好的规则在线程间共用、不能改。
  context_ = pcre2_match_context_copy_16(impl.matchContext);
  matchLimit_ = kMatchLimit;
}

Regex::Matcher::~Matcher() {
  if (data_) pcre2_match_data_free_16(static_cast<pcre2_match_data_16*>(data_));
  if (context_) pcre2_match_context_free_16(static_cast<pcre2_match_context_16*>(context_));
}

ReplaceStatus Regex::Matcher::Next(std::u16string_view subject, size_t position, int64_t deadlineMs, bool& found,
                                   std::string& error) {
  found = false;
  pcre2_match_data_16* data = static_cast<pcre2_match_data_16*>(data_);
  pcre2_match_context_16* context = static_cast<pcre2_match_context_16*>(context_);
  if (!data || !context) {
    error = "out of memory";
    return ReplaceStatus::kTimeout;
  }
  const PCRE2_SPTR16 text = reinterpret_cast<PCRE2_SPTR16>(subject.data());
  const size_t length = subject.size();
  // PCRE2 的回溯上限是按起点算的：每个起点都很慢、又都不超限时，一次调用会把整段的起点试完才返回，几千字的一行就能
  // 超出预算几十倍。所以一次只试一小段起点（命中可以越过这一段，前后文也照常看得到），没命中就看一次截止时间再往后试。
  size_t window = kFirstWindow;
  while (true) {
    const int64_t callStartedAt = NowMs();
    const size_t lastStart = length - position > window ? position + window : length;
    pcre2_set_offset_limit_16(context, lastStart);
    int rc = pcre2_match_16(regex_.impl_->code, text, length, position, 0, data, context);
    if (rc == PCRE2_ERROR_NOMATCH) {
      if (lastStart >= length) return ReplaceStatus::kOk;
      const int64_t now = NowMs();
      if (now > deadlineMs) {
        error = "deadline";
        return ReplaceStatus::kTimeout;
      }
      const int64_t took = now - callStartedAt;
      if (took > kWindowSlowMs) {
        window = std::max<size_t>(1, window / 4);
      } else if (took < kWindowFastMs) {
        window = std::min(window * 2, kMaxWindow);
      }
      position = lastStart + 1;
      continue;
    }
    if (rc == PCRE2_ERROR_MATCHLIMIT || rc == PCRE2_ERROR_DEPTHLIMIT) {
      // 某个起点回溯超过了上限。ArkTS 只按时间放弃，这里也一样：按这次的速度估出剩余时间里还能走多少步，
      // 调高上限从同一位置重来一次；剩余时间不够多走、或调高后仍超限（时间也就用完了），才按超时处理。
      const int64_t now = NowMs();
      const int64_t remaining = deadlineMs - now;
      const uint64_t elapsed = static_cast<uint64_t>(std::max<int64_t>(1, now - callStartedAt));
      const uint64_t affordable = remaining > 0 ? matchLimit_ * static_cast<uint64_t>(remaining) / elapsed : 0;
      if (affordable <= matchLimit_ || matchLimit_ >= kMaxMatchLimit) {
        error = "match limit";
        return ReplaceStatus::kTimeout;
      }
      matchLimit_ = static_cast<uint32_t>(std::min<uint64_t>(affordable, kMaxMatchLimit));
      pcre2_set_match_limit_16(context, matchLimit_);
      pcre2_set_depth_limit_16(context, matchLimit_);
      continue;
    }
    if (rc == PCRE2_ERROR_HEAPLIMIT || rc == PCRE2_ERROR_NOMEMORY) {
      error = "match memory limit";
      return ReplaceStatus::kTimeout;
    }
    if (rc <= 0) {
      error = "pcre2 match error " + std::to_string(rc);
      return ReplaceStatus::kUnsupported;
    }
    const PCRE2_SIZE* ovector = pcre2_get_ovector_pointer_16(data);
    if (ovector[0] < position || ovector[1] < ovector[0] || ovector[1] > length) {
      error = "unexpected match bounds";
      return ReplaceStatus::kUnsupported;
    }
    groups_ = rc;
    start_ = ovector[0];
    end_ = ovector[1];
    found = true;
    return ReplaceStatus::kOk;
  }
}

bool Regex::Matcher::Group(int group, size_t& start, size_t& end) const {
  if (group < 0 || group >= groups_) return false;
  const PCRE2_SIZE* ovector = pcre2_get_ovector_pointer_16(static_cast<pcre2_match_data_16*>(data_));
  PCRE2_SIZE groupStart = ovector[2 * group];
  PCRE2_SIZE groupEnd = ovector[2 * group + 1];
  if (groupStart == PCRE2_UNSET || groupEnd == PCRE2_UNSET || groupEnd < groupStart) return false;
  start = groupStart;
  end = groupEnd;
  return true;
}

Regex::Replacer::Replacer(const Regex& regex, std::u16string_view replacement)
    : regex_(regex), replacement_(replacement), matcher_(regex) {
  const Impl& impl = *regex.impl_;
  plain_ = replacement.find(u'$') == std::u16string_view::npos;
  if (!plain_) {
    pieces_ = ParseReplacement(replacement, impl.groupCount, impl.namedGroups,
                               [&](std::u16string_view name) { return impl.NamedGroup(name); });
  }
}

Regex::Replacer::~Replacer() = default;

ReplaceStatus Regex::Replacer::Run(std::u16string_view subject, int64_t deadlineMs, std::u16string& out,
                                   std::string& error) {
  const std::u16string_view replacement = replacement_;
  const bool plainReplacement = plain_;
  const std::vector<Piece>& pieces = pieces_;
  out.clear();
  const size_t length = subject.size();
  size_t last = 0;
  size_t position = 0;
  uint32_t attempts = 0;
  ReplaceStatus status = ReplaceStatus::kOk;
  while (position <= length) {
    if ((++attempts & 63) == 0 && NowMs() > deadlineMs) {
      status = ReplaceStatus::kTimeout;
      break;
    }
    bool found = false;
    status = matcher_.Next(subject, position, deadlineMs, found, error);
    if (status != ReplaceStatus::kOk || !found) break;
    const size_t start = matcher_.start();
    const size_t end = matcher_.end();
    out.append(subject.data() + last, start - last);
    if (plainReplacement) {
      out.append(replacement.data(), replacement.size());
    } else {
      for (const Piece& piece : pieces) {
        switch (piece.kind) {
          case 0:
            out.append(replacement.data() + piece.start, piece.length);
            break;
          case 1:
            out.append(subject.data() + start, end - start);
            break;
          case 2:
            out.append(subject.data(), start);
            break;
          case 3:
            out.append(subject.data() + end, length - end);
            break;
          case 4: {
            size_t groupStart = 0;
            size_t groupEnd = 0;
            if (matcher_.Group(piece.group, groupStart, groupEnd)) {
              out.append(subject.data() + groupStart, groupEnd - groupStart);
            }
            break;
          }
          default:
            break;
        }
      }
    }
    last = end;
    position = end == start ? end + 1 : end;
    if (out.size() > kMaxOutput) {
      error = "output too large";
      status = ReplaceStatus::kTimeout;
      break;
    }
  }
  if (status != ReplaceStatus::kOk) {
    out.clear();
    return status;
  }
  if (last < length) out.append(subject.data() + last, length - last);
  return ReplaceStatus::kOk;
}

ReplaceStatus Regex::FindRanges(std::u16string_view subject, size_t from, size_t acceptEnd, int64_t deadlineMs,
                                std::vector<int32_t>& ranges, size_t& next, std::string& error) const {
  ranges.clear();
  next = from;
  if (!SubjectSupported(subject, error)) return ReplaceStatus::kUnsupported;
  if (subject.size() > static_cast<size_t>(INT32_MAX) - 1) {
    error = "text too long";
    return ReplaceStatus::kUnsupported;
  }
  Matcher matcher(*this);
  const size_t length = subject.size();
  size_t position = from;
  uint32_t attempts = 0;
  // 与 JS 相同：lastIndex 超过文本长度时 exec 不再找；空命中后 lastIndex 往后挪一个码元。
  while (position <= length) {
    if ((++attempts & 63) == 0 && NowMs() > deadlineMs) return ReplaceStatus::kTimeout;
    bool found = false;
    ReplaceStatus status = matcher.Next(subject, position, deadlineMs, found, error);
    if (status != ReplaceStatus::kOk) {
      ranges.clear();
      return status;
    }
    if (!found) break;
    const size_t start = matcher.start();
    const size_t end = matcher.end();
    if (start >= acceptEnd) break;
    if (end > start) {
      ranges.push_back(static_cast<int32_t>(start));
      ranges.push_back(static_cast<int32_t>(end));
      next = end;
      position = end;
    } else {
      next = start + 1;
      if (start >= length) break;
      position = start + 1;
    }
  }
  return NowMs() > deadlineMs ? ReplaceStatus::kTimeout : ReplaceStatus::kOk;
}

ReplaceStatus BudgetedReplace(const Regex& regex, std::u16string_view text, std::u16string_view replacement,
                              bool acrossLines, int64_t deadlineMs, std::u16string& out, std::string& error) {
  out.clear();
  if (text.empty()) return ReplaceStatus::kOk;
  if (!regex.SubjectSupported(text, error)) return ReplaceStatus::kUnsupported;
  Regex::Replacer replacer(regex, replacement);
  if (text.size() <= kNativeChunkLimit || acrossLines) {
    if (NowMs() > deadlineMs) return ReplaceStatus::kTimeout;
    return replacer.Run(text, deadlineMs, out, error);
  }
  std::u16string line;
  size_t start = 0;
  while (start <= text.size()) {
    size_t end = text.find(u'\n', start);
    if (end == std::u16string_view::npos) end = text.size();
    if (NowMs() > deadlineMs) {
      out.clear();
      return ReplaceStatus::kTimeout;
    }
    ReplaceStatus status = replacer.Run(text.substr(start, end - start), deadlineMs, line, error);
    if (status != ReplaceStatus::kOk) {
      out.clear();
      return status;
    }
    if (start > 0) out += u'\n';
    out += line;
    if (out.size() > kMaxOutput) {
      out.clear();
      error = "output too large";
      return ReplaceStatus::kTimeout;
    }
    start = end + 1;
  }
  return ReplaceStatus::kOk;
}

namespace {

struct CacheEntry {
  std::shared_ptr<const Regex> regex;
  std::string reason;
  std::list<std::u16string>::iterator order;
};

constexpr size_t kCacheSize = 256;

struct U16Hash {
  size_t operator()(const std::u16string& value) const {
    return std::hash<std::u16string_view>()(std::u16string_view(value));
  }
};

std::mutex g_cacheMutex;
std::unordered_map<std::u16string, CacheEntry, U16Hash> g_cache;
std::list<std::u16string> g_cacheOrder;

}  // namespace

std::shared_ptr<const Regex> CachedCompile(std::u16string_view source, std::string_view flags, std::string& reason) {
  std::u16string key(flags.begin(), flags.end());
  key += u'\x01';
  key.append(source.data(), source.size());
  {
    std::lock_guard<std::mutex> lock(g_cacheMutex);
    auto found = g_cache.find(key);
    if (found != g_cache.end()) {
      g_cacheOrder.splice(g_cacheOrder.begin(), g_cacheOrder, found->second.order);
      reason = found->second.reason;
      return found->second.regex;
    }
  }
  std::string compileReason;
  std::shared_ptr<const Regex> regex = Regex::Compile(source, flags, compileReason);
  std::lock_guard<std::mutex> lock(g_cacheMutex);
  auto found = g_cache.find(key);
  if (found == g_cache.end()) {
    g_cacheOrder.push_front(key);
    CacheEntry entry;
    entry.regex = regex;
    entry.reason = compileReason;
    entry.order = g_cacheOrder.begin();
    g_cache.emplace(key, std::move(entry));
    while (g_cache.size() > kCacheSize) {
      g_cache.erase(g_cacheOrder.back());
      g_cacheOrder.pop_back();
    }
  }
  reason = compileReason;
  return regex;
}

}  // namespace jsregex
