// 纯 C# 测试（mono/dotnet 均可跑）：金向量来自 core/protocol.js
// 实际输出（2026-12-26 生成），不是手写猜测。
// 用法：mono Tests.exe [输出目录]——给了目录则写出 C# 生成的报文，
// 供 JS validate 互验（AC10）。
using System;
using System.Collections.Generic;
using System.IO;
using MechCockpit.Adapter;
using MechCockpit.Protocol;

static class Program
{
    static int _pass, _fail;
    static void Check(string name, bool cond, string detail)
    {
        if (cond) { _pass++; Console.WriteLine("PASS " + name); }
        else { _fail++; Console.WriteLine("FAIL " + name + " " + detail); }
    }
    static void Check(string name, bool cond) { Check(name, cond, ""); }
    static bool Near(double a, double b) { return Math.Abs(a - b) < 1e-9; }

    static JsonValue Parse(string s)
    {
        JsonValue v; string err;
        if (!Json.TryParse(s, out v, out err))
            throw new Exception("parse failed: " + err + " <- " + s);
        return v;
    }

    static int Main(string[] args)
    {
        // ---- AC02/03 金向量：JS 生成，C# 解 ----
        var move = Parse("{\"kind\":\"Command\",\"version\":3,\"id\":\"cmd-1\","
            + "\"action\":\"Move\",\"params\":{\"throttle\":0.5,\"steer\":-0.25},"
            + "\"issuedAt\":1000,\"expiry\":1300}");
        Check("golden Move validates", ProtocolV3.ValidateCommand(move, 1000, null).Ok);
        Check("golden Move fields",
            Near(move.Get("params").Get("throttle").Number, 0.5)
            && Near(move.Get("params").Get("steer").Number, -0.25));

        var acq = Parse("{\"kind\":\"Command\",\"version\":3,\"id\":\"cmd-2\","
            + "\"action\":\"AcquireControl\",\"params\":{\"ownerId\":\"local-manual\","
            + "\"ttlMs\":30000},\"issuedAt\":1000,\"expiry\":2000}");
        Check("golden AcquireControl validates",
            ProtocolV3.ValidateCommand(acq, 1000, null).Ok);

        var tel = Parse("{\"kind\":\"Telemetry\",\"version\":3,\"seq\":7,"
            + "\"state\":\"sim\",\"pos\":{\"x\":1.5,\"z\":-12,\"heading\":0.5},"
            + "\"holding\":false,\"carrierId\":\"R-03\",\"sessionId\":\"s-1\","
            + "\"at\":2000,\"actualSpeed\":1.1,\"targetSpeed\":1.1,"
            + "\"contact\":false,\"stopAck\":null,\"pose\":\"park\"}");
        var ctx = new ProtocolV3.TelemetryContext
        { CarrierId = "R-03", SessionId = "s-1", Now = 2400 };
        var tv = ProtocolV3.ValidateTelemetry(tel, ctx);
        Check("golden Telemetry validates", tv.Ok, tv.Reason);
        Check("telemetry permit anchor", Near(tv.PermitAt, 2000)
            && tv.SampleAgeMs.HasValue && Near(tv.SampleAgeMs.Value, 400));

        var cap = Parse("{\"kind\":\"Capability\",\"version\":3,"
            + "\"carrierId\":\"R-03\",\"label\":\"R-03 survey\",\"maxSpeed\":2.2,"
            + "\"arm\":false,\"gripper\":false,\"armRate\":1.5,"
            + "\"actuator\":\"gimbal\",\"poses\":[\"park\",\"scan\"],\"workspace\":null}");
        Check("golden Capability fields",
            cap.Get("arm").Bool == false
            && cap.Get("workspace").Kind == JsonKind.Null
            && cap.Get("poses").Array.Count == 2);

        // ---- AC02/03 C# 生成与 JS 字段对齐 ----
        var p = JsonValue.Obj();
        p.Set("throttle", JsonValue.Of(0.5));
        p.Set("steer", JsonValue.Of(-0.25));
        string moveJson = ProtocolV3.Command("Move", p, 1000, 300, "cmd-1").ToJson();
        Check("C# Move JSON equals JS golden", moveJson ==
            "{\"kind\":\"Command\",\"version\":3,\"id\":\"cmd-1\","
            + "\"action\":\"Move\",\"params\":{\"throttle\":0.5,\"steer\":-0.25},"
            + "\"issuedAt\":1000,\"expiry\":1300}", moveJson);

        var r03 = new R03Carrier();
        r03.SessionId = "s-1";
        string capJson = r03.Capabilities.ToJson();
        Check("R-03 capability equals JS golden", capJson ==
            "{\"kind\":\"Capability\",\"version\":3,\"carrierId\":\"R-03\","
            + "\"label\":\"R-03 survey\",\"maxSpeed\":2.2,\"arm\":false,"
            + "\"gripper\":false,\"armRate\":1.5,\"actuator\":\"gimbal\","
            + "\"poses\":[\"park\",\"scan\"],\"workspace\":null}", capJson);

        // ---- AC05 非法消息：错误码与核心一致 ----
        var badMove = ProtocolV3.Command("Move",
            Parse("{\"throttle\":3,\"steer\":0}"), 0, 300, "x");
        var bv = ProtocolV3.ValidateCommand(badMove, 0, null);
        Check("throttle out of range INVALID",
            !bv.Ok && bv.Code == Err.Invalid, bv.Reason);

        var unknown = ProtocolV3.Command("Fly", JsonValue.Obj(), 0, 300, "x");
        var uv = ProtocolV3.ValidateCommand(unknown, 0, null);
        Check("unknown action UNSUPPORTED",
            !uv.Ok && uv.Code == Err.Unsupported, uv.Reason);
        var pluginOk = ProtocolV3.ValidateCommand(
            ProtocolV3.Command("StartPatrol", JsonValue.Obj(), 0, 300, "x"),
            0, new List<string> { "StartPatrol" });
        Check("plugin action accepted when registered", pluginOk.Ok);

        var staleCtx = new ProtocolV3.TelemetryContext
        { CarrierId = "R-03", SessionId = "s-1", Now = 2600 };
        var sv = ProtocolV3.ValidateTelemetry(tel, staleCtx);
        Check("stale telemetry STALE_TELEMETRY",
            !sv.Ok && sv.Code == Err.StaleTelemetry, sv.Reason);

        var futureCtx = new ProtocolV3.TelemetryContext
        { CarrierId = "R-03", SessionId = "s-1", Now = 500 };
        Check("future telemetry beyond skew INVALID",
            !ProtocolV3.ValidateTelemetry(tel, futureCtx).Ok);

        var mismatch = new ProtocolV3.TelemetryContext
        { CarrierId = "R-02", SessionId = "s-1", Now = 2400 };
        Check("carrier mismatch INVALID",
            !ProtocolV3.ValidateTelemetry(tel, mismatch).Ok);

        JsonValue junk; string jerr;
        Check("JSON rejects NaN literal",
            !Json.TryParse("{\"a\":NaN}", out junk, out jerr));
        Check("JSON rejects trailing data",
            !Json.TryParse("{} garbage", out junk, out jerr));
        Check("JSON rejects Infinity exponent overflow",
            !Json.TryParse("1e999", out junk, out jerr));
        var esc = Parse("{\"s\":\"a\\\"b\\\\c\\u4e2d\"}");
        Check("JSON string escapes", esc.Get("s").String == "a\"b\\c中",
            esc.Get("s").String);
        Check("JSON roundtrip", Parse(esc.ToJson()).Get("s").String == "a\"b\\c中");

        // 身份绑定：信封主体与 params 不一致拒绝
        var idBad = Parse("{\"kind\":\"Command\",\"version\":3,\"id\":\"c\","
            + "\"action\":\"AcquireControl\",\"params\":{\"ownerId\":\"ai-1\"},"
            + "\"source\":{\"ownerId\":\"local-manual\"},"
            + "\"issuedAt\":0,\"expiry\":300}");
        Check("identity binding mismatch INVALID",
            !ProtocolV3.ValidateCommand(idBad, 0, null).Ok);

        // ---- AC04 单位/坐标黄金向量 ----
        var u0 = Units.CoreToUnity(0, 0, 0);
        Check("origin maps origin", Near(u0.X, 0) && Near(u0.Y, 0) && Near(u0.Z, 0));
        var u1 = Units.CoreToUnity(1, 0, 2);
        Check("(1,0) right, height up",
            Near(u1.X, 1) && Near(u1.Z, 0) && Near(u1.Y, 2));
        var u2 = Units.CoreToUnity(0, 1, 0);
        Check("(0,1) forward", Near(u2.X, 0) && Near(u2.Z, 1));
        Check("heading 90deg yaw", Near(Units.HeadingToYawDeg(Math.PI / 2), 90));
        Check("yaw roundtrip",
            Near(Units.YawDegToHeading(Units.HeadingToYawDeg(0.5)), 0.5));
        double dx, dz;
        Units.HeadingForward(Math.PI / 2, out dx, out dz);
        Check("heading 90 forward +x", Near(dx, 1) && Near(dz, 0));
        double bx, bz;
        Units.UnityToCore(Units.CoreToUnity(3.5, -7.25, 1), out bx, out bz);
        Check("position roundtrip", Near(bx, 3.5) && Near(bz, -7.25));

        // ---- AC06/07/08 R-03 行为 ----
        var car = new R03Carrier(0, -12, 0, new List<Obstacle>());
        car.SessionId = "s-1";
        Check("R-03 no arm pose target", car.PoseTarget("grab") == null);
        car.Apply(1, 0);
        for (int i = 0; i < 100; i++) car.Step(0.05);
        Check("R-03 reaches maxSpeed cap", Near(car.ActualSpeed, R03Carrier.MaxSpeed),
            car.ActualSpeed.ToString());
        Check("R-03 moved forward", car.Z > -12 && Near(car.X, 0),
            car.X + "," + car.Z);
        var tel2 = car.BuildTelemetry(5000);
        Check("R-03 telemetry validates", ProtocolV3.ValidateTelemetry(tel2,
            new ProtocolV3.TelemetryContext
            { CarrierId = "R-03", SessionId = "s-1", Now = 5100 }).Ok);
        Check("telemetry target/actual separate",
            tel2.Has("targetSpeed") && tel2.Has("actualSpeed"));

        // 急停：断电衰减，不瞬移
        car.Halted = true;
        car.Step(0.05);
        Check("estop decays not teleport",
            car.ActualSpeed > 0 && car.ActualSpeed < R03Carrier.MaxSpeed,
            car.ActualSpeed.ToString());
        for (int i = 0; i < 100; i++) car.Step(0.05);
        Check("estop settles to zero", Near(car.ActualSpeed, 0));

        // 碰撞：实际归零、目标保留
        var crash = new R03Carrier(0, 6.5, 0,
            new List<Obstacle> { new Obstacle(0, 8, 1.2) });
        crash.SessionId = "s-1";
        crash.Apply(1, 0);
        for (int i = 0; i < 60 && !crash.Contact; i++) crash.Step(0.05);
        Check("collision contact", crash.Contact);
        Check("collision actual zero target kept",
            Near(crash.ActualSpeed, 0) && Near(crash.TargetSpeed, R03Carrier.MaxSpeed));

        // ---- AC10 互验报文输出 ----
        if (args.Length > 0)
        {
            Directory.CreateDirectory(args[0]);
            File.WriteAllText(Path.Combine(args[0], "move.json"), moveJson);
            File.WriteAllText(Path.Combine(args[0], "capability.json"), capJson);
            File.WriteAllText(Path.Combine(args[0], "telemetry.json"),
                tel2.ToJson());
            var rp = JsonValue.Obj();
            rp.Set("confirm", JsonValue.Of(true));
            rp.Set("latchGen", JsonValue.Of(2));
            rp.Set("resetNonce", JsonValue.Of("nonce-1"));
            File.WriteAllText(Path.Combine(args[0], "reset.json"),
                ProtocolV3.Command("Reset", rp, 1000, 300, "cmd-r").ToJson());
        }

        Console.WriteLine("RESULT " + _pass + " pass / " + _fail + " fail");
        return _fail == 0 ? 0 : 1;
    }
}
