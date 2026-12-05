using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using Lithe.Core;

namespace Lithe.Tools
{
    /// <summary>
    /// Poses an exported character with the engine-free core and prints the result as one line of
    /// JSON, for comparison against the Lithe CLI and the TypeScript runtime (see ../compare.md).
    ///
    ///   PoseDump &lt;file.l2d.json&gt; &lt;anim|-&gt; &lt;time&gt; [--physics|--no-physics]
    ///            [--layer name[:weight[:time]][:add|:replace]]... [--param name=value]...
    ///            [--skin name] [--via poser|player] [--full]
    ///   PoseDump &lt;file.l2d.json&gt; --script &lt;steps.json&gt; [--physics|--no-physics]
    /// </summary>
    public static class Program
    {
        private sealed class LayerSpec
        {
            public string Name;
            public double Weight = 1;
            public double? Time;
            public LayerMode Mode = LayerMode.Add;
        }

        public static int Main(string[] args)
        {
            try
            {
                return Run(args);
            }
            catch (Exception e)
            {
                Console.Error.WriteLine("PoseDump: " + e.Message);
                return 1;
            }
        }

        private static int Usage(string problem)
        {
            if (problem != null) Console.Error.WriteLine("PoseDump: " + problem);
            Console.Error.WriteLine("Usage: PoseDump <file.l2d.json> <anim|-> <time> [--physics|--no-physics] [--layer name[:weight[:time]][:add|:replace]] [--param name=value] [--skin name] [--via poser|player] [--full]");
            Console.Error.WriteLine("       PoseDump <file.l2d.json> --script <steps.json> [--physics|--no-physics]");
            return 2;
        }

        private static int Run(string[] args)
        {
            var positional = new List<string>();
            var layers = new List<LayerSpec>();
            var parameters = new List<KeyValuePair<string, double>>();
            bool physics = false;
            bool full = false;
            string via = "poser";
            string skin = null;
            string script = null;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--physics") physics = true;
                else if (a == "--no-physics") physics = false;
                else if (a == "--full") full = true;
                else if (a == "--layer" || a == "--param" || a == "--skin" || a == "--via" || a == "--script")
                {
                    if (i + 1 >= args.Length) return Usage("missing value after " + a);
                    string v = args[++i];
                    if (a == "--layer") layers.Add(ParseLayer(v));
                    else if (a == "--param") parameters.Add(ParseParam(v));
                    else if (a == "--skin") skin = v;
                    else if (a == "--via") via = v;
                    else script = v;
                }
                else positional.Add(a);
            }
            if (via != "poser" && via != "player") return Usage("--via must be poser or player");
            if (positional.Count < 1) return Usage(null);

            RuntimeData data = RuntimeLoader.Parse(File.ReadAllText(positional[0], Encoding.UTF8));
            var sb = new StringBuilder(1 << 16);

            if (script != null)
            {
                if (positional.Count != 1) return Usage("--script takes only the runtime file");
                RunScript(data, JsonValue.Parse(File.ReadAllText(script, Encoding.UTF8)), physics, sb);
                Console.Out.WriteLine(sb.ToString());
                return 0;
            }

            double time;
            if (positional.Count != 3 || !double.TryParse(positional[2], NumberStyles.Float, CultureInfo.InvariantCulture, out time) || double.IsNaN(time) || double.IsInfinity(time))
            {
                return Usage(null);
            }
            string animName = positional[1];
            AnimationData anim = null;
            if (animName != "-")
            {
                anim = data.FindAnimation(animName);
                if (anim == null) throw new ArgumentException("no animation named \"" + animName + "\"");
            }
            foreach (LayerSpec l in layers)
            {
                if (data.FindAnimation(l.Name) == null) throw new ArgumentException("unknown layer animation \"" + l.Name + "\"");
            }

            sb.Append("{\"pose\":{\"animation\":").Append(Quote(animName)).Append(",\"time\":");
            Num(sb, time);
            sb.Append(",\"physics\":").Append(physics ? "true" : "false").Append(",\"via\":").Append(Quote(via)).Append("},");

