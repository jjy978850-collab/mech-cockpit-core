// 职责：最小 JSON 值模型 + 解析/写出（纯 C#，零依赖）。
// 为什么不用 Unity JsonUtility：它不支持 Dictionary/顶层任意结构，
// 且云端无 Unity 无法验证；本文件在 mono 与 Unity 内行为一致。
// 安全：解析拒绝 NaN/Infinity 字面量、尾随垃圾、超深嵌套。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace MechCockpit.Protocol
{
    public enum JsonKind { Null, Bool, Number, String, Array, Object }

    public sealed class JsonValue
    {
        public JsonKind Kind;
        public bool Bool;
        public double Number;
        public string String;
        public List<JsonValue> Array;
        public Dictionary<string, JsonValue> Object;

        public static JsonValue Null() { return new JsonValue { Kind = JsonKind.Null }; }
        public static JsonValue Of(bool v) { return new JsonValue { Kind = JsonKind.Bool, Bool = v }; }
        public static JsonValue Of(double v) { return new JsonValue { Kind = JsonKind.Number, Number = v }; }
        public static JsonValue Of(string v)
        { return v == null ? Null() : new JsonValue { Kind = JsonKind.String, String = v }; }
        public static JsonValue Arr() { return new JsonValue { Kind = JsonKind.Array, Array = new List<JsonValue>() }; }
        public static JsonValue Obj()
        { return new JsonValue { Kind = JsonKind.Object, Object = new Dictionary<string, JsonValue>() }; }

        public bool IsObj { get { return Kind == JsonKind.Object; } }
        public JsonValue Get(string key)
        {
            JsonValue v;
            return IsObj && Object.TryGetValue(key, out v) ? v : null;
        }
        public bool Has(string key) { return Get(key) != null; }
        public JsonValue Set(string key, JsonValue v) { Object[key] = v ?? Null(); return this; }

        public string ToJson()
        {
            var sb = new StringBuilder();
            Write(sb);
            return sb.ToString();
        }

        void Write(StringBuilder sb)
        {
            switch (Kind)
            {
                case JsonKind.Null: sb.Append("null"); break;
                case JsonKind.Bool: sb.Append(Bool ? "true" : "false"); break;
                case JsonKind.Number:
                    if (double.IsNaN(Number) || double.IsInfinity(Number))
                        throw new InvalidOperationException("non-finite number cannot be encoded");
                    // 整数值不带小数点，与 JS JSON.stringify 对齐。
                    if (Number == Math.Truncate(Number) && Math.Abs(Number) < 1e15)
                        sb.Append(((long)Number).ToString(CultureInfo.InvariantCulture));
                    else
                        sb.Append(Number.ToString("R", CultureInfo.InvariantCulture));
                    break;
                case JsonKind.String: WriteString(sb, String); break;
                case JsonKind.Array:
                    sb.Append('[');
                    for (int i = 0; i < Array.Count; i++)
                    { if (i > 0) sb.Append(','); Array[i].Write(sb); }
                    sb.Append(']');
                    break;
                case JsonKind.Object:
                    sb.Append('{');
                    bool first = true;
                    foreach (var kv in Object)
                    {
                        if (!first) sb.Append(',');
                        first = false;
                        WriteString(sb, kv.Key);
                        sb.Append(':');
                        kv.Value.Write(sb);
                    }
                    sb.Append('}');
                    break;
            }
        }

        static void WriteString(StringBuilder sb, string s)
        {
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }
    }

    public static class Json
    {
        const int MaxDepth = 64;

        public static bool TryParse(string text, out JsonValue value, out string error)
        {
            value = null; error = null;
            if (text == null) { error = "null input"; return false; }
            int i = 0;
            try
            {
                SkipWs(text, ref i);
                value = ParseValue(text, ref i, 0);
                SkipWs(text, ref i);
                if (i != text.Length) { error = "trailing data at " + i; value = null; return false; }
                return true;
            }
            catch (FormatException e) { error = e.Message; value = null; return false; }
        }

        static void SkipWs(string s, ref int i)
        { while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++; }

        static JsonValue ParseValue(string s, ref int i, int depth)
        {
            if (depth > MaxDepth) throw new FormatException("nesting too deep");
            if (i >= s.Length) throw new FormatException("unexpected end");
            char c = s[i];
            if (c == '{') return ParseObject(s, ref i, depth);
            if (c == '[') return ParseArray(s, ref i, depth);
            if (c == '"') return JsonValue.Of(ParseString(s, ref i));
            if (c == 't') { Expect(s, ref i, "true"); return JsonValue.Of(true); }
            if (c == 'f') { Expect(s, ref i, "false"); return JsonValue.Of(false); }
            if (c == 'n') { Expect(s, ref i, "null"); return JsonValue.Null(); }
            if (c == '-' || (c >= '0' && c <= '9')) return ParseNumber(s, ref i);
            throw new FormatException("unexpected char '" + c + "' at " + i);
        }

        static void Expect(string s, ref int i, string lit)
        {
            if (i + lit.Length > s.Length || s.Substring(i, lit.Length) != lit)
                throw new FormatException("expected " + lit + " at " + i);
            i += lit.Length;
        }

        static JsonValue ParseObject(string s, ref int i, int depth)
        {
            var v = JsonValue.Obj();
            i++; SkipWs(s, ref i);
            if (i < s.Length && s[i] == '}') { i++; return v; }
            while (true)
            {
                SkipWs(s, ref i);
                if (i >= s.Length || s[i] != '"') throw new FormatException("object key must be string at " + i);
                string key = ParseString(s, ref i);
                SkipWs(s, ref i);
                if (i >= s.Length || s[i] != ':') throw new FormatException("expected ':' at " + i);
                i++; SkipWs(s, ref i);
                v.Object[key] = ParseValue(s, ref i, depth + 1);
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == '}') { i++; return v; }
                throw new FormatException("expected ',' or '}' at " + i);
            }
        }

        static JsonValue ParseArray(string s, ref int i, int depth)
        {
            var v = JsonValue.Arr();
            i++; SkipWs(s, ref i);
            if (i < s.Length && s[i] == ']') { i++; return v; }
            while (true)
            {
                SkipWs(s, ref i);
                v.Array.Add(ParseValue(s, ref i, depth + 1));
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == ']') { i++; return v; }
                throw new FormatException("expected ',' or ']' at " + i);
            }
        }

        static string ParseString(string s, ref int i)
        {
            var sb = new StringBuilder();
            i++; // opening quote
            while (true)
            {
                if (i >= s.Length) throw new FormatException("unterminated string");
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c == '\\')
                {
                    if (i >= s.Length) throw new FormatException("unterminated escape");
                    char e = s[i++];
                    switch (e)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (i + 4 > s.Length) throw new FormatException("bad \\u escape");
                            int code;
                            if (!int.TryParse(s.Substring(i, 4), NumberStyles.HexNumber,
                                    CultureInfo.InvariantCulture, out code))
                                throw new FormatException("bad \\u escape");
                            i += 4;
                            // 代理对：高代理后跟 \uDC00-\uDFFF 时合并。
                            if (code >= 0xD800 && code <= 0xDBFF && i + 6 <= s.Length
                                && s[i] == '\\' && s[i + 1] == 'u')
                            {
                                int lo;
                                if (int.TryParse(s.Substring(i + 2, 4), NumberStyles.HexNumber,
                                        CultureInfo.InvariantCulture, out lo)
                                    && lo >= 0xDC00 && lo <= 0xDFFF)
                                { i += 6; sb.Append((char)code); sb.Append((char)lo); break; }
                            }
                            sb.Append((char)code);
                            break;
                        default: throw new FormatException("bad escape \\" + e);
                    }
                }
                else if (c < 0x20) throw new FormatException("control char in string");
                else sb.Append(c);
            }
        }

        static JsonValue ParseNumber(string s, ref int i)
        {
            int start = i;
            if (s[i] == '-') i++;
            if (i >= s.Length) throw new FormatException("bad number");
            if (s[i] == '0') i++;
            else if (s[i] >= '1' && s[i] <= '9')
            { while (i < s.Length && s[i] >= '0' && s[i] <= '9') i++; }
            else throw new FormatException("bad number at " + start);
            if (i < s.Length && s[i] == '.')
            {
                i++;
                if (i >= s.Length || s[i] < '0' || s[i] > '9')
                    throw new FormatException("bad fraction at " + start);
                while (i < s.Length && s[i] >= '0' && s[i] <= '9') i++;
            }
            if (i < s.Length && (s[i] == 'e' || s[i] == 'E'))
            {
                i++;
                if (i < s.Length && (s[i] == '+' || s[i] == '-')) i++;
                if (i >= s.Length || s[i] < '0' || s[i] > '9')
                    throw new FormatException("bad exponent at " + start);
                while (i < s.Length && s[i] >= '0' && s[i] <= '9') i++;
            }
            double d;
            if (!double.TryParse(s.Substring(start, i - start), NumberStyles.Float,
                    CultureInfo.InvariantCulture, out d)
                || double.IsNaN(d) || double.IsInfinity(d))
                throw new FormatException("non-finite number at " + start);
            return JsonValue.Of(d);
        }
    }
}
