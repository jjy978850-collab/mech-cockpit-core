# V0.8 Unity 适配器（目标冻结）

## 目标
证明同一控制中枢核心可驱动 Unity 载体：Unity 侧只做协议适配与
载体执行，不重写核心。协议一致：C# 侧编解码 Protocol V3，
与 `core/protocol.js` 字段、单位、错误码逐项对齐。
核心不出现第二份：Unity 工程内不得复制 control-core 逻辑
（状态机/仲裁/锁存/去重/遥测门只在 JS 核心一份）；
Unity 侧收到的是核心裁决后的执行目标，不是原始意图。

## 路线
- R-03 先行：无臂无夹爪载体先通，机械臂后置。
- V0.8-A：纯 C# 协议层（编解码+校验+单位/坐标映射），
  无 UnityEngine 依赖，云端 mono 编译测试（AC01–05）。
- V0.8-B：载体适配器接口 + R-03 纯 C# 运动学实现（AC06–08）。
- V0.8-C：UnityEngine 绑定层（MonoBehaviour），单独文件标注，
  编辑器实测 PENDING，不冒充（AC09）。
- V0.8-D：JS↔C# 金向量互验 + 文档封版（AC10–12）。
- 传输层（WebSocket 等）不在本版：适配器只暴露编解码与执行接口，
  传输由宿主注入，避免绑死某个 Unity 网络插件。

## 坐标与单位约定（冻结）
- 协议：米、m/s、ms；pos.x 向右、pos.z 向前；
  heading 弧度，0 朝 +z，正向朝 +x 偏转
  （sim 语义 dx=sin(heading)、dz=cos(heading)）。
- Unity：1 unit = 1 m（默认），X 右、Y 上、Z 前；
  位置 (x, height, z) 直映射，yaw 度 = heading×180/π。
- 转换只发生在适配器边界，协议层不出现 Unity 单位。

## 验收 AC（12 条）
- AC01 纯 C# 层零 UnityEngine 依赖，mono 编译通过。
- AC02 Protocol V3 指令编解码与 core/protocol.js 字段一致（金向量）。
- AC03 遥测/能力/故障/事件编解码字段一致，序号/时间戳语义一致。
- AC04 单位/坐标映射往返误差为零（黄金向量含 heading 90°）。
- AC05 非法消息拒绝且不改状态，错误码与核心一致
  （INVALID 1011 / UNSUPPORTED 1003 / STALE_TELEMETRY 1010）。
- AC06 R-03 适配器按裁决目标行驶，限速（maxSpeed 2.2）生效。
- AC07 目标与实际分离：碰撞时实际归零、目标保留；急停冻结衰减。
- AC08 能力如实声明：无臂无夹爪、poses park/scan、workspace null。
- AC09 UnityEngine 绑定层单独文件、标注清楚，编辑器实测
  MANUAL PENDING（如实标记，不以 mono 测试冒充）。
- AC10 JS 生成的金向量 C# 能解，C# 生成的报文 JS validate 通过。
- AC11 既有 JS 回归全绿，core/ 哈希不变。
- AC12 对接文档（接口/结构/启动/排障）齐全。