            if (via == "poser")
            {
                // The same calls the CLI's `inspect` makes: one Poser.PoseAt with layers and params.
                if (full || skin != null) return Usage("--full and --skin need --via player");
                var skeleton = new Skeleton(data.Bones);
                var poser = new Poser(skeleton, data);
                var options = new PoseOptions { Physics = physics };
                if (layers.Count > 0)
                {
                    var list = new List<AnimationLayer>();
                    foreach (LayerSpec l in layers)
                    {
                        list.Add(new AnimationLayer { Animation = data.FindAnimation(l.Name), Weight = l.Weight, Mode = l.Mode, Time = l.Time });
                    }
                    options.Layers = list;
                }
                if (parameters.Count > 0)
                {
                    var dict = new Dictionary<string, double>(StringComparer.Ordinal);
                    foreach (KeyValuePair<string, double> p in parameters)
                    {
                        if (!HasParameter(data, p.Key)) throw new ArgumentException("unknown parameter \"" + p.Key + "\"");
                        dict[p.Key] = p.Value;
                    }
                    options.Params = dict;
                }
                poser.PoseAt(anim, time, options);
                AppendBones(sb, skeleton, false);
                sb.Append('}');
            }
            else
            {
                // The path the Unity component uses: the headless player.
                var player = new LithePlayer(data, new PlayerOptions { Animation = anim != null ? animName : null, NoAnimation = anim == null, Autoplay = false, Physics = physics, Skin = skin });
                for (int i = 0; i < layers.Count; i++)
                {
                    player.SetLayer("cli_" + i.ToString(CultureInfo.InvariantCulture), layers[i].Name,
                        new SetLayerOptions { Weight = layers[i].Weight, Mode = layers[i].Mode, HoldTime = layers[i].Time });
                }
                foreach (KeyValuePair<string, double> p in parameters) player.SetParam(p.Key, p.Value);
                player.Seek(time);
                player.Evaluate();
                AppendBones(sb, player.Skeleton, full);
                if (full)
                {
                    sb.Append(',');
                    AppendDraw(sb, player);
                }
                sb.Append('}');
            }
            Console.Out.WriteLine(sb.ToString());
            return 0;
        }

        private static bool HasParameter(RuntimeData data, string name)
        {
            foreach (ExpressionParameter p in data.Parameters) if (p.Name == name) return true;
            return false;
        }

