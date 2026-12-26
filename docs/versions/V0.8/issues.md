# V0.8 已知问题 / 待办

- Unity 编辑器实测 MANUAL PENDING：`Runtime/Unity/` 层未在
  Unity 里编译运行过，拉进工程后先验 asmdef 分程序集、
  MonoBehaviour 挂载、FixedUpdate 节拍与遥测出口。
- 传输层未做：宿主注入 TelemetrySink/目标下发，
  WebSocket 等通道选型留到联调版。
- 机械臂载体（R-02）未做：R-03 先行，接口已预留
  PoseTarget/FreezeActuators/Holding。
- mono 工具链装在云端系统层（apt），VM 重置后需重装；
  测试脚本只依赖 mcs+node。
