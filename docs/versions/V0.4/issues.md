# V0.4 语义记录与待复审

## 已定语义
- 身份通道绑定：未带 source 的指令只代表本地手动通道
  （local-manual）；带 source 必须出示当前租约凭证。
  页面 Enable 按下 = 手动操作者重新申请 + 启动；
  协议入口 Enable 无租约不自动授予。
- 初始 attach 授予本地手动租约（锁存时不授予）；
  Reset/断线/重连/切换/EStop/FAULT 后不自动授予，须重新申请。
- 租约有效区间 [grantedAt, expiresAt)；交接截止与停稳同刻
  超时优先；仲裁时钟高水位防回拨延长/复活。
- 抢占先撤销旧租约并停旧意图，停稳才授予；交接期无主，
  普通指令 HANDOVER_PENDING；取消待授予不恢复旧租约。
- 去重与安全日志按来源隔离，相同 commandId 不同来源不混淆；
  仲裁动作失败不消费 commandId，可重试。
- EStop 任意来源（含未知身份，失效安全方向）不受仲裁；
  非持有者 Stop/Disable 拒绝，安全停车走 EStop。
- 第三载体 R-03 能力缺失如实声明；无臂适配器不暴露
  armActual/armTarget/gripper 字段，遥测亦不带。

## 遗留如实
- 人工验收 MANUAL PENDING；页面为内联核心副本抽取集成测试，
  非真实浏览器运行。
- 待独立源码复审（附源码），未推 GitHub。
