// native-regex-check.mjs 的命令行驱动：把一批替换作业交给 js_regex（与 libsourceregex.so 同一份源码）。
//
// 输入（小端）：u32 作业数；每个作业依次是 source、flags、replacement、text 四个字符串、u8 acrossLines、
// u32 时间预算（毫秒）、u8 种类（0 替换、1 找命中）、u32 from、u32 acceptEnd（后两个只对找命中有用）。
// 字符串一律是 u32 长度 + 内容：source/replacement/text 是 UTF-16 码元，flags 是 ASCII 字节。
// 输出：每个作业 u8 状态（0 成功、1 超出预算、2 不接手）。成功时替换跟 UTF-16 结果，找命中跟 u32 next、
// u32 个数和这么多个 u32（依次是各处命中的起、止）；不成功时跟 ASCII 原因。再跟翻译后的 PCRE2 写法
// （UTF-16，不接手时为空）。
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>
#include <vector>

#include "js_regex.h"

namespace {

struct Reader {
  std::vector<unsigned char> bytes;
  size_t pos = 0;
  uint32_t U32() {
    uint32_t value = 0;
    for (int i = 0; i < 4; i++) value |= static_cast<uint32_t>(bytes.at(pos++)) << (8 * i);
    return value;
  }
  std::u16string U16() {
    uint32_t length = U32();
    std::u16string value(length, u'\0');
    for (uint32_t i = 0; i < length; i++) {
      value[i] = static_cast<char16_t>(bytes.at(pos) | (bytes.at(pos + 1) << 8));
      pos += 2;
    }
    return value;
  }
  std::string Ascii() {
    uint32_t length = U32();
    std::string value(bytes.begin() + pos, bytes.begin() + pos + length);
    pos += length;
    return value;
  }
};

void PutU32(std::string& out, uint32_t value) {
  for (int i = 0; i < 4; i++) out += static_cast<char>((value >> (8 * i)) & 0xFF);
}

void PutU16(std::string& out, const std::u16string& value) {
  PutU32(out, static_cast<uint32_t>(value.size()));
  for (char16_t c : value) {
    out += static_cast<char>(c & 0xFF);
    out += static_cast<char>(c >> 8);
  }
}

void PutAscii(std::string& out, const std::string& value) {
  PutU32(out, static_cast<uint32_t>(value.size()));
  out += value;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc != 3) {
    std::cerr << "usage: js_regex_driver <jobs> <results>\n";
    return 2;
  }
  std::ifstream input(argv[1], std::ios::binary);
  Reader reader;
  reader.bytes.assign(std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>());
  uint32_t count = reader.U32();
  std::string out;
  for (uint32_t job = 0; job < count; job++) {
    std::u16string source = reader.U16();
    std::string flags = reader.Ascii();
    std::u16string replacement = reader.U16();
    std::u16string text = reader.U16();
    bool acrossLines = reader.bytes.at(reader.pos++) != 0;
    uint32_t budgetMs = reader.U32();
    bool find = reader.bytes.at(reader.pos++) != 0;
    uint32_t from = reader.U32();
    uint32_t acceptEnd = reader.U32();
    std::string reason;
    std::shared_ptr<const jsregex::Regex> regex = jsregex::CachedCompile(source, flags, reason);
    std::u16string result;
    std::vector<int32_t> ranges;
    size_t next = 0;
    std::string error;
    jsregex::ReplaceStatus status = jsregex::ReplaceStatus::kUnsupported;
    if (regex && find) {
      status = regex->FindRanges(text, from, acceptEnd, jsregex::NowMs() + budgetMs, ranges, next, error);
      reason = error;
    } else if (regex && !regex->ReplacementSupported(replacement, reason)) {
      status = jsregex::ReplaceStatus::kUnsupported;
    } else if (regex) {
      status = jsregex::BudgetedReplace(*regex, text, replacement, acrossLines, jsregex::NowMs() + budgetMs, result,
                                        error);
      reason = error;
    }
    out += static_cast<char>(status);
    if (status == jsregex::ReplaceStatus::kOk && find) {
      PutU32(out, static_cast<uint32_t>(next));
      PutU32(out, static_cast<uint32_t>(ranges.size()));
      for (int32_t value : ranges) PutU32(out, static_cast<uint32_t>(value));
    } else if (status == jsregex::ReplaceStatus::kOk) {
      PutU16(out, result);
    } else {
      PutAscii(out, reason);
    }
    PutU16(out, regex ? regex->Translated() : std::u16string());
  }
  std::ofstream output(argv[2], std::ios::binary);
  output << out;
  return 0;
}
