// libhtmlquery.so：把 html_table 的取表接口暴露给 ArkTS。
#include "html_table.h"

#include <napi/native_api.h>

#include <string>
#include <vector>

namespace {

// 超过这个大小的页面不接手（UTF-8 字节数），留给原实现按它自己的上限处理。
const size_t MAX_HTML_BYTES = 24 * 1024 * 1024;

bool readString(napi_env env, napi_value value, std::string &out, size_t limit) {
    napi_valuetype type = napi_undefined;
    if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
    size_t length = 0;
    if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || length > limit) return false;
    out.resize(length);
    if (length == 0) return true;
    size_t written = 0;
    // 缓冲区要多留结尾的 0；std::string 的 data() 在 size() 处本来就有一个可写的结尾字节。
    return napi_get_value_string_utf8(env, value, &out[0], length + 1, &written) == napi_ok && written == length;
}

// table(html, listRule, fields) → 按行排列的字符串数组（长度 = 条目数 × 字段数）；不接手时返回 undefined。
napi_value Table(napi_env env, napi_callback_info info) {
    napi_value undefined = nullptr;
    napi_get_undefined(env, &undefined);
    size_t argc = 3;
    napi_value args[3] = {nullptr, nullptr, nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 3) return undefined;

    std::string html;
    std::string listRule;
    if (!readString(env, args[0], html, MAX_HTML_BYTES) || !readString(env, args[1], listRule, 4096)) return undefined;
    bool isArray = false;
    uint32_t count = 0;
    if (napi_is_array(env, args[2], &isArray) != napi_ok || !isArray ||
        napi_get_array_length(env, args[2], &count) != napi_ok || count == 0 || count > 64) {
        return undefined;
    }
    std::vector<std::string> fields(count);
    for (uint32_t i = 0; i < count; i++) {
        napi_value item = nullptr;
        if (napi_get_element(env, args[2], i, &item) != napi_ok || !readString(env, item, fields[i], 4096)) return undefined;
    }

    // 异常不能穿过 NAPI 边界（会直接终止进程）：内存不足等情况一律当作不接手，由原路径处理。
    htmlquery::TableResult result;
    try {
        result = htmlquery::table(html, listRule, fields);
    } catch (...) {
        return undefined;
    }
    if (!result.handled) return undefined;
    napi_value array = nullptr;
    if (napi_create_array_with_length(env, result.cells.size(), &array) != napi_ok) return undefined;
    for (size_t i = 0; i < result.cells.size(); i++) {
        napi_value cell = nullptr;
        if (napi_create_string_utf8(env, result.cells[i].data(), result.cells[i].size(), &cell) != napi_ok ||
            napi_set_element(env, array, static_cast<uint32_t>(i), cell) != napi_ok) {
            return undefined;
        }
    }
    return array;
}

// supports(fieldRule) → 这条字段规则的写法是否在接管范围内。
napi_value Supports(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    std::string rule;
    bool ok = false;
    try {
        ok = napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 1 &&
             readString(env, args[0], rule, 4096) && htmlquery::supports(rule);
    } catch (...) {
        ok = false;
    }
    napi_value result = nullptr;
    napi_get_boolean(env, ok, &result);
    return result;
}

napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"table", nullptr, Table, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"supports", nullptr, Supports, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

napi_module htmlqueryModule = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Init,
    .nm_modname = "htmlquery",
    .nm_priv = nullptr,
    .reserved = {nullptr},
};

}  // namespace

extern "C" __attribute__((constructor)) void RegisterHtmlQueryModule(void) { napi_module_register(&htmlqueryModule); }
