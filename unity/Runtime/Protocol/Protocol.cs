// 职责：Protocol V3 契约与结构校验，与 core/protocol.js 逐项对齐
// （单位 m、m/s、ms，版本 3）。纯 C#，零 UnityEngine 依赖。
// 安全：非法消息不改状态、不消费 id；过期与去重由 JS 核心执行，
// 本层只查结构——与 protocol.js 同一分工，不出现第二套裁决。
using System;
using System.Collections.Generic;

namespace MechCockpit.Protocol
{
    public static class Err
    {
        public const int Ok = 0, Expired = 1001, Duplicate = 1002,
            Unsupported = 1003, IllegalState = 1004, Latched = 1005,
            OutOfWorkspace = 1006, Disconnected = 1009,
            StaleTelemetry = 1010, Invalid = 1011, NoTelemetry = 1012,
            DedupFull = 1013, NoLease = 1014, NotOwner = 1015,
            LeaseExpired = 1016, LeaseStale = 1017, Priority = 1018,
            HandoverPending = 1019, UnknownSource = 1020,
            AlreadyOwner = 1021, PluginDisabled = 1022,
            PluginError = 1023, PluginCtxStale = 1024, PluginReadonly = 1025;
    }

    public struct Validation
    {
        public bool Ok;
        public int Code;
        public string Reason;
        public double PermitAt;     // 遥测许可锚点（仅 ValidateTelemetry）
        public double? SampleAgeMs; // 遥测样本年龄（仅 ValidateTelemetry）
        public static Validation Pass() { return new Validation { Ok = true, Code = Err.Ok }; }
        public static Validation Bad(string reason)
        { return new Validation { Ok = false, Code = Err.Invalid, Reason = reason }; }
        public static Validation Fail(int code, string reason)
        { return new Validation { Ok = false, Code = code, Reason = reason }; }
    }

    public static class ProtocolV3
    {
        public const int Version = 3;
        public const double TelemetryMaxAgeMs = 500;
        public const double MaxTtlMs = 60000;
        public const double ClockSkewMs = 1000;

        static readonly HashSet<string> CoreActions = new HashSet<string>
        {
            "Enable", "Disable", "Stop", "EStop", "Reset", "Move",
            "SetArmPose", "SetArmTarget",
            "AcquireControl", "RenewControl", "ReleaseControl"
        };

        static int _id;
        public static JsonValue Command(string action, JsonValue paramsObj,
            double now, double ttlMs, string id)
        {
            var c = JsonValue.Obj();
            c.Set("kind", JsonValue.Of("Command"));
            c.Set("version", JsonValue.Of(Version));
            c.Set("id", JsonValue.Of(id ?? ("cmd-" + (++_id))));
            c.Set("action", JsonValue.Of(action));
            c.Set("params", paramsObj ?? JsonValue.Obj());
            c.Set("issuedAt", JsonValue.Of(now));
            c.Set("expiry", JsonValue.Of(now + ttlMs));
            return c;
        }

        public static JsonValue Telemetry(long seq, string state,
            double x, double z, double heading, bool holding, JsonValue extra)
        {
            var t = JsonValue.Obj();
            t.Set("kind", JsonValue.Of("Telemetry"));
            t.Set("version", JsonValue.Of(Version));
            t.Set("seq", JsonValue.Of(seq));
            t.Set("state", JsonValue.Of(state));
            var pos = JsonValue.Obj();
            pos.Set("x", JsonValue.Of(x));
            pos.Set("z", JsonValue.Of(z));
            pos.Set("heading", JsonValue.Of(heading));
            t.Set("pos", pos);
            t.Set("holding", JsonValue.Of(holding));
            if (extra != null && extra.IsObj)
                foreach (var kv in extra.Object) t.Set(kv.Key, kv.Value);
            return t;
        }

        public static JsonValue Capability(string carrierId, JsonValue caps)
        {
            var c = JsonValue.Obj();
            c.Set("kind", JsonValue.Of("Capability"));
            c.Set("version", JsonValue.Of(Version));
            c.Set("carrierId", JsonValue.Of(carrierId));
            if (caps != null && caps.IsObj)
                foreach (var kv in caps.Object) c.Set(kv.Key, kv.Value);
            return c;
        }

