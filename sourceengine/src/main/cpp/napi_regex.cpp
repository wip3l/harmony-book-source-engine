// libsourceregex.so：把 js_regex（PCRE2 执行的 JS 正则替换）暴露给 ArkTS。
//
// 接口是同步的：调用方本来就在 TaskPool 里，NAPI 回调期间线程处于原生状态，共享堆 GC 不用等它
// （ArkTS 自己的正则执行器做不到这一点，这正是要换掉它的原因）。单条规则的耗时由 budgetMs 兜住（见 js_regex.h）。
#include "js_regex.h"

#include <napi/native_api.h>

#include <algorithm>
#include <cstring>
#include <string>
#include <vector>

namespace {

// 规则、替换串与正文的长度上限（UTF-16 码元）：超过时不接手，交给 ArkTS 按它自己的上限处理。
const size_t kMaxRuleUnits = jsregex::kMaxPatternLength;
const size_t kMaxTextUnits = 16 * 1024 * 1024;
const uint32_t kMaxParts = 1 << 20;
// 找命中只用于一章正文（或其中几段）：命中最多与字数相当，结果数组按每字 8 字节算也有上限。
const size_t kMaxFindUnits = 4 * 1024 * 1024;

napi_value Undefined(napi_env env) {
    napi_value value = nullptr;
    napi_get_undefined(env, &value);
    return value;
}

napi_value Null(napi_env env) {
    napi_value value = nullptr;
    napi_get_null(env, &value);
    return value;
}

bool ReadUtf16(napi_env env, napi_value value, std::u16string &out, size_t limit) {
    napi_valuetype type = napi_undefined;
    if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
    size_t length = 0;
    if (napi_get_value_string_utf16(env, value, nullptr, 0, &length) != napi_ok || length > limit) return false;
    out.resize(length);
    if (length == 0) return true;
    size_t written = 0;
    // 缓冲区要多留结尾的 0；std::u16string 的 data() 在 size() 处本来就有一个可写的结尾码元。
    return napi_get_value_string_utf16(env, value, &out[0], length + 1, &written) == napi_ok && written == length;
}

bool ReadAscii(napi_env env, napi_value value, std::string &out, size_t limit) {
    napi_valuetype type = napi_undefined;
    if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
    size_t length = 0;
    if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || length > limit) return false;
    out.resize(length);
    if (length == 0) return true;
    size_t written = 0;
    return napi_get_value_string_utf8(env, value, &out[0], length + 1, &written) == napi_ok && written == length;
}

napi_value MakeString(napi_env env, const std::string &text) {
    napi_value value = nullptr;
    napi_create_string_utf8(env, text.data(), text.size(), &value);
    return value;
}

// supports(source, flags, replacement) → 空串表示接手；否则是不接手的原因（只看规则写法，不看正文）。
napi_value Supports(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr, nullptr, nullptr};
    std::string reason;
    try {
        std::u16string source;
        std::string flags;
        std::u16string replacement;
        if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 3 ||
            !ReadAscii(env, args[1], flags, 16)) {
            return MakeString(env, "bad arguments");
        }
        if (!ReadUtf16(env, args[0], source, kMaxRuleUnits) || !ReadUtf16(env, args[2], replacement, kMaxRuleUnits)) {
            return MakeString(env, "rule or replacement too long");
        }
        std::shared_ptr<const jsregex::Regex> regex = jsregex::CachedCompile(source, flags, reason);
        if (regex && regex->ReplacementSupported(replacement, reason)) reason.clear();
        if (!regex && reason.empty()) reason = "not compiled";
    } catch (...) {
        reason = "native error";
    }
    return MakeString(env, reason);
}

// 预算：负数、NaN 按 0；上限一天（Infinity 直接转成整数是未定义行为）。
int64_t BudgetToMs(double budgetMs) {
    constexpr double kMaxBudgetMs = 24.0 * 60 * 60 * 1000;
    return static_cast<int64_t>(budgetMs > 0 ? std::min(budgetMs, kMaxBudgetMs) : 0);
}

