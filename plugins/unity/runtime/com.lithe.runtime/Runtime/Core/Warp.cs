using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    /// <summary>
    /// 2D warp / cage deformers: a cols x rows lattice displaced by bicubic Catmull-Rom, applied to
    /// already-skinned positions. Port of src/core/warp.ts.
    /// </summary>
    public sealed class WarpEvaluator
    {
        public const int MinGrid = 2;

        private readonly WarpDeformerData[] ordered;
        private readonly Dictionary<string, List<int>> byLayer = new Dictionary<string, List<int>>(StringComparer.Ordinal);
        private readonly float[][] buffers;
        private readonly bool[] active;
        private readonly double[] h0 = new double[2], h1 = new double[2], h2 = new double[2], h3 = new double[2], disp = new double[2];

        public WarpEvaluator(WarpDeformerData[] warps)
        {
            ordered = OrderedWarps(warps);
            buffers = new float[ordered.Length][];
            active = new bool[ordered.Length];
            for (int i = 0; i < ordered.Length; i++)
            {
                buffers[i] = new float[ordered[i].Cols * ordered[i].Rows * 2];
                string[] layers = ordered[i].Layers;
                for (int j = 0; j < layers.Length; j++)
                {
                    List<int> list;
                    if (!byLayer.TryGetValue(layers[j], out list))
                    {
                        list = new List<int>();
                        byLayer[layers[j]] = list;
                    }
                    list.Add(i);
                }
            }
        }

        public bool HasWarps { get { return ordered.Length > 0; } }

        /// <summary>Evaluation order: finite `order` ascending (ties by array order), then the rest in declaration order.</summary>
        public static WarpDeformerData[] OrderedWarps(WarpDeformerData[] warps)
        {
            var result = new List<WarpDeformerData>();
            if (warps == null) return result.ToArray();
            var withOrder = new List<int>();
            for (int i = 0; i < warps.Length; i++) if (warps[i].Order.HasValue) withOrder.Add(i);
            // Insertion sort: stable, and these lists are tiny.
            for (int i = 1; i < withOrder.Count; i++)
            {
                int item = withOrder[i];
                int j = i - 1;
                while (j >= 0 && warps[withOrder[j]].Order.Value > warps[item].Order.Value)
                {
                    withOrder[j + 1] = withOrder[j];
                    j--;
                }
                withOrder[j + 1] = item;
            }
            for (int i = 0; i < withOrder.Count; i++) result.Add(warps[withOrder[i]]);
            for (int i = 0; i < warps.Length; i++) if (!warps[i].Order.HasValue) result.Add(warps[i]);
            return result.ToArray();
        }

        /// <summary>Sample a warp track at an already wrapped / clamped time. An empty track writes zeros.</summary>
        public static void SampleTrack(WarpTrack track, double time, float[] output)
        {
            WarpKey[] keys = track.Keys;
            int n = keys.Length;
            int len = output.Length;
            if (n == 0)
            {
                Array.Clear(output, 0, len);
                return;
            }
            if (n == 1 || time <= keys[0].Time)
            {
                DeformSampler.CopyOffsets(keys[0].Deltas, output);
                return;
            }
            if (time >= keys[n - 1].Time)
            {
                DeformSampler.CopyOffsets(keys[n - 1].Deltas, output);
                return;
            }
            int lo = 0;
            int hi = n - 1;
            while (hi - lo > 1)
            {
                int mid = (lo + hi) >> 1;
                if (keys[mid].Time <= time) lo = mid;
                else hi = mid;
            }
            WarpKey k0 = keys[lo];
            WarpKey k1 = keys[lo + 1];
            double span = k1.Time - k0.Time;
            if (span <= 0)
            {
                DeformSampler.CopyOffsets(k1.Deltas, output);
                return;
            }
            double e = AnimationSampler.EvalCurve(ref k0.Curve, (time - k0.Time) / span);
            double[] a = k0.Deltas;
            double[] b = k1.Deltas;
            for (int i = 0; i < len; i++) output[i] = (float)(a[i] + (b[i] - a[i]) * e);
        }

        /// <summary>
        /// Sample one warp's track from an animation at `time` (loop wraps, otherwise clamps).
        /// Returns false and leaves `output` untouched when the animation has no valid track for it.
        /// </summary>
        public static bool SampleAnimationWarp(AnimationData anim, string warpName, double time, float[] output)
        {
            if (anim == null || anim.Warps == null) return false;
            WarpTrack track;
            if (!anim.Warps.TryGetValue(warpName, out track) || track.Keys.Length == 0) return false;
            int len = output.Length;
            for (int i = 0; i < track.Keys.Length; i++)
            {
                if (track.Keys[i].Deltas.Length != len) return false;
            }
            SampleTrack(track, AnimationSampler.AnimationTime(anim, time), output);
            return true;
        }

        /// <summary>Sample all warps for the current frame from an ExpressionStack, or from one animation when it is null.</summary>
        public void SampleFrame(AnimationData anim, double time, ExpressionStack expression)
        {
            for (int i = 0; i < ordered.Length; i++)
            {
                active[i] = expression != null
                    ? expression.Warp(ordered[i].Name, time, buffers[i])
                    : SampleAnimationWarp(anim, ordered[i].Name, time, buffers[i]);
            }
        }

        /// <summary>Apply all active warps targeting `layerName` (in evaluation order) to `positions` in place.</summary>
        public void ApplyLayer(string layerName, Skeleton skeleton, float[] positions)
        {
            List<int> indices;
            if (!byLayer.TryGetValue(layerName, out indices)) return;
            for (int k = 0; k < indices.Count; k++)
            {
                int i = indices[k];
                if (!active[i]) continue;
                ApplyWarpDeform(ordered[i], buffers[i], skeleton, positions);
            }
        }

        private static void EvalRow(float[] deltas, int cols, int r, int ix, double vx0, double vx1, double vx2, double vx3, double[] output)
        {
            int rowBase = r * cols;
            int i1 = (rowBase + ix) << 1;
            int i2 = (rowBase + ix + 1) << 1;
            double p1x = deltas[i1];
            double p1y = deltas[i1 + 1];
            double p2x = deltas[i2];
            double p2y = deltas[i2 + 1];

            double p0x, p0y;
            if (ix > 0)
            {
                int i0 = (rowBase + ix - 1) << 1;
                p0x = deltas[i0];
                p0y = deltas[i0 + 1];
            }
            else
            {
                p0x = 2 * p1x - p2x;
                p0y = 2 * p1y - p2y;
            }

            double p3x, p3y;
            if (ix + 2 < cols)
            {
                int i3 = (rowBase + ix + 2) << 1;
                p3x = deltas[i3];
                p3y = deltas[i3 + 1];
            }
            else
            {
                p3x = 2 * p2x - p1x;
                p3y = 2 * p2y - p1y;
            }

            output[0] = vx0 * p0x + vx1 * p1x + vx2 * p2x + vx3 * p3x;
            output[1] = vx0 * p0y + vx1 * p1y + vx2 * p2y + vx3 * p3y;
        }

        /// <summary>Bicubic Catmull-Rom displacement at normalised cage coordinates (u, v), written into `output`.</summary>
        private void EvalBicubic(float[] deltas, int cols, int rows, double u, double v, double[] output)
        {
            double uc = u <= 0 ? 0 : u >= 1 ? 1 : u;
            double vc = v <= 0 ? 0 : v >= 1 ? 1 : v;

            double sx = uc * (cols - 1);
            double sy = vc * (rows - 1);
            int ix = sx >= cols - 1 ? cols - 2 : (int)Math.Floor(sx);
            int iy = sy >= rows - 1 ? rows - 2 : (int)Math.Floor(sy);
            double fx = sx - ix;
            double fy = sy - iy;

            double fx2 = fx * fx;
            double fx3 = fx2 * fx;
            double vx0 = 0.5 * (-fx + 2 * fx2 - fx3);
            double vx1 = 0.5 * (2 - 5 * fx2 + 3 * fx3);
            double vx2 = 0.5 * (fx + 4 * fx2 - 3 * fx3);
            double vx3 = 0.5 * (-fx2 + fx3);

            double fy2 = fy * fy;
            double fy3 = fy2 * fy;
            double vy0 = 0.5 * (-fy + 2 * fy2 - fy3);
            double vy1 = 0.5 * (2 - 5 * fy2 + 3 * fy3);
            double vy2 = 0.5 * (fy + 4 * fy2 - 3 * fy3);
            double vy3 = 0.5 * (-fy2 + fy3);

            EvalRow(deltas, cols, iy, ix, vx0, vx1, vx2, vx3, h1);
            EvalRow(deltas, cols, iy + 1, ix, vx0, vx1, vx2, vx3, h2);

            if (iy > 0) EvalRow(deltas, cols, iy - 1, ix, vx0, vx1, vx2, vx3, h0);
            else
            {
                h0[0] = 2 * h1[0] - h2[0];
                h0[1] = 2 * h1[1] - h2[1];
            }

            if (iy + 2 < rows) EvalRow(deltas, cols, iy + 2, ix, vx0, vx1, vx2, vx3, h3);
            else
            {
                h3[0] = 2 * h2[0] - h1[0];
                h3[1] = 2 * h2[1] - h1[1];
            }

            output[0] = vy0 * h0[0] + vy1 * h1[0] + vy2 * h2[0] + vy3 * h3[0];
            output[1] = vy0 * h0[1] + vy1 * h1[1] + vy2 * h2[1] + vy3 * h3[1];
        }

        /// <summary>
        /// Apply one cage's control-point deltas to skinned rig-space positions in place. With a
        /// parent bone the cage rides on that bone's world delta from setup (skeleton.Skin).
        /// </summary>
        private void ApplyWarpDeform(WarpDeformerData warp, float[] deltas, Skeleton skeleton, float[] positions)
        {
            int expectedLen = warp.Cols * warp.Rows * 2;
            if (deltas.Length != expectedLen || !(warp.Width > 0) || !(warp.Height > 0)) return;
            if (warp.Cols < MinGrid || warp.Rows < MinGrid) return;

            bool nonZero = false;
            for (int i = 0; i < expectedLen; i++)
            {
                if (deltas[i] != 0)
                {
                    nonZero = true;
                    break;
                }
            }
            if (!nonZero) return;

            double x = warp.X, y = warp.Y, width = warp.Width, height = warp.Height;
            int cols = warp.Cols, rows = warp.Rows;
            double invW = 1 / width;
            double invH = 1 / height;
            double x1 = x + width;
            double y1 = y + height;
            double falloff = warp.Falloff;
            int count = positions.Length >> 1;

            if (warp.Parent != null)
            {
                int bi = skeleton.FindBoneIndex(warp.Parent);
                if (bi < 0) return;
                double[] m = skeleton.Skin[bi];
                double ma = m[0], mb = m[1], mc = m[2], md = m[3], mtx = m[4], mty = m[5];
                double det = ma * md - mb * mc;
                if (det == 0 || double.IsNaN(det) || double.IsInfinity(det)) return;
                double invDet = 1 / det;
                double ia = md * invDet;
                double ib = -mb * invDet;
                double ic = -mc * invDet;
                double id = ma * invDet;
                double itx = -(ia * mtx + ic * mty);
                double ity = -(ib * mtx + id * mty);

                for (int v = 0; v < count; v++)
                {
                    int v2 = v << 1;
                    double vx = positions[v2];
                    double vy = positions[v2 + 1];
                    double lx = ia * vx + ic * vy + itx;
                    double ly = ib * vx + id * vy + ity;
                    double weight = 1;
                    if (falloff > 0)
                    {
                        double ex = lx < x ? x - lx : lx > x1 ? lx - x1 : 0;
                        double ey = ly < y ? y - ly : ly > y1 ? ly - y1 : 0;
                        if (ex > 0 || ey > 0)
                        {
                            double dist = Mat2D.Hypot(ex, ey);
                            if (dist >= falloff) continue;
                            double s = 1 - dist / falloff;
                            weight = s * s * (3 - 2 * s);
                        }
                    }
                    EvalBicubic(deltas, cols, rows, (lx - x) * invW, (ly - y) * invH, disp);
                    double dx = disp[0] * weight;
                    double dy = disp[1] * weight;
                    positions[v2] = (float)(vx + ma * dx + mc * dy);
                    positions[v2 + 1] = (float)(vy + mb * dx + md * dy);
                }
                return;
            }

            for (int v = 0; v < count; v++)
            {
                int v2 = v << 1;
                double vx = positions[v2];
                double vy = positions[v2 + 1];
                double weight = 1;
                if (falloff > 0)
                {
                    double ex = vx < x ? x - vx : vx > x1 ? vx - x1 : 0;
                    double ey = vy < y ? y - vy : vy > y1 ? vy - y1 : 0;
                    if (ex > 0 || ey > 0)
                    {
                        double dist = Mat2D.Hypot(ex, ey);
                        if (dist >= falloff) continue;
                        double s = 1 - dist / falloff;
                        weight = s * s * (3 - 2 * s);
                    }
                }
                EvalBicubic(deltas, cols, rows, (vx - x) * invW, (vy - y) * invH, disp);
                positions[v2] = (float)(vx + disp[0] * weight);
                positions[v2 + 1] = (float)(vy + disp[1] * weight);
            }
        }
    }
}