        public static JsonValue Fault(int code, string reason)
        {
            var f = JsonValue.Obj();
            f.Set("kind", JsonValue.Of("Fault"));
            f.Set("version", JsonValue.Of(Version));
            f.Set("code", JsonValue.Of(code));
            f.Set("reason", JsonValue.Of(reason));
            return f;
        }

        public static JsonValue Event(string type, string commandId, JsonValue detail)
        {
            var e = JsonValue.Obj();
            e.Set("kind", JsonValue.Of("Event"));
            e.Set("version", JsonValue.Of(Version));
            e.Set("type", JsonValue.Of(type));
            e.Set("commandId", JsonValue.Of(commandId));
            e.Set("detail", detail ?? JsonValue.Null());
            return e;
        }

        static bool Fin(JsonValue v, double a, double b)
        {
            return v != null && v.Kind == JsonKind.Number
                && !double.IsNaN(v.Number) && !double.IsInfinity(v.Number)
                && v.Number >= a && v.Number <= b;
        }
        static bool IsInt(JsonValue v)
        {
            return v != null && v.Kind == JsonKind.Number
                && v.Number == Math.Truncate(v.Number)
                && !double.IsInfinity(v.Number);
        }
        static bool Str(JsonValue v, int maxLen)
        {
            return v != null && v.Kind == JsonKind.String
                && v.String.Length > 0 && v.String.Length <= maxLen;
        }

