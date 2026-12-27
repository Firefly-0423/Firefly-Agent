# FireflyHarness H1-3A · 施工进度

状态：实现与定向验收完成，待独立 Max。
日期：2026-12-26
计划：[H1-3A](harness-h1-public-reasoning.md)

- 已核真实公开事件、AGUI 内嵌 think、Main display/checkpoint/history/reconnect、task trace 与 opt-in dump。只作公开投影；现 canonical/provider/schema 不动。
- H1-3B 缺少逐回复供应商原生来源，单独等待明确批准；不声称跨供应商续传已安全。

- 22:32 用户明确批准日志 metadata-only；22:37 批准 AGUI 已窄化对象引用的唯一类型修正。
- 公开 RED：9 文件 11/11 预期失败（reasoning delta、旧 history/reconnect、真实 display checkpoint/final、长／失败 task trace）。日志 SHA256 `C0B9DA8D6A49ABC38550AEFEC321D53E1E777E601893464FDB3C8CC52BAB78C6`。
- 日志 RED：2 文件，4 预期失败、13 旧用例通过；真实 opt-in 文件可见合成私有正文、原生块、签名、密文、含凭据 query。SHA256 `1C7F1612F2356624A2AA580C7486036F2924F381412B40E43AD89BEAFFBA99B4`。纯 Chat mapper RED：1 预期失败、29 旧通过，SHA256 `F5E34009CDDA4DEA3CDDBC9166504F33BB4E9D92691DCA36430790A11F4F8096`。
- 初次真实 GREEN：12 文件 339/339，0 fail/skip，23.89s。SHA256 `05686D1B78996B5EFBD868D234AF29BA090C2A9620A39B883E55E19A82523E92`。真实 Main AGUI、首尾状态/时间、checkpoint/final、旧历史、重连、任务 trace；5 种 transport 的真实 dump 文件十份只留 metadata，原协议对象未改。
- 初次 Main noEmit 红：唯一 TS2345（AGUI 已窄化 frame 取值），SHA256 `767481C9716A407765FE3C339A4A421EBAC88C77`。用户批准只复用同一已验证 frame 引用，运行语义不变；修后 Main 与 Renderer noEmit 都 exit0、空诊断。
- 最终 7 文件实际近邻 242/242，0 fail/skip，10.09s（含上次 AGUI 重复组、真实 canonical sink、三协议适配和 Anthropic native SDK；不可与 339 跨组加总为不重复计数）。SHA256 `2AB9E2CB9A886988517D24562B46DFC32A369D8AB2FB6C04AF82FDF5D49C9CDF`。
- layering 12/12（SHA256 `514A6DC66D05AAF0ABEC1B07E27F822E5A7C3D212BF0057112A54074F0C998FD`），guidance 13/13（SHA256 `66A9558D56F6F9C30DA88158B11F45FD5893F3405D3F92DD247A1BA218477EBB`），六冻+双lock 8/8 对 dev 1ecd26d5 精确一致，Golden 源码未改，diffcheck0。
- 公开投影颗粒 `51b57af62495f99b5cf875e09d15352d0a169749`；诊断颗粒 `c7f0c8872397c89ccffc9501a8259916d7460130`，tree `207bf6ea556b7f880f026b234be04225c741196a`。仍使用旧 canonical 与供应商工具配对，不对既有持久数据执行删除，不修改 provider-native replay。本颗粒不是 H1-3B 来源绑定或跨厂商防泄露认证；B 尚未获批准。本轮没有运行全量/Golden108、真实 provider、实际 GUI、推送或修改依赖。

## 22:59 异常诊断补充（独立 Max P1）

- 用户明确批准仅封闭 ChatLoop 非流式、SDK stream、LLM fallback、summary 的既有异常日志，以及 prompt dump 未知 model 标签和异步／同步写入失败日志。原实际错误／cause、HTTP 分类、是否重试、响应体消费、模型协议和工具账本不变；任意供应商自称 name/code/type 不再在这一出口落日志，保留宿主固定错误分类与 transport/HTTP 状态。
- dump 不记录未知或自定义 model 名称，仅 `modelClass: specified|unspecified`，写入失败与排队失败分别是固定类别，不输出本机路径或 OS 错误原文。
- 同一 5 文件 RED 9 预期红 / 67 旧绿，实际合成哨兵在旧 HTTP body、endpoint、SDK prepared/unprepared error 字段、未知 model 与写失败字段出现。SHA256 `06CDF4955D6169D4B987171967E57A6F11F932C6A98639BF71E59C1EF7FD2D9C`。
- GREEN 5 文件 76/76，0 fail/skip，4.92s。SHA256 `D65FA93B9FF173A2215164335030C4A9CA6A782D8DAF24AAFEC3AC6D30419110`。实际 prepared provider error + cause 元数据定向近邻 5/5（89 个筛选未运行），SHA256 `C6CF69546A7A133D8934A5AA8F9EBC3CC05D95F6A8CC466F1ADE8BFAF1177BFD`。Main noEmit0，无诊断；六冻+双lock 8/8、Golden 源码不变，diffcheck0。
- 源码+测试颗粒 `42c577fd5b69962c6cc56f8c32e7910363c73994`，tree `81be004b6fa8009fba583043b171b697a46485e1`，4 production + 5 tests。原 339/242 等证据保留。未运行全量、GUI、真实 provider 或推送，不进入 H1-3B；等待独立 Max 复验。
