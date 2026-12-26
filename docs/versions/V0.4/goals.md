# V0.4 控制权仲裁 + 第三种异构载体（目标冻结）

## 目标
在不改变 V0.3 安全语义的前提下，给控制中枢加整载体独占控制权仲裁，
并接入第三种能力缺失型异构载体。Node 核心与页面内联核心行为一致。

## 身份与优先级（不可自声明）
- 来源类型与优先级固定：Manual=3 > AI=2 > Script=1。
- ownerId -> sourceType 由宿主注册表绑定（构造参数 sources），指令里
  自声明的 sourceType/priority 与注册表不一致即拒绝；未知 ownerId 拒绝。
- 未带 source 的指令只代表本地手动通道（local-manual，Manual）；
  带 source 的指令必须出示当前租约凭证才可执行普通指令。
- 整载体独占，不分权：同一时刻至多一个租约持有者。

## 租约
租约字段：{ownerId, sourceType, leaseId, generation, carrierId,
sessionId, grantedAt, expiresAt}。generation 每次授予递增，leaseId 不可预测。
- 无主可申请（AcquireControl）；同主重复申请拒绝 ALREADY_OWNER，
  续租走 RenewControl 且必须匹配 ownerId+leaseId+generation。
- 低优先级、同级异源申请拒绝（PRIORITY）；高优先级抢占走两阶段交接。
- 释放（ReleaseControl，凭证匹配）/到期：先停旧意图（底盘归零、
  执行器冻结、持有保持）再回收；不自动恢复运动、不自动再授予。
- 旧租约/旧代际/旧会话凭证一律拒绝（LEASE_STALE/NOT_OWNER）。
- 命令入口每次查租约有效（不只 tick）：到期未 tick 的指令在入口被拒。
- 边界确定：租约有效区间 [grantedAt, expiresAt)；expiresAt-1ms 有效，
  expiresAt 时刻已失效。续租在 expiresAt-1ms 可，expiresAt 不可。
- 时钟回拨不延长、不复活：仲裁时钟取历史高水位，回拨后剩余租期
  不增加，已到期租约不因回拨恢复。
- 新租约不继承旧目标：授予时底盘指令归零、执行器目标冻结于实际。

## 两阶段交接（抢占）
1. 阶段一：撤销旧租约并停旧意图（stopAll preempt），登记待授予
   （pending，带截止时刻）；期间无主，普通指令一律拒绝。
2. 阶段二：载体停稳（实际速度 <=0.05 且执行器不 pending）且未超
   交接截止时授予新租约。截止时刻与停稳同 tick 时超时优先（不授予）。
- 交接期间 EStop / FAULT / 断线 / 切换载体：取消待授予，不授予、
  不恢复旧租约。
- 交接超时：取消待授予，旧租约不恢复，载体保持停止。

## 安全通道与失效
- EStop 任意已注册来源可发，不受仲裁拦截；触发即撤销租约、
  取消待授予。EStop 后续租/旧凭证指令拒绝，不恢复运动。
- Reset 保留 V0.3 锁存代际绑定；Reset 不自动授予租约，
  Reset 后旧租约凭证重放拒绝，须重新申请。
- 断线撤销租约并取消待授予；重连不自动授予。切换载体成功后
  旧租约失效；切换尝试取消待授予。
- 故障锁存撤销租约并取消待授予。
- 仲裁事件历史有界（<=64），拒绝带原因码；页面显示当前控制者
  与剩余租期。

## 第三种载体（能力缺失型）
- R-03：无机械臂、无夹爪，maxSpeed/姿态集/工作空间与 R-01/R-02 不同。
- 统一适配器契约；中枢只读 capabilities，不按 carrierId 特判。
- 不支持的指令返回 UNSUPPORTED（如 SetArmTarget/Gripper）；
  支持的姿态（park/scan）可执行；无夹爪载体 Stop 仍可反馈确认
  （底盘 + stop nonce，不要求臂/夹爪样本）。
- Node 与页面一致。

## 不做
AI 接入、协商投票、分权、动态优先级、网络分布式、硬件、
复杂物理/导航、持久化、UI 重构、新框架；不改 V0.3 安全语义。

## 验收 AC01-AC32
- AC01 无主申请授予，租约字段完整，generation 递增。
- AC02 自声明优先级/类型与注册表不一致拒绝；未知 owner 拒绝。
- AC03 低优先级申请被拒（PRIORITY），现租约不受影响。
- AC04 同级异源申请被拒；两 AI 同时申请先到者得、后到者拒。
- AC05 同主重复申请拒 ALREADY_OWNER；续租凭证匹配才延长。
- AC06 续租凭证不匹配（leaseId/generation/owner 任一）拒绝。
- AC07 高优先级抢占：先停旧意图，停稳后授予新租约。
- AC08 抢占后旧 Move 延迟到达拒绝（旧凭证），不恢复旧运动。
- AC09 抢占后旧 Renew 延迟到达拒绝，不延长/不复活旧租约。
- AC10 释放后停并回收；释放后旧指令拒绝，运动不自动恢复。
- AC11 到期边界：expiresAt-1ms 指令可执行，expiresAt 指令拒绝。
- AC12 到期未 tick：入口检查即拒绝并回收（不依赖 tick）。
- AC13 到期后停并回收，不自动再授予，须重新申请。
- AC14 抢占交接超时取消待授予；超时与停稳同 tick 时超时优先。
- AC15 交接期间 EStop 取消待授予并锁存，不授予新租约。
- AC16 交接期间 FAULT 取消待授予。
- AC17 交接期间断线取消待授予；重连不自动授予。
- AC18 交接期间切换载体取消待授予；旧租约失效。
- AC19 EStop 任意来源不受仲裁（低优先级来源亦可急停）。
- AC20 EStop 后续租拒绝、旧指令拒绝，运动不恢复。
- AC21 Reset 不自动授权；Reset 后旧租约凭证重放拒绝。
- AC22 断线重连旧租约失效；切换载体旧租约失效。
- AC23 相同 commandId 不同来源不混淆（去重按来源隔离）。
- AC24 旧租约带新 commandId 仍拒绝（凭证优先于去重新鲜度）。
- AC25 新租约不继承旧目标（底盘/臂/夹爪目标冻结于实际）。
- AC26 时钟回拨不延长租期、已到期不复活。
- AC27 第三种载体能力声明异构（maxSpeed/姿态/工作空间不同）。
- AC28 无臂 SetArmTarget 返回 UNSUPPORTED；Gripper 同样。
- AC29 无夹爪载体 Stop 反馈确认成立（nonce+底盘停稳）。
- AC30 第三载体支持姿态可执行、不支持姿态 UNSUPPORTED，
  中枢无 carrierId 特判（源码检查）。
- AC31 Node/HTML 差分：同一仲裁+载体输入序列，独立实例，
  逐项明确预期且两端一致。
- AC32 V0.3 回归 198 项保留不削弱；仲裁事件历史有界；
  页面显示当前控制者与剩余租期。人工验收 MANUAL PENDING。