// replace(source, flags, replacement, parts, acrossLines, budgetMs)
// → 每段按 BudgetedRegexReplace.replace 的方式全局替换后的结果；
//   任一段超时（预算用完或匹配内存超限）返回 null，调用方保留原文；规则或正文不接手返回 undefined，调用方改用 ArkTS。
napi_value Replace(napi_env env, napi_callback_info info) {
    size_t argc = 6;
    napi_value args[6] = {nullptr, nullptr, nullptr, nullptr, nullptr, nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 6) return Undefined(env);
    // 异常不能穿过 NAPI 边界（会直接终止进程）：内存不足等情况一律当作不接手，由 ArkTS 执行。
    try {
        std::u16string source;
        std::string flags;
        std::u16string replacement;
        if (!ReadUtf16(env, args[0], source, kMaxRuleUnits) || !ReadAscii(env, args[1], flags, 16) ||
            !ReadUtf16(env, args[2], replacement, kMaxRuleUnits)) {
            return Undefined(env);
        }
        bool isArray = false;
        uint32_t count = 0;
        if (napi_is_array(env, args[3], &isArray) != napi_ok || !isArray ||
            napi_get_array_length(env, args[3], &count) != napi_ok || count > kMaxParts) {
            return Undefined(env);
        }
        bool acrossLines = false;
        double budgetMs = 0;
        if (napi_get_value_bool(env, args[4], &acrossLines) != napi_ok ||
            napi_get_value_double(env, args[5], &budgetMs) != napi_ok) {
            return Undefined(env);
        }
        std::string reason;
        std::shared_ptr<const jsregex::Regex> regex = jsregex::CachedCompile(source, flags, reason);
        if (!regex || !regex->ReplacementSupported(replacement, reason)) return Undefined(env);

        std::vector<std::u16string> parts(count);
        size_t total = 0;
        for (uint32_t i = 0; i < count; i++) {
            napi_value item = nullptr;
            if (napi_get_element(env, args[3], i, &item) != napi_ok ||
                !ReadUtf16(env, item, parts[i], kMaxTextUnits)) {
                return Undefined(env);
            }
            total += parts[i].size();
            if (total > kMaxTextUnits) return Undefined(env);
        }

        const int64_t deadline = jsregex::NowMs() + BudgetToMs(budgetMs);
        std::vector<std::u16string> results(count);
        for (uint32_t i = 0; i < count; i++) {
            if (parts[i].empty()) continue;
            std::string error;
            jsregex::ReplaceStatus status =
                jsregex::BudgetedReplace(*regex, parts[i], replacement, acrossLines, deadline, results[i], error);
            if (status == jsregex::ReplaceStatus::kTimeout) return Null(env);
            if (status != jsregex::ReplaceStatus::kOk) return Undefined(env);
            // 原文这一段可以先释放，少占一份内存。
            std::u16string().swap(parts[i]);
        }

        napi_value array = nullptr;
        if (napi_create_array_with_length(env, count, &array) != napi_ok) return Undefined(env);
        for (uint32_t i = 0; i < count; i++) {
            napi_value item = nullptr;
            if (napi_create_string_utf16(env, results[i].data(), results[i].size(), &item) != napi_ok ||
                napi_set_element(env, array, i, item) != napi_ok) {
                return Undefined(env);
            }
        }
        return array;
    } catch (...) {
        return Undefined(env);
    }
}

// find(source, flags, subject, from, acceptEnd, budgetMs)
// → 与带 g 的 JS 正则从 lastIndex = from 起反复 exec 相同（阅读页强调规则找命中，见 Regex::FindRanges）：
//   Int32Array [next, 起, 止, 起, 止, …]（subject 下标）；超时返回 null；规则或正文不接手返回 undefined。
napi_value Find(napi_env env, napi_callback_info info) {
    size_t argc = 6;
    napi_value args[6] = {nullptr, nullptr, nullptr, nullptr, nullptr, nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 6) return Undefined(env);
    try {
        std::u16string source;
        std::string flags;
        std::u16string subject;
        if (!ReadUtf16(env, args[0], source, kMaxRuleUnits) || !ReadAscii(env, args[1], flags, 16) ||
            !ReadUtf16(env, args[2], subject, kMaxFindUnits)) {
            return Undefined(env);
        }
        double from = 0;
        double acceptEnd = 0;
        double budgetMs = 0;
        if (napi_get_value_double(env, args[3], &from) != napi_ok ||
            napi_get_value_double(env, args[4], &acceptEnd) != napi_ok ||
            napi_get_value_double(env, args[5], &budgetMs) != napi_ok || !(from >= 0) || !(acceptEnd >= 0)) {
            return Undefined(env);
        }
        std::string reason;
        std::shared_ptr<const jsregex::Regex> regex = jsregex::CachedCompile(source, flags, reason);
        if (!regex) return Undefined(env);
        // 越过文本末尾的起点与 JS 一样什么都找不到，next 仍是这个起点。
        const double cap = 2147483647.0;
        const size_t start = static_cast<size_t>(std::min(from, cap));
        const size_t accept = static_cast<size_t>(std::min(acceptEnd, cap));
        const int64_t deadline = jsregex::NowMs() + BudgetToMs(budgetMs);
        std::vector<int32_t> ranges;
        size_t next = 0;
        std::string error;
        jsregex::ReplaceStatus status = regex->FindRanges(subject, start, accept, deadline, ranges, next, error);
        if (status == jsregex::ReplaceStatus::kTimeout) return Null(env);
        if (status != jsregex::ReplaceStatus::kOk) return Undefined(env);

        const size_t count = ranges.size() + 1;
        void* bytes = nullptr;
        napi_value buffer = nullptr;
        napi_value result = nullptr;
        if (napi_create_arraybuffer(env, count * sizeof(int32_t), &bytes, &buffer) != napi_ok || !bytes ||
            napi_create_typedarray(env, napi_int32_array, count, buffer, 0, &result) != napi_ok) {
            return Undefined(env);
        }
        int32_t* values = static_cast<int32_t*>(bytes);
        values[0] = static_cast<int32_t>(next);
        if (!ranges.empty()) std::memcpy(values + 1, ranges.data(), ranges.size() * sizeof(int32_t));
        return result;
    } catch (...) {
        return Undefined(env);
    }
}

napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"supports", nullptr, Supports, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"replace", nullptr, Replace, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"find", nullptr, Find, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

napi_module sourceregexModule = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Init,
    .nm_modname = "sourceregex",
    .nm_priv = nullptr,
    .reserved = {nullptr},
};

}  // namespace

extern "C" __attribute__((constructor)) void RegisterSourceRegexModule(void) {
    napi_module_register(&sourceregexModule);
}
