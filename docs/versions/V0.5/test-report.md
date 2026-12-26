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
