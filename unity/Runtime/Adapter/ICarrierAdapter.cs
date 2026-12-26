// 职责：载体适配器接口，与 sim/simulator.js 的 SimCarrier 表面对齐。
// 核心只认能力/目标/遥测，不按载体 id 特判；适配器只执行核心
// 裁决后的目标并回真实遥测，不做仲裁/状态机（那是 JS 核心一份）。
using MechCockpit.Protocol;

namespace MechCockpit.Adapter
{
    public struct ArmTarget
    {
        public double Reach, Height, Lateral;
        public ArmTarget(double reach, double height, double lateral)
        { Reach = reach; Height = height; Lateral = lateral; }
    }

    public struct Obstacle
    {
        public double X, Z, R;
        public Obstacle(double x, double z, double r) { X = x; Z = z; R = r; }
    }

    public interface ICarrierAdapter
    {
        string Id { get; }
        // Capability 报文（Protocol V3），如实声明 arm/gripper/poses/
        // workspace/maxSpeed；无能力即声明无，不伪造。
        JsonValue Capabilities { get; }
        string SessionId { get; set; }
        bool Halted { get; set; }        // 急停断电：衰减停、执行器冻结
        string StopAckNonce { get; set; }
        double ActualSpeed { get; }
        double TargetSpeed { get; }
        bool Contact { get; }
        bool Holding { get; }

        void SafeInitialize();
        // 裁决后的底盘目标（throttle/steer 已限幅到 [-2,2] 结构层，
        // 实际限速由载体 maxSpeed 决定）。
        void Apply(double throttle, double steer);
        void SetArmPose(string pose);
        // 姿态预设归载体适配器，核心只按名查目标；未知姿态返回 null。
        ArmTarget? PoseTarget(string pose);
        void FreezeActuators();
        void ResetActuators();
        void SetFault(int code);
        void ClearFault();
        // 推进一个物理步（秒）。实际速度不瞬移归零（碰撞除外）。
        void Step(double dtSeconds);
        // 采样遥测：at 为采样时刻（共享单调时钟 ms），不是发送时刻。
        JsonValue BuildTelemetry(double nowMs);
    }
}
