# V0.8 测试报告（2026-12-26）

## 环境
- 云端 Linux 无 dotnet/mono/unity；装免费工具链 mono
  （mcs 6.8.0.105 + mono-runtime，apt）验证纯 C# 层。
- Unity 编辑器实测：MANUAL PENDING（云端无 Unity，不冒充）。

## 结果
- 纯 C# 测试 36 pass / 0 fail（`sh unity/Tests/run-tests.sh`）。
- JS 互验 4 pass：C# 生成的 move/reset 过 JS validateCommand，
  telemetry 过 validateTelemetry，capability 字段可读。
- JS 既有回归 286 pass / 0 fail，invariantViolations 0。
- core/ 哈希不变：control-core.js 817c9e02…、protocol.js
  36261cb0…（开工前后一致）。

## AC 对照
- AC01 纯层零 UnityEngine（grep 仅注释提及），mono 编译通过。
- AC02/03 金向量（protocol.js 实际输出）C# 解码校验通过；
  C# 生成 Move/Capability JSON 与 JS 金向量逐字相等。
- AC04 黄金向量 (0,0)/(1,0)/(0,1)/heading 90° + 往返零误差。
- AC05 INVALID/UNSUPPORTED/STALE_TELEMETRY 码与核心一致；
  JSON 拒 NaN/尾随垃圾/溢出 Infinity。
- AC06 R-03 达 maxSpeed 2.2 上限、前进方向正确。
- AC07 碰撞实际归零目标保留；急停衰减不瞬移、最终归零。
- AC08 能力声明与 JS surveyCarrier 金向量逐字相等。
- AC09 UnityEngine 层单独目录+文件头标注，MANUAL PENDING。
- AC10 JS↔C# 双向互验通过（见上）。
- AC11 JS 286 全绿，core 哈希不变。
- AC12 unity/README.md 对接文档齐全。

## 失败记录（保留）
- 首跑 mcs `-langversion:7.3` 不支持（mono 上限 7.2），
  改 7.2 后全绿；纯层代码本就是 7.2 子集，无逻辑改动。
