// 用 PCRE2（16 位、不开 JIT）执行 JavaScript 正则替换，结果与 ArkTS 的 String.prototype.replace 一致。
//
// 规则先按 JS 语法（非 u 模式，含附录 B 的宽松写法）完整解析，再逐个原子翻译成不会被 PCRE2 另作解释的写法：
// 字面字符一律写成 \x{…}，\s \d \w 与 . 展开成明确的字符集，^ $ 按 m 标志改写成断言。PCRE2 与 JS 语义不同、
// 又没法改写的写法不接手（Compile 返回空并给出原因），调用方退回 ArkTS：
// - u、v 标志；八进制转义与指向不存在分组的 \N；分组名里的转义；同名分组；(?i:) 这类局部标志；
// - 量词后跟在断言上；可以匹配空串、且还有可选轮次的量词（JS 让空的那一轮失败，PCRE2 让循环结束），
//   只可选一次、里面没有别的捕获组的 (\W*)? 这类除外；
// - 被 \N 引用、又套在可重复多次的量词里面的捕获组（JS 每轮清空，PCRE2 保留上一轮的值），可重复的组里引用它自己；
//   替换串引用这类分组时由 ReplacementSupported 拒绝；
// - 含捕获组或反向引用、或长度没有上限的后行断言；
// - 忽略大小写、而正文里有两边大小写规则不同的少数字母（Å 符号、ẞ、带下加 iota 的希腊字母等）时，这一次替换。
//
// 改写时另加两道不改变结果的检查，弥补 PCRE2 只对 0–255 的码元做起点筛选：多分支的组前先看第一个码元，
// 匹配开头的 .* 只在行首或查找起点尝试。某个起点回溯超过初始上限时，按剩余时间放宽上限，与 ArkTS 一样只按时间放弃。
#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace jsregex {

/** 规则（JS 写法）最长多少 UTF-16 码元。从安卓写法转来的规则会把每个 \w、\W 展开成两千多码元的字符集，常见的有一两万。 */
constexpr size_t kMaxPatternLength = 64 * 1024;

/** 替换串拆开后的一段：kind 0 字面文字（start/length），1 整个匹配，2 匹配前，3 匹配后，4 分组 group，5 空。 */
struct ReplacementPiece {
  int kind = 0;
  size_t start = 0;
  size_t length = 0;
  int group = 0;
};

enum class ReplaceStatus {
  kOk = 0,
  /** 超过截止时间（单个起点回溯太多时按剩余时间放宽上限，仍超出才算）或内存上限：调用方保留原文，与 ArkTS 超出预算时相同。 */
  kTimeout = 1,
  /** 这条规则或替换串不接手：调用方改用 ArkTS 执行。 */
  kUnsupported = 2,
};

int64_t NowMs();

class Regex {
 public:
  /** 解析并编译；不接手或语法错误时返回空，reason 写明原因。 */
  static std::shared_ptr<const Regex> Compile(std::u16string_view source, std::string_view flags,
                                              std::string& reason);
  ~Regex();
  Regex(const Regex&) = delete;
  Regex& operator=(const Regex&) = delete;

  /** 替换串里的 $n、$<name> 是否都能照 JS 展开（见文件头）。 */
  bool ReplacementSupported(std::u16string_view replacement, std::string& reason) const;

  /** 忽略大小写的规则遇到两边大小写规则不同的字母时返回 false（见 js_regex.cpp 的 kCaselessUnsafe）。 */
  bool SubjectSupported(std::u16string_view subject, std::string& reason) const;

  /** 对整段 subject 做 JS 全局替换（等同 subject.replace(/…/g, replacement)）。 */
  ReplaceStatus Replace(std::u16string_view subject, std::u16string_view replacement, int64_t deadlineMs,
                        std::u16string& out, std::string& error) const;

  /**
   * 等同带 g 的 JS 正则从 lastIndex = from 起反复 exec（阅读页强调规则的 ReaderRegexRuleHits.regexRanges）：
   * 起点在 acceptEnd 之前的命中依次处理，非空命中的 [起, 止) 放进 ranges；next 是之后该从哪接着找——最后一处
   * 非空命中的终点、空命中的下一个位置，一处都没有时是 from。超过截止时间返回 kTimeout。
   */
  ReplaceStatus FindRanges(std::u16string_view subject, size_t from, size_t acceptEnd, int64_t deadlineMs,
                           std::vector<int32_t>& ranges, size_t& next, std::string& error) const;

  /** 翻译后交给 PCRE2 的写法，测试用。 */
  const std::u16string& Translated() const;

  /**
   * 在同一条规则上一次次找下一处命中。匹配缓冲只分配一次；回溯上限从 1000 万步起，某个起点超过时按剩余时间放宽
   * 后重试（与 ArkTS 一样只按时间放弃），放宽后的上限沿用到之后的查找。
   */
  class Matcher {
   public:
    explicit Matcher(const Regex& regex);
    ~Matcher();
    Matcher(const Matcher&) = delete;
    Matcher& operator=(const Matcher&) = delete;
    /**
     * 从 position 起找下一处命中。找到时 found 为 true，start()/end()/Group() 可用；没有命中时 found 为 false；
     * 两种情况都返回 kOk。超过截止时间或匹配内存上限返回 kTimeout，PCRE2 报错返回 kUnsupported。
     */
    ReplaceStatus Next(std::u16string_view subject, size_t position, int64_t deadlineMs, bool& found,
                       std::string& error);
    size_t start() const { return start_; }
    size_t end() const { return end_; }
    /** 第 group 组上一次的范围；没有参与匹配时返回 false。 */
    bool Group(int group, size_t& start, size_t& end) const;

   private:
    const Regex& regex_;
    void* data_ = nullptr;
    void* context_ = nullptr;
    uint32_t matchLimit_ = 0;
    int groups_ = 0;
    size_t start_ = 0;
    size_t end_ = 0;
  };

  /** 同一条替换串反复用于多段文本（按行替换）时，替换串只拆一次、匹配缓冲只分配一次。 */
  class Replacer {
   public:
    Replacer(const Regex& regex, std::u16string_view replacement);
    ~Replacer();
    Replacer(const Replacer&) = delete;
    Replacer& operator=(const Replacer&) = delete;
    ReplaceStatus Run(std::u16string_view subject, int64_t deadlineMs, std::u16string& out, std::string& error);

   private:
    const Regex& regex_;
    std::u16string_view replacement_;
    bool plain_ = true;
    std::vector<ReplacementPiece> pieces_;
    Matcher matcher_;
  };

 private:
  struct Impl;
  explicit Regex(std::unique_ptr<Impl> impl);
  std::unique_ptr<Impl> impl_;
};

/**
 * 与 BudgetedRegexReplace.replace 的分段方式相同：不超过 256 个字符或 acrossLines 时整段替换，否则按 '\n' 分行
 * 各自替换后再用 '\n' 连起来（规则看不到别的行）。acrossLines 由调用方用 BudgetedRegexReplace.canMatchAcrossLines 算。
 */
ReplaceStatus BudgetedReplace(const Regex& regex, std::u16string_view text, std::u16string_view replacement,
                              bool acrossLines, int64_t deadlineMs, std::u16string& out, std::string& error);

/** 带缓存的 Compile：同一 source+flags 只解析编译一次，多线程共用。 */
std::shared_ptr<const Regex> CachedCompile(std::u16string_view source, std::string_view flags, std::string& reason);

}  // namespace jsregex