        // 只查结构；过期由核心执行（仅 EStop 豁免，Reset 不豁免）。
        // pluginActions：插件注册的业务指令名集合，可为 null。
        public static Validation ValidateCommand(JsonValue cmd, double now,
            ICollection<string> pluginActions)
        {
            if (cmd == null || !cmd.IsObj) return Validation.Bad("command not an object");
            var kind = cmd.Get("kind");
            if (kind == null || kind.Kind != JsonKind.String || kind.String != "Command")
                return Validation.Bad("kind must be Command");
            var ver = cmd.Get("version");
            if (ver == null || ver.Kind != JsonKind.Number || ver.Number != Version)
                return Validation.Bad("unsupported protocol version");
            if (!Str(cmd.Get("id"), 128))
                return Validation.Bad("command id must be non-empty string <=128");
            var act = cmd.Get("action");
            if (act == null || act.Kind != JsonKind.String || act.String.Length == 0)
                return Validation.Bad("action must be non-empty string");
            string action = act.String;
            bool isPlugin = pluginActions != null && pluginActions.Contains(action);
            if (!CoreActions.Contains(action) && !isPlugin)
                return Validation.Fail(Err.Unsupported, "unknown action " + action);
            var p = cmd.Get("params");
            if (p == null || !p.IsObj) return Validation.Bad("params must be an object");
            // 来源信封：自声明类型/优先级不采信，注册表在核心绑定。
            var src = cmd.Get("source");
            if (src != null)
            {
                if (!src.IsObj) return Validation.Bad("source must be an object");
                if (!Str(src.Get("ownerId"), 64))
                    return Validation.Bad("source.ownerId must be non-empty string <=64");
                var lease = src.Get("leaseId");
                if (lease != null && lease.Kind != JsonKind.Null && !Str(lease, 128))
                    return Validation.Bad("source.leaseId must be non-empty string <=128 or null");
                var gen = src.Get("generation");
                if (gen != null && gen.Kind != JsonKind.Null
                    && (!IsInt(gen) || gen.Number < 0))
                    return Validation.Bad("source.generation must be non-negative integer or null");
                var st = src.Get("sourceType");
                if (st != null && st.Kind != JsonKind.String)
                    return Validation.Bad("source.sourceType must be string");
                var pr = src.Get("priority");
                if (pr != null && pr.Kind != JsonKind.Number)
                    return Validation.Bad("source.priority must be number");
            }
            if (!Fin(cmd.Get("issuedAt"), -1e15, 1e15))
                return Validation.Bad("issuedAt must be finite number");
            if (!Fin(cmd.Get("expiry"), -1e15, 1e15))
                return Validation.Bad("expiry must be finite number");
            double issuedAt = cmd.Get("issuedAt").Number;
            double expiry = cmd.Get("expiry").Number;
            if (expiry <= issuedAt) return Validation.Bad("expiry must be after issuedAt");
            if (expiry - issuedAt > MaxTtlMs)
                return Validation.Bad("ttl exceeds " + MaxTtlMs + "ms");
            if (issuedAt > now + ClockSkewMs)
                return Validation.Bad("issuedAt in future beyond skew");

            switch (action)
            {
                case "Move":
                    if (!Fin(p.Get("throttle"), -2, 2))
                        return Validation.Bad("throttle must be finite in [-2,2]");
                    if (!Fin(p.Get("steer"), -2, 2))
                        return Validation.Bad("steer must be finite in [-2,2]");
                    break;
                case "SetArmTarget":
                {
                    var target = p.Get("target");
                    if (target == null || !target.IsObj)
                        return Validation.Bad("target must be an object");
                    foreach (var k in new[] { "reach", "height", "lateral" })
                        if (!Fin(target.Get(k), -10, 10))
                            return Validation.Bad("target." + k + " must be finite in [-10,10]");
                    break;
                }
                case "SetArmPose":
                    if (!Str(p.Get("pose"), 32))
                        return Validation.Bad("pose must be non-empty string");
                    break;
                case "Reset":
                {
                    var confirm = p.Get("confirm");
                    if (confirm != null && confirm.Kind != JsonKind.Bool)
                        return Validation.Bad("confirm must be boolean");
                    var latchGen = p.Get("latchGen");
                    if (latchGen != null && (!IsInt(latchGen) || latchGen.Number < 0))
                        return Validation.Bad("latchGen must be non-negative integer");
                    var nonce = p.Get("resetNonce");
                    if (nonce != null && nonce.Kind != JsonKind.Null && !Str(nonce, 128))
                        return Validation.Bad("resetNonce must be non-empty string <=128 or null");
                    break;
                }
                case "AcquireControl":
                    if (!Str(p.Get("ownerId"), 64))
                        return Validation.Bad("ownerId must be non-empty string <=64");
                    if (src != null && src.Get("ownerId").String != p.Get("ownerId").String)
                        return Validation.Bad(
                            "source.ownerId must equal params.ownerId (identity binding)");
                    if (p.Has("ttlMs") && !Fin(p.Get("ttlMs"), 100, 600000))
                        return Validation.Bad("ttlMs in [100,600000]");
                    break;
                case "RenewControl":
                case "ReleaseControl":
                    if (!Str(p.Get("ownerId"), 64))
                        return Validation.Bad("ownerId must be non-empty string <=64");
                    if (!Str(p.Get("leaseId"), 128))
                        return Validation.Bad("leaseId must be non-empty string <=128");
                    var g = p.Get("generation");
                    if (!IsInt(g) || g.Number < 0)
                        return Validation.Bad("generation must be non-negative integer");
                    if (src != null && src.Get("ownerId").String != p.Get("ownerId").String)
                        return Validation.Bad(
                            "source.ownerId must equal params.ownerId (identity binding)");
                    if (action == "RenewControl" && p.Has("ttlMs")
                        && !Fin(p.Get("ttlMs"), 100, 600000))
                        return Validation.Bad("ttlMs in [100,600000]");
                    break;
            }
            return Validation.Pass();
        }

        public sealed class TelemetryContext
        {
            public string CarrierId;
            public string SessionId;
            public double? Now;
            public double? MaxAgeMs;
        }

