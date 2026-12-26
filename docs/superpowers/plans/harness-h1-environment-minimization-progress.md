# FireflyHarness H1 · 第二颗粒施工进度

状态：施工中，RED 待执行
日期：2026-12-26
计划：[最小环境披露](harness-h1-environment-minimization.md)

- H1-1 exact a5a388ef 已 Max GO；本包只按 22:05 Work 根口径施工。
- 已证 producer 两处、独立 workspace 根与实际绝对路径工具耦合；天气默认城市 host 处理；旧权限链和 resolvedWorkspaceRoot 不变。

- RED 两文件 5 pass / 28 fail（旧 H1-1 五组 wire 不受影响，新增隐私、时间、根披露等预期红），0 infrastructure error；日志 SHA256 `E95CFB8DA80F9EE23327CE1C258AED07B93E3EC71EB5A28E292AF2609E4C6B9B`。旧 RED 原样保留；三项时间断言仅收窄到时钟行，未降低实际时间语义。
- GREEN 两文件 33/33（22 环境测试 + 11 真实离线 SDK wire 组，每组 3 帧，共 33 帧；本颗粒新增 6 组 18 帧），0 fail/skip；10.71s。日志 SHA256 `7DC8A5DE29CD89B547DD89AFC8419ED81313188E7069D31DD339B32CD10042EF`。
- 9 文件近邻回归 167/167，0 fail/skip（含 16 个实际计划与工作区授权负测、原 scheduler strict permit）；10.17s。日志 SHA256 `8672FB304ACBA3263DF1398EB4DAAD9D0780059882AB6E30B35DADDA667B277F`。
- Main TypeScript noEmit exit0；无诊断。layering 12/12，日志 SHA256 `20176A13CDC45D99CD8D01015E4348B74C0FEE6B109712DF1EE59CC2EB91AC6E`；guidance 13/13，日志 SHA256 `76F60539E20A1ADAAB777ADFD9780A7B48169F27E1CB2DBBBE4B48D704710C45`。
- 生产范围：4 文件，5 个测试文件；每种实际 mode 复用唯一环境 owner，OS 私有目录、系统用户名、默认城市、生日性别及 MCP 名单不提前输入；用户显式称呼/必要时钟保留。Work 真实有效 binding + 有效原生绝对定位工具才附唯一授权根，未授权、撤权后、legacy、插件/MCP 同名和无定位工具不发根；Code 只在有效 shell 执行时补 shell 类型。原宿主工具授权和执行路径仍用原 gate；天气默认城市仍在 host。普通／定时三轮稳定 system/schema 字节一致、动态环境一次；合成私有哨兵不出 wire。
- 六冻、两个 lock 与基线 `1ecd26d5` 8/8 hash 一致，Golden 文件未变；未执行 Golden 全场景、全量回归、实际 GUI、真实外部/付费模型或推送。没有新依赖。
- 颗粒生产+测试提交 `925de11ac7c029367ac5187863b1f773967f86fd`，tree `c71760289410a773754c3fc0e741394c3ad2b1eb`。所有上述运行针对相同生产+测试源码；独立 Max 复核待执行，H1-3 未开工。
