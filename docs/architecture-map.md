# 架构地图（学习路线）

控制中枢核心的阅读地图。行号以 `main` 分支提交 `607140d` 为准；
代码改动后行号可能漂移，函数名是稳定锚点，认函数名找位置。

## 五层结构

```text
输入层（座舱 / 界面 / AI）
  -> 意图指令      core/protocol.js     （契约：消息长什么样）
  -> 控制中枢      core/control-core.js （裁决：能不能执行）
  -> 载体适配器    sim/、index.html     （执行壳：真正动起来）
  -> 遥测反馈      回到中枢             （实际发生了什么）
```

中枢不渲染画面，也不直接驱动硬件。它只做两件事：裁决一条指令
能不能执行，再用遥测核实实际结果。换 Unity / UE / ROS2 只是换
一个适配器，中枢和协议不用动。

## core/protocol.js —— 契约

| 区域 | 行号 | 是什么 |
| --- | --- | --- |
| 常量 | [13-17](../core/protocol.js#L13-L17) | 协议版本、错误码表、合法指令清单、过期/时钟偏差上限 |
| 消息构造器 | [19-23](../core/protocol.js#L19-L23) | 五种消息的形状：`command` 指令 / `telemetry` 遥测 / `capability` 能力 / `fault` 故障 / `event` 事件 |
| `validateCommand` | [30-80](../core/protocol.js#L30-L80) | 校验指令结构和每种指令的参数范围 |
| `validateTelemetry` | [82-116](../core/protocol.js#L82-L116) | 校验遥测的载体、会话、字段范围，拒收过期样本 |

注意分工：protocol 只查结构（过期上限、时间戳不能太超前、遥测
样本不能太旧）。真正的过期判定和去重在中枢里执行，见下。

## core/control-core.js —— 裁决脑

| 区域 | 行号 | 是什么 |
| --- | --- | --- |
| 状态字段 | [56-73](../core/control-core.js#L56-L73) | 五个状态 `OFFLINE / READY / ACTIVE / STOPPED / FAULT`，锁存和去重表 |
| `_mintLatch` | [78-83](../core/control-core.js#L78-L83) | 每次新锁存换一代号+随机码，旧的复位指令解不了新锁 |
| `_newSession` | [84-95](../core/control-core.js#L84-L95) | 开新遥测会话；旧会话的样本和停止确认全部作废 |
| `attach` / `canOperate` | [96-110](../core/control-core.js#L96-L110) | 首次接入；之后再接载体走切换规则，不许绕过锁存 |
| 停止确认 | [139-259](../core/control-core.js#L139-L259) | 先请求停止，再用实际遥测确认真停了——目标和实际分开 |
| `dispatchCommand` | [285-321](../core/control-core.js#L285-L321) | 第一道门：校验、过期、去重、断连。急停走安全通道，普通去重拦不住它 |
| `_dispatch` | [327-412](../core/control-core.js#L327-L412) | 第二道门：状态机本体，一条指令一个 `case`，当前状态和载体能力说了算 |
| `switchTo` | [451-481](../core/control-core.js#L451-L481) | 载体交接：抓着东西、机械臂在动、旧载体没停稳都拒绝切换；急停锁存跟着带过去 |
| `onTelemetry` / 不变量监控 | [496-598](../core/control-core.js#L496-L598) | 遥测入口、新鲜度许可、不变量监控、看门狗 |

## 阅读顺序

1. `core/protocol.js` 13-23 行：先认五种消息长什么样。
2. `core/protocol.js` 30-116 行：指令和遥测怎么校验。
3. `core/control-core.js` 285-321 行：裁决门。
4. `core/control-core.js` 327-412 行：状态机本体。
5. `core/control-core.js` 451-481 行：载体交接。
6. Issues #3-#9：七轮源码审，每轮讲清为什么加一条安全边界，
   对照代码看收获最大。

## Issue 对照表

- #1 V0.2：机械臂抓方块搬运任务
- #2 V0.3：跨环境控制核心
- #3 审查第 1 轮：M01-M10 源码审修复
- #4 审查第 2 轮：过期遥测与分开的截止时间
- #5 审查第 3 轮：未来时间戳遥测与去重保护
- #6 审查第 4 轮：急停安全通道与停止确认码
- #7 审查第 5 轮：复位锁存代号绑定
- #8 审查第 6 轮：停止快照与会话绑定
- #9 审查第 7 轮：载体切换一致性

## 哪些不是核心

- `index.html`：Web VR 壳和演示载体。
- `sim/simulator.js`：Node 模拟器，第二个环境，证明同一套核心
  能驱动不同的壳。
- `tests/run.js`：验收测试。
- `docs/workflow.md`：版本流程和审查规矩。

README 还停在 V0.1，只写了五层结构；学架构以 `core/` 源码和
Issues 为准。
