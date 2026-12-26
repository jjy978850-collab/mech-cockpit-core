# Unity 适配器（V0.8）

同一控制中枢核心驱动 Unity 载体：Unity 侧只做协议适配与载体
执行，不重写核心。状态机/仲裁/锁存/去重/遥测门只在 JS 核心
一份；Unity 侧收到的是核心裁决后的执行目标，不是原始意图。

## 结构
- `Runtime/Protocol/` 纯 C#（asmdef `noEngineReferences: true`）
  - `Json.cs` 最小 JSON 解析/写出，零依赖（不用 JsonUtility：
    它不支持 Dictionary/任意结构，且云端无法验证）。
  - `Protocol.cs` Protocol V3 契约与结构校验，与
    `core/protocol.js` 字段/单位/错误码逐项对齐。
  - `Units.cs` 协议坐标 ↔ Unity 坐标映射（1 unit = 1 m）。
- `Runtime/Adapter/` 纯 C#
  - `ICarrierAdapter.cs` 载体接口，与 sim 的 SimCarrier 表面对齐。
  - `R03Carrier.cs` R-03 巡检载体运动学实现（无臂、2.2 m/s）。
- `Runtime/Unity/` UnityEngine 依赖层，单独标注
  - `R03CarrierBehaviour.cs` MonoBehaviour 同步 Transform + 遥测出口。
  - ⚠️ 编辑器实测 MANUAL PENDING，未在 Unity 里跑过。
- `Tests/` 纯 C# 测试 + JS 互验脚本。

## 拉进 Unity
把 `unity/` 整个目录拷进 Unity 工程 `Assets/MechCockpit/`，
三个 asmdef 会自动分程序集。R-03 物体挂 `R03CarrierBehaviour`，
宿主注入 `TelemetrySink`（遥测 JSON 出口）与 `NowMs`
（共享单调时钟 ms）；核心裁决目标经
`ApplyAdjudicatedTarget(throttle, steer)` 下发，
急停经 `SetHalted(true)`。传输层（WebSocket 等）不在 V0.8
范围，由宿主决定，避免绑死某个网络插件。

## 坐标约定
协议 pos.x 右、pos.z 前、heading 弧度 0 朝 +z 正向朝 +x；
Unity X 右 Y 上 Z 前，yaw 度 = heading×180/π。
转换只在 `Units.cs` 边界发生。

## 验证（云端，无 Unity）
```sh
sh unity/Tests/run-tests.sh   # 需 mono（mcs）+ node
```
36 项纯 C# 测试 + 4 项 JS 互验。金向量来自
`core/protocol.js` 实际输出；C# 生成的 Move/Reset/Telemetry
报文过 JS `validateCommand/validateTelemetry`。

## 排障
- 编译报 langversion：纯层只用 C# 7.2 子集，Unity 默认即可；
  mono 用 `-langversion:7.2`（脚本已写）。
- 遥测被核心拒 STALE_TELEMETRY：`at` 必须是采样时刻且与核心
  同一单调时钟，`NowMs` 不要用帧时间冒充。
- 载体不动：查 `Halted` 是否锁存、`ApplyAdjudicatedTarget`
  是否收到裁决目标——原始意图不直达适配器。
