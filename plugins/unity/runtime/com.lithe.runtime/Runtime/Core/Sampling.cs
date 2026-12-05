using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    /// <summary>A layer's state at one moment.</summary>
    public sealed class LayerState
    {
        public bool Visible = true;
        public readonly double[] Color = { 1, 1, 1, 1 };
    }

    /// <summary>Per-layer visibility, colour and draw order sampling. Port of src/core/layerState.ts.</summary>
    public static class LayerStateSampler
    {
        /// <summary>
        /// State of one layer at `time` of `anim` (null = base state). Visibility: the latest key at
        /// or before the time, else `baseVisible`. Colour: interpolated keys when the track has any,
        /// else `baseColor` (null = white).
        /// </summary>
        public static void Sample(AnimationData anim, string layerName, double time, bool baseVisible, double[] baseColor, LayerState output)
        {
            bool visible = baseVisible;
            double[] c = output.Color;
            if (baseColor != null)
            {
                c[0] = baseColor[0];
                c[1] = baseColor[1];
                c[2] = baseColor[2];
                c[3] = baseColor[3];
            }
            else
            {
                c[0] = 1;
                c[1] = 1;
                c[2] = 1;
                c[3] = 1;
            }
            LayerTrack track = anim != null ? anim.FindLayerTrack(layerName) : null;
            if (track != null)
            {
                double t = AnimationSampler.AnimationTime(anim, time);
                VisibleKey[] vk = track.Visible;
                if (vk != null && vk.Length > 0 && t >= vk[0].T)
                {
                    int lo = 0;
                    int hi = vk.Length - 1;
                    while (lo < hi)
                    {
                        int mid = (lo + hi + 1) >> 1;
                        if (vk[mid].T <= t) lo = mid;
                        else hi = mid - 1;
                    }
                    visible = vk[lo].V;
                }
                ColorKey[] ck = track.Color;
                int n = ck != null ? ck.Length : 0;
                if (n > 0)
                {
                    if (t <= ck[0].T) Copy(c, ck[0].V);
                    else if (t >= ck[n - 1].T) Copy(c, ck[n - 1].V);
                    else
                    {
                        int lo = 0;
                        int hi = n - 1;
                        while (hi - lo > 1)
                        {
                            int mid = (lo + hi) >> 1;
                            if (ck[mid].T <= t) lo = mid;
                            else hi = mid;
                        }
                        ColorKey k0 = ck[lo];
                        ColorKey k1 = ck[lo + 1];
                        double span = k1.T - k0.T;
                        if (span <= 0) Copy(c, k1.V);
                        else
                        {
                            double e = AnimationSampler.EvalCurve(ref k0.Curve, (t - k0.T) / span);
                            for (int i = 0; i < 4; i++) c[i] = k0.V[i] + (k1.V[i] - k0.V[i]) * e;
                        }
                    }
                }
            }
            output.Visible = visible;
        }

        private static void Copy(double[] dst, double[] src)
        {
            dst[0] = src[0];
            dst[1] = src[1];
            dst[2] = src[2];
            dst[3] = src[3];
        }

        /// <summary>The draw order in effect at `time` (the latest key at or before it), or null for the rig's own order.</summary>
        public static string[] SampleDrawOrder(AnimationData anim, double time)
        {
            if (anim == null) return null;
            DrawOrderKey[] keys = anim.DrawOrder;
            if (keys == null || keys.Length == 0) return null;
            double t = AnimationSampler.AnimationTime(anim, time);
            if (t < keys[0].T) return null;
            int lo = 0;
            int hi = keys.Length - 1;
            while (lo < hi)
            {
                int mid = (lo + hi + 1) >> 1;
                if (keys[mid].T <= t) lo = mid;
                else hi = mid - 1;
            }
            return keys[lo].Order;
        }
    }

    /// <summary>Deform key sampling. Port of sampleDeform / sampleLayerDeform in src/core/deform.ts.</summary>
    public static class DeformSampler
    {
        /// <summary>Interpolated offsets of a track at an already wrapped / clamped time. No keys writes zeros.</summary>
        public static void Sample(DeformTrack track, double time, float[] output)
        {
            DeformKey[] keys = track.Keys;
            int n = keys.Length;
            int len = output.Length;
            if (n == 0)
            {
                Array.Clear(output, 0, len);
                return;
            }
            if (n == 1 || time <= keys[0].T)
            {
                CopyOffsets(keys[0].Offsets, output);
                return;
            }
            if (time >= keys[n - 1].T)
            {
                CopyOffsets(keys[n - 1].Offsets, output);
                return;
            }
            int lo = 0;
            int hi = n - 1;
            while (hi - lo > 1)
            {
                int mid = (lo + hi) >> 1;
                if (keys[mid].T <= time) lo = mid;
                else hi = mid;
            }
            DeformKey k0 = keys[lo];
            DeformKey k1 = keys[lo + 1];
            double span = k1.T - k0.T;
            if (span <= 0)
            {
                CopyOffsets(k1.Offsets, output);
                return;
            }
            double e = AnimationSampler.EvalCurve(ref k0.Curve, (time - k0.T) / span);
            double[] a = k0.Offsets;
            double[] b = k1.Offsets;
            for (int i = 0; i < len; i++) output[i] = (float)(a[i] + (b[i] - a[i]) * e);
        }

        internal static void CopyOffsets(double[] source, float[] output)
        {
            int len = output.Length;
            // A key shorter than the buffer reads as NaN in JS; callers check lengths first.
            for (int i = 0; i < len; i++) output[i] = i < source.Length ? (float)source[i] : float.NaN;
        }

        /// <summary>
        /// Offsets for one layer at `time` of an animation (loop wraps, otherwise clamps). Returns
        /// false and leaves `output` untouched when there is no deform track for the layer.
        /// </summary>
        public static bool SampleLayer(AnimationData anim, string layerName, double time, float[] output)
        {
            if (anim == null) return false;
            DeformTrack track = anim.FindDeformTrack(layerName);
            if (track == null) return false;
            Sample(track, AnimationSampler.AnimationTime(anim, time), output);
            return true;
        }
    }

    /// <summary>Clipping polygons and other polygons whose corners ride on bones. Port of src/core/clip.ts.</summary>
    public static class ClipSampler
    {
        /// <summary>World-space polygon, flat [x0, y0, ...], from the skeleton's current world transforms.</summary>
        public static float[] BonePolygon(Skeleton skeleton, PathPoint[] points, string label, float[] output)
        {
            int n = points.Length;
            float[] res = output != null && output.Length >= n * 2 ? output : new float[n * 2];
            for (int i = 0; i < n; i++)
            {
                PathPoint p = points[i];
                int bi = skeleton.FindBoneIndex(p.Bone);
                if (bi < 0) throw new InvalidOperationException(label + ": point " + i + " is on unknown bone \"" + p.Bone + "\"");
                double[] m = skeleton.World[bi];
                res[i * 2] = (float)(m[0] * p.X + m[2] * p.Y + m[4]);
                res[i * 2 + 1] = (float)(m[1] * p.X + m[3] * p.Y + m[5]);
            }
            return res;
        }

        public static float[] ClipPolygon(Skeleton skeleton, ClipData clip, float[] output)
        {
            return BonePolygon(skeleton, clip.Points, "Clip \"" + clip.Name + "\"", output);
        }

        /// <summary>Index of the first clip that masks a layer, or -1.</summary>
        public static int ClipForLayer(ClipData[] clips, string layerName)
        {
            for (int i = 0; i < clips.Length; i++)
            {
                if (Array.IndexOf(clips[i].Layers, layerName) >= 0) return i;
            }
            return -1;
        }
    }

    /// <summary>Position and facing of an attachment point in rig space.</summary>
    public struct WorldPoint
    {
        public double X, Y, Rotation;
    }

    /// <summary>What a tap resolved to.</summary>
    public sealed class TapChoice
    {
        public string Box;
        public string Animation;
        /// <summary>Animation to return to when the reaction ends, or null to stay on its last pose.</summary>
        public string ReturnTo;
        public double Fade;
    }

    /// <summary>Attachment points, hit polygons and tap reactions. Port of src/core/attach.ts.</summary>
    public static class Attach
    {
        public const double DefaultTapFade = 0.15;

        public static WorldPoint PointWorld(Skeleton skeleton, PointData point)
        {
            double[] m = skeleton.World[skeleton.BoneIndex(point.Bone)];
            double r = point.Rotation * Math.PI / 180;
            double x = Math.Cos(r), y = Math.Sin(r);
            return new WorldPoint
            {
                X = m[0] * point.X + m[2] * point.Y + m[4],
                Y = m[1] * point.X + m[3] * point.Y + m[5],
                Rotation = Math.Atan2(m[1] * x + m[3] * y, m[0] * x + m[2] * y) * 180 / Math.PI,
            };
        }

        /// <summary>Names of all boxes containing the rig-space point, in list order. Points on an edge count as inside.</summary>
        public static List<string> HitTest(Skeleton skeleton, BoundingBoxData[] boxes, double x, double y)
        {
            var hits = new List<string>();
            if (double.IsNaN(x) || double.IsInfinity(x) || double.IsNaN(y) || double.IsInfinity(y)) return hits;
            float[] poly = null;
            for (int bi = 0; bi < boxes.Length; bi++)
            {
                BoundingBoxData box = boxes[bi];
                poly = ClipSampler.BonePolygon(skeleton, box.Points, "Bounding box \"" + box.Name + "\"", poly);
                int n = box.Points.Length * 2;
                bool inside = false;
                for (int i = 0, j = n - 2; i < n; j = i, i += 2)
                {
                    double ax = poly[j], ay = poly[j + 1], bx = poly[i], by = poly[i + 1];
                    double dx = bx - ax, dy = by - ay;
                    double edgeLength = Mat2D.Hypot(dx, dy);
                    if (edgeLength > 0 && Math.Abs((x - ax) * dy - (y - ay) * dx) <= 1e-7 * edgeLength &&
                        x >= Math.Min(ax, bx) - 1e-7 && x <= Math.Max(ax, bx) + 1e-7 &&
                        y >= Math.Min(ay, by) - 1e-7 && y <= Math.Max(ay, by) + 1e-7)
                    {
                        inside = true;
                        break;
                    }
                    if ((ay > y) != (by > y) && x < (y - ay) * dx / dy + ax) inside = !inside;
                }
                if (inside) hits.Add(box.Name);
            }
            return hits;
        }

        /// <summary>
        /// The reaction for a tap: the first hit box with a tap, one of its animations chosen with
        /// `random` (0..1). Returns to the box's `next`, else the pending return target, else `current`.
        /// </summary>
        public static TapChoice ChooseTapReaction(BoundingBoxData[] boxes, IList<string> hits, string current, string pendingReturn, double random)
        {
            for (int h = 0; h < hits.Count; h++)
            {
                TapReaction tap = null;
                for (int i = 0; i < boxes.Length; i++)
                {
                    if (boxes[i].Name == hits[h])
                    {
                        tap = boxes[i].Tap;
                        break;
                    }
                }
                if (tap == null || tap.Anims.Length == 0) continue;
                int pick = Math.Min(tap.Anims.Length - 1, Math.Max(0, (int)Math.Floor(random * tap.Anims.Length)));
                string animation = tap.Anims[pick];
                string back = tap.Next ?? pendingReturn ?? current;
                return new TapChoice { Box = hits[h], Animation = animation, ReturnTo = back != animation ? back : null, Fade = tap.Fade ?? DefaultTapFade };
            }
            return null;
        }
    }

    /// <summary>A resolved animation event fired during playback.</summary>
    public sealed class FiredEvent
    {
        public string Name;
        public double Int;
        public double Float;
        public string String = "";
        /// <summary>Audio path relative to the runtime JSON, or null.</summary>
        public string Audio;
        public double Volume = 1;
        public double Balance;
        public double Time;
        public string Animation;
        /// <summary>The overlay slot the event came from, or null for the base clip and auto-blink.</summary>
        public object Slot;
    }

    /// <summary>Animation event collection. Port of src/core/events.ts.</summary>
    public static class EventCollector
    {
        /// <summary>
        /// Collect the events passed as playback advances from `fromTime` (exclusive, except 0) to
        /// `toTime` (inclusive). Loops fire pre-wrap events before post-wrap ones, once per pass.
        /// </summary>
        public static void Collect(AnimationData anim, double fromTime, double toTime, bool loop, EventData[] defs, List<FiredEvent> output)
        {
            EventKey[] keys = anim.Events;
            if (keys == null || keys.Length == 0) return;
            double dur = anim.Duration;
            if (!(dur > 0) || !IsFinite(fromTime) || !IsFinite(toTime)) return;
            if (toTime == fromTime) return;

            if (!loop)
            {
                if (toTime < fromTime || fromTime >= dur) return;
                EmitRange(anim, keys, defs, output, fromTime, Math.Min(toTime, dur), fromTime == 0);
                return;
            }

            double start = fromTime;
            double end = toTime;
            if (end < start) end += dur; // the caller passed a wrapped toTime
            if (start >= dur)
            {
                double wraps = Math.Floor(start / dur);
                start -= wraps * dur;
                end -= wraps * dur;
            }
            if (end <= start) return;

            EmitRange(anim, keys, defs, output, start, Math.Min(end, dur), start == 0);
            double remaining = end - dur;
            while (remaining > 0)
            {
                EmitRange(anim, keys, defs, output, 0, Math.Min(remaining, dur), true);
                remaining -= dur;
            }
        }

        private static bool IsFinite(double v)
        {
            return !double.IsNaN(v) && !double.IsInfinity(v);
        }

        private static void EmitRange(AnimationData anim, EventKey[] keys, EventData[] defs, List<FiredEvent> output, double lo, double hi, bool includeLo)
        {
            for (int i = 0; i < keys.Length; i++)
            {
                EventKey k = keys[i];
                if (k.T > hi) break;
                if (includeLo ? k.T >= lo : k.T > lo)
                {
                    EventData def = null;
                    // Like the TS Map built from the definitions: the last one with this name wins.
                    if (defs != null)
                    {
                        for (int d = defs.Length - 1; d >= 0; d--)
                        {
                            if (defs[d].Name == k.Event)
                            {
                                def = defs[d];
                                break;
                            }
                        }
                    }
                    output.Add(new FiredEvent
                    {
                        Name = k.Event,
                        Int = k.Int ?? (def != null ? def.Int : null) ?? 0,
                        Float = k.Float ?? (def != null ? def.Float : null) ?? 0,
                        String = k.String ?? (def != null ? def.String : null) ?? "",
                        Volume = k.Volume ?? (def != null ? def.Volume : null) ?? 1,
                        Balance = k.Balance ?? (def != null ? def.Balance : null) ?? 0,
                        Time = k.T,
                        Animation = anim.Name,
                        Audio = def != null ? def.Audio : null,
                    });
                }
            }
        }
    }
}