        // 遥测须绑当前载体/session；legacy grip 忽略，不规范化。
        public static Validation ValidateTelemetry(JsonValue t, TelemetryContext ctx)
        {
            if (ctx == null) ctx = new TelemetryContext();
            if (t == null || !t.IsObj) return Validation.Bad("telemetry not an object");
            var kind = t.Get("kind");
            if (kind == null || kind.Kind != JsonKind.String || kind.String != "Telemetry")
                return Validation.Bad("kind must be Telemetry");
            var ver = t.Get("version");
            if (ver == null || ver.Kind != JsonKind.Number || ver.Number != Version)
                return Validation.Bad("unsupported protocol version");
            var seq = t.Get("seq");
            if (!IsInt(seq) || seq.Number < 0)
                return Validation.Bad("seq must be non-negative integer");
            var carrier = t.Get("carrierId");
            if (carrier == null || carrier.Kind != JsonKind.String
                || carrier.String.Length == 0)
                return Validation.Bad("carrierId required");
            if (ctx.CarrierId != null && carrier.String != ctx.CarrierId)
                return Validation.Bad("telemetry carrier mismatch " + carrier.String);
            var session = t.Get("sessionId");
            if (session == null || session.Kind != JsonKind.String
                || session.String.Length == 0)
                return Validation.Bad("sessionId required");
            if (ctx.SessionId != null && session.String != ctx.SessionId)
                return Validation.Bad("telemetry session mismatch (old session)");
            var state = t.Get("state");
            if (state == null || state.Kind != JsonKind.String
                || state.String.Length == 0)
                return Validation.Bad("state required");
            var pos = t.Get("pos");
            if (pos == null || !pos.IsObj
                || !Fin(pos.Get("x"), -1000, 1000)
                || !Fin(pos.Get("z"), -1000, 1000))
                return Validation.Bad("pos.x/z must be finite in range");
            if (pos.Has("heading") && !Fin(pos.Get("heading"), -1e4, 1e4))
                return Validation.Bad("pos.heading finite");
            var holding = t.Get("holding");
            if (holding == null || holding.Kind != JsonKind.Bool)
                return Validation.Bad("holding must be boolean");
            if (!Fin(t.Get("actualSpeed"), -50, 50))
                return Validation.Bad("actualSpeed must be finite in [-50,50]");
            if (t.Has("targetSpeed") && !Fin(t.Get("targetSpeed"), -50, 50))
                return Validation.Bad("targetSpeed finite");
            if (t.Has("gripper") && !Fin(t.Get("gripper"), 0, 1))
                return Validation.Bad("gripper in [0,1]");
            var ack = t.Get("stopAck");
            if (ack != null && ack.Kind != JsonKind.Null && !Str(ack, 128))
                return Validation.Bad("stopAck must be non-empty string <=128 or null");
            var arm = t.Get("armActual");
            if (arm != null)
            {
                if (!arm.IsObj) return Validation.Bad("armActual object");
                foreach (var k in new[] { "reach", "height", "lateral" })
                    if (!Fin(arm.Get(k), -10, 10))
                        return Validation.Bad("armActual." + k + " finite");
            }
            if (!Fin(t.Get("at"), -1e15, 1e15))
                return Validation.Bad("at timestamp required finite");
            double at = t.Get("at").Number;
            if (ctx.Now.HasValue && at > ctx.Now.Value + ClockSkewMs)
                return Validation.Bad("telemetry timestamp in future beyond skew "
                    + (at - ctx.Now.Value) + "ms > " + ClockSkewMs + "ms");
            double maxAge = ctx.MaxAgeMs ?? TelemetryMaxAgeMs;
            if (ctx.Now.HasValue && ctx.Now.Value - at > maxAge)
                return Validation.Fail(Err.StaleTelemetry,
                    "stale telemetry sample age " + (ctx.Now.Value - at)
                    + "ms > " + maxAge + "ms");
            var ok = Validation.Pass();
            // 许可锚点不晚于接收时刻：未来采样不延长许可。
            ok.PermitAt = ctx.Now.HasValue ? Math.Min(at, ctx.Now.Value) : at;
            ok.SampleAgeMs = ctx.Now.HasValue ? ctx.Now.Value - at : (double?)null;
            return ok;
        }
    }
}
