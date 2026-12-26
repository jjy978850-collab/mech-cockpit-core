# V0.4 测试报告

## 结果
- `node tests/run.js`：239 pass / 0 fail（233 回归保留 + 复验修复 6 项）。
  - V0.3 回归 198 项保留（node 177 + page-extracted 21，含原差分）。
  - V0.4 新增 35 项：AC01-AC32 各 1 项 + 对抗自查 3 项
    （node 217 / page-extracted 22，非真实浏览器运行，如实标注）。
- 不变量违规 0；页面内联脚本语法 parse 通过。
- 人工验收：MANUAL PENDING（未做真实浏览器实操，不冒充）。

## 证据要点
- 仲裁：Manual3>AI2>Script1 注册表绑定，自声明类型/优先级拒绝；
  独占租约字段完整，generation 递增；低/同级拒绝 PRIORITY。
- 抢占两阶段：先停旧意图登记待授予，停稳授予；旧 Move/Renew
  延迟拒绝；交接期 EStop/FAULT/断线/切换取消待授予；
  超时取消且与停稳同刻超时优先。
- 边界：expiresAt-1ms 可执行/可续租，expiresAt 入口拒绝
  LEASE_EXPIRED（未 tick 亦然）；释放/到期停并回收不自动恢复。
- 时钟回拨：仲裁时钟高水位，剩余租期不增加、到期不复活。
- EStop 任意来源不受仲裁；Reset 不自动授权，旧凭证重放拒绝；
  断线重连/切换旧租约失效；相同 commandId 按来源隔离去重。
- 第三载体 R-03：无臂无夹爪、maxSpeed 2.2、park/scan 姿态、
  workspace null；SetArmTarget/Gripper 返回 UNSUPPORTED；
  Stop 靠 stop nonce + 底盘停稳反馈确认；中枢无 carrierId 特判
  （源码检查 R-03 字面量不在 core/control-core.js）。
- 差分：Node/HTML 同一仲裁序列独立实例，逐项与明确预期向量
  一致（ok + 原因码）；页面 R-03 切换/申请/scan/拒绝码实测。
- 仲裁事件历史有界 <=64；页面首屏显示控制者与剩余租期
  （stLease + leaseSnapshot）。

## 失败记录（保留）
- 首跑 V0.3 回归 15 fail：重连/Reset/切换后旧租约失效使旧用例
  Enable/Move 被拒（AC10 x10、AC14、M03、R3 差分、R7-05）。
  处理：操作者显式重新申请（rig Enable 前、页面 Enable 按下、
  AC10/M03/R3 用例显式 AcquireControl），未放宽仲裁语义。
- R3-INVARIANT 重复执行 1 fail：去重键改来源隔离后测试删键名
  过期，改删 `local-manual:s1`，检查未削弱。
- V4-AC19 首跑 1 fail：断言时序（Reset 后查状态），改为捕获
  EStop 后即时状态，检查未削弱。

## 复验修复（3 项 P1）
- V4-FIX1/2：释放/到期后未停稳立即申请进统一 pendingHandover，
  交接期 Move 拒绝 HANDOVER_PENDING，停稳（<=0.05）才授予，
  目标冻结、底盘归零、状态 READY。
- V4-FIX3：释放后申请交接期 EStop 取消待授予并锁存，
  锁存中申请 LATCHED。
- V4-FIX4：无租约 Enable Node/HTML 均 NO_LEASE(1014)、状态不变、
  不授予；显式申请本地租约后 Enable 成功。页面便捷移 UI 层
  enableLocal（按钮/Enter/手柄/自测切换复位后显式申请）。
- V4-FIX5：仲裁信封身份绑定 acquire/renew/release 不一致 INVALID
  且不消费 id（同 id 修正可重试）、协议层同验；无信封仅
  local-manual；信封=主体但未注册 UNKNOWN_SOURCE；匹配续租/释放正常。
- V4-FIX6：差分 19 步逐步比较 [ok,code,租约归属,待授予归属,状态,
  底盘指令,目标冻结]，Node/HTML 与明确预期向量全一致。
- 失败记录：修复首跑 R7-05 1 fail（页面 Enable 靠核心隐式申请，
  Node 显式申请）——正是 P1-2 本体；改测试页面侧显式申请后
  233 回归恢复，未放宽语义。
