# 第三方开源软件声明

本项目包含下列第三方开源软件。项目自身的 GPL-3.0 许可证不替代这些组件各自的许可证、版权声明或免责声明。

## ohos_quickjs

- 组件：`@devzeng/quickjs` / `ohos_quickjs`（位于 `quickjs/` 模块）
- 上游项目：https://github.com/hhtczengjing/ohos_quickjs
- 许可证：MIT
- 版权所有：Copyright (c) 2026 zengjing

本项目对该组件进行了 HarmonyOS 集成、稳定性和能力扩展方面的修改（例如带时间与内存上限的受限执行），因此不能直接换成 ohpm 上的公开版本。原始 MIT 许可见 [quickjs/LICENSE](quickjs/LICENSE)。

## QuickJS

- 组件：QuickJS JavaScript Engine（`quickjs/libs/` 下的预编译静态库与 `quickjs/src/main/cpp/include/` 下的头文件）
- 上游项目：https://bellard.org/quickjs/
- 许可证：MIT
- 版权所有：Copyright (c) 2017-2021 Fabrice Bellard；Copyright (c) 2017-2021 Charlie Gordon

## OpenHarmony / Huawei N-API 封装代码

- 组件：带有 Huawei Device Co., Ltd. 版权头的 N-API 封装源文件
- 许可证：Apache License 2.0
- 版权所有：Copyright (c) 2021-2022 Huawei Device Co., Ltd.

本项目修改过的相关文件继续保留原始版权和许可证头；修改内容主要包括 QuickJS 运行时适配、句柄安全、受限执行和 HarmonyOS 应用集成。

## acorn

- 组件：acorn JavaScript 解析器（压缩后内置于 `sourceengine/src/main/ets/core/book/StageScriptParserSource.ts`，由 `scripts/generate-stage-script-parser.mjs` 生成）
- 上游项目：https://github.com/acornjs/acorn
- 许可证：MIT
- 版权所有：Copyright (C) 2012-2022 by various contributors

用于在分阶段运行时里解析兼容书源脚本，使脚本返回值与 Android 端 Rhino 一致。

## Lexbor

- 组件：Lexbor HTML 解析与 CSS 选择器库 2.4.0（源码位于 `sourceengine/src/main/cpp/third_party/lexbor/`，未修改，只编译 core、dom、ns、tag、css、selectors、html、ports/posix 几个模块）
- 上游项目：https://github.com/lexbor/lexbor
- 许可证：Apache License 2.0
- 版权所有：Copyright 2018-2020 Alexander Borisov

用于书源列表页（目录、搜索、发现）的原生解析。原始许可与声明见 [sourceengine/src/main/cpp/third_party/lexbor/LICENSE](sourceengine/src/main/cpp/third_party/lexbor/LICENSE) 和同目录的 NOTICE。

## PCRE2

- 组件：PCRE2 正则表达式库 10.49（源码位于 `sourceengine/src/main/cpp/third_party/pcre2/`，另写 config.h，只编译 16 位库，不含即时编译；`pcre2_compile.c` 改了一处：先行断言给出的首字符与必须出现的字符只差大小写时不再当作首字符，否则只有一个字符的命中会被跳过，改动处有注释）
- 上游项目：https://github.com/PCRE2Project/pcre2
- 许可证：BSD-3-Clause WITH PCRE2-exception
- 版权所有：Copyright (c) 1997-2007 University of Cambridge；Copyright (c) 2007-2024 Philip Hazel

用于正则替换规则的原生执行（`NativeRegex`）。原始许可见 [sourceengine/src/main/cpp/third_party/pcre2/LICENCE.md](sourceengine/src/main/cpp/third_party/pcre2/LICENCE.md)。

## 完整许可文本

MIT、Apache-2.0 与 BSD-3-Clause 的完整许可文本见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。
