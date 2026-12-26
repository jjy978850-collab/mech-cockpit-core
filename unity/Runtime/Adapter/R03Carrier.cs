// 职责：R-03 巡检载体纯 C# 运动学实现（无臂无夹爪、maxSpeed 2.2、
// poses park/scan、workspace null），语义对齐 sim 的 surveyCarrier。
// 停止语义同 sim：普通停=目标归零制动衰减；急停 halted=断电
// 紧急衰减；fault=断电故障衰减。实际速度不瞬移（碰撞除外）。
using System;
using System.Collections.Generic;
using MechCockpit.Protocol;

namespace MechCockpit.Adapter
{
    public sealed class R03Carrier : ICarrierAdapter
    {
        public const double MaxSpeed = 2.2;

        public string Id { get; private set; }
        public JsonValue Capabilities { get; private set; }
        public string SessionId { get; set; }
        public bool Halted { get; set; }
        public string StopAckNonce { get; set; }
        public double ActualSpeed { get; private set; }
        public bool Contact { get; private set; }
        public bool Holding { get { return false; } }
        public double TargetSpeed { get { return _throttle * MaxSpeed; } }

        public double X { get; private set; }
        public double Z { get; private set; }
        public double Heading { get; private set; }
        public string Pose { get; private set; }

        readonly double _startX, _startZ, _startHeading;
        readonly List<Obstacle> _obstacles;
        double _throttle, _steer;
        int? _fault;
        long _seq;

        public R03Carrier() : this(8, -12, 0, null) { }

        public R03Carrier(double startX, double startZ, double startHeading,
            IEnumerable<Obstacle> obstacles)
        {
            Id = "R-03";
            _startX = startX; _startZ = startZ; _startHeading = startHeading;
            _obstacles = obstacles != null
                ? new List<Obstacle>(obstacles)
                : new List<Obstacle> { new Obstacle(0, 8, 1.2) };
            var caps = JsonValue.Obj();
            caps.Set("label", JsonValue.Of("R-03 survey"));
            caps.Set("maxSpeed", JsonValue.Of(MaxSpeed));
            caps.Set("arm", JsonValue.Of(false));
            caps.Set("gripper", JsonValue.Of(false));
            caps.Set("armRate", JsonValue.Of(1.5));
            caps.Set("actuator", JsonValue.Of("gimbal"));
            var poses = JsonValue.Arr();
            poses.Array.Add(JsonValue.Of("park"));
            poses.Array.Add(JsonValue.Of("scan"));
            caps.Set("poses", poses);
            caps.Set("workspace", JsonValue.Null());
            Capabilities = ProtocolV3.Capability(Id, caps);
            SafeInitialize();
        }

        public void SafeInitialize()
        {
            X = _startX; Z = _startZ; Heading = _startHeading;
            _throttle = 0; _steer = 0;
            ActualSpeed = 0; Contact = false;
            Halted = false; _fault = null; Pose = "park";
        }

        public void Apply(double throttle, double steer)
        { _throttle = throttle; _steer = steer; }

        public void SetArmPose(string pose) { Pose = pose; }
        public ArmTarget? PoseTarget(string pose) { return null; } // 无臂
        public void FreezeActuators() { }   // 无臂无夹爪，无可冻结
        public void ResetActuators() { }    // 无持有物
        public void SetFault(int code) { _fault = code; }
        public void ClearFault() { _fault = null; }

        static double Clamp(double v, double a, double b)
        { return Math.Max(a, Math.Min(b, v)); }

        public void Step(double dt)
        {
            if (Halted || _fault.HasValue)
            {
                double decel = (Halted ? 20 : 8) * dt;
                ActualSpeed += Clamp(0 - ActualSpeed, -decel, decel);
                if (Math.Abs(ActualSpeed) < 0.005) ActualSpeed = 0;
                Integrate(dt);
                return;
            }
            double target = TargetSpeed;
            ActualSpeed += Clamp(target - ActualSpeed, -8 * dt, 5 * dt);
            if (Math.Abs(ActualSpeed) < 0.005 && target == 0) ActualSpeed = 0;
            Heading += _steer * 0.9 * dt * (ActualSpeed >= 0 ? 1 : -1);
            Integrate(dt);
        }

        void Integrate(double dt)
        {
            double nx = X + Math.Sin(Heading) * ActualSpeed * dt;
            double nz = Z + Math.Cos(Heading) * ActualSpeed * dt;
            Contact = false;
            foreach (var o in _obstacles)
            {
                double dx = nx - o.X, dz = nz - o.Z;
                if (Math.Sqrt(dx * dx + dz * dz) < o.R + 0.6)
                { Contact = true; nx = X; nz = Z; ActualSpeed = 0; }
            }
            X = nx; Z = nz;
        }

        public JsonValue BuildTelemetry(double nowMs)
        {
            var extra = JsonValue.Obj();
            extra.Set("carrierId", JsonValue.Of(Id));
            extra.Set("sessionId", JsonValue.Of(SessionId));
            extra.Set("at", JsonValue.Of(nowMs));
            extra.Set("actualSpeed", JsonValue.Of(ActualSpeed));
            extra.Set("targetSpeed", JsonValue.Of(TargetSpeed));
            extra.Set("contact", JsonValue.Of(Contact));
            extra.Set("stopAck", JsonValue.Of(StopAckNonce));
            extra.Set("pose", JsonValue.Of(Pose));
            return ProtocolV3.Telemetry(++_seq, "sim", X, Z, Heading,
                Holding, extra);
        }
    }
}