        private static LayerSpec ParseLayer(string spec)
        {
            var parts = new List<string>(spec.Split(':'));
            var layer = new LayerSpec();
            if (parts.Count > 1 && (parts[parts.Count - 1] == "add" || parts[parts.Count - 1] == "replace"))
            {
                layer.Mode = parts[parts.Count - 1] == "replace" ? LayerMode.Replace : LayerMode.Add;
                parts.RemoveAt(parts.Count - 1);
            }
            if (parts.Count < 1 || parts.Count > 3 || parts[0].Length == 0)
            {
                throw new ArgumentException("invalid --layer \"" + spec + "\", expected name[:weight[:time]][:add|:replace]");
            }
            layer.Name = parts[0];
            if (parts.Count >= 2)
            {
                if (!double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out layer.Weight) || layer.Weight < 0 || layer.Weight > 1)
                {
                    throw new ArgumentException("--layer weight must be a number in 0..1 in \"" + spec + "\"");
                }
            }
            if (parts.Count == 3)
            {
                double t;
                if (!double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out t)) throw new ArgumentException("invalid --layer time in \"" + spec + "\"");
                layer.Time = t;
            }
            return layer;
        }

        private static KeyValuePair<string, double> ParseParam(string spec)
        {
            string[] parts = spec.Split('=');
            double value;
            if (parts.Length != 2 || parts[0].Length == 0 || !double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out value))
            {
                throw new ArgumentException("invalid --param \"" + spec + "\", expected name=value");
            }
            return new KeyValuePair<string, double>(parts[0], value);
        }

        // ---- scripted playback: the same step list is run through the web runtime's L2DPlayer ----

        private static void RunScript(RuntimeData data, JsonValue script, bool physics, StringBuilder sb)
        {
            JsonValue init = script.Get("init");
            var options = new PlayerOptions { Physics = physics, Autoplay = true };
            if (init != null)
            {
                JsonValue a = init.Get("animation");
                if (a != null && a.IsString) options.Animation = a.String;
                JsonValue s = init.Get("skin");
                if (s != null && s.IsString) options.Skin = s.String;
                JsonValue auto = init.Get("autoplay");
                if (auto != null && auto.Kind == JsonKind.Bool) options.Autoplay = auto.Bool;
            }
            var player = new LithePlayer(data, options);
            player.RandomSource = delegate { return 0; };
            bool first = true;
            Action comma = delegate
            {
                if (!first) sb.Append(',');
                first = false;
            };
            sb.Append("{\"log\":[");
            player.OnEvent = delegate (FiredEvent e)
            {
                comma();
                sb.Append("{\"type\":\"event\",\"name\":").Append(Quote(e.Name)).Append(",\"int\":");
                Num(sb, e.Int);
                sb.Append(",\"float\":");
                Num(sb, e.Float);
                sb.Append(",\"string\":").Append(Quote(e.String)).Append(",\"audio\":").Append(e.Audio != null ? Quote(e.Audio) : "null").Append(",\"volume\":");
                Num(sb, e.Volume);
                sb.Append(",\"balance\":");
                Num(sb, e.Balance);
                sb.Append(",\"time\":");
                Num(sb, e.Time);
                sb.Append(",\"animation\":").Append(Quote(e.Animation)).Append(",\"slot\":").Append(e.Slot != null ? Quote(Convert.ToString(e.Slot, CultureInfo.InvariantCulture)) : "null").Append('}');
            };
            player.OnComplete = delegate (string name)
            {
                comma();
                sb.Append("{\"type\":\"complete\",\"animation\":").Append(Quote(name)).Append('}');
            };
            player.OnTap = delegate (string box, string animation)
            {
                comma();
                sb.Append("{\"type\":\"tap\",\"box\":").Append(Quote(box)).Append(",\"animation\":").Append(Quote(animation)).Append('}');
            };

            JsonValue steps = script.Get("steps");
            for (int i = 0; steps != null && i < steps.Count; i++)
            {
                JsonValue step = steps[i];
                string op = step.Get("op").String;
                switch (op)
                {
                    case "play":
                    {
                        var po = new PlayOptions();
                        JsonValue loop = step.Get("loop");
                        if (loop != null && loop.Kind == JsonKind.Bool) po.Loop = loop.Bool;
                        po.From = OptNumber(step, "from", 0);
                        po.Fade = OptNumber(step, "fade", 0);
                        player.Play(step.Get("name").String, po);
                        break;
                    }
                    case "setLayer":
                    {
                        var lo = new SetLayerOptions();
                        lo.Weight = OptNumber(step, "weight", 1);
                        lo.Fade = OptNumber(step, "fade", 0);
                        JsonValue loop = step.Get("loop");
                        if (loop != null && loop.Kind == JsonKind.Bool) lo.Loop = loop.Bool;
                        JsonValue mode = step.Get("mode");
                        if (mode != null && mode.IsString && mode.String == "replace") lo.Mode = LayerMode.Replace;
                        player.SetLayer(SlotKey(step.Get("slot")), step.Get("name").String, lo);
                        break;
                    }
                    case "clearLayer":
                        player.ClearLayer(SlotKey(step.Get("slot")), OptNumber(step, "fade", 0));
                        break;
                    case "setParam":
                        player.SetParam(step.Get("name").String, step.Get("value").Number);
                        break;
                    case "autoBlink":
                        player.AutoBlink = step.Get("value").Bool;
                        break;
                    case "seek":
                        player.Seek(step.Get("time").Number);
                        break;
                    case "pause":
                        player.Pause();
                        break;
                    case "resume":
                        player.Resume();
                        break;
                    case "setSkin":
                    {
                        JsonValue name = step.Get("name");
                        player.SetSkin(name != null && name.IsString ? name.String : null);
                        break;
                    }
                    case "physics":
                        player.Physics = step.Get("value").Bool;
                        break;
                    case "step":
                    {
                        int n = (int)OptNumber(step, "n", 1);
                        double dt = step.Get("dt").Number;
                        for (int k = 0; k < n; k++) player.Step(dt);
                        break;
                    }
                    case "tap":
                        player.Tap(step.Get("x").Number, step.Get("y").Number);
                        break;
                    case "hit":
                    {
                        List<string> hits = player.HitTest(step.Get("x").Number, step.Get("y").Number);
                        comma();
                        sb.Append("{\"type\":\"hit\",\"boxes\":[");
                        for (int k = 0; k < hits.Count; k++) sb.Append(k > 0 ? "," : "").Append(Quote(hits[k]));
                        sb.Append("]}");
                        break;
                    }
                    case "point":
                    {
                        WorldPoint? p = player.GetPoint(step.Get("name").String);
                        comma();
                        sb.Append("{\"type\":\"point\",\"value\":");
                        if (p.HasValue)
                        {
                            sb.Append('[');
                            Num(sb, p.Value.X);
                            sb.Append(',');
                            Num(sb, p.Value.Y);
                            sb.Append(',');
                            Num(sb, p.Value.Rotation);
                            sb.Append(']');
                        }
                        else sb.Append("null");
                        sb.Append('}');
                        break;
                    }
                    case "dump":
                        // Poses the current moment without advancing (the web player's render()).
                        player.Evaluate();
                        comma();
                        sb.Append("{\"type\":\"frame\",\"animation\":").Append(player.Animation != null ? Quote(player.Animation) : "null").Append(",\"time\":");
                        Num(sb, player.Time);
                        sb.Append(",\"playing\":").Append(player.Playing ? "true" : "false").Append(',');
                        AppendBones(sb, player.Skeleton, true);
                        sb.Append(',');
                        AppendDraw(sb, player);
                        sb.Append('}');
                        break;
                    default:
                        throw new ArgumentException("unknown script op \"" + op + "\"");
                }
            }
            sb.Append("]}");
        }

        /// <summary>Slots are any key in the web player; a number and its text are different slots there too.</summary>
        private static object SlotKey(JsonValue v)
        {
            if (v == null || v.IsNull) throw new ArgumentException("script step needs a slot");
            return v.IsNumber ? (object)v.Number : v.String;
        }

        private static double OptNumber(JsonValue obj, string key, double fallback)
        {
            JsonValue v = obj.Get(key);
            return v != null && v.IsNumber ? v.Number : fallback;
        }

        // ---- JSON output ----

        private static void AppendBones(StringBuilder sb, Skeleton skeleton, bool full)
        {
            sb.Append("\"bones\":[");
            for (int i = 0; i < skeleton.Bones.Length; i++)
            {
                if (i > 0) sb.Append(',');
                double[] w = skeleton.World[i];
                sb.Append("{\"name\":").Append(Quote(skeleton.Bones[i].Name)).Append(",\"worldOrigin\":[");
                Num(sb, w[4]);
                sb.Append(',');
                Num(sb, w[5]);
                sb.Append(']');
                if (full)
                {
                    sb.Append(",\"world\":[");
                    for (int k = 0; k < 6; k++)
                    {
                        if (k > 0) sb.Append(',');
                        Num(sb, w[k]);
                    }
                    sb.Append(']');
                }
                sb.Append('}');
            }
            sb.Append(']');
        }

        private static void AppendDraw(StringBuilder sb, LithePlayer player)
        {
            sb.Append("\"layers\":[");
            for (int i = 0; i < player.DrawList.Count; i++)
            {
                ActiveLayer l = player.DrawList[i];
                if (i > 0) sb.Append(',');
                sb.Append("{\"name\":").Append(Quote(l.Name)).Append(",\"tint\":[");
                for (int k = 0; k < 4; k++)
                {
                    if (k > 0) sb.Append(',');
                    Num(sb, l.Tint[k]);
                }
                sb.Append("],\"blend\":").Append(Quote(l.Blend.ToString().ToLowerInvariant()));
                sb.Append(",\"clip\":").Append(l.ClipIndex >= 0 ? Quote(player.Data.Clips[l.ClipIndex].Name) : "null");
                sb.Append(",\"page\":").Append(l.Mesh.Page.ToString(CultureInfo.InvariantCulture));
                sb.Append(",\"positions\":[");
                for (int k = 0; k < l.Positions.Length; k++)
                {
                    if (k > 0) sb.Append(',');
                    Num(sb, l.Positions[k]);
                }
                sb.Append("]}");
            }
            sb.Append("],\"clips\":[");
            for (int i = 0; i < player.ClipPolygons.Length; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append("{\"name\":").Append(Quote(player.Data.Clips[i].Name)).Append(",\"invert\":").Append(player.Data.Clips[i].Invert ? "true" : "false").Append(",\"polygon\":[");
                for (int k = 0; k < player.ClipPolygons[i].Length; k++)
                {
                    if (k > 0) sb.Append(',');
                    Num(sb, player.ClipPolygons[i][k]);
                }
                sb.Append("]}");
            }
            sb.Append(']');
        }

        private static void Num(StringBuilder sb, double v)
        {
            if (double.IsNaN(v) || double.IsInfinity(v)) sb.Append("null");
            else sb.Append(v.ToString("R", CultureInfo.InvariantCulture));
        }

        private static string Quote(string s)
        {
            var sb = new StringBuilder(s.Length + 2);
            sb.Append('"');
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                else sb.Append(c);
            }
            sb.Append('"');
            return sb.ToString();
        }
    }
}
