# V0.5 状态与遗留

- 状态：自动化验收完成，待独立源码复审；人工验收 MANUAL PENDING。
- 核心只留通用件；业务在 plugins/manipulation、plugins/cube-world、
  plugins/transport-task，组合入口 plugins/compose.js（页面内联镜像）。
- 插件边界：注册指令+参数校验、读冻结快照、提交执行请求
  （通用执行器通道/持有落位/安全停止/执行器复位）、维护自己状态；
  不能改状态机/租约 generation/锁存/载体目标/遥测有效性/去重缓存。
- 插件异常：核心捕获、禁用插件、安全停止；Stop/EStop 不受影响。
- 能力不符：注册时拒绝或切换时禁用（指令 UNSUPPORTED），切回
  能力相符载体自动恢复；手动禁用指令 PLUGIN_DISABLED。
- 遗留如实：页面仍为内联核心+插件副本（抽取集成测试），迁模块
  引用待 http 托管；插件为静态注册，无热插拔/市场/DI 容器（本版不做）。
