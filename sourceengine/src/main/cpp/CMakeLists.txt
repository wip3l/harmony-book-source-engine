cmake_minimum_required(VERSION 3.5.0)
project(htmlquery C CXX)

# 列表页取字段的原生实现（html_table）+ lexbor 的 HTML 解析与选择器部分。
set(LEXBOR_ROOT ${CMAKE_CURRENT_SOURCE_DIR}/third_party/lexbor/source)
file(GLOB_RECURSE LEXBOR_SOURCES
    ${LEXBOR_ROOT}/lexbor/core/*.c
    ${LEXBOR_ROOT}/lexbor/dom/*.c
    ${LEXBOR_ROOT}/lexbor/ns/*.c
    ${LEXBOR_ROOT}/lexbor/tag/*.c
    ${LEXBOR_ROOT}/lexbor/css/*.c
    ${LEXBOR_ROOT}/lexbor/selectors/*.c
    ${LEXBOR_ROOT}/lexbor/html/*.c
    ${LEXBOR_ROOT}/lexbor/ports/posix/*.c)

add_library(htmlquery SHARED napi_init.cpp html_table.cpp ${LEXBOR_SOURCES})
target_include_directories(htmlquery PRIVATE ${CMAKE_CURRENT_SOURCE_DIR} ${LEXBOR_ROOT})
target_compile_definitions(htmlquery PRIVATE LEXBOR_STATIC)
target_compile_features(htmlquery PRIVATE cxx_std_17)
target_compile_options(htmlquery PRIVATE -O2 -fvisibility=hidden)
target_link_libraries(htmlquery PUBLIC libace_napi.z.so)

# 正则替换的原生实现（js_regex，按 JS 语义改写后交给 PCRE2 执行）。PCRE2 只编 16 位库、不开 JIT。
set(PCRE2_ROOT ${CMAKE_CURRENT_SOURCE_DIR}/third_party/pcre2/src)
file(GLOB PCRE2_SOURCES ${PCRE2_ROOT}/*.c)

add_library(sourceregex SHARED napi_regex.cpp js_regex.cpp ${PCRE2_SOURCES})
target_include_directories(sourceregex PRIVATE ${CMAKE_CURRENT_SOURCE_DIR} ${PCRE2_ROOT})
target_compile_definitions(sourceregex PRIVATE HAVE_CONFIG_H PCRE2_CODE_UNIT_WIDTH=16)
target_compile_features(sourceregex PRIVATE cxx_std_17)
target_compile_options(sourceregex PRIVATE -O2 -fvisibility=hidden)
target_link_libraries(sourceregex PUBLIC libace_napi.z.so)
