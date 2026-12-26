# V0.6 已知问题

- 插件 ctx 无底盘通道，巡逻为意图源：期望 Move 由宿主循环经核心
  裁决下发。若要插件直驱，须另版给核心加通用底盘通道。
- P1（已修）：巡逻原只绑 leaseOwner，同 owner 释放/到期后重获租约
  （无 tick 间隔、停稳即授予）巡逻会复活。修法是对原核心零改动的
  明确调整：插件只读快照新增 leaseGeneration 代际标识（不暴露
  leaseId 凭证），巡逻启动绑代际、代际变即终止；宿主先 tick 再读
  desiredMove。FIX01–FIX04 覆盖，见 test-report。
- 遇障只停不绕行；障碍表由宿主装配传入，核心/插件不感知未知障碍。
- 人工浏览器实操 MANUAL PENDING。
