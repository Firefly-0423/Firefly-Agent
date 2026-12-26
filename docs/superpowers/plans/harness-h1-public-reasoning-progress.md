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
