// ⚠️ UnityEngine 依赖层（与纯 C# 层分开，云端 mono 不编译本文件）。
// 编辑器/真机实测状态：MANUAL PENDING——未在 Unity 编辑器跑过，
// 不以纯 C# 测试冒充。拉进 Unity 后挂到 R-03 物体上验证。
// 职责：把纯 C# R03Carrier 的状态同步到 Transform，并周期采样遥测
// 交给宿主传输层（传输不在 V0.8 范围，由宿主注入回调）。
using System;
using MechCockpit.Adapter;
using MechCockpit.Protocol;
using UnityEngine;

namespace MechCockpit.Unity
{
    public sealed class R03CarrierBehaviour : MonoBehaviour
    {
        public R03Carrier Carrier { get; private set; }
        // 宿主注入：遥测 JSON 出口（WebSocket/本地回环由宿主决定）。
        public Action<string> TelemetrySink;
        // 共享单调时钟（ms），宿主注入；默认用 Time.realtimeSinceStartup。
        public Func<double> NowMs;

        void Awake()
        {
            Carrier = new R03Carrier(
                transform.position.x, transform.position.z,
                Units.YawDegToHeading(transform.eulerAngles.y), null);
            if (NowMs == null)
                NowMs = () => Time.realtimeSinceStartupAsDouble * 1000.0;
        }

        void FixedUpdate()
        {
            Carrier.Step(Time.fixedDeltaTime);
            var p = Units.CoreToUnity(Carrier.X, Carrier.Z, transform.position.y);
            transform.position = new Vector3((float)p.X, (float)p.Y, (float)p.Z);
            transform.rotation = Quaternion.Euler(
                0f, (float)Units.HeadingToYawDeg(Carrier.Heading), 0f);
            if (TelemetrySink != null)
                TelemetrySink(Carrier.BuildTelemetry(NowMs()).ToJson());
        }

        // 核心裁决后的执行目标入口（原始意图不直达这里）。
        public void ApplyAdjudicatedTarget(double throttle, double steer)
        { Carrier.Apply(throttle, steer); }

        public void SetHalted(bool halted) { Carrier.Halted = halted; }
    }
}
