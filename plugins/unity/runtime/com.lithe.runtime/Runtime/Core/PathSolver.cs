using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    /// <summary>
    /// Path constraints: lay a chain of bones head-to-tail along a uniform Catmull-Rom curve
    /// through bone-attached points. Port of src/core/path.ts.
    /// </summary>
    public sealed class PathSolver
    {
        /// <summary>Straight segments per span between two path points.</summary>
        public const int SamplesPerSpan = 16;

        private readonly Skeleton skeleton;
        private readonly int count;
        private readonly int[][] chains;
        private readonly int[][] pointBones;
        private readonly double[][] pointXY;
        private readonly double[] position;
        private readonly double[] mix;
        private readonly bool[] fit;
        private readonly int[] parentOf;
        private readonly double[] cp;
        private readonly double[] poly;
        private readonly double[] cum;
        private readonly double[] lens;
        private double px, py;
        private int nv;
        private double sx0 = 1, sy0, sx1 = 1, sy1;

        public PathSolver(Skeleton skeleton, PathData[] paths, PathConstraintData[] constraints)
        {
            this.skeleton = skeleton;
            parentOf = skeleton.ParentIndex;
            var pathByName = new Dictionary<string, PathData>(StringComparer.Ordinal);
            for (int i = 0; i < paths.Length; i++) pathByName[paths[i].Name] = paths[i];
            int n = constraints.Length;
            count = n;
            chains = new int[n][];
            pointBones = new int[n][];
            pointXY = new double[n][];
            position = new double[n];
            mix = new double[n];
            fit = new bool[n];
            var used = new Dictionary<int, string>();
            int maxPts = 2;
            int maxChain = 1;
            for (int k = 0; k < n; k++)
            {
                PathConstraintData c = constraints[k];
                string label = "Path constraint \"" + c.Name + "\": ";
                PathData path;
                if (!pathByName.TryGetValue(c.Path, out path)) throw new InvalidOperationException(label + "unknown path \"" + c.Path + "\"");
                if (path.Points == null || path.Points.Length < 2) throw new InvalidOperationException(label + "path \"" + path.Name + "\" needs at least 2 points");
                if (c.Bones == null || c.Bones.Length < 1) throw new InvalidOperationException(label + "\"bones\" must list at least 1 bone");
                if (c.Spacing != "length" && c.Spacing != "fit") throw new InvalidOperationException(label + "spacing must be 'length' or 'fit'");
                var chain = new int[c.Bones.Length];
                for (int i = 0; i < chain.Length; i++)
                {
                    int idx = skeleton.FindBoneIndex(c.Bones[i]);
                    if (idx < 0) throw new InvalidOperationException(label + "unknown bone \"" + c.Bones[i] + "\"");
                    if (!(skeleton.Bones[idx].Length > 0)) throw new InvalidOperationException(label + "bone \"" + c.Bones[i] + "\" must have length > 0");
                    string other;
                    if (used.TryGetValue(idx, out other)) throw new InvalidOperationException(label + "bone \"" + c.Bones[i] + "\" is already used by path constraint \"" + other + "\"");
                    if (i > 0 && parentOf[idx] != chain[i - 1]) throw new InvalidOperationException(label + "bone \"" + c.Bones[i] + "\" must be a direct child of \"" + c.Bones[i - 1] + "\"");
                    chain[i] = idx;
                }
                var pb = new int[path.Points.Length];
                var pxy = new double[path.Points.Length * 2];
                for (int i = 0; i < path.Points.Length; i++)
                {
                    PathPoint pt = path.Points[i];
                    int bi = skeleton.FindBoneIndex(pt.Bone);
                    if (bi < 0) throw new InvalidOperationException(label + "path \"" + path.Name + "\" has a point on unknown bone \"" + pt.Bone + "\"");
                    for (int cur = bi; cur >= 0; cur = parentOf[cur])
                    {
                        if (Array.IndexOf(chain, cur) >= 0) throw new InvalidOperationException(label + "path \"" + path.Name + "\" has a point on or under a chain bone (the curve would chase itself)");
                    }
                    pb[i] = bi;
                    pxy[i * 2] = pt.X;
                    pxy[i * 2 + 1] = pt.Y;
                }
                for (int i = 0; i < chain.Length; i++) used[chain[i]] = c.Name;
                chains[k] = chain;
                pointBones[k] = pb;
                pointXY[k] = pxy;
                position[k] = c.Position;
                mix[k] = c.Mix;
                fit[k] = c.Spacing == "fit";
                if (path.Points.Length > maxPts) maxPts = path.Points.Length;
                if (chain.Length > maxChain) maxChain = chain.Length;
            }
            int maxNv = (maxPts - 1) * SamplesPerSpan + 1;
            cp = new double[maxPts * 2];
            poly = new double[maxNv * 2];
            cum = new double[maxNv];
            lens = new double[maxChain];
        }

        /// <summary>Fill `output` with the Catmull-Rom polyline through `n` control points (flat xy).</summary>
        private static void FillPolyline(double[] cp, int n, int samples, double[] output)
        {
            int o = 0;
            for (int i = 0; i < n - 1; i++)
            {
                int i0 = i > 0 ? i - 1 : i;
                int i3 = i + 2 < n ? i + 2 : i + 1;
                double x0 = cp[i0 * 2], y0 = cp[i0 * 2 + 1];
                double x1 = cp[i * 2], y1 = cp[i * 2 + 1];
                double x2 = cp[i * 2 + 2], y2 = cp[i * 2 + 3];
                double x3 = cp[i3 * 2], y3 = cp[i3 * 2 + 1];
                int start = i == 0 ? 0 : 1;
                for (int k = start; k <= samples; k++)
                {
                    double t = (double)k / samples;
                    double t2 = t * t;
                    double t3 = t2 * t;
                    if (k == samples)
                    {
                        output[o++] = x2;
                        output[o++] = y2;
                    }
                    else if (k == 0)
                    {
                        output[o++] = x1;
                        output[o++] = y1;
                    }
                    else
                    {
                        output[o++] = 0.5 * (2 * x1 + (x2 - x0) * t + (2 * x0 - 5 * x1 + 4 * x2 - x3) * t2 + (3 * x1 - x0 - 3 * x2 + x3) * t3);
                        output[o++] = 0.5 * (2 * y1 + (y2 - y0) * t + (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 + (3 * y1 - y0 - 3 * y2 + y3) * t3);
                    }
                }
            }
        }

        /// <summary>Place every constraint's chain on its path, in array order. The skeleton must be fully posed.</summary>
        public void Solve()
        {
            Skeleton sk = skeleton;
            double[][] world = sk.World;
            for (int k = 0; k < count; k++)
            {
                double m = mix[k];
                if (m == 0) continue;
                int[] chain = chains[k];
                int[] pb = pointBones[k];
                double[] pxy = pointXY[k];
                int np = pb.Length;
                for (int i = 0; i < np; i++)
                {
                    double[] w = world[pb[i]];
                    double x = pxy[i * 2];
                    double y = pxy[i * 2 + 1];
                    cp[i * 2] = w[0] * x + w[2] * y + w[4];
                    cp[i * 2 + 1] = w[1] * x + w[3] * y + w[5];
                }
                nv = (np - 1) * SamplesPerSpan + 1;
                FillPolyline(cp, np, SamplesPerSpan, poly);
                cum[0] = 0;
                for (int i = 1; i < nv; i++)
                {
                    cum[i] = cum[i - 1] + Mat2D.Hypot(poly[i * 2] - poly[i * 2 - 2], poly[i * 2 + 1] - poly[i * 2 - 1]);
                }
                double total = cum[nv - 1];
                if (!(total > 1e-9)) continue;
                // End directions: first / last non-degenerate segments.
                sx0 = 1;
                sy0 = 0;
                for (int i = 1; i < nv; i++)
                {
                    double d = cum[i] - cum[i - 1];
                    if (d > 1e-12)
                    {
                        sx0 = (poly[i * 2] - poly[i * 2 - 2]) / d;
                        sy0 = (poly[i * 2 + 1] - poly[i * 2 - 1]) / d;
                        break;
                    }
                }
                sx1 = sx0;
                sy1 = sy0;
                for (int i = nv - 1; i >= 1; i--)
                {
                    double d = cum[i] - cum[i - 1];
                    if (d > 1e-12)
                    {
                        sx1 = (poly[i * 2] - poly[i * 2 - 2]) / d;
                        sy1 = (poly[i * 2 + 1] - poly[i * 2 - 1]) / d;
                        break;
                    }
                }

                double pos = position[k];
                double sum = ChainLengths(chain);
                if (fit[k])
                {
                    if (!(sum > 1e-9)) continue;
                    double f = (total * (1 - pos)) / sum;
                    double factor = 1 + (f - 1) * m;
                    int firstBone = chain[0];
                    sk.Pose[firstBone].ScaleX *= factor;
                    sk.Pose[firstBone].ScaleY *= factor;
                    sk.UpdateWorldFrom(firstBone);
                    ChainLengths(chain);
                }

                double s = pos * total;
                for (int i = 0; i < chain.Length; i++)
                {
                    int b = chain[i];
                    double len = lens[i];
                    PointAt(s);
                    double ax = px;
                    double ay = py;
                    PointAt(s + len);
                    double qx = px - ax;
                    double qy = py - ay;
                    double[] w = world[b];
                    int pi = parentOf[b];
                    BonePose pose = sk.Pose[b];
                    double nx = w[4] + (ax - w[4]) * m;
                    double ny = w[5] + (ay - w[5]) * m;
                    double det = 1;
                    if (pi >= 0)
                    {
                        double[] pw = world[pi];
                        det = pw[0] * pw[3] - pw[1] * pw[2];
                        double[] inv = Mat2D.Invert(pw);
                        pose.X = inv[0] * nx + inv[2] * ny + inv[4];
                        pose.Y = inv[1] * nx + inv[3] * ny + inv[5];
                    }
                    else
                    {
                        pose.X = nx;
                        pose.Y = ny;
                    }
                    if (Mat2D.Hypot(qx, qy) >= 1e-9)
                    {
                        double cur = Math.Atan2(w[1], w[0]);
                        double delta = Mat2D.Wrap((Math.Atan2(qy, qx) - cur) * Mat2D.RadToDeg);
                        if (det < 0) delta = -delta;
                        pose.Rotation += delta * m;
                    }
                    sk.UpdateWorldFrom(b);
                    s += len;
                }
            }
        }

        private double ChainLengths(int[] chain)
        {
            double sum = 0;
            for (int i = 0; i < chain.Length; i++)
            {
                double[] w = skeleton.World[chain[i]];
                double l = skeleton.Bones[chain[i]].Length * Mat2D.Hypot(w[0], w[1]);
                lens[i] = l;
                sum += l;
            }
            return sum;
        }

        /// <summary>Polyline point at arc length s (extended straight past both ends) into px / py.</summary>
        private void PointAt(double s)
        {
            if (s <= 0)
            {
                px = poly[0] + sx0 * s;
                py = poly[1] + sy0 * s;
                return;
            }
            double total = cum[nv - 1];
            if (s >= total)
            {
                px = poly[nv * 2 - 2] + sx1 * (s - total);
                py = poly[nv * 2 - 1] + sy1 * (s - total);
                return;
            }
            int lo = 0;
            int hi = nv - 1;
            while (hi - lo > 1)
            {
                int mid = (lo + hi) >> 1;
                if (cum[mid] <= s) lo = mid;
                else hi = mid;
            }
            double d = cum[hi] - cum[lo];
            double t = d > 1e-12 ? (s - cum[lo]) / d : 0;
            px = poly[lo * 2] + (poly[hi * 2] - poly[lo * 2]) * t;
            py = poly[lo * 2 + 1] + (poly[hi * 2 + 1] - poly[lo * 2 + 1]) * t;
        }
    }
}
