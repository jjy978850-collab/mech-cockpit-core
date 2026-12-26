# V0.5 测试报告

- `node tests/run.js`：251 pass / 0 fail（V0.4 回归 239 + V0.5 新增 12），
  不变量违规 0。byEnv 见运行输出（node / page-extracted，非真实浏览器）。
- 页面内联脚本 `node --check` parse 通过。
- 核心业务概念 grep：`core/control-core.js`、`core/protocol.js` 及页面
  内联核心区对 cube/dropZone/workZone/farReject/grasp/placement/
  transport/manipulation 均无命中。

## AC 证据
- AC01 无插件核心启动 + grep 无业务概念（V5-AC01）。
- AC02 无插件 Enable/Move/Stop/EStop（V5-AC02）。
- AC03 无插件 Gripper/ResetTask 明确 UNSUPPORTED；禁用插件冻结
  执行器目标、后续业务指令 PLUGIN_DISABLED（V5-AC03）。
- AC04 远距拒绝 + 正常抓取搬运释放（V5-AC04，另 AC04/AC14 回归）。
- AC05 方块跟随/下落/区域归 cube-world 插件快照（V5-AC05）。
- AC06 搬运完成判定/计数/ResetTask 持有守卫不变（V5-AC06）。
- AC07 无臂载体不注册 manipulation；切换无臂禁用、指令 UNSUPPORTED
  （V5-AC07，另 V4-AC28 回归）。
- AC08 无租约插件指令 NO_LEASE 且 execute 未调用；ctx 无 core/adapter
  入口；快照冻结（V5-AC08）。
- AC09 插件抛异常：PLUGIN_ERROR、插件禁用、载体停、Stop/EStop 可用
  （V5-AC09）。
- AC10 断连/Reset 后持有与计数保留；持有禁切换；切无臂禁用、切回
  有臂恢复（V5-AC10）。
- AC11 Node/HTML 同序列结果码与任务状态一致（V5-AC11）。
- AC12 V0.4 的 239 项回归全过（V5-AC12 + 全套 251）。

## 失败记录（保留）
- 首跑旧回归 2 fail：插件参数校验在去重后执行消费了 commandId
  （M06）；切换无臂后 Gripper 返回 PLUGIN_DISABLED 而非 UNSUPPORTED
  （V4-AC28）。修复：插件参数校验提前到协议层同级（非法/禁用不消费
  id）；能力禁用单独标记、返回 UNSUPPORTED。断言未削弱。
- V5-AC11 首跑任务计数预期错误（ResetTask 后 farRejects 已清零），
  改断言为清零后值，两端一致性断言保留。

人工验收 MANUAL PENDING。

## 复验修复 FIX01–FIX06（ctx 可撤销 + 统一裁决）
- `node tests/run.js`：263 pass / 0 fail（251 回归保留 + FIX01–06
  Node/HTML 各 1 项共 12），不变量违规 0；页面内联脚本 parse 通过。
- FIX01 调用结束旧 ctx 全部副作用拒绝（1024）、快照深度冻结、
  pluginSnapshot 深拷贝冻结、撤销后 snapshot 抛错，实际目标/
  持有/指令/状态不变。
- FIX02 禁用后及调用中禁用，旧/当前 ctx 写入均拒绝无副作用。
- FIX03 释放后他人取得租约、调用中释放重申请、调用中租约到期，
  写入均拒绝（动作 ctx 安全停止亦绑原租约）。
- FIX04 换载体、断连重连新 session、调用中换载体，写入均拒绝。
- FIX05 onEvent/onTick 钩子默认只读（1025，含 emit）；钩子安全
  停止为独立权限可停，钩子 ctx 撤销后不可再停/读快照。
- FIX06 持有/复位统一裁决：伪造持有（无闭合目标）、遥测过期、
  锁存、持有中普通/冻结复位均拒绝；正常抓取持有、停稳普通
  复位、安全停止后冻结强制复位路径保留。
- 失败记录（保留）：新增 FIX 测试首跑 251 pass / 12 fail（旧 ctx
  全部可写、钩子可写、持有/复位绕裁决）；首版修复后 FIX03
  2 fail（动作 ctx 安全停止未绑原租约），收紧为钩子独立、动作
  绑租约后全绿。断言未削弱。

## 复验修复 FIX07–FIX09（插件部分提交）
- `node tests/run.js`：269 pass / 0 fail（263 回归保留 + FIX07–09
  Node/HTML 各 1 项共 6），不变量违规 0；页面内联脚本 parse 通过。
- 原则：插件所有 `ctx.request*` / `supersedeStopConfirmations`
  结果必须处理；核心请求全部成功后才提交世界/统计/任务状态，
  拒绝不转成功，多步失败的已生效核心状态在拒绝原因中明示。
- FIX07 持有拒绝（核心边界注入）：抓取/抓空/释放均返回拒绝，
  世界 held/falling、manipulation 统计、任务计数/放置判定不变；
  夹爪目标已闭合/张开这一核心状态如实保留。
- FIX08 普通复位拒绝：supersede 或执行器复位任一被拒，世界位置/
  falling、任务完成与计数、执行器目标均不重置。
- FIX09 强制复位中途失败：安全停止被拒则不提交；停止成功但
  执行器复位被拒时返回拒绝，载体已停/冻结（指令归零、READY），
  世界持有、任务计数与 forcedResets 不变。
- 失败记录（保留）：新增 FIX07–09 首跑 263 pass / 6 fail
  （Node/HTML 均把核心拒绝转成成功并提交业务状态）；改为核心
  请求先行、业务后提交后全绿，断言未削弱。

## 复验修复 FIX10（普通复位失败不作废停止确认）
- `node tests/run.js`：271 pass / 0 fail（269 回归保留 + FIX10
  Node/HTML 各 1 项共 2），不变量违规 0；页面内联脚本随抽取
  集成测试执行通过。
- 根因：普通 ResetTask 先 `supersedeStopConfirmations` 再
  `requestActuatorReset`，复位被拒时未确认停止记录已被作废，
  后续反馈无法确认。
- 修复：核心 `requestActuatorReset({supersedeStopReason})` 单次
  原子提交——参数/载体/忙碌等全部检查通过、执行器复位成功后
  才作废旧停止确认；Node 核心、transport-task 插件与页面内联
  镜像同步。FIX08 的独立 supersede 注入子项随之更新为原子
  语义断言（无独立 supersede 步骤，注入不阻断复位提交）。
- FIX10 两端：未确认停止记录 → 普通复位被拒（核心边界注入
  1099）→ 记录 supersededAt 仍为 null → 后续遥测反馈确认成功；
  复位成功时记录才以 `plugin-reset` 作废。强制复位单独处理：
  安全停止成功、复位被拒时停止不回滚（旧记录已作废、指令
  归零、READY），世界/任务不重置。
