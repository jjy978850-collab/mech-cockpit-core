# V0.6 巡逻插件测试报告

- `node tests/run.js`：**286 pass / 0 fail**（node 252 + page-extracted 34），
  invariantViolations=0。既有 271 项回归全过，V6-AC01–AC11 共 11 项，
  P1 修复 V6-FIX01–FIX04 共 4 项。
- P1 修复：巡逻原只绑 leaseOwner，同 owner 释放/到期后重获租约
  （无 tick 间隔）巡逻复活。核心插件只读快照新增 `leaseGeneration`
  代际标识（不暴露 leaseId 凭证）——这是对原核心零改动目标的明确
  调整，已写进 goals/issues；巡逻启动绑代际，代际变即终止不继承，
  续租同代际不误杀。宿主契约改为先 tick 再读 desiredMove
  （页面主循环、sim 演示、测试 rig 一致），旧期望不在新租约下发。
  - FIX01 释放后同 owner 重获：代际 +1，巡逻 stopped/lease-lost，
    desired 为空，快照含 leaseGeneration 且不含 leaseId。
  - FIX02 到期后同 owner 重获：同上。
  - FIX03 续租同代际巡逻不误杀；新代际不继承（visited 不变）；
    显式 StartPatrol 重启绑新代际并行驶。
  - FIX04 两端目标归零：Node 与页面内联核心同场景，核心 cmd、
    载体 cmd、targetSpeed 均为 0，页面 desiredMove 为空未下发。
- 核心改动范围证据：`core/protocol.js` sha256 36261cb0…83b4 与
  V0.5 基线一致未改；`core/control-core.js` sha256 817c9e02…2293，
  相对基线 c725ddda…b1b54 仅快照新增 leaseGeneration 字段及注释。
  index.html 内联核心与巡逻插件同步同字段同绑定。
- `node sim/simulator.js`：巡逻 2 路线点 done、visited=2、停稳 0.00。
- 页面内联脚本语法校验通过（vm.Script 编译 1 个 script 块）；
  巡逻按钮/内联插件/手动优先接线由 V6-AC11 静态断言覆盖，
  真实浏览器人工实操 MANUAL PENDING。

失败记录：首跑页面抽取环境无 `obstacles` 全局致 install 抛错，
已加 typeof 守卫（抽取环境障碍表为空，真实页面传场景障碍表）。
P1 修复首跑 FIX02 失败：attach 已自动授予长租约，短租约申请被
ALREADY_OWNER 拒绝；测试改为先释放再申请短租约后全绿。
