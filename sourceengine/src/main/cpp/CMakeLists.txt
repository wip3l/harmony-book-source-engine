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
