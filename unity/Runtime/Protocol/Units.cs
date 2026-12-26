// 职责：协议坐标/单位 ↔ Unity 坐标/单位映射（纯 C#）。
// 约定见 docs/versions/V0.8/goals.md：协议 pos.x 右、pos.z 前、
// heading 弧度 0 朝 +z 正向朝 +x；Unity 1 unit=1 m、X 右 Y 上 Z 前、
// yaw 度。转换只在适配器边界发生，协议层不出现 Unity 单位。
using System;

namespace MechCockpit.Protocol
{
    // 纯 C# 三维向量，避免纯层依赖 UnityEngine.Vector3。
    public struct Vec3
    {
        public double X, Y, Z;
        public Vec3(double x, double y, double z) { X = x; Y = y; Z = z; }
    }

    public static class Units
    {
        public const double RadToDeg = 180.0 / Math.PI;
        public const double DegToRad = Math.PI / 180.0;

        // 协议地面坐标 + 高度 → Unity 世界坐标（米直映射）。
        public static Vec3 CoreToUnity(double x, double z, double height)
        { return new Vec3(x, height, z); }

        // Unity 世界坐标 → 协议地面坐标（height 由调用方取 Y）。
        public static void UnityToCore(Vec3 unity, out double x, out double z)
        { x = unity.X; z = unity.Z; }

        // heading 弧度 → Unity yaw 度（绕 Y 轴，forward=(sin,0,cos)）。
        public static double HeadingToYawDeg(double headingRad)
        { return headingRad * RadToDeg; }

        public static double YawDegToHeading(double yawDeg)
        { return yawDeg * DegToRad; }

        // heading 方向单位向量（协议地面）：dx=sin、dz=cos，与 sim 一致。
        public static void HeadingForward(double headingRad,
            out double dx, out double dz)
        { dx = Math.Sin(headingRad); dz = Math.Cos(headingRad); }
    }
}
