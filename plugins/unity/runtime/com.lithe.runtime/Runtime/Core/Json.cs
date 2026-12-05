using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace Lithe.Core
{
    public enum JsonKind { Null, Bool, Number, String, Array, Object }

    /// <summary>
    /// A parsed JSON value. Small, allocation-light and self-contained so the core needs neither
    /// System.Text.Json nor UnityEngine.JsonUtility. Object keys keep their file order.
    /// </summary>
    public sealed class JsonValue
    {
        public static readonly JsonValue Null = new JsonValue(JsonKind.Null);

        public readonly JsonKind Kind;
        public readonly double Number;
        public readonly bool Bool;
        public readonly string String;
        public readonly List<JsonValue> Items;
        public readonly List<string> Keys;
        private readonly Dictionary<string, JsonValue> map;

        private JsonValue(JsonKind kind) { Kind = kind; }
        internal JsonValue(double number) { Kind = JsonKind.Number; Number = number; }
        internal JsonValue(bool value) { Kind = JsonKind.Bool; Bool = value; }
        internal JsonValue(string value) { Kind = JsonKind.String; String = value; }
        internal JsonValue(List<JsonValue> items) { Kind = JsonKind.Array; Items = items; }
        internal JsonValue(List<string> keys, Dictionary<string, JsonValue> values)
        {
            Kind = JsonKind.Object;
            Keys = keys;
            map = values;
        }

        public bool IsNull { get { return Kind == JsonKind.Null; } }
        public bool IsNumber { get { return Kind == JsonKind.Number; } }
        public bool IsString { get { return Kind == JsonKind.String; } }
        public bool IsArray { get { return Kind == JsonKind.Array; } }
        public bool IsObject { get { return Kind == JsonKind.Object; } }
        public int Count { get { return Items != null ? Items.Count : 0; } }

        /// <summary>Member of an object, or null when this is not an object or has no such key (JS undefined).</summary>
        public JsonValue Get(string key)
        {
            if (map == null) return null;
            JsonValue v;
            return map.TryGetValue(key, out v) ? v : null;
        }

        public JsonValue this[int index] { get { return Items[index]; } }

        public static JsonValue Parse(string text)
        {
            var p = new Parser(text);
            p.SkipWhitespace();
            JsonValue v = p.ReadValue();
            p.SkipWhitespace();
            if (!p.AtEnd) throw p.Error("unexpected trailing characters");
            return v;
        }

        private struct Parser
        {
            private readonly string s;
            private int i;
            private int depth;

            public Parser(string text)
            {
                s = text ?? throw new ArgumentNullException("text");
                i = s.Length > 0 && s[0] == '﻿' ? 1 : 0;
                depth = 0;
            }

            public bool AtEnd { get { return i >= s.Length; } }

            public FormatException Error(string message)
            {
                return new FormatException("Lithe JSON: " + message + " at character " + i.ToString(CultureInfo.InvariantCulture));
            }

            public void SkipWhitespace()
            {
                while (i < s.Length)
                {
                    char c = s[i];
                    if (c == ' ' || c == '\t' || c == '\n' || c == '\r') i++;
                    else break;
                }
            }

            public JsonValue ReadValue()
            {
                if (i >= s.Length) throw Error("unexpected end of input");
                char c = s[i];
                switch (c)
                {
                    case '{': return ReadObject();
                    case '[': return ReadArray();
                    case '"': return new JsonValue(ReadString());
                    case 't': Expect("true"); return new JsonValue(true);
                    case 'f': Expect("false"); return new JsonValue(false);
                    case 'n': Expect("null"); return Null;
                    default:
                        if (c == '-' || (c >= '0' && c <= '9')) return new JsonValue(ReadNumber());
                        throw Error("unexpected character '" + c + "'");
                }
            }

            private void Expect(string word)
            {
                if (string.CompareOrdinal(s, i, word, 0, word.Length) != 0) throw Error("expected " + word);
                i += word.Length;
            }

            private double ReadNumber()
            {
                int start = i;
                if (s[i] == '-') i++;
                while (i < s.Length)
                {
                    char c = s[i];
                    if ((c >= '0' && c <= '9') || c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') i++;
                    else break;
                }
                double value;
                if (!double.TryParse(s.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture, out value))
                {
                    i = start;
                    throw Error("invalid number");
                }
                return value;
            }

            private string ReadString()
            {
                i++; // opening quote
                int start = i;
                // Fast path: no escapes.
                while (i < s.Length)
                {
                    char c = s[i];
                    if (c == '"')
                    {
                        string plain = s.Substring(start, i - start);
                        i++;
                        return plain;
                    }
                    if (c == '\\') break;
                    i++;
                }
                var sb = new StringBuilder();
                sb.Append(s, start, i - start);
                while (i < s.Length)
                {
                    char c = s[i++];
                    if (c == '"') return sb.ToString();
                    if (c != '\\')
                    {
                        sb.Append(c);
                        continue;
                    }
                    if (i >= s.Length) break;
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
                            if (i + 4 > s.Length) throw Error("bad \\u escape");
                            int code;
                            if (!int.TryParse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code)) throw Error("bad \\u escape");
                            sb.Append((char)code);
                            i += 4;
                            break;
                        default: throw Error("bad escape '\\" + e + "'");
                    }
                }
                throw Error("unterminated string");
            }

            private JsonValue ReadArray()
            {
                if (++depth > 256) throw Error("nesting too deep");
                i++;
                var items = new List<JsonValue>();
                SkipWhitespace();
                if (i < s.Length && s[i] == ']')
                {
                    i++;
                    depth--;
                    return new JsonValue(items);
                }
                while (true)
                {
                    SkipWhitespace();
                    items.Add(ReadValue());
                    SkipWhitespace();
                    if (i >= s.Length) throw Error("unterminated array");
                    char c = s[i++];
                    if (c == ',') continue;
                    if (c == ']') break;
                    throw Error("expected ',' or ']'");
                }
                depth--;
                return new JsonValue(items);
            }

            private JsonValue ReadObject()
            {
                if (++depth > 256) throw Error("nesting too deep");
                i++;
                var keys = new List<string>();
                var values = new Dictionary<string, JsonValue>(StringComparer.Ordinal);
                SkipWhitespace();
                if (i < s.Length && s[i] == '}')
                {
                    i++;
                    depth--;
                    return new JsonValue(keys, values);
                }
                while (true)
                {
                    SkipWhitespace();
                    if (i >= s.Length || s[i] != '"') throw Error("expected a string key");
                    string key = ReadString();
                    SkipWhitespace();
                    if (i >= s.Length || s[i] != ':') throw Error("expected ':'");
                    i++;
                    SkipWhitespace();
                    JsonValue value = ReadValue();
                    // Like JSON.parse: a repeated key keeps its first position and takes the last value.
                    if (!values.ContainsKey(key)) keys.Add(key);
                    values[key] = value;
                    SkipWhitespace();
                    if (i >= s.Length) throw Error("unterminated object");
                    char c = s[i++];
                    if (c == ',') continue;
                    if (c == '}') break;
                    throw Error("expected ',' or '}'");
                }
                depth--;
                return new JsonValue(keys, values);
            }
        }
    }
}
